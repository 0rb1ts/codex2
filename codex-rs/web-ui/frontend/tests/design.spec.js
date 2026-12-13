import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../../../../codex-design/', import.meta.url));
let root;
let processHandle;
let origin;
let sequence = 0;

test.use({ screenshot: 'only-on-failure' });

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'codex-design-browser-'));
  await chmod(join(packageRoot, 'test/fake-codex.mjs'), 0o755);
  processHandle = spawn(process.execPath, [join(packageRoot, 'bin/codex-design.mjs'), '--home', join(root, 'state'), '--port', '0'], { env: { ...process.env, CODEX2_HOME: join(root, 'codex2'), CODEX_DESIGN_TRANSPORT: 'stdio', CODEX_DESIGN_CODEX_BIN: join(packageRoot, 'test/fake-codex.mjs'), CODEX_DESIGN_FIXTURE_TURNS_DIR: join(root, 'state/fake-turns') }, stdio: ['ignore', 'pipe', 'pipe'] });
  origin = await new Promise((resolveUrl, reject) => {
    let output = '';
    let diagnostics = '';
    processHandle.stderr.on('data', chunk => { diagnostics += chunk; });
    processHandle.once('exit', code => reject(new Error(`Host exited ${code}: ${diagnostics}`)));
    processHandle.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolveUrl(match[0]);
    });
  });
});

test.afterAll(async () => {
  if (processHandle?.exitCode === null) await new Promise(resolveExit => { processHandle.once('exit', resolveExit); processHandle.kill('SIGTERM'); });
  if (root) await rm(root, { recursive: true, force: true });
});

async function create(page) {
  const id = `design-${++sequence}`;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('button', { name: 'New template', exact: true }).click();
  await page.locator('#create-form input[name=id]').fill(id);
  await page.locator('#create-form input[name=name]').fill(`Research ${id}`);
  await page.locator('#create-form button[type=submit]').click();
  await expect(page.locator('#workflow-title')).toHaveText(`Research ${id}`);
  return { id, errors, directory: join(root, 'state/workflows', id) };
}

async function confirmRunDirectory(page, project = root) {
  await expect(page.locator('#run-dialog')).toBeVisible();
  await page.locator('#run-project').fill(project);
  await page.locator('#run-form button[type=submit]').click();
  await expect(page.locator('#run-dialog')).toBeHidden();
}

test('requirements are editable functional presets with relationships, dragging and preview', async ({ page }, testInfo) => {
  const { errors } = await create(page);
  await page.getByRole('button', { name: 'Add block', exact: true }).click();
  await expect(page.locator('.requirement-block')).toHaveCount(1);
  await page.locator('#block-form input[name=title]').fill('Collect new articles');
  await page.locator('#block-form textarea[name=description]').fill('Collect articles without rereading previously summarized work.');
  await page.locator('#block-form button[type=submit]').click();
  await expect(page.locator('.requirement-block')).toContainText('PRESET · NOT IMPLEMENTED');
  await page.getByRole('button', { name: 'Add block', exact: true }).click();
  await expect(page.locator('.requirement-block')).toHaveCount(2);
  await page.locator('#block-form input[name=title]').fill('Summarize independently');
  await page.locator('#block-form button[type=submit]').click();
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.locator('#connection-form input[name=label]').fill('Articles');
  await page.locator('#connection-form button[type=submit]').click();
  await expect(page.locator('.graph-edge')).toHaveCount(1);
  const block = page.locator('.requirement-block').first();
  const bounds = await block.boundingBox();
  await page.mouse.move(bounds.x + 40, bounds.y + 35);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 120, bounds.y + 100, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => parseFloat(await block.evaluate(element => element.style.left))).toBeGreaterThan(100);
  await page.locator('#graph-scroll').hover();
  await page.mouse.wheel(0, -120);
  await expect(page.locator('#zoom-label')).toHaveText('115%');
  const movedLeft = await block.evaluate(element => parseFloat(element.style.left));
  await page.getByRole('button', { name: 'Arrange blocks', exact: true }).click();
  await expect.poll(() => block.evaluate(element => parseFloat(element.style.left))).not.toBe(movedLeft);
  await expect(page.locator('#arrange-graph')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#arrange-graph').click();
  await expect.poll(() => block.evaluate(element => parseFloat(element.style.left))).toBe(movedLeft);
  await expect(page.locator('#arrange-graph')).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Fit graph', exact: true }).click();
  await expect(page.locator('[data-tab=preview]')).toHaveAttribute('aria-selected', 'false');
  await page.screenshot({ path: testInfo.outputPath('requirements-canvas-desktop.png') });
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('[data-tab=preview]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-tab=requirements]')).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('#preview-panels button[type=submit]')).toBeDisabled();
  await expect(page.locator('#preview-panels')).toContainText('Your workflow output appears here');
  await page.screenshot({ path: testInfo.outputPath('design-preview.png') });
  await expect(page.locator('#notice')).toBeHidden();
  expect(errors).toEqual([]);
});

test('canvas blocks only move while the primary pointer is held and recover from lost capture', async ({ page }) => {
  const { directory, errors } = await create(page);
  await page.getByRole('button', { name: 'Add block', exact: true }).click();
  const block = page.locator('.requirement-block').first();
  await expect(block).toBeVisible();
  const position = () => block.evaluate(element => ({ left: element.style.left, top: element.style.top }));
  const original = await position();
  const bounds = await block.boundingBox();
  const start = { x: bounds.x + 40, y: bounds.y + 35 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.move(start.x + 50, start.y + 40);
  expect(await position()).toEqual(original);
  await page.mouse.click(start.x, start.y, { button: 'right' });
  await page.keyboard.press('Escape');
  await page.mouse.move(start.x + 80, start.y + 50);
  expect(await position()).toEqual(original);
  await page.mouse.click(start.x, start.y);
  await page.mouse.move(start.x + 60, start.y + 30);
  expect(await position()).toEqual(original);

  const saved = await readFile(join(directory, 'requirements.json'), 'utf8');
  await block.evaluate(element => element.addEventListener('pointerdown', event => {
    element.releasePointerCapture(event.pointerId);
    element.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: event.pointerId }));
  }, { once: true }));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 70, start.y + 40);
  await page.mouse.up();
  await page.mouse.move(start.x + 110, start.y + 60);
  expect(await position()).toEqual(original);
  expect(await readFile(join(directory, 'requirements.json'), 'utf8')).toBe(saved);

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 90, start.y + 50, { steps: 5 });
  await page.mouse.up();
  await expect.poll(position).not.toEqual(original);
  await expect.poll(() => readFile(join(directory, 'requirements.json'), 'utf8')).not.toBe(saved);
  const dropped = await position();
  await page.mouse.move(start.x + 120, start.y + 70);
  expect(await position()).toEqual(dropped);
  expect(errors).toEqual([]);
});

async function canvasFixture(page) {
  await page.setViewportSize({ width: 1840, height: 1000 });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const fixture = await create(page);
  const graph = {
    nodes: [
      { id: 'a', title: 'Collect', description: 'Collect articles', acceptance: 'No duplicates', implementation: ['collect'], verified: true, position: { x: 60, y: 70 } },
      { id: 'b', title: 'Summarize', description: 'Summarize collected articles', position: { x: 350, y: 70 } },
      { id: 'c', title: 'Publish', description: 'Publish the results', position: { x: 350, y: 300 } },
    ],
    edges: [{ from: 'a', to: 'b', label: 'Articles' }, { from: 'b', to: 'c', label: 'Summaries' }],
  };
  await writeFile(join(fixture.directory, 'requirements.json'), JSON.stringify(graph));
  await expect(page.locator('.requirement-block')).toHaveCount(3);
  return { ...fixture, graph, readGraph: async () => JSON.parse(await readFile(join(fixture.directory, 'requirements.json'), 'utf8')) };
}

test('canvas shortcuts copy connected selections, cut, paste and undo without intercepting text editing', async ({ page }) => {
  const { readGraph, errors } = await canvasFixture(page);
  await page.locator('[data-block=a]').click({ position: { x: 45, y: 45 } });
  await page.locator('[data-block=b]').click({ position: { x: 45, y: 45 }, modifiers: ['Shift'] });
  await expect(page.locator('.requirement-block.selected')).toHaveCount(2);
  await page.keyboard.press('Control+c');
  await expect.poll(async () => JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).nodes.length).toBe(2);
  await page.keyboard.press('Control+v');
  await expect(page.locator('.requirement-block')).toHaveCount(5);
  const pasted = (await readGraph()).nodes.filter(node => !['a', 'b', 'c'].includes(node.id));
  expect(pasted.map(node => node.description)).toEqual(['Collect articles', 'Summarize collected articles']);
  expect(pasted[0].implementation).toBeUndefined();
  expect(pasted[0].verified).toBeUndefined();
  expect((await readGraph()).edges).toHaveLength(3);
  expect((await readGraph()).edges.at(-1)).toMatchObject({ from: pasted[0].id, to: pasted[1].id, label: 'Articles' });
  await page.keyboard.press('Control+z');
  await expect(page.locator('.requirement-block')).toHaveCount(3);
  await page.keyboard.press('Control+Shift+z');
  await expect(page.locator('.requirement-block')).toHaveCount(5);

  await page.locator('[data-block=a]').click({ position: { x: 20, y: 100 } });
  await page.keyboard.press('Control+x');
  await expect(page.locator('[data-block=a]')).toHaveCount(0);
  await expect.poll(async () => (await readGraph()).edges.length).toBe(2);
  await page.keyboard.press('Control+v');
  await expect(page.locator('[data-block=a]')).toHaveCount(1);
  expect((await readGraph()).nodes.find(node => node.id === 'a')).toMatchObject({ implementation: ['collect'], verified: true });
  expect((await readGraph()).edges).toHaveLength(3);
  await page.locator('#block-form input[name=title]').fill('A draft title');
  await page.locator('#block-form input[name=title]').press('Control+a');
  await page.locator('#block-form input[name=title]').press('Control+c');
  await page.locator('#block-form input[name=title]').press('Control+v');
  await expect(page.locator('#block-form input[name=title]')).toHaveValue('A draft title');
  await page.locator('#agent-input').fill('Chat input stays ordinary');
  await page.locator('#agent-input').press('Control+a');
  await page.locator('#agent-input').press('Control+x');
  await page.locator('#agent-input').press('Control+v');
  await expect(page.locator('#agent-input')).toHaveValue('Chat input stays ordinary');
  expect((await readGraph()).nodes).toHaveLength(5);
  await page.locator('#discard-block').click();
  await page.reload();
  await expect(page.locator('.requirement-block')).toHaveCount(5);
  expect(errors).toEqual([]);
});

test('canvas connections can be made directly, cancelled, edited and removed from context menus', async ({ page }, testInfo) => {
  const { readGraph, errors } = await canvasFixture(page);
  await page.locator('[data-block=a] [data-port=out]').click();
  await expect(page.locator('#graph-connection-preview')).toHaveCount(1);
  await page.locator('[data-block=c]').click({ position: { x: 40, y: 40 } });
  await expect(page.locator('.graph-edge')).toHaveCount(3);
  expect((await readGraph()).edges.at(-1)).toMatchObject({ from: 'a', to: 'c' });
  await page.locator('[data-block=a] [data-port=out]').click();
  await page.locator('[data-block=c]').click({ position: { x: 40, y: 40 } });
  await expect(page.locator('#graph-connection-preview')).toHaveCount(0);
  expect((await readGraph()).edges).toHaveLength(3);
  await page.locator('[data-block=b] [data-port=out]').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#graph-connection-preview')).toHaveCount(0);

  await page.locator('[data-block=c]').click({ button: 'right', position: { x: 50, y: 45 } });
  await page.getByRole('menuitem', { name: 'Connect to…', exact: true }).click();
  await page.locator('[data-block=a]').click({ button: 'right', position: { x: 50, y: 45 } });
  await page.getByRole('menuitem', { name: 'Connect here', exact: true }).click();
  await expect(page.locator('.graph-edge')).toHaveCount(4);
  expect((await readGraph()).edges.at(-1)).toMatchObject({ from: 'c', to: 'a' });

  async function edgeMenu() {
    const point = await page.locator('.graph-edge-hit').first().evaluate(element => {
      const length = element.getTotalLength();
      for (let offset = 2; offset < length - 2; offset += 2) {
        const position = element.getPointAtLength(offset);
        const screen = new DOMPoint(position.x, position.y).matrixTransform(element.getScreenCTM());
        if (document.elementFromPoint(screen.x, screen.y)?.closest('[data-edge]')?.dataset.edge === element.dataset.edge) return { x: screen.x, y: screen.y };
      }
      throw new Error('No unobstructed part of this connection can be selected');
    });
    await page.mouse.click(point.x, point.y, { button: 'right' });
  }
  await edgeMenu();
  await page.getByRole('menuitem', { name: 'Edit relationship…', exact: true }).click();
  await page.locator('#connection-form input[name=label]').fill('Reviewed articles');
  await page.locator('#connection-form button[type=submit]').click();
  await expect(page.locator('.graph-edge-label').first()).toHaveText('Reviewed articles');
  await edgeMenu();
  await page.screenshot({ path: testInfo.outputPath('canvas-context-menu.png') });
  await page.getByRole('menuitem', { name: 'Delete relationship', exact: true }).click();
  await expect(page.locator('.graph-edge')).toHaveCount(3);
  await page.keyboard.press('Control+z');
  await expect(page.locator('.graph-edge')).toHaveCount(4);
  expect(errors).toEqual([]);
});

test('canvas multi-selection drags together, duplicates, deletes and restores with shortcuts', async ({ page }) => {
  const { readGraph, graph, errors } = await canvasFixture(page);
  await page.locator('[data-block=a]').click({ position: { x: 45, y: 45 } });
  await page.locator('[data-block=b]').click({ position: { x: 45, y: 45 }, modifiers: ['Shift'] });
  const bounds = await page.locator('[data-block=a]').boundingBox();
  await page.mouse.move(bounds.x + 30, bounds.y + 90);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 110, bounds.y + 140, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await readGraph()).nodes[0].position.x).toBe(140);
  const moved = await readGraph();
  expect(moved.nodes[1].position).toEqual({ x: 430, y: 120 });
  expect(moved.nodes[2].position).toEqual(graph.nodes[2].position);
  await page.keyboard.press('Control+d');
  await expect(page.locator('.requirement-block')).toHaveCount(5);
  await page.keyboard.press('Control+a');
  await expect(page.locator('.requirement-block.selected')).toHaveCount(5);
  await page.keyboard.press('Delete');
  await expect(page.locator('.requirement-block')).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect(page.locator('.requirement-block')).toHaveCount(5);
  await page.keyboard.press('Control+y');
  await expect(page.locator('.requirement-block')).toHaveCount(0);
  await page.locator('#canvas-undo').click();
  await expect(page.locator('.requirement-block')).toHaveCount(5);
  await page.locator('#graph-scroll').focus();
  await page.keyboard.press('?');
  await expect(page.locator('#canvas-shortcuts-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('canvas background menu positions blocks correctly when zoomed and protects external changes', async ({ page }) => {
  const { directory, readGraph, graph, errors } = await canvasFixture(page);
  await page.locator('#zoom-in').click();
  await page.locator('#zoom-in').click();
  const root = page.locator('#graph-scroll');
  await root.evaluate(element => { element.scrollLeft = 170; element.scrollTop = 130; });
  const point = await root.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    for (const [offsetX, offsetY] of [[750, 450], [650, 450], [700, 350], [450, 550]]) {
      const x = bounds.x + offsetX;
      const y = bounds.y + offsetY;
      const target = document.elementFromPoint(x, y);
      if (x >= bounds.right - 20 || y >= bounds.bottom - 20 || !element.contains(target) || target.closest('.requirement-block, [data-edge]')) continue;
      return { x, y, expectedX: (offsetX + element.scrollLeft) / 1.3, expectedY: (offsetY + element.scrollTop) / 1.3 };
    }
    throw new Error('No empty canvas position is available for the background-menu test');
  });
  await page.mouse.click(point.x, point.y, { button: 'right' });
  await root.dispatchEvent('scroll');
  await expect(page.getByRole('menuitem', { name: 'Add block here', exact: true })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Add block here', exact: true }).click();
  await expect(page.locator('.requirement-block')).toHaveCount(4);
  const added = (await readGraph()).nodes.at(-1);
  expect(Math.abs(added.position.x - point.expectedX)).toBeLessThan(1);
  expect(Math.abs(added.position.y - point.expectedY)).toBeLessThan(1);
  await expect(page.locator('#canvas-undo')).toBeEnabled();
  await page.locator('#block-form input[name=title]').fill('Keep this local draft');
  await page.locator('#graph-scroll').focus();
  await page.keyboard.press('Control+z');
  await expect(page.locator('#notice')).toContainText('Save or discard');
  await expect(page.locator('.requirement-block')).toHaveCount(4);
  await page.locator('#discard-block').click();
  await page.locator('#notice button').click();
  graph.nodes[0].description = 'An independent edit from the designer';
  await writeFile(join(directory, 'requirements.json'), JSON.stringify(graph));
  await expect(page.locator('.requirement-block')).toHaveCount(3);
  await expect(page.locator('#canvas-undo')).toBeDisabled();
  await expect(page.locator('#canvas-redo')).toBeDisabled();
  await root.focus();
  await page.keyboard.press('Control+z');
  expect((await readGraph()).nodes[0].description).toBe('An independent edit from the designer');
  expect(errors).toEqual([]);
});

test('canvas cut failures preserve nodes and ordinary clipboard text is never pasted as blocks', async ({ page }) => {
  const { readGraph, errors } = await canvasFixture(page);
  await page.locator('[data-block=a]').click({ position: { x: 45, y: 45 } });
  await page.route('**/api/workflows/*/file', route => route.fulfill({ status: 409, json: { error: 'A newer graph exists. Reload before saving.' } }));
  await page.keyboard.press('Control+x');
  await expect(page.locator('#notice')).toContainText('A newer graph exists');
  await expect(page.locator('.requirement-block')).toHaveCount(3);
  expect((await readGraph()).edges).toHaveLength(2);
  await expect(page.locator('[data-block=a]')).toHaveClass(/selected/);
  await page.unroute('**/api/workflows/*/file');
  await page.evaluate(() => navigator.clipboard.writeText('Ordinary text, not a graph'));
  await page.keyboard.press('Control+v');
  await expect(page.locator('#canvas-status')).toHaveText('Copy canvas blocks before pasting');
  await expect(page.locator('.requirement-block')).toHaveCount(3);
  expect(errors).toEqual([]);
});

test('canvas menus support keyboard use, rapid pastes, cross-workflow copies and a local clipboard fallback', async ({ page }) => {
  const { readGraph, errors } = await canvasFixture(page);
  await page.locator('[data-block=a]').click({ button: 'right', position: { x: 40, y: 40 } });
  await expect(page.getByRole('menuitem', { name: /^Copy/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: /^Cut/ })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(page.locator('#canvas-status')).toContainText('Copied 1 block');
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+v');
  await expect(page.locator('.requirement-block')).toHaveCount(5);
  const copies = (await readGraph()).nodes.filter(node => !['a', 'b', 'c'].includes(node.id));
  expect(copies[1].position.x - copies[0].position.x).toBe(40);
  expect(copies[1].position.y - copies[0].position.y).toBe(40);

  await page.keyboard.press('Shift+F10');
  await page.getByRole('menuitem', { name: /^Delete selected blocks/ }).click();
  await expect(page.locator('.requirement-block')).toHaveCount(4);
  await page.keyboard.press('Control+z');
  await expect(page.locator('.requirement-block')).toHaveCount(5);
  const rootBounds = await page.locator('#graph-scroll').boundingBox();
  await page.mouse.click(rootBounds.x + rootBounds.width - 8, rootBounds.y + rootBounds.height - 8, { button: 'right' });
  const menuBounds = await page.locator('#canvas-menu').boundingBox();
  expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(1840);
  expect(menuBounds.y + menuBounds.height).toBeLessThanOrEqual(1000);
  await page.keyboard.press('Escape');

  await page.locator('[data-block=a]').click({ position: { x: 20, y: 100 } });
  await page.keyboard.press('Control+c');
  await expect(page.locator('#canvas-status')).toContainText('Copied 1 block');
  await create(page);
  await expect(page.locator('#canvas-undo')).toBeDisabled();
  await page.locator('#graph-scroll').focus();
  await page.keyboard.press('Control+v');
  await expect(page.locator('.requirement-block')).toHaveCount(1);
  await expect(page.locator('[data-block=block-1]')).toContainText('Collect articles');
  await expect(page.locator('[data-block=block-1]')).toContainText('PRESET · NOT IMPLEMENTED');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async () => { throw new Error('Clipboard permission denied'); },
    readText: async () => { throw new Error('Clipboard permission denied'); },
  } }));
  await page.keyboard.press('Control+c');
  await expect(page.locator('#canvas-status')).toContainText('Copied 1 block');
  await page.keyboard.press('Control+v');
  await expect(page.locator('.requirement-block')).toHaveCount(2);
  expect(errors).toEqual([]);
});

test('a delayed canvas refresh cannot overwrite a newer local save or its undo history', async ({ page }) => {
  const { id, errors } = await canvasFixture(page);
  let deliver;
  let captured;
  const pending = new Promise(resolve => { captured = resolve; });
  let delayed = false;
  await page.route(`**/api/workflows/${id}`, async route => {
    if (delayed) return route.continue();
    delayed = true;
    const response = await route.fetch();
    const snapshot = await response.json();
    deliver = () => route.fulfill({ json: snapshot });
    captured();
  });
  await page.locator('[data-tab=source]').click();
  await page.locator('#reload-source').click();
  await pending;
  await page.locator('[data-tab=requirements]').click();
  await page.locator('[data-block=a]').click({ position: { x: 45, y: 45 } });
  await page.keyboard.press('Control+d');
  await expect(page.locator('.requirement-block')).toHaveCount(4);
  await deliver();
  await page.waitForTimeout(250);
  await expect(page.locator('.requirement-block')).toHaveCount(4);
  await expect(page.locator('#canvas-undo')).toBeEnabled();
  await page.keyboard.press('Control+z');
  await expect(page.locator('.requirement-block')).toHaveCount(3);
  expect(errors).toEqual([]);
});

test('canvas routes and labels avoid actual node bounds during dragging and zoom', async ({ page }, testInfo) => {
  const { directory, readGraph, errors } = await canvasFixture(page);
  const graph = {
    nodes: [
      { id: 'a', title: 'Collect articles', description: 'Collect new articles', position: { x: 60, y: 240 } },
      { id: 'b', title: 'A deliberately tall intermediate block with several lines of detailed functional requirements that the connection must never cross or hide behind', description: 'Variable block heights are part of the route geometry.', position: { x: 420, y: 140 } },
      { id: 'c', title: 'Publish findings', description: 'Publish completed work', position: { x: 850, y: 240 } },
      { id: 'd', title: 'Review', description: 'Review the collected results', position: { x: 420, y: 520 } },
    ],
    edges: [{ from: 'a', to: 'c', label: 'Collected articles' }, { from: 'c', to: 'a', label: 'Feedback' }, { from: 'a', to: 'd', label: 'Review' }, { from: 'd', to: 'c', label: 'Reviewed results' }],
  };
  await writeFile(join(directory, 'requirements.json'), JSON.stringify(graph));
  await expect(page.locator('.requirement-block')).toHaveCount(4);
  await expect(page.locator('.graph-edge')).toHaveCount(4);
  expect((await page.locator('[data-block=b]').boundingBox()).height).toBeGreaterThan(124);

  async function obstructions() {
    return page.evaluate(() => {
      const rectangles = [...document.querySelectorAll('[data-block]')].map(element => ({ id: element.dataset.block, bounds: element.getBoundingClientRect() }));
      const intersections = [];
      for (const path of document.querySelectorAll('.graph-edge, #graph-connection-preview')) {
        const length = path.getTotalLength();
        for (let offset = 1; offset < length; offset += 2) {
          const local = path.getPointAtLength(offset);
          const point = new DOMPoint(local.x, local.y).matrixTransform(path.getScreenCTM());
          for (const { id, bounds } of rectangles) {
            if (point.x > bounds.left + 1 && point.x < bounds.right - 1 && point.y > bounds.top + 1 && point.y < bounds.bottom - 1) { intersections.push(id); break; }
          }
        }
      }
      for (const label of document.querySelectorAll('.graph-edge-label')) {
        const bounds = label.getBoundingClientRect();
        for (const rectangle of rectangles) {
          if (bounds.left < rectangle.bounds.right && bounds.right > rectangle.bounds.left && bounds.top < rectangle.bounds.bottom && bounds.bottom > rectangle.bounds.top) intersections.push(`label:${rectangle.id}`);
        }
      }
      return [...new Set(intersections)];
    });
  }
  await expect(page.locator('.graph-edge.blocked')).toHaveCount(0);
  expect(await obstructions()).toEqual([]);
  const before = await page.locator('.graph-edge').first().getAttribute('d');
  const bounds = await page.locator('[data-block=b]').boundingBox();
  await page.mouse.move(bounds.x + 50, bounds.y + 50);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 50, bounds.y - 30, { steps: 8 });
  await expect.poll(() => page.locator('.graph-edge').first().getAttribute('d')).not.toBe(before);
  expect(await obstructions()).toEqual([]);
  await page.mouse.up();
  await expect.poll(async () => (await readGraph()).nodes.find(node => node.id === 'b').position.y).toBe(60);
  await page.getByRole('button', { name: 'Fit graph', exact: true }).click();
  expect(await obstructions()).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('canvas-obstacle-routing.png') });
  await page.locator('[data-block=a] [data-port=out]').click();
  await page.locator('[data-block=c]').hover();
  await expect(page.locator('#graph-connection-preview')).toHaveCount(1);
  await expect.poll(obstructions).toEqual([]);
  await page.keyboard.press('Escape');
  graph.nodes.find(node => node.id === 'c').position.x = 100;
  await writeFile(join(directory, 'requirements.json'), JSON.stringify(graph));
  await expect(page.locator('#canvas-routing-warning')).toContainText('move overlapping blocks apart');
  await expect(page.locator('#canvas-routing-warning')).toBeVisible();
  graph.nodes.find(node => node.id === 'c').position.x = 850;
  await writeFile(join(directory, 'requirements.json'), JSON.stringify(graph));
  await expect(page.locator('.graph-edge.blocked')).toHaveCount(0);
  await expect(page.locator('#canvas-routing-warning')).toBeHidden();
  expect(errors).toEqual([]);
});

test('App preview shows the declared implementation graph and live source edits without executing code', async ({ page }, testInfo) => {
  const { directory, errors } = await create(page);
  await writeFile(join(directory, 'workflow.ts'), 'throw new Error("Preview must not execute this source");');
  const graph = { nodes: [
    { id: 'read', kind: 'task', title: 'Read source material' },
    { id: 'choose', kind: 'decision', title: 'Choose a processing route' },
    { id: 'iterate', kind: 'loop', title: 'Refine until accepted' },
    { id: 'output/report', kind: 'artifact', title: 'Research report' },
  ], edges: [{ from: 'read', to: 'choose' }, { from: 'choose', to: 'iterate', kind: 'branch', label: 'Needs refinement' }, { from: 'iterate', to: 'output/report', kind: 'data' }] };
  await writeFile(join(directory, 'flow.json'), JSON.stringify(graph));
  await page.locator('[data-tab=preview]').click();
  await expect(page.locator('#preview-flow [data-flow-summary]')).toContainText('4 nodes');
  await expect(page.locator('#preview-flow [data-flow-node=read]')).toBeVisible();
  await expect(page.locator('#preview-flow .flow-node[data-kind=decision]')).toContainText('Choose a processing route');
  await page.locator('#preview-flow [data-flow-node=read]').click();
  await expect(page.locator('#preview-flow .flow-inspector')).toContainText('No execution recorded yet');
  await page.locator('#preview-flow [data-flow-in]').click();
  const zoom = await page.locator('#preview-flow .flow-zoom output').textContent();
  graph.nodes.push({ id: 'note', kind: 'note', title: 'Evidence required before acceptance' });
  await writeFile(join(directory, 'flow.json'), JSON.stringify(graph));
  await expect(page.locator('#preview-flow [data-flow-summary]')).toContainText('5 nodes');
  await expect(page.locator('#preview-flow .flow-zoom output')).toHaveText(zoom);
  await expect(page.locator('#preview-flow [data-node-title]')).toHaveText('Read source material');
  await expect(page.locator('#preview-panels button[type=submit]')).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('declared-workflow-graph.png') });
  await expect(page.locator('#notice')).toBeHidden();
  expect(errors).toEqual([]);
});

test('source IDE lists and highlights YAML and TOML configuration files', async ({ page }, testInfo) => {
  const { directory, errors } = await create(page);
  await mkdir(join(directory, 'config'), { recursive: true });
  await writeFile(join(directory, 'config', 'app.yaml'), 'service:\n  port: 8080\n  enabled: true\n');
  await writeFile(join(directory, 'Cargo.toml'), '[package]\nname = "demo"\n');
  await page.reload();
  await page.locator('[data-tab=source]').click();
  await expect(page.locator('#file-list [data-file="config/app.yaml"]')).toBeVisible();
  await page.locator('#file-list [data-file="config/app.yaml"]').click();
  await expect(page.locator('#source-language')).toContainText('YAML');
  await expect(page.locator('#source-highlight .tok-key').first()).toHaveText('service');
  await expect(page.locator('#source-highlight .tok-number').first()).toHaveText('8080');
  await expect(page.locator('#source-highlight .tok-constant').first()).toHaveText('true');
  await page.locator('#file-list [data-file="Cargo.toml"]').click();
  await expect(page.locator('#source-language')).toContainText('TOML');
  await expect(page.locator('#source-highlight .tok-key').first()).toHaveText('[package]');
  await page.screenshot({ path: testInfo.outputPath('source-config-highlight.png') });
  expect(errors).toEqual([]);
});

test('standalone live graph grows task nodes, exposes results and worker chats, and restores after refresh', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1840, height: 1100 });
  const { id, directory, errors } = await create(page);
  await writeFile(join(directory, 'flow.json'), JSON.stringify({ nodes: [{ id: 'discover', kind: 'task', title: 'Discover articles' }, { id: 'readers', kind: 'parallel', title: 'Independent readers', controls: [{ key: 'readersParallelism', label: 'Parallel workers', type: 'range', min: 1, max: 16, step: 1, value: 2 }] }, { id: 'review/accept', kind: 'review', title: 'Accept the results' }, { id: 'output/report', kind: 'artifact', title: 'Final report' }], edges: [{ from: 'discover', to: 'readers' }, { from: 'readers', to: 'review/accept' }, { from: 'review/accept', to: 'output/report', kind: 'data' }] }));
  await writeFile(join(directory, 'workflow.ts'), `import {defineWorkflow} from './sdk.mjs';export default defineWorkflow({async run(ctx){
    const items=await ctx.step('discover',()=>['a','b']);
    await ctx.parallel(items,async item=>{const node=await ctx.graph.node('article-'+item,{title:'Article '+item,after:'discover'});const result=await ctx.step('summary-'+item,()=>ctx.agent({key:'reader-'+item,cwd:'.',maxToolCalls:2,prompt:'Summarize article '+item}),{node});await ctx.publish('summary-'+item,result.text,{from:node});},{key:'readers',concurrency:2});
    await ctx.review('accept','Accept these summaries?');
    await ctx.graph.node('finalize',{title:'Finalize the report',after:'readers'});
    const report=await ctx.step('finalize',()=>({articles:2,summary:'Both summaries are saved'}));await ctx.publish('report',report,{from:'finalize'});return report;
  }});`);
  const historyRequests = [];
  page.on('request', request => { if (/\/api\/agents\/[^/]+\/events/.test(request.url())) historyRequests.push(request.url()); });
  await page.goto(`${origin}/apps/${id}`);
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('4 nodes');
  await page.locator('#app-panels button[type=submit]').click();
  await confirmRunDirectory(page);
  await expect(page.locator('#app-run-status')).toHaveText('Needs your review');
  await page.locator('#app-view [data-app-section=workflow]').click();
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('10 nodes');
  expect(historyRequests).toHaveLength(0);
  const search = page.locator('#app-flow .flow-search input');
  await search.fill('Independent readers');
  await page.locator('#app-flow .flow-search-results [data-flow-jump=readers]').click();
  await expect(page.locator('#app-flow [data-node-controls]')).toBeVisible();
  await page.locator('#app-flow [data-node-controls] input[name=readersParallelism]').fill('6');
  const controlRequest = page.waitForResponse(response => response.request().method() === 'POST' && /\/runs\/[^/]+\/controls$/.test(new URL(response.url()).pathname));
  await page.locator('#app-flow [data-node-controls] button[type=submit]').click();
  expect((await controlRequest).status()).toBe(200);
  await expect(page.locator('#app-flow [data-flow-controls-status]')).toContainText('Applied live');
  await page.locator('#app-flow [data-flow-group]').click();
  await expect(page.locator('#app-flow [data-flow-node="article-a"]')).toHaveCount(0);
  await search.fill('Article a');
  await page.locator('#app-flow .flow-search-results [data-flow-jump="article-a"]').click();
  await expect(page.locator('#app-flow [data-flow-node="article-a"]')).toBeVisible();
  await search.fill('summary-a');
  await page.locator('#app-flow .flow-search-results [data-flow-jump="output/summary-a"]').click();
  await expect(page.locator('#app-flow [data-node-result]')).toContainText('Ready as designed.');
  await search.fill('reader-a');
  await page.locator('#app-flow .flow-search-results [data-flow-jump="agent/reader-a:1"]').click();
  await expect(page.locator('#app-flow [data-node-worker]')).toContainText('Working directory');
  await expect(page.locator('#app-flow [data-node-worker]')).toContainText(/Tool budget: \d+ \/ 2/);
  await page.locator('#app-flow [data-node-worker] button').click();
  await expect(page.locator('#agent-panel')).toBeVisible();
  await expect(page.locator('#agent-transcript')).toContainText('Summarize article a');
  expect(historyRequests.length).toBeGreaterThan(0);
  await search.fill('Accept the results');
  await page.locator('#app-flow .flow-search-results [data-flow-jump="review/accept"]').click();
  await page.locator('#app-flow [data-node-review] textarea').fill('Verified both article summaries');
  await search.fill('summary-a');
  await page.locator('#app-flow .flow-search-results [data-flow-jump="output/summary-a"]').click();
  await search.fill('Accept the results');
  await page.locator('#app-flow .flow-search-results [data-flow-jump="review/accept"]').click();
  await expect(page.locator('#app-flow [data-node-review] textarea')).toHaveValue('Verified both article summaries');
  await page.locator('#app-flow [data-node-review] [data-review=approve]').click();
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('11 nodes');
  await search.fill('Final report');
  await page.locator('#app-flow .flow-search-results [data-flow-jump="output/report"]').click();
  await expect(page.locator('#app-flow [data-node-result]')).toContainText('Both summaries are saved');
  const runId = new URL(page.url()).searchParams.get('run');
  await page.reload();
  await expect(page.locator(`#app-run-list [data-run="${runId}"]`)).toHaveClass(/selected/);
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('11 nodes');
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  await expect(page.locator('#app-run-select')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('live-workflow-graph.png') });
  expect(errors).toEqual([]);
});

test('repeated workflow stage titles show distinct node IDs on the canvas', async ({ page }) => {
  const { directory, errors } = await create(page);
  await writeFile(join(directory, 'flow.json'), JSON.stringify({ nodes: [
    { id: 'parallel', kind: 'parallel', title: 'Cases' },
    { id: 'locate-c001', kind: 'agent', title: 'Inspect and locate', parent: 'parallel' },
    { id: 'locate-c002', kind: 'agent', title: 'Inspect and locate', parent: 'parallel' },
  ], edges: [{ from: 'parallel', to: 'locate-c001' }, { from: 'parallel', to: 'locate-c002' }] }));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('#preview-flow [data-flow-node="locate-c001"] .flow-node-context')).toHaveText('locate-c001');
  await expect(page.locator('#preview-flow [data-flow-node="locate-c002"] .flow-node-context')).toHaveText('locate-c002');
  expect(errors).toEqual([]);
});

test('large workflow graphs mount nearby nodes and can search and jump to the complete graph', async ({ page }) => {
  const { id, directory, errors } = await create(page);
  const graph = { nodes: Array.from({ length: 700 }, (_, index) => ({ id: `n-${index}`, kind: index % 10 === 0 ? 'artifact' : 'task', title: `Task ${index}` })), edges: Array.from({ length: 699 }, (_, index) => ({ from: `n-${index}`, to: `n-${index + 1}` })) };
  await writeFile(join(directory, 'flow.json'), JSON.stringify(graph));
  await page.goto(`${origin}/apps/${id}`);
  await page.locator('#app-view [data-app-section=workflow]').click();
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('700 nodes');
  expect(await page.locator('#app-flow .flow-node').count()).toBeLessThan(50);
  await page.locator('#app-flow .flow-search input').fill('Task 699');
  await page.locator('#app-flow [data-flow-jump="n-699"]').click();
  await expect(page.locator('#app-flow [data-flow-node="n-699"]')).toBeVisible();
  await expect(page.locator('#app-flow [data-node-title]')).toHaveText('Task 699');
  const viewport = await page.locator('#app-flow .flow-scroll').evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }));
  graph.nodes.push({ id: 'n-700', kind: 'task', title: 'Task 700' });
  graph.edges.push({ from: 'n-699', to: 'n-700' });
  await writeFile(join(directory, 'flow.json'), JSON.stringify(graph));
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('701 nodes');
  expect(await page.locator('#app-flow .flow-scroll').evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }))).toEqual(viewport);
  await expect(page.locator('#app-flow [data-node-title]')).toHaveText('Task 699');
  expect(errors).toEqual([]);
});

test('designer uses native conversation, updates preview live and exposes tools and approvals', async ({ page }) => {
  const { errors } = await create(page);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.locator('#agent-input').fill('compose the application');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  await expect(page.locator('#preview-panels')).toContainText('Designed report');
  await expect(page.locator('#preview-panels')).toContainText('Live design preview updated');
  await page.locator('#agent-transcript .chat-work > summary').first().click();
  const tool = page.locator('#agent-transcript .chat-tool-details').first();
  await tool.locator('summary').click();
  await expect(tool).toHaveAttribute('open', '');
  await page.locator('#agent-input').fill('needs approval');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('.approval-card')).toContainText('printf fake');
  await page.locator('.approval-card').getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect(page.locator('.approval-card')).toHaveCount(0);
  await expect(tool).toHaveAttribute('open', '');
  await page.getByRole('button', { name: 'Load model catalog', exact: true }).click();
  await expect(page.locator('#model')).toHaveValue('fixture-model');
  await page.getByRole('button', { name: 'Choose model', exact: true }).click();
  await expect(page.locator('#model-options [role=option]')).toHaveCount(2);
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('new designs start with one designer and can switch to the optional team', async ({ page }) => {
  const { directory, errors } = await create(page);
  await expect(page.locator('#agent-mode')).toHaveText('Solo');
  await expect(page.locator('#agent-role')).toHaveText('WORKFLOW DESIGNER');
  await expect(page.locator('#team-strip')).toBeHidden();
  await expect(page.locator('#role-designer')).toBeHidden();
  const solo = JSON.parse(await readFile(join(directory, 'binding.json'), 'utf8'));
  expect(solo.mode).toBe('solo');

  await page.locator('#agent-mode').click();
  await expect(page.locator('#agent-mode')).toHaveText('Team');
  await expect(page.locator('#agent-role')).toHaveText('DESIGN LEAD');
  await expect(page.locator('#team-strip')).toBeVisible();
  const team = JSON.parse(await readFile(join(directory, 'binding.json'), 'utf8'));
  expect(team.mode).toBe('team');

  await page.locator('#agent-mode').click();
  await expect(page.locator('#agent-mode')).toHaveText('Solo');
  await expect(page.locator('#agent-role')).toHaveText('WORKFLOW DESIGNER');
  expect(errors).toEqual([]);
});

test('model picker shows real defaults, supports catalog and custom models, and preserves choices on refresh', async ({ page }, testInfo) => {
  const { errors } = await create(page);
  const model = page.locator('#model');
  const effort = page.locator('#effort');
  await expect(model).toHaveValue('fixture-model');
  await expect(effort.locator('option:checked')).toHaveText('high (current)');
  await page.getByRole('button', { name: 'Choose model', exact: true }).click();
  await expect(page.getByRole('listbox', { name: 'Models', exact: true })).toBeVisible();
  await page.getByRole('option', { name: 'fixture-fast Fixture fast', exact: true }).click();
  await expect(model).toHaveValue('fixture-fast');
  await expect(effort.locator('option:checked')).toHaveText('low (current)');
  expect(await effort.locator('option').evaluateAll(options => options.map(option => option.value))).toEqual(['', 'low', 'medium']);
  await page.locator('#agent-input').fill('Use the selected catalog model');
  const sent = page.waitForRequest(request => /\/api\/workflows\/[^/]+\/message$/.test(request.url()) && request.method() === 'POST');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  expect((await sent).postDataJSON()).toMatchObject({ model: 'fixture-fast', effort: 'low' });
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  await expect(model).toHaveValue('fixture-fast');
  await model.fill('my-custom-model');
  await page.getByRole('option', { name: 'my-custom-model Use custom model', exact: true }).click();
  await effort.selectOption('high');
  await page.getByRole('button', { name: 'Load model catalog', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Load model catalog', exact: true })).toBeEnabled();
  await expect(model).toHaveValue('my-custom-model');
  await expect(effort).toHaveValue('high');
  await model.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(model).toHaveValue('fixture-fast');
  await expect(effort.locator('option:checked')).toHaveText('low (current)');
  await page.getByRole('button', { name: 'Choose model', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('model-dropdown.png') });
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('slow model settings do not replace custom input and settings failure keeps custom entry usable', async ({ page }) => {
  const { errors } = await create(page);
  await expect(page.locator('#model')).toHaveValue('fixture-model');
  let deliver;
  let resolveCaptured;
  const captured = new Promise(resolve => { resolveCaptured = resolve; });
  await page.route('**/api/models?*', async route => {
    const response = await route.fetch();
    deliver = () => route.fulfill({ response });
    resolveCaptured();
  });
  await page.getByRole('button', { name: 'Load model catalog', exact: true }).click();
  await captured;
  await page.locator('#model').fill('custom-while-loading');
  await page.keyboard.press('Escape');
  await deliver();
  await expect(page.getByRole('button', { name: 'Load model catalog', exact: true })).toBeEnabled();
  await expect(page.locator('#model')).toHaveValue('custom-while-loading');
  await page.unroute('**/api/models?*');
  await page.route('**/api/models?*', route => route.fulfill({ status: 503, json: { error: 'Model metadata unavailable' } }));
  await page.getByRole('button', { name: 'Load model catalog', exact: true }).click();
  await expect(page.locator('#model')).toHaveAttribute('title', /Model metadata unavailable/);
  await page.locator('#model').fill('still-custom');
  await page.keyboard.press('Escape');
  await expect(page.locator('#model')).toHaveValue('still-custom');
  await expect(page.locator('#notice')).toBeHidden();
  expect(errors).toEqual([]);
});

test('standalone workflow app runs without the editor and shows saved execution', async ({ page }, testInfo) => {
  const { id, errors } = await create(page);
  await page.goto(`${origin}/apps/${id}`);
  await expect(page.locator('.library')).toBeHidden();
  await expect(page.locator('.workspace-tabs')).toBeHidden();
  await expect(page.locator('#app-view')).toBeVisible();
  await page.locator('#app-panels textarea[name=message]').fill('Hello from standalone');
  await page.locator('#app-panels button[type=submit]').click();
  await confirmRunDirectory(page);
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  await expect(page.locator('#app-panels [data-panel=result]')).toContainText('Hello from standalone');
  await page.getByRole('button', { name: 'Execution', exact: true }).click();
  await expect(page.locator('#app-execution')).toContainText('welcome');
  await page.screenshot({ path: testInfo.outputPath('standalone-app.png') });
  const runId = new URL(page.url()).searchParams.get('run');
  await expect(page.locator('#app-fullscreen')).toHaveAttribute('href', `/apps/${id}/full?run=${runId}`);
  await page.goto(`${origin}/apps/${id}/full?run=${runId}`);
  await expect(page.locator('body')).toHaveClass(/app-fullscreen/);
  await expect(page.locator('.app-run-toolbar')).toBeHidden();
  await expect(page.locator('.app-instance-rail')).toBeHidden();
  await expect(page.locator('#app-panels')).toBeVisible();
  await expect(page.locator('#app-panels [data-panel=result]')).toContainText('Hello from standalone');
  await page.goto(`${origin}/apps/${id}/full`);
  await expect(page.locator('body')).toHaveClass(/app-fullscreen/);
  await expect(page.locator('#app-run-status')).toHaveText('Template');
  await expect(page.locator('#app-panels')).toBeVisible();
  await expect(page.locator('.app-run-toolbar')).toBeHidden();
  expect(errors).toEqual([]);
});

test('workflow app separates the current template from pinned instance graphs', async ({ page }) => {
  const { id, directory, errors } = await create(page);
  const initialFlow = {
    nodes: [{ id: 'template-start', kind: 'task', title: 'Current design' }, { id: 'template-result', kind: 'artifact', title: 'Result' }],
    edges: [{ from: 'template-start', to: 'template-result' }],
  };
  await writeFile(join(directory, 'flow.json'), JSON.stringify(initialFlow));
  const run = await post(`/workflows/${id}/runs`, { project: root });
  await expect.poll(async () => (await get(`/runs/${run.id}`)).status).toBe('completed');

  await page.goto(`${origin}/apps/${id}`);
  await expect(page.locator('#app-template')).toHaveClass(/selected/);
  await expect(page.locator('#app-run-status')).toHaveText('Template');
  await expect(page.locator('#app-run-version')).toContainText('Current definition');
  await expect(page.locator('#app-edit-template')).toHaveAttribute('href', `/?workflow=${id}`);
  await expect(page.locator(`#app-run-list [data-run="${run.id}"]`)).toBeVisible();
  expect(new URL(page.url()).searchParams.has('run')).toBe(false);
  await page.locator('#app-view [data-app-section=workflow]').click();
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('2 nodes');
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('design declaration');

  const definition = await get(`/workflows/${id}`);
  const nextFlow = { ...initialFlow, nodes: [...initialFlow.nodes, { id: 'future-step', kind: 'task', title: 'Future step' }], edges: [...initialFlow.edges, { from: 'template-start', to: 'future-step' }] };
  const bootstrap = await (await fetch(`${origin}/api/bootstrap`)).json();
  const saved = await fetch(`${origin}/api/workflows/${id}/file`, { method: 'PUT', headers: { origin, 'content-type': 'application/json', 'x-design-token': bootstrap.token }, body: JSON.stringify({ name: 'flow.json', content: JSON.stringify(nextFlow), revision: definition.revision }) });
  expect(saved.ok).toBe(true);
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('3 nodes');
  const updated = await get(`/workflows/${id}`);
  await expect(page.locator('#app-template-version')).toContainText(updated.revision.slice(0, 7));

  await page.locator(`#app-run-list [data-run="${run.id}"]`).click();
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  await expect(page.locator('#app-edit-template')).toBeHidden();
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('4 nodes');
  await expect(page.locator('#app-flow [data-flow-summary]')).not.toContainText('3 nodes');
  await page.locator('#app-flow .flow-search input').fill('Future step');
  await expect(page.locator('#app-flow .flow-search-results')).toContainText('No matching nodes');
  expect(new URL(page.url()).searchParams.get('run')).toBe(run.id);

  await page.locator('#app-template').click();
  await expect(page.locator('#app-run-status')).toHaveText('Template');
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('3 nodes');
  await expect(page.locator('#app-view')).toHaveAttribute('data-section', 'workflow');
  expect(new URL(page.url()).searchParams.has('run')).toBe(false);
  expect(new URL(page.url()).searchParams.get('view')).toBe('workflow');
  await page.reload();
  await expect(page.locator('#app-template')).toHaveClass(/selected/);
  await expect(page.locator('#app-view')).toHaveAttribute('data-section', 'workflow');
  await expect(page.locator('#app-flow [data-flow-summary]')).toContainText('3 nodes');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#app-template')).toBeVisible();
  await expect(page.locator(`#app-run-list [data-run="${run.id}"]`)).toBeVisible();
  expect(await page.locator('#app-flow .flow-scroll').evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(280);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  expect(errors).toEqual([]);
});

test('run directory browsing preserves prefix semantics, stable geometry and independent run locations', async ({ page }, testInfo) => {
  const { id, directory, errors } = await create(page);
  expect(JSON.parse(await readFile(join(directory, 'binding.json'), 'utf8')).project).toBeUndefined();
  const base = await mkdtemp(join(root, 'execution-'));
  await mkdir(join(base, 't', 'child'), { recursive: true });
  await mkdir(join(base, 'tmp'));
  await writeFile(join(directory, 'workflow.ts'), 'import {defineWorkflow} from "./sdk.mjs";export default defineWorkflow({async run(ctx,input){await ctx.publish("result",{cwd:process.cwd(),project:ctx.project,message:input.message});}});');
  const directoryRequests = [];
  const runRequests = [];
  page.on('request', request => {
    if (request.url().includes('/api/directories?')) directoryRequests.push(new URL(request.url()).searchParams.get('path'));
    if (request.method() === 'POST' && request.url().endsWith(`/workflows/${id}/runs`)) runRequests.push(request.postDataJSON());
  });
  await page.goto(`${origin}/apps/${id}`);
  await page.locator('#app-panels textarea[name=message]').fill('Preserve this input');
  await page.locator('#app-panels button[type=submit]').click();
  await expect(page.locator('#run-dialog')).toBeVisible();
  await expect(page.locator('#run-project')).toHaveValue('');
  expect(runRequests).toHaveLength(0);
  await page.locator('#run-project').fill(`${base}/t`);
  const options = page.locator('#run-directories [role=option]');
  await expect(options).toHaveCount(2);
  await expect(options.locator('strong')).toHaveText(['t', 't']);
  await expect(page.locator('#run-directory-location')).toHaveText(`${base}/`);
  const bounds = await page.locator('#run-directories').boundingBox();
  await page.locator('#run-project').fill(`${base}/tm`);
  await expect(options).toHaveCount(1);
  expect(await page.locator('#run-directories').boundingBox()).toEqual(bounds);
  await page.locator('#run-project').fill(`${base}/t`);
  await expect(options).toHaveCount(2);
  expect(directoryRequests.filter(path => path === `${base}/`)).toHaveLength(1);
  await options.first().click();
  await expect(page.locator('#run-project')).toHaveValue(`${base}/t/`);
  await expect(options).toHaveText(['child']);
  await page.locator('#run-directory-up').click();
  await expect(page.locator('#run-project')).toHaveValue(`${base}/`);
  await expect(options).toHaveCount(2);
  await page.locator('#run-directory-root').click();
  await expect(page.locator('#run-project')).toHaveValue('/');
  await expect(page.locator('#run-directory-location')).toHaveText('/');
  await expect(page.locator('#run-directory-up')).toBeDisabled();
  await page.locator('#run-project').fill(`${base}/t`);
  await expect(options).toHaveCount(2);
  await page.locator('#run-project').press('ArrowDown');
  await page.locator('#run-project').press('Enter');
  await expect(page.locator('#run-project')).toHaveValue(`${base}/t/`);
  expect(runRequests).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath('run-directory-browser.png') });
  await page.locator('#run-form').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('#app-panels textarea[name=message]')).toHaveValue('Preserve this input');
  expect(runRequests).toHaveLength(0);
  await page.locator('#app-panels button[type=submit]').click();
  await page.locator('#run-project').fill(`${base}/absent/`);
  await page.locator('#run-form button[type=submit]').click();
  await expect(page.locator('#run-error')).toBeVisible();
  await expect(page.locator('#run-project')).toHaveValue(`${base}/absent/`);
  await page.locator('#run-project').fill(`${base}/t/`);
  await page.locator('#run-form button[type=submit]').click();
  await expect(page.locator('#run-dialog')).toBeHidden();
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  await expect(page.locator('#app-panels [data-panel=result]')).toContainText(`${base}/t`);
  const firstRun = new URL(page.url()).searchParams.get('run');
  await page.locator('#app-panels button[type=submit]').click();
  await expect(page.locator('#run-project')).toHaveValue(`${base}/t`);
  await confirmRunDirectory(page, `${base}/tmp/`);
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  const secondRun = new URL(page.url()).searchParams.get('run');
  expect(secondRun).not.toBe(firstRun);
  await expect(page.locator('#app-panels [data-panel=result]')).toContainText(`${base}/tmp`);
  await page.locator(`#app-run-list [data-run="${firstRun}"]`).click();
  await expect(page.locator('#project-label')).toHaveText(`${base}/t`);
  await expect(page.locator('#app-panels [data-panel=result]')).toContainText(`${base}/t`);
  await page.goto(`${origin}/apps/${id}`);
  await expect(page.locator('#app-template')).toHaveClass(/selected/);
  await expect(page.locator('#app-run-status')).toHaveText('Template');
  await page.locator(`#app-run-list [data-run="${secondRun}"]`).click();
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  await expect(page.locator('#app-run-select')).toHaveCount(0);
  expect(JSON.parse(await readFile(join(directory, 'binding.json'), 'utf8')).project).toBeUndefined();
  expect(errors).toEqual([]);
});

test('directory browsing ignores late responses and keeps errors and mobile controls usable', async ({ page }) => {
  const { id, errors } = await create(page);
  await page.setViewportSize({ width: 390, height: 844 });
  let slowRoute;
  await page.route('**/api/directories?**', async route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '/slow/') { slowRoute = route; return; }
    if (path === '/fresh/') return route.fulfill({ json: { directories: ['current'] } });
    if (path === '/denied/') return route.fulfill({ status: 403, json: { error: 'Cannot read this directory' } });
    return route.continue();
  });
  await page.goto(`${origin}/apps/${id}`);
  await page.locator('#app-panels button[type=submit]').click();
  await page.locator('#run-project').fill('/slow/');
  await expect.poll(() => Boolean(slowRoute)).toBe(true);
  await page.locator('#run-project').fill('/fresh/');
  await expect(page.locator('#run-directories [role=option]')).toHaveText(['current']);
  await slowRoute.fulfill({ json: { directories: ['obsolete'] } });
  await expect(page.locator('#run-project')).toHaveValue('/fresh/');
  await expect(page.locator('#run-directories [role=option]')).toHaveText(['current']);
  const bounds = await page.locator('#run-directories').boundingBox();
  await page.locator('#run-project').fill('/denied/');
  await expect(page.locator('#run-directories')).toContainText('Cannot read this directory');
  expect(await page.locator('#run-directories').boundingBox()).toEqual(bounds);
  await expect(page.locator('#run-form button[type=submit]')).toBeInViewport();
  expect((await page.locator('#run-dialog').boundingBox()).width).toBeLessThanOrEqual(390);
  await page.keyboard.press('Escape');
  await expect(page.locator('#run-dialog')).toBeHidden();
  await expect(page.locator('#app-run-status')).toHaveText('Template');
  expect(errors).toEqual([]);
});

test('file drafts survive remote changes and stale saves cannot overwrite new source', async ({ page }) => {
  const { directory, errors } = await create(page);
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  const original = await page.locator('#source-editor').inputValue();
  await page.locator('#source-editor').fill(`${original}\nconst userDraft = true;\n`);
  await writeFile(join(directory, 'workflow.ts'), `${original}\nconst agentEdit = true;\n`);
  await expect.poll(async () => page.locator('#source-editor').inputValue()).toContain('userDraft');
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('#notice')).toContainText('workflow changed');
  await expect(page.locator('#source-editor')).toHaveValue(/userDraft/);
  expect(await readFile(join(directory, 'workflow.ts'), 'utf8')).toContain('agentEdit');
  expect(errors).toEqual([]);
});

test('exports import as a new workflow and never carry designer identities', async ({ page }) => {
  const { id, errors } = await create(page);
  const downloadReady = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const download = await downloadReady;
  const bundle = JSON.parse(await readFile(await download.path(), 'utf8'));
  expect(bundle.files['binding.json']).toBeUndefined();
  await page.getByRole('button', { name: 'Import template', exact: true }).click();
  await page.locator('#import-form input[name=file]').setInputFiles({ name: 'portable.design.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bundle)) });
  await page.locator('#import-form input[name=id]').fill(`${id}-copy`);
  await expect(page.locator('#import-form input[name=project]')).toHaveCount(0);
  await page.locator('#import-form button[type=submit]').click();
  await expect(page).toHaveURL(new RegExp(`${id}-copy`));
  await expect(page.locator(`[data-workflow="${id}"]`)).toContainText(`Research ${id}`);
  await expect(page.locator(`[data-workflow="${id}-copy"]`)).toContainText(`Research ${id}`);
  expect(errors).toEqual([]);
});

test('mobile application keeps the run controls accessible', async ({ page }, testInfo) => {
  const { id, errors } = await create(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/apps/${id}`);
  const run = page.locator('#app-panels button[type=submit]');
  await expect(run).toBeVisible();
  await run.click();
  await confirmRunDirectory(page);
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('standalone-mobile.png') });
  expect(errors).toEqual([]);
});

test('workflow names can generate IDs without exposing a technical validation error', async ({ page }) => {
  await page.goto(origin);
  await page.locator('#new-workflow').click();
  const name = `Supply Chain ${++sequence}`;
  await page.locator('#create-form input[name=name]').fill(name);
  await expect(page.locator('#create-form input[name=project]')).toHaveCount(0);
  await page.locator('#create-form button[type=submit]').click();
  await expect(page.locator('#workflow-title')).toHaveText(name);
  await expect(page).toHaveURL(new RegExp(`workflow=supply-chain-${sequence}`));
  await expect(page.locator('#notice')).toBeHidden();
});

test('repaired configuration clears its own validation error without hiding user drafts', async ({ page }) => {
  const { directory, errors } = await create(page);
  const uiFile = join(directory, 'ui.json');
  const original = await readFile(uiFile, 'utf8');
  await page.locator('#agent-input').fill('Keep this design idea');
  await writeFile(uiFile, JSON.stringify({ panels: [{ id: 'bad key', type: 'document', title: 'Report' }] }));
  await expect(page.locator('#notice')).toContainText('Panel ID (Report) "bad key"');
  await writeFile(uiFile, original);
  await expect(page.locator('#notice')).toBeHidden();
  await expect(page.locator('#agent-input')).toHaveValue('Keep this design idea');
  expect(errors).toEqual([]);
});

test('application section switches preserve the shared header in preview and standalone apps', async ({ page }) => {
  const { id, errors } = await create(page);
  for (const standalone of [false, true]) {
    if (standalone) await page.goto(`${origin}/apps/${id}`);
    else {
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await page.locator('#agent-toggle').click();
    }
    const root = page.locator(standalone ? '#app-view' : '#preview-view');
    for (const viewport of [{ width: 1600, height: 1000 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await root.locator('[data-app-section=overview]').click();
      const measure = () => root.evaluate(element => {
        const regions = [document.querySelector('.workspace-header'), element.querySelector('.view-toolbar'), element.querySelector('.application-tabs')];
        return regions.map(region => ({
          bounds: region.getBoundingClientRect().toJSON(),
          visibleText: [...region.querySelectorAll('.heading-breadcrumb, #project-label, #app-run-version')].map(item => ({ text: item.textContent, visible: item.checkVisibility() })),
        }));
      });
      const baseline = await measure();
      for (const section of ['workflow', 'results', 'activity', 'overview']) {
        await root.locator(`[data-app-section=${section}]`).click();
        expect(await measure()).toEqual(baseline);
      }
    }
  }
  expect(errors).toEqual([]);
});

test('application overview renders a readable report and separates workflow, data and activity', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const { id, directory, errors } = await create(page);
  const report = '# Supply plan\n\n## Findings\n\n**Verified** source [S1].\n\n```js\nconst units = 88;\n```\n\n<script>window.reportExecuted = true</script>' + '\n\nDetailed findings with source [S1] and the verified supply plan.'.repeat(40);
  const ui = { panels: [
    { id: 'request', type: 'form', title: 'New run', fields: [{ name: 'budget', type: 'number', label: 'Budget', value: 12000 }] },
    { id: 'reportMain', type: 'document', title: 'Report', source: 'source-S1' },
    { id: 'statistics', type: 'metrics', title: 'Summary', source: 'stats' },
    { id: 'records', type: 'table', title: 'Orders', source: 'orders' },
    { id: 'activity', type: 'logs', title: 'Activity' },
  ] };
  await writeFile(join(directory, 'ui.json'), JSON.stringify(ui));
  await writeFile(join(directory, 'workflow.ts'), `import {defineWorkflow} from './sdk.mjs';export default defineWorkflow({async run(ctx){await ctx.publish('source-S1',${JSON.stringify(report)});await ctx.publish('stats',{Budget:12000});await ctx.publish('orders',[{sku:'water',quantity:88}]);return {complete:true};}});`);
  await page.goto(`${origin}/apps/${id}`);
  await page.locator('#app-panels button[type=submit]').click();
  await confirmRunDirectory(page);
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  await expect(page.locator('#app-panels .document-content h1')).toHaveText('Supply plan');
  await expect(page.locator('#app-panels .document-content h2')).toHaveText('Findings');
  await expect(page.locator('#app-panels .document-content code.language-js')).toContainText('const units = 88;');
  await expect(page.locator('#app-flow')).toBeHidden();
  await expect(page.locator('#app-panels [data-panel=records]')).toBeHidden();
  const reportBounds = await page.locator('#app-panels [data-panel=reportMain]').boundingBox();
  expect(reportBounds.width).toBeGreaterThan(700);
  for (const viewport of [{ width: 1600, height: 1000 }, { width: 1280, height: 800 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(viewport);
    const layout = await page.locator('#app-panels').evaluate(root => {
      const report = root.querySelector('[data-panel=reportMain]');
      const form = root.querySelector('[data-panel=request]');
      const body = report.querySelector('.component-body');
      return { width: root.clientWidth, mainWidth: root.closest('.app-main').clientWidth, height: root.clientHeight, scrollHeight: root.scrollHeight, report: report.getBoundingClientRect().toJSON(), form: form.getBoundingClientRect().toJSON(), bodyHeight: body.clientHeight, bodyScroll: body.scrollHeight };
    });
    expect(layout.width).toBe(layout.mainWidth);
    expect(layout.scrollHeight).toBeLessThanOrEqual(layout.height + 1);
    expect(layout.report.y).toBeCloseTo(layout.form.y, 0);
    expect(layout.report.bottom).toBeCloseTo(layout.form.bottom, 0);
    expect(layout.report.bottom).toBeLessThanOrEqual(viewport.height - 20);
    expect(layout.report.height).toBeGreaterThan(300);
    expect(layout.form.width).toBeGreaterThan(layout.width * 0.28);
    expect(layout.bodyScroll).toBeGreaterThan(layout.bodyHeight);
    await expect(page.locator('#app-panels button[type=submit]')).toBeInViewport();
  }
  await page.setViewportSize({ width: 1600, height: 1000 });
  expect(await page.evaluate(() => Boolean(window.reportExecuted))).toBe(false);
  await page.locator('#app-panels input[name=budget]').fill('13000');
  await page.locator('#app-view [data-app-section=workflow]').click();
  await expect(page.locator('#app-flow')).toBeVisible();
  await expect(page.locator('#app-panels')).toBeHidden();
  const canvas = page.locator('#app-flow .flow-scroll');
  expect((await canvas.boundingBox()).height).toBeGreaterThan(500);
  const flowBounds = await page.locator('#app-flow').boundingBox();
  const navigationBounds = await page.locator('#app-view .application-tabs').boundingBox();
  expect(flowBounds.y).toBeCloseTo(navigationBounds.y + navigationBounds.height, 0);
  expect(flowBounds.y + flowBounds.height).toBeCloseTo(1000, 0);
  const beforeExpand = await canvas.evaluate(element => ({ top: element.scrollTop, left: element.scrollLeft }));
  await page.locator('#app-flow [data-flow-expand]').click();
  await expect(page.locator('#app-flow')).toHaveClass(/flow-expanded/);
  const expanded = await page.locator('#app-flow').boundingBox();
  expect(expanded).toMatchObject({ x: 0, y: 0, width: 1600, height: 1000 });
  expect((await canvas.boundingBox()).height).toBeGreaterThan(850);
  await page.keyboard.press('Escape');
  await expect(page.locator('#app-view #app-flow')).toBeVisible();
  expect(await canvas.evaluate(element => element.scrollTop)).toBe(beforeExpand.top);
  await page.locator('#app-view [data-app-section=results]').click();
  await expect(page.locator('#app-panels [data-panel=records]')).toContainText('water');
  await expect(page.locator('#app-panels [data-panel=request]')).toBeHidden();
  const resultCards = await page.locator('#app-panels [data-panel-group=content] > .app-card').evaluateAll(elements => elements.filter(element => element.checkVisibility()).map(element => element.getBoundingClientRect().toJSON()));
  expect(resultCards).toHaveLength(2);
  expect(resultCards[0].width).toBeCloseTo(resultCards[1].width, 0);
  expect(resultCards[0].height).toBeCloseTo(resultCards[1].height, 0);
  expect(resultCards[0].bottom).toBeLessThanOrEqual(980);
  await page.locator('#app-view [data-app-section=activity]').click();
  await expect(page.locator('#app-execution')).toContainText('Published results');
  await page.locator('#app-view [data-app-section=overview]').click();
  await expect(page.locator('#app-panels input[name=budget]')).toHaveValue('13000');
  await expect(page.locator('#notice')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('application-overview-redesign.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const section of ['overview', 'results']) {
    await page.locator(`#app-view [data-app-section=${section}]`).click();
    const mobile = await page.locator('#app-panels').evaluate(root => ({
      width: root.clientWidth,
      scrollWidth: root.scrollWidth,
      cards: [...root.querySelectorAll('.app-card')].filter(element => element.checkVisibility()).map(element => element.getBoundingClientRect().toJSON()).sort((first, second) => first.top - second.top),
    }));
    expect(mobile.scrollWidth).toBe(mobile.width);
    for (let index = 1; index < mobile.cards.length; index++) expect(mobile.cards[index].top).toBeGreaterThanOrEqual(mobile.cards[index - 1].bottom);
  }
  expect(errors).toEqual([]);
});

test('functional presets retain their visual type without implying execution or moving their ports', async ({ page }) => {
  const { directory, errors } = await create(page);
  await page.locator('#add-block').click();
  const block = page.locator('.requirement-block').first();
  const position = await block.evaluate(element => ({ left: element.style.left, top: element.style.top }));
  await expect(block).toHaveAttribute('data-kind', 'task');
  const taskColor = await block.evaluate(element => getComputedStyle(element).backgroundColor);
  await page.locator('#block-form select[name=kind]').selectOption('agent');
  await page.locator('#block-form button[type=submit]').click();
  await expect(block).toHaveAttribute('data-kind', 'agent');
  expect(await block.evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe(taskColor);
  await expect(block).toContainText('PRESET · NOT IMPLEMENTED');
  await page.locator('#block-form select[name=kind]').selectOption('decision');
  await page.locator('#block-form button[type=submit]').click();
  await expect(block).toHaveAttribute('data-kind', 'decision');
  expect(await block.evaluate(element => ({ left: element.style.left, top: element.style.top }))).toEqual(position);
  await expect(block.locator('[data-port=out]')).toBeVisible();
  const graph = JSON.parse(await readFile(join(directory, 'requirements.json'), 'utf8'));
  expect(graph.nodes[0].kind).toBe('decision');
  expect(graph.nodes[0].verified).toBe(false);
  await page.reload();
  await expect(page.locator('.requirement-block').first()).toHaveAttribute('data-kind', 'decision');
  expect(errors).toEqual([]);
});

test('parallel blocks sketch three agent branches', async ({ page }) => {
  const { directory, errors } = await create(page);
  await page.locator('#canvas-node-kind').selectOption('parallel');
  await page.locator('#add-block').click();
  await expect(page.locator('#block-kind-help')).toContainText('ctx.parallel');
  await page.locator('#add-parallel-agents').click();
  await expect(page.locator('.requirement-block')).toHaveCount(4);
  await expect(page.locator('.requirement-block[data-kind=agent]')).toHaveCount(3);
  const graph = JSON.parse(await readFile(join(directory, 'requirements.json'), 'utf8'));
  const parallel = graph.nodes.find(node => node.kind === 'parallel');
  const agents = graph.nodes.filter(node => node.kind === 'agent');
  expect(agents).toHaveLength(3);
  expect(graph.edges.filter(edge => edge.from === parallel.id && edge.kind === 'branch')).toHaveLength(3);
  expect(errors).toEqual([]);
});

test('parallel and merge blocks record flow-control design intent', async ({ page }) => {
  const { directory, errors } = await create(page);
  await page.locator('#canvas-node-kind').selectOption('parallel');
  await page.locator('#add-block').click();
  await page.locator('#block-form input[name=workers]').fill('8');
  await page.locator('#block-form input[name=queueCapacity]').fill('32');
  await page.locator('#block-form button[type=submit]').click();
  const parallel = page.locator('.requirement-block[data-kind=parallel]');
  await expect(parallel).toContainText('workers 8');
  await expect(parallel).toContainText('queue 32');

  await page.locator('#canvas-node-kind').selectOption('merge');
  await page.locator('#add-block').click();
  await page.locator('#block-form input[name=batchSize]').fill('5');
  await page.locator('#block-form input[name=flushAfterMs]').fill('1500');
  await page.locator('#block-form input[name=workers]').fill('2');
  await page.locator('#block-form button[type=submit]').click();
  const merge = page.locator('.requirement-block[data-kind=merge]');
  await expect(merge).toContainText('batch 5');
  await expect(merge).toContainText('flush 1500ms');
  await expect(merge).toContainText('workers 2');

  await page.reload();
  const graph = JSON.parse(await readFile(join(directory, 'requirements.json'), 'utf8'));
  expect(graph.nodes.find(node => node.kind === 'parallel')).toMatchObject({ workers: 8, queueCapacity: 32 });
  expect(graph.nodes.find(node => node.kind === 'merge')).toMatchObject({ workers: 2, batchSize: 5, flushAfterMs: 1500 });
  await expect(page.locator('.requirement-block[data-kind=merge]')).toContainText('batch 5');
  expect(errors).toEqual([]);
});

test('legacy phase nodes and groups are removed on load', async ({ page }) => {
  const { directory, errors } = await create(page);
  await writeFile(join(directory, 'requirements.json'), JSON.stringify({
    nodes: [
      { id: 'legacy-phase', kind: 'phase', title: 'Planning', description: '', position: { x: 120, y: 180 } },
      { id: 'keep-me', title: 'Keep', description: 'Still a block', position: { x: 20, y: 20 } },
    ],
    edges: [],
    groups: [{ id: 'group-1', title: 'Old phase', members: ['keep-me'] }],
  }));
  await page.reload();
  await expect(page.locator('.requirement-block')).toHaveCount(1);
  await expect(page.locator('.requirement-block')).toContainText('Keep');
  await expect(page.locator('.canvas-group')).toHaveCount(0);
  const graph = JSON.parse(await readFile(join(directory, 'requirements.json'), 'utf8'));
  expect(graph.nodes.map(node => node.id)).toEqual(['keep-me']);
  expect(graph.groups).toBeUndefined();
  await expect(page.locator('#canvas-node-kind option[value=phase]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('blueprint sketches capture contracts, notes and condition branches without manual reconnection', async ({ page }) => {
  const { readGraph, errors } = await canvasFixture(page);
  await page.locator('[data-block=a]').click({ position: { x: 45, y: 45 } });
  await page.locator('.block-contract summary').click();
  await page.locator('#block-form textarea[name=inputs]').fill('URLs and article metadata');
  await page.locator('#block-form textarea[name=outputs]').fill('Notes with source citations');
  await page.locator('#block-form textarea[name=constraints]').fill('Do not process the same article twice');
  await page.locator('#block-form button[type=submit]').click();
  await expect.poll(async () => (await readGraph()).nodes.find(node => node.id === 'a')?.outputs).toBe('Notes with source citations');
  const saved = (await readGraph()).nodes.find(node => node.id === 'a');
  expect(saved.needsUpdate).toBe(true);
  expect(saved.verified).toBe(false);
  await expect(page.locator('[data-block=a] .block-intent')).toContainText('Rules');
  await page.locator('#canvas-node-kind').selectOption('note');
  await page.locator('#graph-scroll').dblclick({ position: { x: 800, y: 400 } });
  await expect(page.locator('.requirement-block[data-kind=note]')).toHaveCount(1);
  await page.locator('#graph-scroll').focus();
  await page.keyboard.press('n');
  await expect(page.locator('.requirement-block[data-kind=note]')).toHaveCount(2);
  await page.locator('#canvas-node-kind').selectOption('decision');
  await page.locator('#add-block').click();
  await page.locator('#add-branches').click();
  await expect.poll(async () => (await readGraph()).edges.filter(edge => edge.kind === 'branch').map(edge => edge.label)).toEqual(['Yes', 'No']);
  const graph = await readGraph();
  const target = graph.edges.find(edge => edge.label === 'No').to;
  await page.locator('#canvas-node-kind').selectOption('task');
  await page.locator('#add-next-block').click();
  await expect.poll(async () => (await readGraph()).edges.some(edge => edge.from === target && edge.kind === 'sequence')).toBe(true);
  expect(errors).toEqual([]);
});

test('team chat uses Enter to send, Ctrl+Enter for a newline and supports attachments', async ({ page }) => {
  const { errors } = await create(page);
  const input = page.locator('#agent-input');
  await input.fill('first line');
  await input.press('Control+Enter');
  await expect(input).toHaveValue('first line\n');
  await input.fill('Review these attachments');
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64');
  await page.locator('#agent-file-input').setInputFiles([
    { name: 'pixel.png', mimeType: 'image/png', buffer: image },
    { name: 'notes.yaml', mimeType: 'text/yaml', buffer: Buffer.from('service:\n  port: 8080\n') },
  ]);
  await expect(page.locator('#agent-attachments .agent-attachment')).toHaveCount(2);
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  await expect(page.locator('#agent-transcript .chat-user .chat-image')).toHaveCount(1);
  await expect(page.locator('#agent-transcript')).toContainText('Attached file: notes.yaml');
  await expect(page.locator('#agent-attachments .agent-attachment')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('team memory reset starts a fresh conversation and preserves the canvas', async ({ page }) => {
  const { directory, errors } = await create(page);
  await page.locator('#agent-input').fill('Remember this conversation.');
  await page.locator('#agent-input').press('Enter');
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  await page.locator('#agent-reset-team').click();
  await expect(page.locator('#team-reset-dialog')).toBeVisible();
  await expect(page.locator('#team-reset-form input[name=role][value=designer]')).toBeChecked();
  await page.locator('#team-reset-form button[type=submit]').click();
  await expect(page.locator('#team-reset-dialog')).toBeHidden();
  await expect(page.locator('#architect-state')).toHaveText('new');
  await expect(page.locator('#agent-transcript')).toContainText('No conversation yet.');
  const binding = JSON.parse(await readFile(join(directory, 'binding.json'), 'utf8'));
  expect(binding.designer).toBeUndefined();
  expect(binding.mode).toBe('solo');
  expect(errors).toEqual([]);
});

test('team chat exposes a persisted sandbox setting', async ({ page }) => {
  const { errors } = await create(page);
  await expect(page.locator('#sandbox')).toHaveValue('workspace-write');
  await page.locator('#sandbox').selectOption('read-only');
  await expect(page.locator('#notice')).toContainText('Sandbox will apply when this conversation starts.');
  await page.reload();
  await expect(page.locator('#sandbox')).toHaveValue('read-only');
  await page.locator('#agent-input').fill('/status');
  await page.locator('#agent-input').press('Enter');
  await expect(page.locator('#command-dialog-body')).toContainText('Sandbox');
  await expect(page.locator('#command-dialog-body')).toContainText('read-only');
  expect(errors).toEqual([]);
});

test('team chat can maximize and restore the conversation panel', async ({ page }) => {
  const { errors } = await create(page);
  await page.locator('#agent-maximize').click();
  await expect(page.locator('.workspace')).toHaveClass(/agent-maximized/);
  await expect(page.locator('#agent-panel')).toBeVisible();
  await expect(page.locator('#main-content')).toBeHidden();
  await page.locator('#agent-maximize').click();
  await expect(page.locator('.workspace')).not.toHaveClass(/agent-maximized/);
  await expect(page.locator('#main-content')).toBeVisible();
  expect(errors).toEqual([]);
});

test('team chat slash commands expose status, help and workspace navigation', async ({ page }) => {
  const { errors } = await create(page);
  await page.locator('#agent-input').fill('/status');
  await page.locator('#agent-input').press('Enter');
  await expect(page.locator('#command-dialog')).toBeVisible();
  await expect(page.locator('#command-dialog-title')).toHaveText('Session status');
  await expect(page.locator('#command-dialog-body')).toContainText('Canvas');
  await page.locator('#command-dialog [data-close-dialog]').click();
  await page.locator('#agent-input').fill('/help');
  await page.locator('#agent-input').press('Enter');
  await expect(page.locator('#command-dialog-title')).toHaveText('Commands');
  await expect(page.locator('#command-dialog-body')).toContainText('/status');
  await expect(page.locator('#command-dialog-body')).toContainText('/rewind');
  await page.locator('#command-dialog [data-close-dialog]').click();
  await page.locator('#agent-input').fill('/files');
  await page.locator('#agent-input').press('Enter');
  await expect(page.locator('[data-tab=source]')).toHaveAttribute('aria-selected', 'true');
  expect(errors).toEqual([]);
});

test('status shows live and saved conversation token usage', async ({ page }) => {
  const { id, errors } = await create(page);
  await page.locator('#agent-input').fill('/status');
  await page.locator('#agent-input').press('Enter');
  await expect(page.locator('#status-usage dt')).toHaveText(['Total tokens (conversation)', 'Input tokens (cumulative)', 'Cached input (cumulative)', 'Output tokens (cumulative)', 'Reasoning output (cumulative)', 'Context used (last request)', 'Context remaining', 'Last request total']);
  await expect(page.locator('#status-usage dd')).toHaveText(['Unavailable', 'Unavailable', 'Unavailable', 'Unavailable', 'Unavailable', 'Unavailable', 'Unavailable', 'Unavailable']);
  await page.locator('#command-dialog [data-close-dialog]').click();

  await page.locator('#agent-input').fill('usage demo');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  await page.locator('#agent-input').fill('/status');
  await page.locator('#agent-input').press('Enter');
  await expect(page.locator('#status-usage dd')).toHaveText(['30', '20', '5', '10', 'Unavailable', '30 / 1,000 (3%)', '970', '30']);
  await expect(page.locator('#status-usage progress')).toHaveAttribute('value', '3');
  await post(`/workflows/${id}/message`, { role: 'designer', text: 'another message' });
  await expect(page.locator('#status-usage dd')).toHaveText(['60', '40', '10', '20', 'Unavailable', '30 / 1,000 (3%)', '970', '30']);
  await page.locator('#command-dialog [data-close-dialog]').click();

  await page.reload();
  await expect(page.locator('#workflow-title')).toHaveText(`Research ${id}`);
  await page.locator('#agent-input').fill('/status');
  await page.locator('#agent-input').press('Enter');
  await expect(page.locator('#status-usage dd')).toHaveText(['60', '40', '10', '20', 'Unavailable', '30 / 1,000 (3%)', '970', '30']);
  expect(errors).toEqual([]);
});

test('team chat renders working groups and readable tool output instead of raw JSON', async ({ page }) => {
  const { errors } = await create(page);
  await page.locator('#agent-input').fill('inspect workflow');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('.chat-user-text')).not.toContainText('Canvas state');
  await expect(page.locator('.chat-user-text')).not.toContainText('Workspace inventory');
  await expect(page.locator('.chat-work-label')).toContainText('Worked');
  await page.locator('#agent-expand-work').click();
  await expect(page.locator('.chat-work')).toHaveAttribute('open', '');
  await expect(page.locator('.chat-tool-title')).toHaveText('inspect workflow');
  await page.locator('.chat-tool-details > summary').click();
  await expect(page.locator('.chat-command')).toContainText('inspect workflow');
  await expect(page.locator('.chat-output')).toContainText('Fake backend');
  await expect(page.locator('#load-older-turns')).toBeHidden();
  expect(errors).toEqual([]);
});

test('team chat queues inserted messages above the composer and moves them into Working', async ({ page }) => {
  const { errors } = await create(page);
  const input = page.locator('#agent-input');
  await input.fill('long-running task');
  await input.press('Enter');
  await expect(page.locator('#agent-state-text')).toContainText('Working');

  await input.fill('adjust the active work (slow steer)');
  await input.press('Enter');
  await expect(page.locator('#agent-pending-steers')).toBeVisible();
  await expect(page.locator('#agent-pending-steers')).toContainText('Queued for this turn (1)');
  await expect(page.locator('#agent-pending-steers')).toContainText('adjust the active work');
  await expect(input).toHaveValue('');

  await expect(page.locator('#agent-pending-steers')).toBeHidden();
  const steer = page.locator('.chat-work-items .chat-steer').filter({ hasText: 'adjust the active work' });
  await expect(steer).toHaveCount(1);
  await page.locator('.chat-work').last().locator('summary').first().click();
  await expect(steer).toBeVisible();
  await expect(steer).toContainText('Added during turn');
  await expect(page.locator('#agent-state-text')).toHaveText('Ready');
  expect(errors).toEqual([]);
});

test('team chat rewinds a completed prompt, restores it and removes later turns', async ({ page }) => {
  const { errors } = await create(page);
  const input = page.locator('#agent-input');
  await input.fill('first prompt');
  await input.press('Enter');
  await expect(page.locator('.chat-user-text')).toContainText('first prompt');
  await expect(page.locator('#agent-state-text')).toHaveText('Ready');
  await input.fill('second prompt');
  await input.press('Enter');
  await expect(page.locator('.chat-user-text').filter({ hasText: 'first prompt' })).toHaveCount(1);
  await expect(page.locator('.chat-user-text').filter({ hasText: 'second prompt' })).toHaveCount(1);
  await expect(page.locator('#agent-state-text')).toHaveText('Ready');

  const second = page.locator('.transcript-entry').filter({ hasText: 'second prompt' }).first();
  await second.hover();
  await second.getByRole('button', { name: 'Rewind before this turn' }).click();
  await expect(page.locator('#rewind-dialog')).toBeVisible();
  await expect(page.locator('#rewind-quote')).toHaveText('second prompt');
  await expect(page.locator('#rewind-dialog')).toContainText('Workflow files, canvas edits, run records and team state are not reverted.');
  await page.locator('#rewind-form button[type=submit]').click();
  await expect(page.locator('#rewind-dialog')).toBeHidden();
  await expect(input).toHaveValue('second prompt');
  await expect(page.locator('.chat-user-text').filter({ hasText: 'first prompt' })).toHaveCount(1);
  await expect(page.locator('.chat-user-text').filter({ hasText: 'second prompt' })).toHaveCount(0);

  await input.fill('');
  const first = page.locator('.transcript-entry').filter({ hasText: 'first prompt' }).first();
  await first.hover();
  await first.getByRole('button', { name: 'Rewind before this turn' }).click();
  await expect(page.locator('#rewind-quote')).toHaveText('first prompt');
  await page.locator('#rewind-form button[type=submit]').click();
  await expect(page.locator('#rewind-dialog')).toBeHidden();
  await expect(input).toHaveValue('first prompt');
  await expect(page.locator('#agent-transcript')).toContainText('No conversation yet.');
  await expect(page.locator('.chat-user-text')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('instances can be selected and deleted in one batch', async ({ page }) => {
  const { id, errors } = await create(page);
  await page.goto(`${origin}/apps/${id}`);
  for (let count = 1; count <= 2; count++) {
    await page.locator('#app-panels button[type=submit]').click();
    await confirmRunDirectory(page);
    await expect(page.locator('#app-run-list .app-run-row')).toHaveCount(count);
    await expect(page.locator('#app-run-status')).toHaveText('completed');
  }
  await page.locator('#app-run-select-toggle').click();
  await expect(page.locator('#app-run-list [data-select-run]')).toHaveCount(2);
  await page.locator('#app-run-list [data-select-run]').nth(0).check();
  await page.locator('#app-run-list [data-select-run]').nth(1).check();
  await expect(page.locator('#app-run-selection-count')).toHaveText('2');
  page.once('dialog', dialog => dialog.accept());
  const deletion = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/runs/delete');
  await page.locator('#app-run-bulk-delete').click();
  expect((await deletion).status()).toBe(200);
  await expect(page.locator('#app-run-list .app-run-row')).toHaveCount(0);
  await expect(page.locator('#app-run-list')).toContainText('No instances yet');
  expect(errors).toEqual([]);
});

test('long agent histories load a bounded tail and keep approvals available while reading earlier pages', async ({ page }) => {
  const { id, directory, errors } = await create(page);
  await page.locator('#agent-input').fill('Start a saved design conversation');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  const binding = JSON.parse(await readFile(join(directory, 'binding.json'), 'utf8'));
  const threadId = binding.architect || binding.designer;
  const turns = Array.from({ length: 300 }, (_, index) => ({
    id: `saved-turn-${index}`,
    status: 'completed',
    itemsView: 'full',
    items: [
      { id: `saved-user-${index}`, type: 'userMessage', content: [{ type: 'text', text: `Saved prompt ${index}` }] },
      { id: `saved-answer-${index}`, type: 'agentMessage', text: `Saved response ${index} ${'detail '.repeat(30)}` },
    ],
  })).reverse();
  await mkdir(join(root, 'state/fake-turns'), { recursive: true });
  await writeFile(join(root, 'state/fake-turns', `${threadId}.json`), JSON.stringify(turns));
  await page.reload();
  await expect(page.locator('#agent-transcript')).toContainText('Saved response 299');
  const initialCount = await page.locator('#agent-transcript .transcript-entry').count();
  expect(initialCount).toBeLessThanOrEqual(80);
  await page.locator('#load-older-turns').click();
  await expect(page.locator('#agent-transcript')).toContainText('Saved response 299');
  await expect.poll(() => page.locator('#agent-transcript .transcript-entry').count()).toBeGreaterThan(initialCount);
  const secondCount = await page.locator('#agent-transcript .transcript-entry').count();
  await page.locator('#load-older-turns').click();
  await expect(page.locator('#agent-transcript')).toContainText('Saved response 299');
  await expect.poll(() => page.locator('#agent-transcript .transcript-entry').count()).toBeGreaterThan(secondCount);
  const bootstrap = await (await fetch(`${origin}/api/bootstrap`)).json();
  const response = await fetch(`${origin}/api/workflows/${id}/message`, { method: 'POST', headers: { origin, 'x-design-token': bootstrap.token }, body: JSON.stringify({ text: 'needs approval' }) });
  expect(response.ok).toBe(true);
  await expect(page.locator('.approval-card')).toContainText('printf fake');
  await page.locator('.approval-card').getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect(page.locator('.approval-card')).toHaveCount(0);
  await expect(page.locator('#agent-transcript')).toContainText('needs approval');
  expect(errors).toEqual([]);
});

async function post(path, data) {
  const bootstrap = await (await fetch(`${origin}/api/bootstrap`)).json();
  const response = await fetch(`${origin}/api${path}`, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-design-token': bootstrap.token }, body: JSON.stringify(data || {}) });
  const result = await response.json();
  expect(response.ok, result.error).toBe(true);
  return result;
}

async function get(path) {
  const bootstrap = await (await fetch(`${origin}/api/bootstrap`)).json();
  const response = await fetch(`${origin}/api${path}`, { headers: { origin, 'x-design-token': bootstrap.token } });
  const result = await response.json();
  expect(response.ok, result.error).toBe(true);
  return result;
}

test('design team builds, runs, supervises and exposes a debuggable workflow end to end', async ({ page }) => {
  const { id, errors } = await create(page);
  await page.locator('#agent-mode').click();
  await expect(page.locator('#agent-mode')).toHaveText('Team');
  await expect(page.locator('#team-strip')).toBeVisible();
  await expect(page.locator('#architect-state')).toHaveText('new');
  await expect(page.locator('#benchmark-state')).toHaveText('not started');
  await expect(page.locator('#regression-state')).toHaveText('not started');
  await page.locator('#agent-input').fill('build a minimal workflow');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#agent-transcript')).toContainText('Workflow built by the builder.', { timeout: 15000 });
  await expect(page.locator('#agent-transcript')).not.toContainText('Team state (host-owned task data');
  await expect(page.locator('#architect-state')).toHaveText('ready');

  await page.locator('#agent-input').fill('run the workflow');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#agent-transcript')).toContainText('Workflow run reached the human review gate.', { timeout: 15000 });

  const runs = await get(`/workflows/${id}/runs`);
  expect(runs).toHaveLength(1);
  const runId = runs[0].id;
  const waiting = await get(`/runs/${runId}`);
  expect(waiting.status).toBe('waiting_review');
  expect(waiting.checkpoints.prepare.status).toBe('done');
  expect(waiting.outputs.result).toEqual({ ok: true, echo: 'generated' });
  expect(waiting.reviews.accept.decision).toBeUndefined();

  const events = await get(`/runs/${runId}/events`);
  const types = events.events.map(event => event.type);
  expect(types).toContain('run.started');
  expect(types).toContain('step.completed');
  expect(types).toContain('review.requested');

  await post(`/runs/${runId}/supervision`, { enabled: true, maxActivations: 3 });
  const supervisor = await post(`/runs/${runId}/supervisor`, { text: 'inspect current run' });
  expect(supervisor.threadId).toBeTruthy();
  await expect.poll(async () => (await get(`/runs/${runId}`)).supervision?.latestAnswer, { timeout: 10000 }).toBe('Managed action applied.');
  const supervised = await get(`/runs/${runId}`);
  expect(supervised.supervision.threadId).toBeTruthy();
  expect(supervised.supervision.latestAnswer).toBe('Managed action applied.');

  await page.goto(`${origin}/apps/${id}?run=${runId}`);
  await expect(page.locator('#app-run-status')).toHaveText('Needs your review');
  await expect(page.locator('#app-run-error')).toBeHidden();
  await page.locator('#app-view [data-app-section=activity]').click();
  await expect(page.locator('#run-detail [data-run-state]')).toHaveText('Needs your review');
  await expect(page.locator('#run-detail [data-review-key=accept]')).toContainText('Approve the generated workflow output');
  await page.locator('#run-detail [data-review=approve][data-key=accept]').click();
  await expect(page.locator('#run-detail [data-run-state]')).toHaveText('completed');
  await expect(page.locator('#app-run-status')).toHaveText('completed');

  const completed = await get(`/runs/${runId}`);
  expect(completed.status).toBe('completed');
  expect(completed.outputs.result).toEqual({ ok: true, echo: 'generated' });
  const finalEvents = await get(`/runs/${runId}/events`);
  expect(finalEvents.events.map(event => event.type)).toContain('run.completed');
  expect(errors).toEqual([]);
});

test('failed instances show the execution error and offer retry', async ({ page }) => {
  const { id, directory, errors } = await create(page);
  await writeFile(join(directory, 'workflow.ts'), 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(){throw new Error("missing fixture tasks.json");}});');
  const run = await post(`/workflows/${id}/runs`, { project: root });
  await page.goto(`${origin}/apps/${id}?run=${run.id}`);
  await expect(page.locator('#app-run-status')).toHaveText('failed');
  await expect(page.locator('#app-run-error')).toContainText('missing fixture tasks.json');
  await expect(page.locator('#app-rerun-run')).toHaveText('Retry');
  await page.locator('#app-run-error [data-open-run-error]').click();
  await expect(page.locator('#app-view')).toHaveAttribute('data-section', 'activity');
  await expect(page.locator('#run-detail [data-run-error]')).toContainText('missing fixture tasks.json');
  expect(errors).toEqual([]);
});

test('app instances expose lifecycle controls and keep review drafts across section switches', async ({ page }, testInfo) => {
  const { id, directory, errors } = await create(page);
  await writeFile(join(directory, 'workflow.ts'), 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){await ctx.step("prepare",()=>ctx.review("accept","Check the prepared work"));return ctx.step("finish",()=>42);}});');
  const run = await post(`/workflows/${id}/runs`, { project: root });
  await page.goto(`${origin}/apps/${id}?run=${run.id}`);
  await expect(page.locator('#app-new-run')).toBeVisible();
  await expect(page.locator(`#app-run-list [data-run="${run.id}"]`)).toHaveClass(/selected/);
  await expect(page.locator('#app-pause-run')).toBeVisible();
  await expect(page.locator('#app-delete-run')).toBeHidden();
  await page.locator('#app-view [data-app-section=activity]').click();
  await expect(page.locator('#run-detail [data-run-state]')).toHaveText('Needs your review');
  const note = page.locator('#run-detail [data-review-note=accept]');
  await note.fill('Keep this human review draft');
  await note.evaluate(element => { window.reviewDraftNode = element; });
  await page.locator('#app-view [data-app-section=overview]').click();
  await page.locator('#app-view [data-app-section=activity]').click();
  await expect(note).toHaveValue('Keep this human review draft');
  expect(await note.evaluate(element => element === window.reviewDraftNode)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('run-management-desktop.png') });
  await page.locator('#run-detail [data-review=approve]').click();
  await expect(page.locator('#run-detail [data-run-state]')).toHaveText('completed');
  await expect(page.locator('#run-detail [data-run-steps]')).toContainText('finish');
  await expect(page.locator('#app-rerun-run')).toBeVisible();
  await expect(page.locator('#app-delete-run')).toBeVisible();
  expect(errors).toEqual([]);
});

test('design test run opens the real app and leaves the design workspace focused on templates', async ({ page }, testInfo) => {
  const { errors } = await create(page);
  await expect(page.locator('.library')).toContainText('TEMPLATES');
  await expect(page.locator('.library')).not.toContainText('INSTANCES');
  const popupPromise = page.context().waitForEvent('page');
  await page.locator('#test-run').click();
  await confirmRunDirectory(page);
  const popup = await popupPromise;
  await popup.waitForURL(/\/apps\//);
  await popup.waitForLoadState('domcontentloaded');
  await expect(popup.locator('#app-view')).toBeVisible();
  await expect(popup.locator('#app-run-status')).toHaveText('completed');
  await expect(popup.locator('#app-run-list [data-run]')).toHaveCount(1);
  await page.locator('[data-tab=preview]').click();
  await expect(page.locator('#preview-runs .preview-run')).toHaveCount(1);
  await expect(page.locator('#test-run')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('design-test-run.png') });
  expect(errors).toEqual([]);
});

test('templates can be deleted individually and in bulk from the library', async ({ page }) => {
  const first = await create(page);
  const second = await create(page);
  await page.goto(origin);
  const createdRows = page.locator(`[data-workflow-row="${first.id}"], [data-workflow-row="${second.id}"]`);
  await expect(createdRows).toHaveCount(2);
  page.on('dialog', dialog => dialog.accept());
  await page.locator(`[data-delete-workflow="${first.id}"]`).click();
  await expect(page.locator(`[data-workflow-row="${first.id}"]`)).toHaveCount(0);
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.locator(`[data-workflow-row="${second.id}"]`).click();
  await expect(page.locator('#template-selection-count')).toHaveText('1');
  await page.locator('#template-bulk-delete').click();
  await expect(page.locator(`[data-workflow-row="${second.id}"]`)).toHaveCount(0);
});

test('templates can be renamed from the header and persist after reload', async ({ page }) => {
  const { id } = await create(page);
  await page.locator('#rename-workflow').click();
  await page.locator('#rename-form input[name=name]').fill('Renamed research');
  await page.locator('#rename-form button[type=submit]').click();
  await expect(page.locator('#workflow-title')).toHaveText('Renamed research');
  await expect(page.locator(`[data-workflow-row="${id}"] strong`)).toHaveText('Renamed research');
  await page.reload();
  await expect(page.locator('#workflow-title')).toHaveText('Renamed research');
  await expect(page.locator(`[data-workflow-row="${id}"] strong`)).toHaveText('Renamed research');
});

test('persistent app event forms deliver typed input to the active instance', async ({ page }) => {
  const bootstrap = await (await fetch(`${origin}/api/bootstrap`)).json();
  const headers = { origin, 'x-design-token': bootstrap.token, 'content-type': 'application/json' };
  const id = `persistent-${++sequence}`;
  const created = await fetch(`${origin}/api/workflows`, { method: 'POST', headers, body: JSON.stringify({ id, name: 'Persistent input demo' }) });
  expect(created.status).toBe(201);
  let definition = await created.json();
  const write = async (name, content) => {
    const response = await fetch(`${origin}/api/workflows/${id}/file`, { method: 'PUT', headers, body: JSON.stringify({ name, content, revision: definition.revision }) });
    expect(response.status).toBe(200);
    definition = await response.json();
  };
  await write('workflow.ts', `import { defineWorkflow } from "./sdk.mjs";
export default defineWorkflow({
  persistent: true,
  async run(ctx) { await ctx.publish("ready", { active: true }); },
  async handle(ctx, event) { await ctx.publish("latest", { event: event.name, node: event.node, headline: event.data.headline, parallelism: ctx.control("parallelism", 0) }); },
});`);
  await write('ui.json', JSON.stringify({
    panels: [
      { id: 'start', type: 'form', title: 'Start instance', fields: [{ name: 'seed', type: 'text', label: 'Seed' }] },
      { id: 'news-intake', type: 'form', title: 'News input', mode: 'event', event: 'news', node: 'input/news', fields: [{ name: 'headline', type: 'text', label: 'Headline' }] },
      { id: 'controls', type: 'form', title: 'Runtime controls', mode: 'control', fields: [{ name: 'parallelism', type: 'number', label: 'Parallelism' }] },
      { id: 'latest', type: 'document', title: 'Latest input', source: 'latest' },
    ],
  }));
  const started = await fetch(`${origin}/api/workflows/${id}/runs`, { method: 'POST', headers, body: JSON.stringify({ project: root, input: {} }) });
  expect(started.status).toBe(201);
  const run = await started.json();
  await page.goto(`${origin}/apps/${id}?run=${run.id}`);
  await expect(page.locator('#app-run-status')).toHaveText('Waiting for event');
  await page.locator('#app-panels [data-panel="controls"] input[name=parallelism]').fill('7');
  const controlsSaved = page.waitForResponse(response => response.request().method() === 'POST' && /\/runs\/[^/]+\/controls$/.test(new URL(response.url()).pathname));
  await page.locator('#app-panels [data-panel="controls"] button[type=submit]').click();
  expect((await controlsSaved).status()).toBe(200);
  await page.locator('#app-panels [data-panel="news-intake"] input[name=headline]').fill('Headline A');
  await page.locator('#app-panels [data-panel="news-intake"] button[type=submit]').click();
  await expect(page.locator('#app-panels [data-panel="latest"]')).toContainText('Headline A');
  await expect(page.locator('#app-panels [data-panel="latest"]')).toContainText('"parallelism": 7');
});

test('custom workflow UI runs in a sandboxed frame and can send events through the bridge', async ({ page }) => {
  const bootstrap = await (await fetch(`${origin}/api/bootstrap`)).json();
  const headers = { origin, 'x-design-token': bootstrap.token, 'content-type': 'application/json' };
  const id = `custom-ui-${++sequence}`;
  const created = await fetch(`${origin}/api/workflows`, { method: 'POST', headers, body: JSON.stringify({ id, name: 'Custom UI demo' }) });
  expect(created.status).toBe(201);
  let definition = await created.json();
  const write = async (name, content) => {
    const response = await fetch(`${origin}/api/workflows/${id}/file`, { method: 'PUT', headers, body: JSON.stringify({ name, content, revision: definition.revision }) });
    expect(response.status).toBe(200);
    definition = await response.json();
  };
  await write('workflow.ts', `import { defineWorkflow } from "./sdk.mjs";
export default defineWorkflow({
  persistent: true,
  async run(ctx) { await ctx.publish("latest", { headline: "waiting" }); },
  async handle(ctx, event) { await ctx.publish("latest", { headline: event.data.headline }); },
});`);
  await write('ui/index.html', `<!doctype html>
<html><head><style>body { font: 16px sans-serif; padding: 24px; }</style></head>
<body><h1>Custom workflow UI</h1><p id="section"></p><p id="fullscreen"></p><p id="status"></p><p id="controls"></p><p id="storage"></p><button id="send">Send news</button><button id="parallel">Set parallelism</button>
<script>
try { localStorage.setItem('custom-ui-probe', 'available'); document.querySelector('#storage').textContent = localStorage.getItem('custom-ui-probe'); } catch (error) { document.querySelector('#storage').textContent = error.name; }
addEventListener('message', event => {
  if (event.data?.type !== 'codex-design:state') return;
  document.querySelector('#section').textContent = event.data.section || '';
  document.querySelector('#fullscreen').textContent = String(Boolean(event.data.fullscreen));
  document.querySelector('#status').textContent = JSON.stringify(event.data.outputs.latest || {});
  document.querySelector('#controls').textContent = JSON.stringify(event.data.controls || {});
});
document.querySelector('#send').onclick = () => parent.postMessage({ type: 'codex-design:event', event: 'news', node: 'input/news', data: { headline: 'Bridge A' } }, '*');
document.querySelector('#parallel').onclick = () => parent.postMessage({ type: 'codex-design:control', values: { parallelism: 5 } }, '*');
parent.postMessage({ type: 'codex-design:ready' }, '*');
</script></body></html>`);
  await write('ui.json', JSON.stringify({ mode: 'custom', custom: { entry: 'ui/index.html' }, panels: [] }));
  const started = await fetch(`${origin}/api/workflows/${id}/runs`, { method: 'POST', headers, body: JSON.stringify({ project: root, input: {} }) });
  expect(started.status).toBe(201);
  const run = await started.json();
  await page.goto(`${origin}/apps/${id}?run=${run.id}`);
  const frame = page.frameLocator('#app-custom iframe');
  await expect(page.locator('#app-custom iframe')).toHaveAttribute('sandbox', /allow-same-origin/);
  await expect(page.locator('#app-custom iframe')).toHaveAttribute('sandbox', /allow-forms/);
  await expect(page.locator('#app-custom iframe')).not.toHaveAttribute('sandbox', /allow-top-navigation/);
  await expect(frame.locator('h1')).toHaveText('Custom workflow UI');
  await expect(frame.locator('#storage')).toHaveText('available');
  await expect(frame.locator('#section')).toHaveText('overview');
  await expect(frame.locator('#fullscreen')).toHaveText('false');
  await expect(page.locator('#app-fullscreen')).toHaveAttribute('href', `/apps/${id}/full?run=${run.id}`);
  await expect(page.locator('#app-view [data-app-section=results]')).toBeHidden();
  await expect(page.locator('#app-view [data-app-section=overview]')).toHaveText('App');
  await expect(frame.locator('#status')).toContainText('waiting');
  await frame.locator('#send').click();
  await expect(frame.locator('#status')).toContainText('Bridge A');
  await frame.locator('#parallel').click();
  await expect(frame.locator('#controls')).toContainText('"parallelism":5');

  await page.goto(`${origin}/apps/${id}/full?run=${run.id}`);
  const fullFrame = page.frameLocator('#app-custom iframe');
  await expect(page.locator('body')).toHaveClass(/app-fullscreen/);
  await expect(page.locator('.workspace-header')).toBeHidden();
  await expect(page.locator('.app-instance-rail')).toBeHidden();
  await expect(page.locator('#app-view .application-tabs')).toBeHidden();
  expect(await page.locator('#app-custom iframe').getAttribute('sandbox')).toBeNull();
  await expect(fullFrame.locator('h1')).toHaveText('Custom workflow UI');
  await expect(fullFrame.locator('#section')).toHaveText('overview');
  await expect(fullFrame.locator('#fullscreen')).toHaveText('true');
  const bounds = await page.locator('#app-custom').boundingBox();
  expect(bounds.height).toBeGreaterThan(page.viewportSize().height * 0.8);
});

test('optional event supervision appears in the independent app and remains separate from human decisions', async ({ page }) => {
  const { id, directory, errors } = await create(page);
  await writeFile(join(directory, 'workflow.ts'), 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){await ctx.review("first","First review");return ctx.review("second","Second review");}});');
  await page.goto(`${origin}/apps/${id}`);
  await page.locator('#app-panels button[type=submit]').click();
  await confirmRunDirectory(page);
  await expect(page.locator('#app-run-status')).toHaveText('Needs your review');
  await page.getByRole('button', { name: 'Execution', exact: true }).click();
  await page.locator('#run-detail [data-supervision-watch]').check();
  await expect(page.locator('#run-detail [data-supervisor-count]')).toContainText('0 automatic updates');
  await page.locator('#run-detail [data-review=approve][data-key=first]').click();
  await expect(page.locator('#run-detail [data-review-key=second]')).toContainText('Second review');
  await expect(page.locator('#run-detail [data-supervisor-count]')).toContainText('1 automatic updates');
  await expect(page.locator('#run-detail [data-supervisor-answer]')).toHaveText('Ready as designed.');
  await expect(page.locator('#run-detail [data-review-key=second]')).toBeVisible();
  await page.getByRole('button', { name: 'Ask supervisor', exact: true }).click();
  await expect(page.locator('#agent-panel')).toBeVisible();
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  await page.locator('#run-detail [data-review=approve][data-key=second]').click();
  await expect(page.locator('#app-run-status')).toHaveText('completed');
  expect(errors).toEqual([]);
});

test('workspace panels can be resized or hidden without losing the assistant draft', async ({ page }, testInfo) => {
  const { errors } = await create(page);
  await page.locator('#agent-input').fill('A draft that should survive layout changes');
  const before = await page.locator('#agent-panel').boundingBox();
  await page.getByRole('separator', { name: 'Resize team panel' }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await page.locator('#agent-panel').boundingBox()).width).toBeGreaterThan(before.width);
  await page.locator('#library-toggle').click();
  await expect(page.locator('.library')).toBeHidden();
  await page.locator('#agent-toggle').click();
  await expect(page.locator('#agent-panel')).toBeHidden();
  await page.locator('#agent-toggle').click();
  await expect(page.locator('#agent-input')).toHaveValue('A draft that should survive layout changes');
  await page.locator('#library-toggle').click();
  await expect(page.locator('.library')).toBeVisible();
  await page.locator('#theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: testInfo.outputPath('workspace-dark.png') });
  expect(errors).toEqual([]);
});

test('assistant Markdown is readable, sanitized and its code can be copied', async ({ page }) => {
  const { errors } = await create(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('#agent-input').fill('markdown demo');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#agent-transcript .markdown-body h1')).toHaveText('Workflow implementation');
  await expect(page.locator('#agent-transcript .markdown-body code.language-ts')).toContainText('const result');
  expect(await page.evaluate(() => Boolean(window.markdownExecuted))).toBe(false);
  await page.getByRole('button', { name: 'Copy code', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('const result = await ctx.step("read", async () => 42);\n');
  expect(errors).toEqual([]);
});

test('saved conversations stay readable while live subscription is pending or unavailable', async ({ page }) => {
  const { errors } = await create(page);
  await page.locator('#agent-input').fill('Save a conversation for offline inspection');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  let pending;
  const opened = new Promise(resolveOpen => { pending = resolveOpen; });
  await page.route('**/api/agents/*/open', route => { pending(route); });
  await page.reload();
  const route = await opened;
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  await route.fulfill({ status: 503, json: { error: 'Live backend temporarily unavailable' } });
  await expect(page.locator('#agent-state')).toContainText('Saved history');
  await expect(page.locator('#notice')).toContainText('Live backend temporarily unavailable');
  await expect(page.locator('#agent-transcript')).toContainText('Ready as designed.');
  expect(errors).toEqual([]);
});
