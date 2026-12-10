import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const origin = 'http://127.0.0.1:4186';
const nodeField = name => `[data-scope="node"][data-field="${name}"]`;
const workspaceField = name => `[data-scope="workspace"][data-field="${name}"]`;
const action = name => `[data-action="${name}"]`;

async function seedRun(page, gate = false) {
  await page.evaluate(({ gate }) => {
    const selected = gate ? 'second' : 'first';
    backend.run = { id: 'r1', blueprint_id: 'alpha', status: 'running', reason: '', source_revision: 1, cycle: 1, cursor: 1, total_tokens: 100, policy: { token_budget: 200000 }, nodes: [{ id: selected, status: gate ? 'waiting_approval' : 'running' }] };
    backend.runDetail = { node: structuredClone(backend.blueprints[0].nodes.find(node => node.id === selected)), runtime: { status: gate ? 'waiting_approval' : 'running', attempt_id: gate ? null : 'attempt1', review_key: gate ? 'review1' : null }, inputs: [{ node_id: 'source', report: { status: 'done', summary: 'Verified evidence', artifacts: ['/project/result'] } }], attempts: gate ? [] : [{ id: 'attempt1', thread_id: 'worker1', status: 'running', interventions: [], report: null }] };
    controller.selectNode(selected);
    controller.showTab('execution');
  }, { gate });
  await expect(page.locator('[data-role="managed-execution"]')).toContainText(gate ? 'Human review required' : 'TASK EXECUTION');
}

test('runtime gate decisions require explicit human action and preserve review drafts on refresh', async ({ page }) => {
  const errors = await setup(page, true, { runtime: true, pageMode: true, initialId: 'alpha' });
  await seedRun(page, true);
  await expect(page.locator('[data-role="managed-execution"]')).toContainText('Verified evidence');
  expect(await page.evaluate(() => backend.gateDecision)).toBeUndefined();
  await page.locator('[data-role="gate-note"]').fill('Please check the missing test');
  await page.evaluate(async () => { backend.run.cursor += 1; backend.runDetail.inputs[0].report.summary = 'Updated evidence'; await controller.readRun(); });
  await expect(page.locator('[data-role="gate-note"]')).toHaveValue('Please check the missing test');
  await page.locator(action('run-reject')).click();
  await expect.poll(() => page.evaluate(() => backend.gateDecision?.decision)).toBe('rejected');
  expect(await page.evaluate(() => backend.gateDecision)).toMatchObject({ review_key: 'review1', note: 'Please check the missing test', node_id: 'second' });
  expect(errors).toEqual([]);
});

test('runtime worker receipts, conversation viewing and Supervisor questions remain separate from node definition', async ({ page }) => {
  const errors = await setup(page, true, { runtime: true, pageMode: true, initialId: 'alpha' });
  await seedRun(page);
  await page.locator('[data-attempt="attempt1"]').click();
  await page.locator('[data-execution-section="intervene"] > summary').click();
  await page.locator('[data-role="worker-intervention"]').fill('Use the updated source');
  await page.locator(action('run-steer')).click();
  await expect(page.locator('[data-attempt="attempt1"]')).toContainText('Queued');
  await expect(page.locator('[data-attempt="attempt1"]')).toHaveAttribute('open', '');
  await page.evaluate(async () => { backend.runDetail.attempts[0].interventions[0].delivery = 'accepted'; backend.run.cursor += 1; await controller.readRun(); });
  await expect(page.locator('[data-attempt="attempt1"]')).toContainText('Accepted');
  await page.getByRole('button', { name: 'Open node conversation', exact: true }).click();
  expect(await page.evaluate(() => backend.inspected)).toMatchObject({ threadId: 'worker1', options: { managed: true, running: true } });
  await page.locator('[data-role="supervisor-question"]').fill('Check the worker progress');
  await page.locator(action('ask-supervisor')).click();
  await expect.poll(() => page.evaluate(() => backend.supervisorQuestion?.question)).toContain('node first');
  expect(await page.evaluate(() => backend.blueprints[0].nodes[0].agent)).toEqual({});
  expect(errors).toEqual([]);
});

test('execution workspace separates the plan from progress, attention and task results', async ({ page }, testInfo) => {
  const errors = await setup(page, true, { runtime: true, pageMode: true, initialId: 'alpha' });
  await seedRun(page);
  await expect(page.locator('[data-role="execution-overview"]')).toBeHidden();
  await page.locator(action('workspace-execution')).click();
  const overview = page.getByRole('region', { name: 'Execution overview', exact: true });
  await expect(overview).toBeVisible();
  await expect(overview.locator('.bp-run-task')).toHaveCount(2);
  await expect(overview.locator('.bp-run-task').first()).toContainText('Investigate');
  await expect(overview.locator('.bp-run-task').first()).toContainText('Running');
  await page.locator('[data-execution-filter="active"]').click();
  await expect(overview.locator('.bp-run-task')).toHaveCount(1);
  const execution = page.getByRole('region', { name: 'Managed node execution', exact: true });
  await expect(execution.getByRole('heading', { name: 'Investigate', exact: true })).toBeVisible();
  await expect(execution.locator('.bp-prerequisite-results')).toContainText('Verified evidence');
  await expect(execution.locator('pre')).toHaveCount(0);
  await expect(execution.getByRole('button', { name: 'Open node conversation', exact: true })).toBeVisible();
  await expect(execution.locator('.bp-supervisor-control')).toContainText('Coordinate with Supervisor');
  await expect(execution.locator('.bp-technical-record')).not.toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('execution-overview-desktop.png') });
  await page.locator(action('workspace-design')).click();
  await expect(overview).toBeHidden();
  await page.evaluate(() => {
    controller.snapshot.nodes = Array.from({ length: 500 }, (_, index) => ({ id: `task-${index}`, kind: 'task', title: `Task ${index}`, agent: {} }));
    controller.run.nodes = controller.snapshot.nodes.map((node, index) => ({ id: node.id, status: index === 499 ? 'waiting_approval' : 'done' }));
    controller.setWorkbenchMode('execution');
  });
  await page.locator('[data-execution-filter="all"]').click();
  await expect(overview.locator('.bp-run-task')).toHaveCount(60);
  await page.getByRole('button', { name: 'Show more tasks · 440 remaining', exact: true }).click();
  await expect(overview.locator('.bp-run-task')).toHaveCount(120);
  await page.locator('[data-execution-filter="attention"]').click();
  await expect(overview.locator('.bp-run-task')).toHaveCount(1);
  await expect(overview.locator('.bp-run-task')).toContainText('Task 499');
  expect(await page.evaluate(() => backend.requests.filter(request => request.action === 'run_start'))).toEqual([]);
  expect(errors).toEqual([]);
});

async function setup(page, seeded = true, { subscriptionError = false, holdSubscribe = false, pageMode = false, initialId = null, normalHref = '/', customMount = false, project = '/workspace/demo', runtime = false } = {}) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/**`, async route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name || name === 'blueprints') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html data-theme="light" data-mode="${pageMode ? 'blueprint' : 'chat'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${pageMode ? '<link rel="stylesheet" href="/style.css">' : ''}<link rel="stylesheet" href="/blueprint.css"></head><body><button id="blueprint-toggle">Blueprints</button><div id="blueprint-page-root"></div><div id="custom-blueprint-root"></div><script src="/vendor.js"></script><script src="/blueprint.js"></script></body></html>` });
    if (!['vendor.js', 'blueprint.js', 'blueprint.css', 'style.css'].includes(name)) return route.fulfill({ status: 404 });
    await route.fulfill({ body: await readFile(new URL(`../../static/${name}`, import.meta.url)), contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript' });
  });
  await page.addInitScript(({ seeded, subscriptionError, holdSubscribe, pageMode, normalHref, customMount, project, runtime }) => {
    const clone = value => structuredClone(value);
    const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
    const makeNode = (id, title, kind = 'task') => ({ id, title, kind, goal: `${title} goal`, acceptance: '', workspace: null, parent: null, position: { x: id === 'first' ? 180 : 420, y: 170 }, agent: {} });
    const blueprint = (id, title) => ({ id, title, goal: 'Project goal', project: '/workspace/demo', revision: 1, published_revision: null, updated_at: 1, event_cursor: 1, nodes: [makeNode('first', 'Investigate'), makeNode('second', 'Review', 'gate')], edges: [], workspaces: [] });
    window.backend = {
      blueprints: seeded ? [blueprint('alpha', 'Research'), blueprint('beta', 'Delivery')] : [],
      history: {}, requests: [], held: [], holdRead: null, holdApply: false, designerFails: false,
      subscriptionError, holdSubscribe, subscribedProject: null,
    };
    for (const current of backend.blueprints) backend.history[current.id] = { 1: clone(current) };
    window.externalUpdate = (id, change) => {
      const current = backend.blueprints.find(item => item.id === id);
      if (change.node) Object.assign(current.nodes.find(item => item.id === change.node.id), change.node);
      if (change.add) current.nodes.push({ ...makeNode(change.add.id, change.add.title), ...change.add });
      if (change.title) current.title = change.title;
      if (change.remove) current.nodes = current.nodes.filter(item => item.id !== change.remove);
      current.revision += 1;
      current.event_cursor = current.revision;
      current.updated_at += 1;
      backend.history[id][current.revision] = clone(current);
    };
    const handle = request => {
      if (request.method !== 'workflow') throw new Error(`Unexpected RPC ${request.method}`);
      const args = request.params.request;
      if (args.action === 'subscribe') {
        if (backend.subscriptionError) throw new Error('Subscriptions unavailable');
        backend.subscribedProject = args.project;
        mockSocket.emit('workflow/updated', { project: args.project, id: null, revision: null, resyncRequired: true });
        return { subscribed: true };
      }
      if (args.action === 'unsubscribe') { backend.subscribedProject = null; return { subscribed: false }; }
      if (args.action === 'run_read') return { run: args.node_id ? backend.runDetail || null : backend.run || null };
      if (args.action === 'run_gate_decide') {
        if (args.review_key !== backend.runDetail.runtime.review_key) throw new Error('The gate inputs changed');
        if (args.decision === 'rejected' && !args.note.trim()) throw new Error('Rejection requires a reason');
        backend.gateDecision = clone(args);
        backend.runDetail.runtime.status = args.decision === 'approved' ? 'done' : 'rejected';
        backend.run.cursor += 1;
        return { recorded: true };
      }
      if (args.action === 'run_steer') {
        backend.intervention = clone(args);
        const attempt = backend.runDetail.attempts.find(attempt => attempt.id === args.attempt_id);
        attempt.interventions.push({ id: 'i1', text: args.text, actor: 'user', delivery: 'queued' });
        backend.run.cursor += 1;
        return { delivery: 'queued' };
      }
      if (args.action === 'run_control') { backend.run.status = args.control === 'pause' ? 'paused' : 'running'; backend.run.cursor += 1; return backend.run; }
      const current = backend.blueprints.find(item => item.id === args.id);
      if (args.action === 'list') return { blueprints: backend.blueprints.filter(item => item.project === args.project).map(({ id, title, project, revision, published_revision, updated_at }) => ({ id, title, project, revision, published_revision, updated_at })) };
      if (args.action === 'create') {
        const created = { ...blueprint(`created-${backend.blueprints.length}`, args.title), project: args.project, goal: args.goal || '', nodes: [] };
        backend.blueprints.push(created);
        backend.history[created.id] = { 1: clone(created) };
        return { blueprint: clone(created) };
      }
      if (!current) throw new Error('Blueprint not found');
      if (args.action === 'read') {
        if (backend.failRead === args.id) throw new Error('Session read failed');
        return { blueprint: clone(current) };
      }
      if (args.action === 'publish') {
        if (args.base_revision !== current.revision) throw { code: -32600, message: 'Publish revision changed', data: { kind: 'conflict', details: { current_revision: current.revision, conflicts: [] } } };
        current.revision += 1;
        current.published_revision = current.revision;
      } else if (args.action === 'undo') {
        const before = backend.history[current.id][args.base_revision - 1];
        Object.assign(current, clone(before), { revision: current.revision + 1, published_revision: current.published_revision });
      } else if (args.action === 'apply') {
        const base = backend.history[current.id][args.base_revision];
        const proposed = clone(current);
        const conflicts = [];
        const mergeFields = (target, previous, fields, path) => {
          if (!target || !previous) throw new Error('Missing node in observed revision');
          for (const [name, value] of Object.entries(fields)) {
            if (!equal(target[name], previous[name]) && !equal(target[name], value)) conflicts.push({ path: `${path}/${name}`, base: previous[name], current: target[name], proposed: value });
            target[name] = clone(value);
          }
        };
        for (const operation of args.operations) {
          if (operation.op === 'add_node') {
            if (proposed.nodes.some(item => item.id === operation.node.id)) throw new Error('Duplicate node');
            proposed.nodes.push(clone(operation.node));
          } else if (operation.op === 'update_node') mergeFields(proposed.nodes.find(item => item.id === operation.id), base.nodes.find(item => item.id === operation.id), operation.fields, `/nodes/${operation.id}`);
          else if (operation.op === 'delete_node') proposed.nodes = proposed.nodes.filter(item => item.id !== operation.id);
          else if (operation.op === 'add_edge') proposed.edges.push({ from: operation.from, to: operation.to });
          else if (operation.op === 'delete_edge') proposed.edges = proposed.edges.filter(edge => edge.from !== operation.from || edge.to !== operation.to);
          else if (operation.op === 'put_workspace') {
            const index = proposed.workspaces.findIndex(item => item.id === operation.workspace.id);
            if (index < 0) proposed.workspaces.push(clone(operation.workspace));
            else proposed.workspaces[index] = clone(operation.workspace);
          } else if (operation.op === 'delete_workspace') proposed.workspaces = proposed.workspaces.filter(item => item.id !== operation.id);
          else if (operation.op === 'update_blueprint') mergeFields(proposed, base, operation.fields, '');
          else throw new Error(`Unexpected operation ${operation.op}`);
        }
        if (conflicts.length) throw { code: -32600, message: 'The observed fields have changed', data: { kind: 'conflict', details: { current_revision: current.revision, conflicts } } };
        for (const node of proposed.nodes) {
          if (!['task', 'gate', 'group'].includes(node.kind) || typeof node.acceptance !== 'string') throw new Error('Invalid node contract');
          if (node.workspace && !proposed.workspaces.some(item => item.id === node.workspace)) throw new Error('Dangling workspace');
          if (node.parent && !proposed.nodes.some(item => item.id === node.parent && item.kind === 'group')) throw new Error('Dangling parent');
        }
        for (const workspace of proposed.workspaces) {
          if (!['read_only', 'worktree', 'directory', 'shared', 'existing'].includes(workspace.kind)) throw new Error('Invalid workspace kind');
          if (workspace.kind === 'existing' && !workspace.path) throw new Error('Existing workspace needs a path');
        }
        for (const edge of proposed.edges) if (![edge.from, edge.to].every(id => proposed.nodes.some(item => item.id === id))) throw new Error('Dangling edge');
        Object.assign(current, proposed, { revision: current.revision + 1 });
      } else throw new Error(`Unexpected action ${args.action}`);
      current.event_cursor = current.revision;
      current.updated_at += 1;
      backend.history[current.id][current.revision] = clone(current);
      return { blueprint: clone(current) };
    };
    class MockSocket extends EventTarget {
      constructor() { super(); window.mockSocket = this; this.readyState = 1; }
      emit(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
      reply(request, result, error) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: request.id, result, error }) })); }
      send(raw) {
        const request = JSON.parse(raw);
        backend.requests.push(request);
        const perform = () => {
          try { this.reply(request, { result: handle(request) }); }
          catch (error) { this.reply(request, null, { code: error.code, message: error.message, data: error.data }); }
        };
        const args = request.params.request;
        if (args.action === 'read' && backend.holdRead === args.id || args.action === 'apply' && backend.holdApply || args.action === 'subscribe' && backend.holdSubscribe) backend.held.push(perform);
        else queueMicrotask(perform);
      }
    }
    window.WebSocket = MockSocket;
    window.addEventListener('DOMContentLoaded', () => {
      const socket = new WebSocket('ws://127.0.0.1:4186/ws');
      const pending = new Map();
      let nextId = 0;
      socket.addEventListener('message', event => {
        const response = JSON.parse(event.data);
        if (response.method === 'workflow/updated') { window.controller?.updated(response.params); return; }
        const callbacks = pending.get(response.id);
        pending.delete(response.id);
        if (response.error) callbacks.reject(Object.assign(new Error(response.error.message), response.error));
        else callbacks.resolve(response.result);
      });
      window.projectDirectory = project;
      window.designerCalls = [];
      window.selectedSnapshots = [];
      window.selectionChanges = [];
      window.projectChanges = [];
      window.pickerBindings = [];
      window.pickerCleanups = 0;
      window.reported = [];
      window.controller = new CodexBlueprint.Controller({
        runtime,
        inspectWorker: (threadId, node, options) => { backend.inspected = { threadId, node, options }; },
        askSupervisor: async (blueprint, question) => { backend.supervisorQuestion = { blueprint, question }; },
        pageMode, normalHref,
        initialId: new URL(location.href).searchParams.get('session'),
        mount: customMount ? document.querySelector('#custom-blueprint-root') : undefined,
        onSelect: async snapshot => { selectedSnapshots.push(snapshot); controller.designerState(true); },
        onSelectionChange: id => {
          selectionChanges.push(id);
          if (pageMode) {
            const url = new URL(location.href);
            url.searchParams.set('session', id);
            history.replaceState(null, '', url);
          }
        },
        changeProject: async path => {
          projectChanges.push(path);
          if (backend.projectFails) throw new Error('Project unavailable');
          projectDirectory = path;
          controller.options.initialId = null;
          await controller.reopen();
        },
        bindProjectPicker: (input, suggestions) => {
          pickerBindings.push({ input: input.getAttribute('aria-label'), suggestions: suggestions.id });
          return () => { pickerCleanups += 1; };
        },
        project: () => window.projectDirectory,
        api: (method, params) => new Promise((resolve, reject) => {
          const id = ++nextId;
          pending.set(id, { resolve, reject });
          socket.send(JSON.stringify({ id, method, params }));
        }),
        openDesigner: async blueprint => { if (backend.designerFails) throw new Error('Designer unavailable'); designerCalls.push(blueprint); },
        onError: error => reported.push(error.message), pollInterval: 1000,
      });
    });
  }, { seeded, subscriptionError, holdSubscribe, pageMode, normalHref, customMount, project, runtime });
  await page.goto(pageMode ? `${origin}/blueprints${initialId ? `?session=${encodeURIComponent(initialId)}` : ''}` : origin);
  if (pageMode) await page.evaluate(() => controller.open());
  else await page.locator('#blueprint-toggle').click();
  await expect(page.locator('#blueprint-dialog')).toBeVisible();
  if (seeded && project && !holdSubscribe && (!initialId || ['alpha', 'beta'].includes(initialId))) await expect(page.locator('[data-role="revision"]')).toContainText('Draft r1');
  return errors;
}

async function chooseNode(page, id = 'first') {
  await page.locator(`[data-node="${id}"]`).click();
  await expect(page.locator(nodeField('title'))).toBeVisible();
}

async function refresh(page) {
  const count = await page.evaluate(() => backend.requests.filter(request => request.params.request.action === 'list').length);
  await page.locator(action('refresh')).click();
  await expect.poll(() => page.evaluate(() => backend.requests.filter(request => request.params.request.action === 'list').length)).toBeGreaterThan(count);
}

test('creates a blueprint, nodes, dependency and workspace as one explicit saved batch', async ({ page }) => {
  const errors = await setup(page, false);
  await page.locator(action('new-blueprint')).click();
  await page.getByLabel('New blueprint title', { exact: true }).fill('Shipping plan');
  await page.getByLabel('New blueprint goal', { exact: true }).fill('Deliver safely');
  await page.getByRole('button', { name: 'Create blueprint', exact: true }).click();
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r1');
  await page.locator(action('add-node')).click();
  await page.locator(nodeField('title')).fill('Implement');
  await page.locator(nodeField('goal')).fill('Build the feature');
  await page.locator(nodeField('acceptance')).fill('Checks pass');
  const first = await page.locator('[data-role="node-id"]').textContent();
  await page.locator(action('add-node')).click();
  await page.locator(nodeField('kind')).selectOption('gate');
  await page.locator(nodeField('title')).fill('Approve');
  const second = await page.locator('[data-role="node-id"]').textContent();
  await page.getByLabel('Dependency from', { exact: true }).selectOption(first);
  await page.getByLabel('Dependency to', { exact: true }).selectOption(second);
  await page.getByRole('button', { name: 'Add dependency', exact: true }).click();
  await page.locator(action('tab-workspaces')).click();
  await page.locator(action('add-workspace')).click();
  await page.locator(workspaceField('title')).fill('Source');
  await page.locator(workspaceField('kind')).selectOption('worktree');
  const workspace = await page.locator('[data-role="workspace-id"]').textContent();
  await page.locator(`[data-node="${first}"]`).click();
  await page.locator(nodeField('workspace')).selectOption(workspace);
  await page.locator(action('tab-blueprint')).click();
  await page.getByLabel('Blueprint goal', { exact: true }).fill('Ship with approval');
  expect(await page.evaluate(() => backend.requests.filter(request => request.params.request.action === 'apply'))).toHaveLength(0);
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  const saved = await page.evaluate(() => backend.blueprints[0]);
  expect(saved).toMatchObject({ title: 'Shipping plan', goal: 'Ship with approval', revision: 2, edges: [{ from: first, to: second }], workspaces: [{ id: workspace, kind: 'worktree', path: null }] });
  expect(saved.nodes.find(node => node.id === first)).toMatchObject({ workspace, goal: 'Build the feature', acceptance: 'Checks pass' });
  await page.locator(action('publish')).click();
  await expect(page.locator('[data-role="revision"]')).toContainText('Published r3');
  expect(await page.locator('iframe').count()).toBe(0);
  expect(errors).toEqual([]);
});

test('initial viewport keeps nodes at the coordinate origin fully visible', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(async () => {
    backend.blueprints[0].nodes[0].position = { x: 0, y: 0 };
    backend.blueprints[0].nodes[1].position = { x: 240, y: 0 };
    controller.close();
    await controller.open();
  });
  const bounds = await page.evaluate(() => controller.cy.getElementById('node:first').renderedBoundingBox({ includeLabels: false }));
  expect(bounds.x1).toBeGreaterThanOrEqual(0);
  expect(bounds.y1).toBeGreaterThanOrEqual(0);
  expect(errors).toEqual([]);
});

test('typing task details does not redraw the canvas or rebuild dependency controls', async ({ page }) => {
  const errors = await setup(page);
  await chooseNode(page);
  await page.evaluate(() => {
    window.drawCounts = { canvas: 0, dependencies: 0, lists: 0 };
    for (const [method, counter] of [['renderCanvas', 'canvas'], ['renderDependencies', 'dependencies'], ['renderLists', 'lists']]) {
      const original = controller[method].bind(controller);
      controller[method] = (...args) => { drawCounts[counter] += 1; return original(...args); };
    }
  });
  await page.locator(nodeField('goal')).pressSequentially('A longer task description');
  expect(await page.evaluate(() => drawCounts)).toEqual({ canvas: 0, dependencies: 0, lists: 0 });
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  expect(await page.evaluate(() => backend.blueprints[0].nodes[0].goal)).toBe('Investigate goalA longer task description');
  expect(errors).toEqual([]);
});

test('node execution shows saved outcomes, workspace and worker references without losing disclosures on updates', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.evaluate(async () => {
    window.inspectedWorkers = [];
    controller.options.inspectWorker = (threadId, node) => inspectedWorkers.push({ threadId, nodeId: node.id });
    externalUpdate('alpha', { node: { id: 'first', agent: { role: 'worker', model: 'test-model', status: 'completed', executor: 'codex-exec-subagent', agent_id: 'worker-session', artifact: '/tmp/demo/health_server.py', verification: '2 tests passed; exit 0', custom_record: { cleanup: 'No running servers', evidence: '<script>bad()</script>' } } } });
    await controller.refresh();
  });
  await chooseNode(page);
  await page.locator(action('tab-execution')).click();
  const execution = page.getByRole('region', { name: 'Node execution', exact: true });
  await expect(execution.locator('.bp-execution-status')).toHaveText('Completed');
  await expect(execution).toContainText('/tmp/demo/health_server.py');
  await expect(execution).toContainText('2 tests passed; exit 0');
  await expect(execution).toContainText('No running servers');
  await expect(execution).toContainText('<script>bad()</script>');
  await expect(execution.locator('script')).toHaveCount(0);
  expect(await page.evaluate(() => controller.cy.getElementById('node:first').data('label'))).toContain('Completed');
  await execution.getByRole('button', { name: /View worker conversation/ }).click();
  expect(await page.evaluate(() => inspectedWorkers)).toEqual([{ threadId: 'worker-session', nodeId: 'first' }]);
  const details = execution.locator('details');
  await details.locator('summary').click();
  await page.evaluate(async () => {
    const current = backend.blueprints.find(blueprint => blueprint.id === 'alpha').nodes.find(node => node.id === 'first');
    externalUpdate('alpha', { node: { id: 'first', agent: { ...current.agent, verification: '3 tests passed; exit 0' } } });
    await controller.refresh();
  });
  await expect(details).toHaveAttribute('open', '');
  await expect(execution).toContainText('3 tests passed; exit 0');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedExecution = text; } } }));
  await execution.getByRole('button', { name: 'Copy record', exact: true }).click();
  expect(JSON.parse(await page.evaluate(() => copiedExecution)).agent_id).toBe('worker-session');
  await page.screenshot({ path: testInfo.outputPath('node-execution-desktop.png') });
  expect(errors).toEqual([]);
});

test('node execution uses persisted records while local configuration remains editable', async ({ page }) => {
  const errors = await setup(page);
  await chooseNode(page);
  await page.locator(action('tab-execution')).click();
  const execution = page.getByRole('region', { name: 'Node execution', exact: true });
  await expect(execution.locator('.bp-execution-status')).toHaveText('No reported status');
  await expect(execution).toContainText('No execution details recorded');
  await page.locator(action('tab-node')).click();
  await page.getByText('Agent configuration', { exact: true }).click();
  await page.getByLabel('Agent model', { exact: true }).fill('local-draft-model');
  await page.evaluate(async () => {
    externalUpdate('alpha', { node: { id: 'first', agent: { status: 'blocked', note: 'Waiting for required input', model: 'server-model' } } });
    await controller.refresh();
  });
  await page.locator(action('tab-execution')).click();
  await expect(execution.locator('.bp-execution-status')).toHaveText('Blocked');
  await expect(execution).toContainText('Waiting for required input');
  await expect(page.getByLabel('Agent model', { exact: true })).toHaveValue('local-draft-model');
  await execution.locator('summary').click();
  await expect(execution.locator('pre')).toContainText('server-model');
  await expect(execution.locator('pre')).not.toContainText('local-draft-model');
  expect(errors).toEqual([]);
});

test('gate execution records stay inspectable on mobile in both themes without approving anything', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 640 });
  const errors = await setup(page, true, { pageMode: true });
  await page.evaluate(async () => {
    externalUpdate('alpha', { node: { id: 'first', kind: 'gate', agent: { status: 'waiting_for_approval', result: 'Review passed', note: 'User approval pending', command: 'python3 -m unittest discover -v', log: 'Long evidence\n'.repeat(100) } } });
    await controller.refresh();
    controller.selectNode('first');
    controller.showTab('execution');
  });
  const execution = page.getByRole('region', { name: 'Node execution', exact: true });
  await expect(execution.locator('.bp-execution-status')).toHaveText('Waiting for approval');
  await expect(execution).toContainText('User approval pending');
  await expect(execution.getByRole('button', { name: /approve/i })).toHaveCount(0);
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const bounds = await execution.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
    await page.screenshot({ path: testInfo.outputPath(`node-execution-mobile-${theme}.png`) });
  }
  expect(await page.evaluate(() => backend.requests.some(request => !['list', 'read', 'subscribe', 'unsubscribe'].includes(request.params.request.action)))).toBe(false);
  expect(errors).toEqual([]);
});

test('agent configuration edits preserve other saved settings', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(async () => {
    externalUpdate('alpha', { node: { id: 'first', agent: { tools: ['read_file'], model: 'previous-model' } } });
    await controller.refresh();
  });
  await chooseNode(page);
  await page.getByText('Agent configuration', { exact: true }).click();
  await page.getByLabel('Agent role', { exact: true }).fill('Researcher');
  await page.getByLabel('Agent model', { exact: true }).fill('project-model');
  await page.getByLabel('Agent reasoning effort', { exact: true }).selectOption('high');
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  expect(await page.evaluate(() => backend.blueprints[0].nodes[0].agent)).toEqual({ tools: ['read_file'], role: 'Researcher', model: 'project-model', effort: 'high' });
  expect(errors).toEqual([]);
});

test('node models use the model catalog while preserving custom IDs and edits during a catalog refresh', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => {
    controller.options.models = () => [
      { id: 'catalog-model', displayName: 'Catalog model', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'ultra' }] },
      { id: 'hidden-model', displayName: 'Hidden model', hidden: true },
    ];
    controller.refreshModels();
  });
  await chooseNode(page);
  await page.getByText('Agent configuration', { exact: true }).click();
  const choices = page.getByLabel('Choose agent model', { exact: true });
  await expect(choices.locator('option')).toHaveText(['Model list', 'Inherit project model', 'Catalog model · catalog-model']);
  await choices.selectOption('catalog-model');
  await expect(page.getByLabel('Agent model', { exact: true })).toHaveValue('catalog-model');
  await expect(page.getByLabel('Agent reasoning effort', { exact: true }).locator('option')).toHaveText(['Inherit', 'medium', 'ultra']);
  await page.getByLabel('Agent reasoning effort', { exact: true }).selectOption('ultra');
  await page.getByLabel('Agent model', { exact: true }).fill('custom/model-id');
  await page.evaluate(() => {
    const control = document.querySelector('[data-field="agent.model"]');
    control.setSelectionRange(3, 3);
    controller.options.models = () => [{ id: 'new-catalog-model', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }];
    controller.refreshModels();
  });
  await expect(page.getByLabel('Agent model', { exact: true })).toHaveValue('custom/model-id');
  expect(await page.getByLabel('Agent model', { exact: true }).evaluate(control => control.selectionStart)).toBe(3);
  await expect(page.getByLabel('Agent reasoning effort', { exact: true })).toHaveValue('ultra');
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  expect(await page.evaluate(() => backend.blueprints[0].nodes[0].agent)).toMatchObject({ model: 'custom/model-id', effort: 'ultra' });
  expect(errors).toEqual([]);
});

test('external updates retain form, focused caret, node identity and viewport; drag keeps the editing baseline', async ({ page }) => {
  const errors = await setup(page);
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('My unsaved goal');
  await page.evaluate(() => {
    window.originalCy = controller.cy;
    window.originalNode = controller.cy.getElementById('node:first')[0];
    controller.cy.viewport({ zoom: 1.35, pan: { x: 39, y: -28 } });
    const input = document.querySelector('[data-scope="node"][data-field="goal"]');
    input.setSelectionRange(3, 3);
    externalUpdate('alpha', { node: { id: 'first', acceptance: 'Remote acceptance' }, add: { id: 'remote', title: 'Remote task', position: { x: 200, y: 330 } } });
    controller.refresh();
  });
  await expect(page.locator('[data-node="remote"]')).toBeVisible();
  await expect(page.locator(nodeField('goal'))).toHaveValue('My unsaved goal');
  await expect(page.locator(nodeField('acceptance'))).toHaveValue('Remote acceptance');
  expect(await page.evaluate(() => ({ sameCanvas: originalCy === controller.cy, sameNode: originalNode === controller.cy.getElementById('node:first')[0], zoom: controller.cy.zoom(), pan: controller.cy.pan(), caret: document.activeElement.selectionStart }))).toEqual({ sameCanvas: true, sameNode: true, zoom: 1.35, pan: { x: 39, y: -28 }, caret: 3 });
  await page.evaluate(() => {
    const node = controller.cy.getElementById('node:first');
    node.position({ x: 260, y: 280 });
    node.emit('dragfree');
  });
  await expect.poll(() => page.evaluate(() => backend.blueprints[0].nodes[0].position)).toEqual({ x: 260, y: 280 });
  await expect(page.locator('[data-role="draft"]')).toContainText('Editing from r1');
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  const state = await page.evaluate(() => ({ node: backend.blueprints[0].nodes[0], writes: backend.requests.filter(request => request.params.request.action === 'apply').map(request => request.params.request) }));
  expect(state.writes.at(-1).base_revision).toBe(1);
  expect(state.writes.at(-1).operations).toEqual([{ op: 'update_node', id: 'first', fields: { goal: 'My unsaved goal' } }]);
  expect(state.node).toMatchObject({ goal: 'My unsaved goal', acceptance: 'Remote acceptance', position: { x: 260, y: 280 } });
  expect(errors).toEqual([]);
});

test('conflicts keep draft text across refresh, close and reopen, with explicit rebase recovery', async ({ page }) => {
  const errors = await setup(page);
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Local conflicting goal');
  await page.evaluate(() => externalUpdate('alpha', { node: { id: 'first', goal: 'Remote conflicting goal' } }));
  await refresh(page);
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r2');
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toContainText('Conflict.');
  await expect(page.locator('.bp-status')).toContainText('/nodes/first/goal');
  await expect(page.locator(nodeField('goal'))).toHaveValue('Local conflicting goal');
  expect(await page.evaluate(() => backend.blueprints[0].nodes[0].goal)).toBe('Remote conflicting goal');
  await page.locator(action('close')).click();
  await page.locator('#blueprint-toggle').click();
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r2');
  await chooseNode(page);
  await expect(page.locator(nodeField('goal'))).toHaveValue('Local conflicting goal');
  await page.locator(action('rebase')).click();
  await expect(page.locator('[data-role="draft"]')).toContainText('Editing from r2');
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  expect(await page.evaluate(() => backend.blueprints[0].nodes[0].goal)).toBe('Local conflicting goal');
  expect(errors).toEqual([]);
});

test('summary polling is bounded, stops on close and disconnect, and releases canvas resources', async ({ page }) => {
  await page.clock.install();
  const errors = await setup(page);
  await refresh(page);
  const reads = await page.evaluate(() => backend.requests.filter(request => request.params.request.action === 'read').length);
  const before = await page.evaluate(() => backend.requests.length);
  await page.clock.runFor(61000);
  const after = await page.evaluate(() => ({ count: backend.requests.length, reads: backend.requests.filter(request => request.params.request.action === 'read').length }));
  expect(after.count - before).toBeLessThanOrEqual(4);
  expect(after.count - before).toBeGreaterThanOrEqual(2);
  expect(after.reads).toBe(reads);
  await page.evaluate(() => controller.connection(false));
  const disconnected = await page.evaluate(() => backend.requests.length);
  await page.clock.runFor(6000);
  expect(await page.evaluate(() => backend.requests.length)).toBe(disconnected);
  await page.evaluate(() => controller.connection(true));
  await expect.poll(() => page.evaluate(() => backend.requests.length)).toBeGreaterThan(disconnected);
  await page.evaluate(() => { window.closedCy = controller.cy; controller.close(); });
  await expect(page.locator('#blueprint-dialog')).not.toBeVisible();
  await expect.poll(() => page.evaluate(() => backend.subscribedProject)).toBeNull();
  const closed = await page.evaluate(() => backend.requests.length);
  await page.clock.runFor(10000);
  expect(await page.evaluate(() => ({ count: backend.requests.length, cy: controller.cy, destroyed: closedCy.destroyed(), aborted: controller.sessionAbort.signal.aborted }))).toEqual({ count: closed, cy: null, destroyed: true, aborted: true });
  expect(errors).toEqual([]);
});

test('late reads cannot replace a switched blueprint or a reopened project', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => { backend.holdRead = 'beta'; });
  await page.locator('[data-blueprint="beta"]').click();
  await expect(page.locator('[data-role="revision"]')).toContainText('Loading');
  await page.locator('[data-blueprint="alpha"]').click();
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r1');
  await page.evaluate(() => { backend.held.splice(0).forEach(reply => reply()); });
  expect(await page.evaluate(() => controller.snapshot.id)).toBe('alpha');
  await page.evaluate(() => { backend.holdRead = 'beta'; });
  await page.locator('[data-blueprint="beta"]').click();
  await page.evaluate(() => { projectDirectory = '/workspace/other'; controller.refresh(); });
  await expect(page.locator('[data-role="project"]')).toHaveText('/workspace/other');
  await page.evaluate(() => { backend.held.splice(0).forEach(reply => reply()); });
  await expect(page.locator('[data-role="blueprints"] button')).toHaveCount(0);
  expect(await page.evaluate(() => controller.snapshot)).toBeNull();
  expect(errors).toEqual([]);
});

test('deletion removes dependent references explicitly and supports undo', async ({ page }) => {
  const errors = await setup(page);
  await chooseNode(page);
  await page.locator(nodeField('kind')).selectOption('group');
  await page.locator(action('tab-workspaces')).click();
  await page.locator(action('add-workspace')).click();
  await page.locator(workspaceField('kind')).selectOption('existing');
  await page.locator(workspaceField('path')).fill('/workspace/existing');
  const workspace = await page.locator('[data-role="workspace-id"]').textContent();
  await chooseNode(page, 'second');
  await page.locator(nodeField('parent')).selectOption('first');
  await page.locator(nodeField('workspace')).selectOption(workspace);
  await page.getByLabel('Dependency from', { exact: true }).selectOption('first');
  await page.getByLabel('Dependency to', { exact: true }).selectOption('second');
  await page.getByRole('button', { name: 'Add dependency', exact: true }).click();
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  await chooseNode(page, 'first');
  await page.locator(action('delete-node')).click();
  await page.locator(action('tab-workspaces')).click();
  await page.locator(`[data-workspace="${workspace}"]`).click();
  await page.locator(action('delete-workspace')).click();
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  const saved = await page.evaluate(() => backend.blueprints[0]);
  expect(saved.nodes).toHaveLength(1);
  expect(saved.nodes[0]).toMatchObject({ id: 'second', workspace: null, parent: null });
  expect(saved.edges).toEqual([]);
  expect(saved.workspaces).toEqual([]);
  await page.locator(action('undo')).click();
  await expect(page.locator('.bp-status')).toHaveText('Design revision undone.');
  await expect(page.locator('[data-node="first"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a late save cannot change another blueprint and is reconciled when returning', async ({ page }) => {
  const errors = await setup(page);
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Save while switching');
  await page.evaluate(() => { backend.holdApply = true; });
  await page.locator(action('save')).click();
  await expect(page.locator(nodeField('goal'))).toBeDisabled();
  await page.locator('[data-blueprint="beta"]').click();
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r1');
  await chooseNode(page);
  await expect(page.locator(nodeField('goal'))).toHaveValue('Investigate goal');
  await page.evaluate(() => { backend.holdApply = false; backend.held.splice(0).forEach(reply => reply()); });
  expect(await page.evaluate(() => controller.snapshot.id)).toBe('beta');
  await expect(page.locator(nodeField('goal'))).toHaveValue('Investigate goal');
  await page.locator('[data-blueprint="alpha"]').click();
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r2');
  await chooseNode(page);
  await expect(page.locator(nodeField('goal'))).toHaveValue('Save while switching');
  await expect(page.locator('[data-role="draft"]')).toHaveText('No local changes');
  expect(errors).toEqual([]);
});

test('external deletion preserves the selected node draft instead of silently dropping its text', async ({ page }) => {
  const errors = await setup(page);
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Keep this text after deletion');
  await page.evaluate(() => externalUpdate('alpha', { remove: 'first' }));
  await refresh(page);
  await expect(page.locator('[data-node="first"]')).toHaveCount(0);
  await expect(page.locator(nodeField('goal'))).toHaveValue('Keep this text after deletion');
  await page.locator(action('rebase')).click();
  await expect(page.locator('.bp-status')).toContainText('deleted externally');
  await expect(page.locator(nodeField('goal'))).toHaveValue('Keep this text after deletion');
  expect(errors).toEqual([]);
});

test('nodes can be dragged with a pointer and persist their positions', async ({ page }) => {
  const errors = await setup(page);
  const position = await page.evaluate(() => controller.cy.getElementById('node:first').renderedPosition());
  const canvas = await page.locator('.bp-canvas').boundingBox();
  await page.mouse.move(canvas.x + position.x, canvas.y + position.y);
  await page.mouse.down();
  await page.mouse.move(canvas.x + position.x + 65, canvas.y + position.y + 45, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => backend.blueprints[0].nodes[0].position.x)).toBeGreaterThan(230);
  const saved = await page.evaluate(() => backend.blueprints[0].nodes[0].position);
  expect(saved.y).toBeGreaterThan(200);
  expect(errors).toEqual([]);
});

test('design conversation uses the host callback, closes only on success and honors monochrome themes', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => { backend.designerFails = true; });
  await page.locator(action('designer')).click();
  await expect(page.locator('.bp-status')).toHaveText('Designer unavailable');
  await expect(page.locator('#blueprint-dialog')).toBeVisible();
  const light = await page.locator('#blueprint-dialog').evaluate(dialog => getComputedStyle(dialog).backgroundColor);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  const dark = await page.locator('#blueprint-dialog').evaluate(dialog => getComputedStyle(dialog).backgroundColor);
  expect(light).toBe('rgb(255, 255, 255)');
  expect(dark).toBe('rgb(23, 23, 23)');
  await page.evaluate(() => { backend.designerFails = false; });
  await page.locator(action('designer')).click();
  await expect(page.locator('#blueprint-dialog')).not.toBeVisible();
  expect(await page.evaluate(() => designerCalls.map(item => item.id))).toEqual(['alpha']);
  expect(errors).toEqual([]);
});

test('500 nodes accept incremental edits without recreating canvas elements or running layout', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => {
    const source = backend.blueprints[0];
    for (let index = 0; index < 498; index += 1) {
      source.nodes.push({ ...structuredClone(source.nodes[0]), id: `large-${index}`, title: `Task ${index}`, position: { x: (index % 25) * 200, y: Math.floor(index / 25) * 90 } });
    }
    externalUpdate('alpha', { title: 'Large design' });
    controller.refresh();
  });
  await expect.poll(() => page.evaluate(() => controller.cy.nodes().length)).toBe(500);
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Keep this unsaved input');
  const result = await page.evaluate(async () => {
    const canvas = controller.cy;
    const node = canvas.getElementById('node:first')[0];
    canvas.viewport({ zoom: 1.2, pan: { x: 38, y: -14 } });
    let layouts = 0;
    canvas.on('layoutstart', () => { layouts += 1; });
    const started = performance.now();
    for (let index = 0; index < 10; index += 1) {
      externalUpdate('alpha', { node: { id: 'second', acceptance: `Updated ${index}` } });
      await controller.refresh();
    }
    return { sameCanvas: canvas === controller.cy, sameNode: node === canvas.getElementById('node:first')[0], zoom: canvas.zoom(), pan: canvas.pan(), layouts, elapsed: performance.now() - started };
  });
  expect(result).toMatchObject({ sameCanvas: true, sameNode: true, zoom: 1.2, pan: { x: 38, y: -14 }, layouts: 0 });
  expect(result.elapsed).toBeLessThan(5000);
  await expect(page.locator(nodeField('goal'))).toHaveValue('Keep this unsaved input');
  expect(await page.locator('iframe').count()).toBe(0);
  expect(errors).toEqual([]);
});

test('500-node mock baseline preserves identities and viewport without layout while editing', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.evaluate(async () => {
    const current = backend.blueprints[0];
    for (let index = current.nodes.length; index < 500; index += 1) {
      current.nodes.push({ ...structuredClone(current.nodes[0]), id: `load-${index}`, title: `Task ${index}`, position: { x: 150 + index % 25 * 220, y: 170 + Math.floor(index / 25) * 130 } });
    }
    current.edges = current.nodes.slice(1).map((node, index) => ({ from: current.nodes[index].id, to: node.id }));
    externalUpdate('alpha', { title: '500-node mock baseline' });
    await controller.refresh();
    await new Promise(requestAnimationFrame);
  });
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Draft during summary updates');
  await page.evaluate(() => {
    const canvas = controller.cy;
    canvas.viewport({ zoom: 0.8, pan: { x: 27, y: -19 } });
    window.largeGraphBaseline = {
      canvas, nodes: canvas.nodes().map(node => ({ id: node.id(), element: node[0], position: structuredClone(node.position()) })),
      edges: canvas.edges().map(edge => ({ id: edge.id(), element: edge[0] })), layoutCalls: 0, layoutEvents: 0, addedNodes: 0, removedNodes: 0, dispatchMs: [], frameMs: [],
    };
    const layout = canvas.layout;
    canvas.layout = function (...args) { largeGraphBaseline.layoutCalls += 1; return layout.apply(this, args); };
    canvas.on('layoutstart', () => { largeGraphBaseline.layoutEvents += 1; });
    canvas.on('add', 'node', () => { largeGraphBaseline.addedNodes += 1; });
    canvas.on('remove', 'node', () => { largeGraphBaseline.removedNodes += 1; });
    const input = document.querySelector('[data-scope="node"][data-field="goal"]');
    document.addEventListener('input', event => {
      if (event.target === input) largeGraphBaseline.inputStart = performance.now();
    }, true);
    document.addEventListener('input', event => {
      if (event.target !== input) return;
      const started = largeGraphBaseline.inputStart;
      largeGraphBaseline.dispatchMs.push(performance.now() - started);
      requestAnimationFrame(() => largeGraphBaseline.frameMs.push(performance.now() - started));
    });
    input.setSelectionRange(input.value.length, input.value.length);
  });
  await page.evaluate(async () => {
    const started = performance.now();
    externalUpdate('alpha', { node: { id: 'load-250', title: 'Updated from another editor' }, add: { id: 'incremental', title: 'One additional task', position: { x: 380, y: 330 } } });
    await controller.refresh();
    largeGraphBaseline.summaryUpdateMs = performance.now() - started;
  });
  await expect(page.locator(nodeField('goal'))).toBeFocused();
  await expect(page.locator(nodeField('goal'))).toHaveValue('Draft during summary updates');
  await page.locator(nodeField('goal')).pressSequentially(' + typing baseline');
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.locator(nodeField('goal'))).toHaveValue('Draft during summary updates + typing baseline');
  const result = await page.evaluate(() => {
    const baseline = largeGraphBaseline;
    const percentile = values => [...values].sort((left, right) => left - right)[Math.ceil(values.length * 0.95) - 1];
    return {
      sameCanvas: controller.cy === baseline.canvas,
      preservedNodes: baseline.nodes.filter(node => controller.cy.getElementById(node.id)[0] === node.element).length,
      preservedPositions: baseline.nodes.filter(node => JSON.stringify(controller.cy.getElementById(node.id).position()) === JSON.stringify(node.position)).length,
      preservedEdges: baseline.edges.filter(edge => controller.cy.getElementById(edge.id)[0] === edge.element).length,
      nodeCount: controller.cy.nodes().length, layoutCalls: baseline.layoutCalls, layoutEvents: baseline.layoutEvents,
      addedNodes: baseline.addedNodes, removedNodes: baseline.removedNodes, zoom: controller.cy.zoom(), pan: controller.cy.pan(),
      changedTitle: controller.cy.getElementById('node:load-250').data('label'),
      metrics: { environment: 'Headless Chromium, mock WebSocket, 500 nodes and 499 dependencies; single external update plus typing; no agent traffic', summaryUpdateMs: baseline.summaryUpdateMs, inputSamples: baseline.dispatchMs.length, frameSamples: baseline.frameMs.length, inputDispatchP95Ms: percentile(baseline.dispatchMs), inputToAnimationFrameP95Ms: percentile(baseline.frameMs) },
    };
  });
  await testInfo.attach('500-node-mock-baseline', { body: Buffer.from(JSON.stringify(result, null, 2)), contentType: 'application/json' });
  console.log('500-node mock baseline:', JSON.stringify(result.metrics));
  expect(result).toMatchObject({ sameCanvas: true, preservedNodes: 500, preservedPositions: 500, preservedEdges: 499, nodeCount: 501, layoutCalls: 0, layoutEvents: 0, addedNodes: 1, removedNodes: 0, zoom: 0.8, pan: { x: 27, y: -19 } });
  expect(result.changedTitle).toContain('Updated from another editor');
  expect(result.metrics.inputSamples).toBe(18);
  expect(result.metrics.frameSamples).toBe(result.metrics.inputSamples);
  expect(result.metrics.inputDispatchP95Ms).toBeLessThan(500);
  expect(result.metrics.inputToAnimationFrameP95Ms).toBeLessThan(1000);
  expect(errors).toEqual([]);
});

test('subscribes before reading and coalesces project notifications without replacing drafts or canvas', async ({ page }) => {
  await page.clock.install();
  const errors = await setup(page);
  expect(await page.evaluate(() => backend.requests.map(request => request.params.request.action))).toEqual(['subscribe', 'list', 'read']);
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Unsaved realtime draft');
  const before = await page.evaluate(() => {
    window.liveCanvas = controller.cy;
    window.liveNode = controller.cy.getElementById('node:first')[0];
    window.liveLayouts = 0;
    controller.cy.on('layoutstart', () => { liveLayouts += 1; });
    controller.cy.viewport({ zoom: 1.25, pan: { x: 42, y: -17 } });
    const count = backend.requests.length;
    mockSocket.emit('workflow/updated', { project: '/other', id: 'alpha', revision: 2, resyncRequired: true });
    return count;
  });
  await page.clock.runFor(20);
  expect(await page.evaluate(() => backend.requests.length)).toBe(before);
  await page.evaluate(() => {
    externalUpdate('alpha', { node: { id: 'first', acceptance: 'Realtime acceptance' }, add: { id: 'live-node', title: 'Live task' } });
    for (let index = 0; index < 20; index += 1) mockSocket.emit('workflow/updated', { project: '/workspace/demo', id: 'alpha', revision: 2, resyncRequired: false });
  });
  await page.clock.runFor(20);
  await expect(page.locator('[data-node="live-node"]')).toBeVisible();
  await expect(page.locator(nodeField('goal'))).toHaveValue('Unsaved realtime draft');
  await expect(page.locator(nodeField('acceptance'))).toHaveValue('Realtime acceptance');
  await expect(page.locator('[data-role="draft"]')).toContainText('Editing from r1');
  expect(await page.evaluate(() => ({ requests: backend.requests.length, sameCanvas: controller.cy === liveCanvas, sameNode: controller.cy.getElementById('node:first')[0] === liveNode, layouts: liveLayouts, zoom: controller.cy.zoom(), pan: controller.cy.pan() }))).toEqual({ requests: before + 2, sameCanvas: true, sameNode: true, layouts: 0, zoom: 1.25, pan: { x: 42, y: -17 } });
  await page.evaluate(() => mockSocket.emit('workflow/updated', { project: '/workspace/demo', id: null, revision: null, resyncRequired: true }));
  await page.clock.runFor(20);
  expect(await page.evaluate(() => backend.requests.length)).toBe(before + 4);
  await page.evaluate(() => {
    mockSocket.emit('workflow/updated', { project: '/workspace/demo', id: 'alpha', revision: 3, resyncRequired: false });
    controller.close();
  });
  await expect.poll(() => page.evaluate(() => backend.subscribedProject)).toBeNull();
  const closed = await page.evaluate(() => backend.requests.length);
  await page.evaluate(() => controller.updated({ project: '/workspace/demo', id: null, revision: null, resyncRequired: true }));
  await page.clock.runFor(60000);
  expect(await page.evaluate(() => backend.requests.length)).toBe(closed);
  expect(await page.evaluate(() => backend.requests.at(-1).params.request)).toEqual({ action: 'unsubscribe' });
  expect(errors).toEqual([]);
});

test('notifications wait for reads and writes, then refresh once without losing the editing revision', async ({ page }) => {
  await page.clock.install();
  const errors = await setup(page);
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Local goal while saving');
  await page.evaluate(() => {
    backend.holdRead = 'alpha';
    externalUpdate('alpha', { node: { id: 'first', acceptance: 'First remote change' } });
    mockSocket.emit('workflow/updated', { project: '/workspace/demo', id: 'alpha', revision: 2, resyncRequired: false });
  });
  await page.clock.runFor(20);
  await expect.poll(() => page.evaluate(() => backend.held.length)).toBe(1);
  const reading = await page.evaluate(() => backend.requests.length);
  await page.evaluate(() => {
    externalUpdate('alpha', { node: { id: 'second', title: 'Update during read' } });
    for (let index = 0; index < 10; index += 1) controller.updated({ project: '/workspace/demo', id: 'alpha', revision: 3, resyncRequired: false });
  });
  await page.clock.runFor(20);
  expect(await page.evaluate(() => backend.requests.length)).toBe(reading);
  await page.evaluate(() => { backend.holdRead = null; backend.held.splice(0).forEach(reply => reply()); });
  await page.clock.runFor(20);
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r3');
  expect(await page.evaluate(() => backend.requests.length)).toBe(reading + 1);
  await expect(page.locator(nodeField('goal'))).toHaveValue('Local goal while saving');
  await page.evaluate(() => { backend.holdApply = true; });
  await page.locator(action('save')).click();
  const writing = await page.evaluate(() => backend.requests.length);
  await page.evaluate(() => {
    externalUpdate('alpha', { node: { id: 'second', title: 'Update during save' } });
    for (let index = 0; index < 10; index += 1) controller.updated({ project: '/workspace/demo', id: 'alpha', revision: 4, resyncRequired: false });
  });
  await page.clock.runFor(20);
  expect(await page.evaluate(() => backend.requests.length)).toBe(writing);
  await page.evaluate(() => { backend.holdApply = false; backend.held.splice(0).forEach(reply => reply()); });
  await page.clock.runFor(20);
  await expect(page.locator('[data-node="second"]')).toContainText('Update during save');
  await expect(page.locator(nodeField('goal'))).toHaveValue('Local goal while saving');
  expect(await page.evaluate(() => backend.requests.length)).toBe(writing + 1);
  expect(await page.evaluate(() => backend.requests.find(request => request.params.request.action === 'apply').params.request.base_revision)).toBe(1);
  expect(errors).toEqual([]);
});

test('failed subscriptions use bounded polling and retry, then switch to a 30-second recovery interval', async ({ page }) => {
  await page.clock.install();
  const errors = await setup(page, true, { subscriptionError: true });
  expect(await page.evaluate(() => backend.requests.map(request => request.params.request.action))).toEqual(['subscribe', 'list', 'read']);
  const before = await page.evaluate(() => backend.requests.length);
  await page.clock.runFor(3100);
  expect(await page.evaluate(() => backend.requests.length)).toBe(before + 6);
  await page.evaluate(() => { backend.subscriptionError = false; });
  await page.clock.runFor(1000);
  expect(await page.evaluate(() => backend.subscribedProject)).toBe('/workspace/demo');
  const subscribed = await page.evaluate(() => backend.requests.length);
  await page.clock.runFor(29000);
  expect(await page.evaluate(() => backend.requests.length)).toBe(subscribed);
  await page.clock.runFor(1000);
  expect(await page.evaluate(() => backend.requests.at(-1).params.request.action)).toBe('list');
  expect(await page.evaluate(() => backend.requests.length)).toBe(subscribed + 1);
  await page.evaluate(() => { backend.subscribedProject = null; controller.connection(false); });
  const disconnected = await page.evaluate(() => backend.requests.length);
  await page.clock.runFor(60000);
  await page.evaluate(() => controller.close());
  expect(await page.evaluate(() => backend.requests.length)).toBe(disconnected);
  expect(errors).toEqual([]);
});

test('late subscribe replies are cleaned up before reopening and cannot refresh a closed view', async ({ page }) => {
  const errors = await setup(page, true, { holdSubscribe: true });
  await expect.poll(() => page.evaluate(() => backend.held.length)).toBe(1);
  expect(await page.evaluate(() => backend.requests.map(request => request.params.request.action))).toEqual(['subscribe']);
  await page.evaluate(() => { controller.close(); controller.open(); backend.holdSubscribe = false; });
  expect(await page.evaluate(() => backend.requests.length)).toBe(1);
  await page.evaluate(() => { backend.held.splice(0).forEach(reply => reply()); });
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r1');
  expect(await page.evaluate(() => backend.requests.map(request => request.params.request.action))).toEqual(['subscribe', 'unsubscribe', 'subscribe', 'list', 'read']);
  expect(await page.evaluate(() => backend.subscribedProject)).toBe('/workspace/demo');
  await page.evaluate(() => { controller.close(); });
  await expect.poll(() => page.evaluate(() => backend.subscribedProject)).toBeNull();
  await page.evaluate(() => { backend.holdSubscribe = true; controller.open(); });
  await expect.poll(() => page.evaluate(() => backend.held.length)).toBe(1);
  await page.evaluate(() => { controller.close(); backend.held.splice(0).forEach(reply => reply()); });
  await expect.poll(() => page.evaluate(() => backend.requests.at(-1).params.request.action)).toBe('unsubscribe');
  expect(await page.evaluate(() => controller.cy)).toBeNull();
  expect(errors).toEqual([]);
});

test('disconnect cancels pending subscribe work and reconnect subscribes before refreshing', async ({ page }) => {
  const errors = await setup(page, true, { holdSubscribe: true });
  await expect.poll(() => page.evaluate(() => backend.held.length)).toBe(1);
  await page.evaluate(() => { controller.connection(false); backend.held.splice(0).forEach(reply => reply()); });
  expect(await page.evaluate(() => backend.requests.map(request => request.params.request.action))).toEqual(['subscribe']);
  await page.evaluate(() => { backend.holdSubscribe = false; controller.connection(true); });
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r1');
  expect(await page.evaluate(() => backend.requests.map(request => request.params.request.action))).toEqual(['subscribe', 'subscribe', 'list', 'read']);
  await page.evaluate(() => { backend.holdRead = 'beta'; });
  await page.locator('[data-blueprint="beta"]').click();
  await expect.poll(() => page.evaluate(() => backend.held.length)).toBe(1);
  await page.evaluate(() => { controller.connection(false); backend.holdRead = null; controller.connection(true); });
  await expect(page.locator('[data-role="revision"]')).toContainText('Draft r1');
  expect(await page.evaluate(() => controller.snapshot.id)).toBe('beta');
  await page.evaluate(() => backend.held.splice(0).forEach(reply => reply()));
  expect(await page.evaluate(() => controller.snapshot.id)).toBe('beta');
  expect(errors).toEqual([]);
});

test('page mode mounts a full viewport section with mode navigation and no modal close behavior', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true, normalHref: '/?project=demo', customMount: true });
  const root = page.locator('#blueprint-dialog');
  expect(await root.evaluate(element => ({ tag: element.tagName, open: element.open, modal: element.matches(':modal'), parent: element.parentElement.id }))).toEqual({ tag: 'SECTION', open: true, modal: false, parent: 'custom-blueprint-root' });
  expect(await root.boundingBox()).toEqual({ x: 0, y: 0, width: 1360, height: 900 });
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(page.locator(action('close'))).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Normal mode' })).toHaveAttribute('href', '/?project=demo');
  await expect(page.getByRole('link', { name: 'Blueprint mode' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText('Blueprint sessions', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New session', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(root).toBeVisible();
  await page.evaluate(() => controller.close());
  await expect(root).toBeHidden();
  expect(await root.evaluate(element => element.open)).toBe(false);
  await page.evaluate(() => controller.open());
  await expect(root).toBeVisible();
  expect(errors).toEqual([]);
});

test('page mode selects each session once after its snapshot and ignores refreshes and late reads', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  expect(await page.evaluate(() => ({ ids: selectedSnapshots.map(snapshot => snapshot.id), changes: selectionChanges }))).toEqual({ ids: ['alpha'], changes: ['alpha'] });
  await page.evaluate(async () => {
    externalUpdate('alpha', { title: 'Remote revision' });
    await controller.refresh();
    await controller.select('alpha');
    await controller.read();
    backend.holdRead = 'beta';
  });
  await page.locator('[data-blueprint="beta"]').click();
  await expect.poll(() => page.evaluate(() => backend.held.length)).toBe(1);
  expect(await page.evaluate(() => selectionChanges)).toEqual(['alpha', 'beta']);
  await page.locator('[data-blueprint="alpha"]').click();
  await page.evaluate(() => { backend.holdRead = null; backend.held.splice(0).forEach(reply => reply()); });
  await page.locator('[data-blueprint="beta"]').click();
  await expect.poll(() => page.evaluate(() => selectedSnapshots.map(snapshot => snapshot.id))).toEqual(['alpha', 'alpha', 'beta']);
  expect(await page.evaluate(() => selectionChanges)).toEqual(['alpha', 'beta', 'alpha', 'beta']);
  expect(await page.evaluate(() => selectedSnapshots.at(-1).nodes.length)).toBe(2);
  await expect(page.locator('[data-panel="conversation"]')).toBeVisible();
  await expect(page).toHaveURL(/session=beta/);
  expect(errors).toEqual([]);
});

test('page mode exposes a stable conversation slot and leaves embedded chat forms and controls alone', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  await page.evaluate(() => {
    window.chatHost = controller.conversationHost();
    window.chatSubmits = 0;
    chatHost.innerHTML = '<main id="main-panel"><form><textarea aria-label="Chat message" data-scope="chat" data-field="message">Keep my message</textarea><button data-action="close">Send chat</button><section data-panel="chat-detail">Chat detail</section></form></main>';
    chatHost.querySelector('form').addEventListener('submit', event => { chatSubmits += 1; event.preventDefault(); });
    controller.renderAll();
    controller.showTab('blueprint');
    controller.showTab('conversation');
  });
  await expect(page.getByLabel('Chat message')).toHaveValue('Keep my message');
  await expect(page.getByLabel('Chat message')).toBeEnabled();
  await expect(page.getByText('Chat detail', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Send chat' }).click();
  expect(await page.evaluate(() => chatSubmits)).toBe(1);
  await expect(page.locator('#blueprint-dialog')).toBeVisible();
  await page.evaluate(async () => { externalUpdate('alpha', { title: 'Refreshed' }); await controller.refresh(); });
  expect(await page.evaluate(() => chatHost === controller.conversationHost())).toBe(true);
  await expect(page.locator('#main-panel')).toHaveCount(1);
  await expect(page.locator('iframe')).toHaveCount(0);
  await page.evaluate(() => controller.designerState(false, 'Conversation failed. Retry Design conversation.'));
  await expect(page.locator('[data-role="conversation-status"]')).toContainText('Conversation failed');
  await expect(page.locator('[data-role="conversation-host"]')).toBeHidden();
  await page.evaluate(() => controller.designerState(true));
  await expect(page.getByLabel('Chat message')).toBeVisible();
  expect(errors).toEqual([]);
});

test('page mode serializes conversation callbacks and retries designer failures without closing', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  await page.evaluate(() => {
    window.chatCalls = [];
    window.activeChats = 0;
    window.maxActiveChats = 0;
    controller.options.onSelect = async snapshot => {
      activeChats += 1;
      maxActiveChats = Math.max(maxActiveChats, activeChats);
      chatCalls.push(snapshot.id);
      if (snapshot.id === 'beta') await new Promise(resolve => { window.releaseChat = resolve; });
      controller.conversationHost().textContent = `Conversation ${snapshot.id}`;
      if (controller.id === snapshot.id) controller.designerState(true);
      activeChats -= 1;
    };
  });
  await page.locator('[data-blueprint="beta"]').click();
  await expect.poll(() => page.evaluate(() => chatCalls)).toEqual(['beta']);
  await page.locator('[data-blueprint="alpha"]').click();
  await expect(page.locator('[data-role="conversation-host"]')).toBeHidden();
  expect(await page.evaluate(() => chatCalls)).toEqual(['beta']);
  await page.evaluate(() => releaseChat());
  await expect.poll(() => page.evaluate(() => chatCalls)).toEqual(['beta', 'alpha']);
  expect(await page.evaluate(() => maxActiveChats)).toBe(1);
  await expect(page.locator('[data-role="conversation-host"]')).toHaveText('Conversation alpha');
  await page.evaluate(() => { backend.designerFails = true; });
  await page.locator(action('view-inspector')).click();
  await page.locator(action('tab-blueprint')).click();
  await page.locator(action('designer')).click();
  await expect(page.locator('[data-role="conversation-status"]')).toContainText('Designer unavailable');
  await expect(page.locator('[data-panel="conversation"]')).toBeVisible();
  await expect(page.locator('#blueprint-dialog')).toBeVisible();
  await page.evaluate(() => { backend.designerFails = false; });
  await page.locator(action('designer')).click();
  await expect(page.locator('[data-role="conversation-host"]')).toBeVisible();
  await expect(page.locator('#blueprint-dialog')).toBeVisible();
  expect(await page.evaluate(() => designerCalls.map(snapshot => snapshot.id))).toEqual(['alpha']);
  expect(errors).toEqual([]);
});

test('page mode restores the URL session on reload and reports a missing initial id without fallback', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true, initialId: 'beta' });
  expect(await page.evaluate(() => selectedSnapshots.map(snapshot => snapshot.id))).toEqual(['beta']);
  await page.reload();
  await page.evaluate(() => controller.open());
  await expect.poll(() => page.evaluate(() => selectedSnapshots.map(snapshot => snapshot.id))).toEqual(['beta']);
  await page.evaluate(async () => { controller.options.initialId = 'missing-session'; await controller.reopen(); await controller.refresh(); });
  await expect(page.locator('.bp-status')).toContainText('missing-session');
  await expect(page.locator('.bp-status')).toContainText('not found');
  expect(await page.evaluate(() => ({ id: controller.id, snapshot: controller.snapshot, changes: selectionChanges, selected: selectedSnapshots.map(snapshot => snapshot.id), errors: reported }))).toMatchObject({ id: null, snapshot: null, changes: ['beta'], selected: ['beta'], errors: [expect.stringContaining('missing-session')] });
  await page.locator('[data-blueprint="alpha"]').click();
  await expect.poll(() => page.evaluate(() => selectedSnapshots.map(snapshot => snapshot.id))).toEqual(['beta', 'alpha']);
  await expect(page).toHaveURL(/session=alpha/);
  expect(errors).toEqual([]);
});

test('page mode project picker callback can reopen or force open and releases project subscriptions', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  expect(await page.evaluate(() => ({ parent: controller.dialog.parentElement.id, bindings: pickerBindings }))).toEqual({ parent: 'blueprint-page-root', bindings: [{ input: 'Project directory', suggestions: 'blueprint-project-suggestions' }] });
  await expect(page.getByRole('link', { name: 'Normal mode' })).toHaveAttribute('href', '/');
  await page.evaluate(() => {
    const other = structuredClone(backend.blueprints[0]);
    Object.assign(other, { id: 'other-session', project: '/workspace/other', title: 'Other project design' });
    backend.blueprints.push(other);
    backend.history[other.id] = { 1: structuredClone(other) };
    window.oldCanvas = controller.cy;
  });
  await page.locator('.bp-project-picker > summary').click();
  await page.getByLabel('Project directory', { exact: true }).fill('  /workspace/other  ');
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect.poll(() => page.evaluate(() => selectedSnapshots.at(-1)?.id)).toBe('other-session');
  expect(await page.evaluate(() => ({ paths: projectChanges, destroyed: oldCanvas.destroyed(), project: backend.subscribedProject, actions: backend.requests.map(request => request.params.request.action) }))).toEqual({ paths: ['/workspace/other'], destroyed: true, project: '/workspace/other', actions: ['subscribe', 'list', 'read', 'unsubscribe', 'subscribe', 'list', 'read'] });
  await page.locator('.bp-project-picker > summary').click();
  await expect(page.getByLabel('Project directory', { exact: true })).toHaveValue('/workspace/other');
  await expect(page.locator('[data-blueprint="alpha"]')).toHaveCount(0);
  await page.evaluate(async () => { projectDirectory = '/workspace/demo'; await controller.open(true); });
  await expect.poll(() => page.evaluate(() => selectedSnapshots.at(-1)?.id)).toBe('alpha');
  await page.evaluate(() => { backend.projectFails = true; });
  await page.locator('.bp-project-picker > summary').click();
  await page.getByLabel('Project directory', { exact: true }).fill('/unavailable');
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect(page.locator('.bp-status')).toHaveText('Project unavailable');
  await expect(page.getByRole('button', { name: 'Open project', exact: true })).toBeEnabled();
  await page.evaluate(() => controller.destroy());
  expect(await page.evaluate(() => pickerCleanups)).toBe(1);
  await expect.poll(() => page.evaluate(() => backend.subscribedProject)).toBeNull();
  expect(errors).toEqual([]);
});

test('page mode opens its project form without a selected project or RPC calls', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true, project: '' });
  await expect(page.locator('.bp-status')).toContainText('Choose a project directory');
  expect(await page.evaluate(() => backend.requests)).toEqual([]);
  await page.getByLabel('Project directory', { exact: true }).fill('/workspace/demo');
  await page.getByRole('button', { name: 'Open project', exact: true }).click();
  await expect.poll(() => page.evaluate(() => selectedSnapshots.map(snapshot => snapshot.id))).toEqual(['alpha']);
  expect(errors).toEqual([]);
});

test('normal mode navigation bypasses both the toggle modal and direct open without duplicate navigation', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => {
    const options = controller.options;
    controller.destroy();
    window.navigationCalls = 0;
    controller = new CodexBlueprint.Controller({ ...options, navigate: () => { navigationCalls += 1; } });
    document.querySelector('#blueprint-toggle').onclick = () => { navigationCalls += 1; };
  });
  await expect.poll(() => page.evaluate(() => backend.subscribedProject)).toBeNull();
  const count = await page.evaluate(() => backend.requests.length);
  await page.locator('#blueprint-toggle').click();
  await page.evaluate(() => controller.open(true));
  expect(await page.evaluate(() => ({ navigationCalls, count: backend.requests.length, open: controller.dialog.open }))).toEqual({ navigationCalls: 2, count, open: false });
  await expect(page.locator('#blueprint-dialog')).toBeHidden();
  expect(errors).toEqual([]);
});

test('page mode onSelect does not block refreshes or reveal the welcome composer before designerState is ready', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  await page.evaluate(async () => {
    controller.conversationHost().innerHTML = '<main><button>Start ordinary session</button></main>';
    controller.options.onSelect = () => { controller.designerState(false, 'Opening design conversation…'); };
    await controller.select('beta');
  });
  await expect(page.locator('[data-role="conversation-status"]')).toHaveText('Opening design conversation…');
  await expect(page.getByRole('button', { name: 'Start ordinary session' })).toBeHidden();
  expect(await page.evaluate(() => controller.reading)).toBe(0);
  await page.evaluate(async () => {
    controller.options.onSelect = async () => { await new Promise(resolve => { window.finishDesigner = resolve; }); };
    await controller.select('alpha');
    externalUpdate('alpha', { title: 'Updated while conversation opens' });
    await controller.refresh();
  });
  await expect(page.locator('[data-blueprint="alpha"]')).toContainText('Updated while conversation opens');
  await expect(page.locator('[data-role="conversation-host"]')).toBeHidden();
  expect(await page.evaluate(() => controller.conversationHost().inert)).toBe(true);
  await page.evaluate(() => { finishDesigner(); controller.designerState(true); });
  await expect(page.locator('[data-role="conversation-host"]')).toBeVisible();
  expect(await page.evaluate(() => controller.conversationHost().inert)).toBe(false);
  expect(errors).toEqual([]);
});

test('page mode new session automatically selects its snapshot and opens its own conversation', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  await page.getByLabel('New blueprint title', { exact: true }).fill('Independent design session');
  await page.getByRole('button', { name: 'Create blueprint', exact: true }).click();
  await expect.poll(() => page.evaluate(() => selectedSnapshots.map(snapshot => snapshot.id))).toEqual(['alpha', 'created-2']);
  expect(await page.evaluate(() => ({ changes: selectionChanges, snapshot: selectedSnapshots.at(-1) }))).toMatchObject({ changes: ['alpha', 'created-2'], snapshot: { id: 'created-2', title: 'Independent design session', nodes: [] } });
  await expect(page.locator('[data-panel="conversation"]')).toBeVisible();
  await expect(page).toHaveURL(/session=created-2/);
  expect(errors).toEqual([]);
});

test('page mode hides the ordinary shell and constrains embedded chat while inspector tabs switch freely', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  await page.evaluate(() => {
    const shell = document.createElement('div');
    shell.className = 'app-shell';
    shell.textContent = 'Ordinary sessions';
    document.body.append(shell);
    controller.conversationHost().innerHTML = `<main class="main-panel"><header class="topbar"><div class="thread-heading"><div><strong>Blueprint design thread</strong><small>Project path</small></div></div><div class="topbar-controls"><label class="select-control"><select aria-label="Chat model"><option>Default model</option></select></label>${'<button class="icon-button" type="button">·</button>'.repeat(10)}</div></header><section class="conversation-area"><div class="conversation">${'<p>Conversation transcript line</p>'.repeat(60)}</div></section><section class="composer-wrap"><form class="composer"><textarea aria-label="Design message">Session draft</textarea><div class="composer-toolbar"><button type="submit">Send design message</button></div></form></section></main>`;
    controller.designerState(true);
  });
  await expect(page.getByText('Ordinary sessions', { exact: true })).toBeHidden();
  const geometry = await page.evaluate(() => {
    const host = controller.conversationHost();
    const panel = host.querySelector('.main-panel');
    const conversation = host.querySelector('.conversation');
    return {
      rootHeight: document.querySelector('#blueprint-page-root').getBoundingClientRect().height,
      hostHeight: host.clientHeight, panelHeight: panel.clientHeight,
      hostWidth: host.clientWidth, panelWidth: panel.clientWidth,
      scrolls: conversation.scrollHeight > conversation.clientHeight,
      overflow: panel.scrollWidth > panel.clientWidth,
    };
  });
  expect(geometry.rootHeight).toBe(900);
  expect(geometry.panelHeight).toBeGreaterThan(300);
  expect(Math.abs(geometry.panelHeight - geometry.hostHeight)).toBeLessThanOrEqual(1);
  expect(geometry.panelWidth).toBeLessThanOrEqual(geometry.hostWidth);
  expect(geometry.scrolls).toBe(true);
  expect(geometry.overflow).toBe(false);
  await expect(page.getByRole('button', { name: 'Send design message' })).toBeInViewport();
  await chooseNode(page);
  await expect(page.getByLabel('Design message')).toBeHidden();
  await page.locator(action('view-agents')).click();
  await expect(page.getByLabel('Design message')).toHaveValue('Session draft');
  await expect(page.getByRole('button', { name: 'Send design message' })).toBeInViewport();
  expect(errors).toEqual([]);
});

test('page mode invalidates the previous conversation before reading a different session even if the read fails', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  await page.evaluate(() => {
    backend.failRead = 'beta';
    const change = controller.options.onSelectionChange;
    controller.options.onSelectionChange = id => {
      change(id);
      window.invalidatedBeforeRead = !backend.requests.some(request => request.params.request.action === 'read' && request.params.request.id === id);
    };
  });
  await page.locator('[data-blueprint="beta"]').click();
  await expect(page.locator('.bp-status')).toHaveText('Session read failed');
  expect(await page.evaluate(() => ({ changes: selectionChanges, selected: selectedSnapshots.map(snapshot => snapshot.id), invalidated: invalidatedBeforeRead, hidden: controller.conversationHost().hidden }))).toEqual({ changes: ['alpha', 'beta'], selected: ['alpha'], invalidated: true, hidden: true });
  await page.evaluate(async () => { backend.failRead = null; await controller.refresh(); });
  await expect.poll(() => page.evaluate(() => selectedSnapshots.map(snapshot => snapshot.id))).toEqual(['alpha', 'beta']);
  expect(await page.evaluate(() => selectionChanges)).toEqual(['alpha', 'beta']);
  expect(errors).toEqual([]);
});

test('page mode global controls slot keeps existing settings and theme controls usable outside the ordinary shell', async ({ page }) => {
  const errors = await setup(page, true, { pageMode: true });
  await page.evaluate(() => {
    const shell = document.createElement('div');
    shell.className = 'app-shell';
    shell.innerHTML = '<div class="sidebar-footer-actions"><button type="button" class="icon-button" id="settings-button" aria-label="Global settings" data-action="close">⚙</button><button type="button" class="icon-button" id="theme-toggle" aria-label="Change theme">◐</button></div><div class="connection-state">Connected</div>';
    document.body.append(shell);
    window.settingsClicks = 0;
    document.querySelector('#settings-button').onclick = () => { settingsClicks += 1; };
    document.querySelector('#theme-toggle').onclick = () => { document.documentElement.dataset.theme = 'dark'; };
    const host = controller.globalControlsHost();
    window.controlsHost = host;
    host.append(shell.querySelector('.sidebar-footer-actions'), shell.querySelector('.connection-state'));
  });
  await expect(page.getByRole('button', { name: 'Global settings' })).toBeVisible();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Global settings' }).click();
  expect(await page.evaluate(() => settingsClicks)).toBe(1);
  await page.getByRole('button', { name: 'Change theme' }).click();
  await expect(page.locator('#blueprint-dialog')).toHaveCSS('background-color', 'rgb(23, 23, 23)');
  await page.locator('[data-blueprint="beta"]').click();
  expect(await page.evaluate(() => controlsHost === controller.globalControlsHost())).toBe(true);
  await expect(page.locator('#blueprint-dialog')).toBeVisible();
  expect(errors).toEqual([]);
});

test('page mode notifications preserve drafts and viewport and stop on close', async ({ page }) => {
  await page.clock.install();
  const errors = await setup(page, true, { pageMode: true });
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Page draft');
  await page.evaluate(() => {
    window.pageCanvas = controller.cy;
    controller.cy.viewport({ zoom: 1.2, pan: { x: 28, y: -13 } });
    externalUpdate('alpha', { node: { id: 'second', title: 'Live page update' } });
    controller.updated({ project: '/workspace/demo', id: 'alpha', revision: 2, resyncRequired: false });
  });
  await page.clock.runFor(20);
  await expect(page.locator('[data-node="second"]')).toContainText('Live page update');
  await expect(page.locator(nodeField('goal'))).toHaveValue('Page draft');
  expect(await page.evaluate(() => ({ same: controller.cy === pageCanvas, zoom: controller.cy.zoom(), pan: controller.cy.pan(), selected: selectedSnapshots.length }))).toEqual({ same: true, zoom: 1.2, pan: { x: 28, y: -13 }, selected: 1 });
  await page.evaluate(() => controller.close());
  await expect.poll(() => page.evaluate(() => backend.subscribedProject)).toBeNull();
  const count = await page.evaluate(() => backend.requests.length);
  await page.clock.runFor(60000);
  expect(await page.evaluate(() => ({ count: backend.requests.length, destroyed: pageCanvas.destroyed(), aborted: controller.sessionAbort.signal.aborted }))).toEqual({ count, destroyed: true, aborted: true });
  await page.evaluate(() => controller.open());
  await chooseNode(page);
  await expect(page.locator(nodeField('goal'))).toHaveValue('Page draft');
  expect(errors).toEqual([]);
});

test('studio empty state prioritizes the canvas and offers working session and project actions', async ({ page }, testInfo) => {
  const errors = await setup(page, false, { pageMode: true });
  await expect(page.locator('.bp-inspector')).toBeHidden();
  await expect(page.locator('.bp-project-form')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'A clear plan starts here' })).toBeVisible();
  const canvas = await page.locator('.bp-canvas').boundingBox();
  expect(canvas.height).toBeGreaterThan(700);
  expect(canvas.width).toBeGreaterThan(1000);
  await page.screenshot({ path: testInfo.outputPath('studio-welcome.png') });
  await page.locator(action('choose-project')).click();
  await expect(page.getByLabel('Project directory', { exact: true })).toBeFocused();
  await page.locator(action('empty-new')).click();
  await page.getByLabel('New blueprint title', { exact: true }).fill('New plan');
  await page.getByRole('button', { name: 'Create blueprint', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Describe your workflow' })).toBeVisible();
  await page.locator(action('empty-add')).click();
  await expect(page.locator(nodeField('title'))).toHaveValue('Untitled task');
  expect(errors).toEqual([]);
});

test('studio panels reopen without losing chat, unsaved details or the graph viewport', async ({ page }, testInfo) => {
  const errors = await setup(page, true, { pageMode: true });
  await page.evaluate(() => {
    controller.conversationHost().innerHTML = '<main><textarea aria-label="Design draft">Preserve my draft</textarea></main>';
    window.savedHost = controller.conversationHost();
    controller.cy.viewport({ zoom: 0.8, pan: { x: 50, y: 40 } });
  });
  await page.getByRole('button', { name: 'Close panel', exact: true }).click();
  await expect(page.locator('.bp-inspector')).toBeHidden();
  await page.getByRole('button', { name: 'Toggle sessions', exact: true }).click();
  await expect(page.locator('.bp-navigation')).toBeHidden();
  await page.getByRole('button', { name: 'Toggle sessions', exact: true }).click();
  await expect(page.locator('.bp-navigation')).toBeVisible();
  await page.getByRole('button', { name: 'Design chat', exact: true }).click();
  await expect(page.getByLabel('Design draft', { exact: true })).toHaveValue('Preserve my draft');
  await chooseNode(page);
  await page.locator(nodeField('goal')).fill('Unfinished task details');
  await page.getByRole('button', { name: 'Close panel', exact: true }).click();
  await page.getByRole('button', { name: 'Toggle details', exact: true }).click();
  await expect(page.locator(nodeField('goal'))).toHaveValue('Unfinished task details');
  expect(await page.evaluate(() => ({ sameHost: savedHost === controller.conversationHost(), zoom: controller.cy.zoom(), pan: controller.cy.pan() }))).toEqual({ sameHost: true, zoom: 0.8, pan: { x: 50, y: 40 } });
  await page.screenshot({ path: testInfo.outputPath('studio-task-details.png') });
  await page.locator(action('tab-connections')).click();
  await expect(page.getByLabel('Dependency from', { exact: true })).toBeVisible();
  expect(await page.locator('.bp-main .bp-dependencies').count()).toBe(0);
  await page.getByLabel('Dependency from', { exact: true }).selectOption('first');
  await page.getByLabel('Dependency to', { exact: true }).selectOption('second');
  await page.getByRole('button', { name: 'Add dependency', exact: true }).click();
  await page.locator(action('save')).click();
  await expect(page.locator('.bp-status')).toHaveText('Draft saved.');
  expect(await page.evaluate(() => backend.blueprints[0].edges)).toEqual([{ from: 'first', to: 'second' }]);
  await page.locator('.bp-document-menu > summary').click();
  await page.locator(action('publish')).click();
  await expect(page.locator('[data-role="revision"]')).toContainText('Published r3');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; controller.setInspector(false); });
  await page.locator(action('fit')).click();
  expect(await page.evaluate(() => controller.cy.zoom())).toBeLessThanOrEqual(1.2);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: testInfo.outputPath('studio-dark-graph.png') });
  expect(errors).toEqual([]);
});

test('studio mobile panels overlay the canvas without overflowing the viewport', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await setup(page, true, { pageMode: true });
  await expect(page.locator('.bp-navigation')).toBeHidden();
  await page.getByRole('button', { name: 'Close panel', exact: true }).click();
  await page.getByRole('button', { name: 'Toggle sessions', exact: true }).click();
  await expect(page.locator('.bp-navigation')).toBeVisible();
  await page.locator('[data-blueprint="beta"]').click();
  await expect(page.locator('.bp-navigation')).toBeHidden();
  await expect(page.locator('.bp-inspector')).toBeVisible();
  await page.locator(action('view-inspector')).click();
  await page.locator(action('tab-node')).click();
  const inspector = await page.locator('.bp-inspector').boundingBox();
  expect(inspector.x).toBeGreaterThanOrEqual(0);
  expect(inspector.y).toBeGreaterThan(0);
  expect(inspector.x + inspector.width).toBeLessThanOrEqual(390);
  expect(inspector.y + inspector.height).toBeLessThanOrEqual(844);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.screenshot({ path: testInfo.outputPath('studio-mobile-panel.png') });
  await page.getByRole('button', { name: 'Close panel', exact: true }).click();
  await expect(page.locator('.bp-inspector')).toBeHidden();
  const canvas = await page.locator('.bp-canvas').boundingBox();
  expect(canvas.width).toBe(390);
  expect(canvas.height).toBeGreaterThan(650);
  await page.screenshot({ path: testInfo.outputPath('studio-mobile-canvas.png') });
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.getByRole('button', { name: 'Toggle sessions', exact: true }).click();
  await page.getByRole('button', { name: 'Toggle details', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.bp-navigation')).toBeHidden();
  await expect(page.locator('.bp-inspector')).toBeHidden();
  expect(errors).toEqual([]);
});
