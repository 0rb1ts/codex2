import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.afterEach(async ({ page }) => {
  await expect(page.locator('.toast.error').filter({ hasText: /Cannot (set|read)|is not (defined|a function)/ })).toHaveCount(0);
});

async function setup(page) {
  const errors = [];
  const branches = {};
  page.on('pageerror', error => errors.push(error.message));
  await page.route('http://127.0.0.1:4178/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (name === 'api/branches') {
      if (route.request().method() === 'DELETE') {
        const threadId = new URL(route.request().url()).searchParams.get('threadId');
        delete branches[threadId];
        for (const link of Object.values(branches)) if (link.parentId === threadId) link.kind = 'independent';
        return route.fulfill({ status: 204 });
      }
      if (route.request().method() === 'POST') {
        const link = route.request().postDataJSON();
        branches[link.threadId] = link;
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ json: branches });
    }
    if (!['index.html', 'app.js', 'agents.js', 'transcript.js', 'diff-view.js', 'vendor.js', 'style.css'].includes(name)) return route.fulfill({ status: 404, body: '' });
    const body = await readFile(new URL(`../../static/${name}`, import.meta.url));
    await route.fulfill({ body, contentType: name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.addInitScript(() => {
    const thread = id => ({ id, name: `Session ${id}`, cwd: '/workspace/demo', updatedAt: Date.now() / 1000 });
    const turns = Array.from({ length: 18 }, (_, i) => ({ id: `history-${i}`, status: 'completed', items: [
      { id: `user-${i}`, type: 'userMessage', content: [{ type: 'text', text: `Question ${i}: inspect this implementation.` }] },
      { id: `assistant-${i}`, type: 'agentMessage', text: `Response ${i}\n\nA short explanation with **bold text**, \`inline code\` and a list.\n\n- First observation\n- Second observation` },
    ] }));
    const projectTurn = (turn, itemsView) => {
      if (itemsView !== 'summary') return { ...turn, itemsView: 'full' };
      const firstUser = turn.items.find(item => item.type === 'userMessage');
      const finalAgent = [...turn.items].reverse().find(item => item.type === 'agentMessage');
      return { ...turn, itemsView: 'summary', items: [firstUser, finalAgent].filter(Boolean) };
    };
    window.top.mockBackend ||= JSON.parse(sessionStorage.getItem('mockBackend') || 'null') || { histories: { a: turns, b: [] }, forks: [] };
    const { histories, forks } = window.top.mockBackend;
    class MockSocket extends EventTarget {
      constructor() {
        super(); this.readyState = 1; window.mockSocket = this;
        this.requests = []; this.held = [];
        setTimeout(() => this.dispatchEvent(new Event('open')), 0);
      }
      emit(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
      reply(request, result, error) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: request.id, result, error }) })); }
      send(raw) {
        const request = JSON.parse(raw);
        this.requests.push(request);
        if (request.id == null) return;
        if (window.mockErrors?.[request.method]) { queueMicrotask(() => this.reply(request, null, { message: window.mockErrors[request.method] })); return; }
        if (window.mockHoldMethods?.includes(request.method)) { this.held.push(request); return; }
        if (['turn/start', 'turn/steer', 'turn/interrupt'].includes(request.method)) { this.held.push(request); return; }
        let result = {};
        if (request.method === 'account/read') result = window.mockAccountResponse || { account: null, requiresOpenaiAuth: false };
        if (request.method === 'configRequirements/read') result = { requirements: window.mockLoginRequirements || null };
        if (request.method === 'account/login/start') {
          result = window.mockLoginResponse || { type: 'apiKey' };
          if (result.type === 'apiKey') window.mockAccountResponse = { account: { type: 'apiKey' }, requiresOpenaiAuth: true };
        }
        if (request.method === 'account/login/cancel') result = { status: 'canceled' };
        if (request.method === 'account/logout') window.mockAccountResponse = { account: null, requiresOpenaiAuth: true };
        // Reference-backed forks have no preview and are omitted by real thread/list.
        if (request.method === 'thread/list') result = { data: request.params.archived ? forks.filter(row => row.path?.includes('/archived_sessions/')) : [thread('a'), thread('b')] };
        if (request.method === 'thread/loaded/list') result = { data: forks.map(row => row.id) };
        if (request.method === 'thread/list' && window.mockListPages) result = window.mockListPages[request.params.cursor || 'first'] || { data: [] };
        if (request.method === 'thread/list' && request.params.cwd) result = { data: (window.mockDirectoryThreads || [thread('a'), thread('b')]).filter(row => row.cwd === request.params.cwd) };
        if (request.method === 'thread/list' && request.params.sourceKinds?.includes('subAgentThreadSpawn')) {
          if (window.top.mockAgentRejectAncestor && request.params.ancestorThreadId) return queueMicrotask(() => this.reply(request, null, { message: 'unknown field ancestorThreadId' }));
          if (window.top.mockAgentListError) return queueMicrotask(() => this.reply(request, null, { message: window.top.mockAgentListError }));
          result = window.top.mockAgentPages?.[`${request.params.archived ? 'archived' : 'active'}:${request.params.cursor || 'first'}`]
            || { data: (window.top.mockBackend.agents || []).filter(row => Boolean(row.path?.includes('/archived_sessions/')) === request.params.archived) };
        }
        if (request.method === 'thread/search') result = { data: [thread('a'), thread('b')].map(thread => ({ thread, snippet: thread.name })) };
        if (request.method === 'model/list') result = { data: [{ id: 'test-model', model: 'test-model', displayName: 'Test model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] };
        if (request.method === 'thread/resume') {
          const source = histories[request.params.threadId] || [];
          const limit = request.params.initialTurnsPage?.limit || source.length;
          const selected = window.mockHonorItemsView ? source.slice(-limit) : source;
          const data = window.mockHonorItemsView
            ? selected.map(turn => projectTurn(turn, request.params.initialTurnsPage?.itemsView)).reverse()
            : [...source].reverse();
          result = { thread: forks.find(row => row.id === request.params.threadId) || window.top.mockBackend.agents?.find(row => row.id === request.params.threadId) || thread(request.params.threadId), model: 'test-model', initialTurnsPage: { data, nextCursor: window.mockHonorItemsView ? (source.length > limit ? String(source.length - limit) : null) : request.params.threadId === 'a' ? 'older' : null } };
          if (window.top.mockAgentResumeErrors?.[request.params.threadId]) return queueMicrotask(() => this.reply(request, null, { message: window.top.mockAgentResumeErrors[request.params.threadId] }));
        }
        if (request.method === 'thread/resume' && window.mockResumeId) result.thread = { ...result.thread, id: window.mockResumeId };
        if (request.method === 'thread/read') result = { thread: forks.find(row => row.id === request.params.threadId) || window.top.mockBackend.agents?.find(row => row.id === request.params.threadId) || thread(request.params.threadId) };
        if (request.method === 'thread/fork') {
          const fork = { ...thread(`fork-${forks.length + 1}`), forkedFromId: request.params.threadId, path: `/codex/sessions/fork-${forks.length + 1}.jsonl` };
          const source = histories[request.params.threadId] || [];
          const cut = request.params.beforeTurnId || request.params.lastTurnId;
          histories[fork.id] = cut ? source.slice(0, source.findIndex(turn => turn.id === cut) + (request.params.lastTurnId ? 1 : 0)) : [...source];
          forks.push(fork);
          result = { thread: fork };
        }
        if (request.method === 'thread/start') {
          const created = { ...thread(`new-${forks.length + 1}`), cwd: request.params.cwd };
          histories[created.id] = [];
          forks.push(created);
          result = { thread: created };
        }
        if (request.method === 'thread/name/set') {
          const fork = forks.find(row => row.id === request.params.threadId);
          if (fork) fork.name = request.params.name;
        }
        if (['thread/archive', 'thread/unarchive'].includes(request.method)) {
          const fork = forks.find(row => row.id === request.params.threadId);
          if (fork) fork.path = `/codex/${request.method === 'thread/archive' ? 'archived_sessions' : 'sessions'}/${fork.id}.jsonl`;
        }
        if (request.method === 'thread/delete') {
          const index = forks.findIndex(row => row.id === request.params.threadId);
          if (index >= 0) forks.splice(index, 1);
          delete histories[request.params.threadId];
        }
        if (request.method === 'thread/revert') {
          const source = histories[request.params.threadId];
          histories[request.params.threadId] = source.slice(0, source.findIndex(turn => turn.id === request.params.beforeTurnId));
          result = { thread: thread(request.params.threadId) };
        }
        if (request.method === 'thread/turns/list') {
          if (window.mockHonorItemsView || window.top.mockBackend.agents?.some(agent => agent.id === request.params.threadId)) {
            const source = histories[request.params.threadId] || [];
            const end = Number(request.params.cursor || source.length);
            const start = Math.max(0, end - (request.params.limit || 40));
            result = { data: source.slice(start, end).map(turn => projectTurn(turn, request.params.itemsView)).reverse(), nextCursor: start > 0 ? String(start) : null };
          } else result = { data: [{ id: 'oldest', status: 'completed', items: [{ id: 'oldest-message', type: 'agentMessage', text: 'Earlier history\n\n'.repeat(20) }] }] };
        }
        if (request.method === 'thread/items/list') {
          const source = histories[request.params.threadId] || [];
          const all = request.params.turnId
            ? (source.find(turn => turn.id === request.params.turnId)?.items || []).map(item => ({ turnId: request.params.turnId, item }))
            : source.flatMap(turn => turn.items.map(item => ({ turnId: turn.id, item })));
          const start = Number(request.params.cursor || 0);
          const end = Math.min(all.length, start + (request.params.limit || 100));
          result = { data: all.slice(start, end), nextCursor: end < all.length ? String(end) : null };
        }
        sessionStorage.setItem('mockBackend', JSON.stringify(window.top.mockBackend));
        queueMicrotask(() => this.reply(request, result));
      }
      close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    }
    window.WebSocket = MockSocket;
  });
  await page.goto('http://127.0.0.1:4178/');
  await page.locator('[data-thread-id="a"]').click();
  await expect(page.locator('.chat-assistant')).toHaveCount(18);
  return errors;
}

async function emit(page, method, params) {
  await page.evaluate(({ method, params }) => window.mockSocket.emit(method, params), { method, params: { threadId: 'a', turnId: 'live', ...params } });
}

async function send(page, text = 'Please investigate') {
  await page.locator('#composer-input').fill(text);
  await page.locator('#send-turn').click();
}

async function seedAgents(page) {
  await page.evaluate(() => {
    const agent = (id, parentThreadId, agentNickname, agentRole, canAcceptDirectInput = true) => ({
      id, parentThreadId, agentNickname, agentRole, canAcceptDirectInput, source: { subAgent: { thread_spawn: { parent_thread_id: parentThreadId, depth: 1 } } },
      cwd: '/workspace/demo', model: 'test-model', reasoningEffort: 'high', status: { type: 'idle' }, updatedAt: Date.now() / 1000,
    });
    mockBackend.agents = [agent('agent-1', 'a', 'Atlas', 'explorer'), agent('agent-2', 'a', 'Nova', 'reviewer', false), agent('agent-3', 'agent-1', 'Lin', 'worker'), agent('agent-old', 'a', 'Retired', 'worker'), agent('other-agent', 'b', 'Other', 'explorer')];
    mockBackend.agents.find(agent => agent.id === 'agent-old').path = '/codex/archived_sessions/old.jsonl';
    const nested = mockBackend.agents.find(agent => agent.id === 'agent-3');
    nested.parentThreadId = null;
    for (const agent of mockBackend.agents) mockBackend.histories[agent.id] = [{ id: `${agent.id}-turn`, status: 'completed', items: [
      { id: `${agent.id}-task`, type: 'userMessage', content: [{ type: 'text', text: `Task for ${agent.agentNickname}` }] },
      { id: `${agent.id}-reasoning`, type: 'reasoning', summary: ['Inspect the implementation'] },
      { id: `${agent.id}-tool`, type: 'commandExecution', command: 'rg pattern', status: 'completed', aggregatedOutput: 'Agent tool output' },
      { id: `${agent.id}-answer`, type: 'agentMessage', text: `${agent.agentNickname} result` },
    ] }];
  });
}

test('Agents discovers paginated descendants and keeps them out of ordinary sessions', async ({ page }) => {
  const errors = await setup(page);
  await seedAgents(page);
  await page.evaluate(() => {
    const agents = mockBackend.agents;
    window.mockAgentPages = {
      'active:first': { data: [agents[2], agents[4]], nextCursor: 'agents-page-2' },
      'active:agents-page-2': { data: [agents[0], agents[1]] },
      'archived:first': { data: [agents[3]] },
    };
  });
  await page.locator('#agents-toggle').click();
  await expect(page.locator('#agents-tree .agent-row')).toHaveCount(4);
  await expect(page.locator('#agents-tree')).not.toContainText('Other');
  await expect(page.locator('[data-agent-id="agent-3"].agent-row')).toHaveCSS('padding-left', '28px');
  await expect(page.locator('#agents-count')).toHaveText('4');
  await expect(page.locator('#thread-list')).not.toContainText('Atlas');
  const requests = await page.evaluate(() => mockSocket.requests);
  expect(requests.filter(request => request.method === 'thread/list' && request.params.sourceKinds).some(request => request.params.cursor === 'agents-page-2')).toBe(true);
  expect(requests.filter(request => request.method === 'thread/resume' && request.params.threadId.startsWith('agent-'))).toHaveLength(0);
  expect(requests.filter(request => request.method === 'thread/fork')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('Agents opens real child conversations and streams tools and thinking without changing the parent', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await seedAgents(page);
  await page.locator('#composer-input').fill('Parent draft');
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  const child = page.frameLocator('#agent-frame');
  await expect(child.locator('.chat-assistant')).toContainText('Atlas result');
  await expect(child.locator('#composer-input')).toBeEnabled();
  await child.locator('details.chat-work > summary').click();
  await expect(child.locator('.chat-reasoning')).toContainText('Inspect the implementation');
  await child.locator('details.chat-tool-details > summary').click();
  await expect(child.locator('.chat-tool')).toContainText('Agent tool output');
  const frame = page.frames().find(frame => frame.url().includes('pane=agent'));
  await frame.evaluate(() => {
    mockSocket.emit('turn/started', { threadId: 'agent-1', turn: { id: 'agent-live', status: 'inProgress', items: [] } });
    mockSocket.emit('item/started', { threadId: 'agent-1', turnId: 'agent-live', item: { id: 'agent-stream', type: 'agentMessage', text: '' } });
    mockSocket.emit('item/agentMessage/delta', { threadId: 'agent-1', turnId: 'agent-live', itemId: 'agent-stream', delta: 'Live child output' });
  });
  await expect(child.locator('.chat-assistant')).toContainText(['Atlas result', 'Live child output']);
  await expect(page.locator('#agent-selection-meta')).toContainText('Working');
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  await expect(page.locator('#composer-input')).toHaveValue('Parent draft');
  await expect(page.locator('#run-state')).toBeHidden();
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/fork'))).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath('agents-desktop.png') });
  expect(errors).toEqual([]);
});

test('Agents tabs preserve drafts and closing a tab only releases its viewer', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  const child = page.frameLocator('#agent-frame');
  await child.locator('#composer-input').fill('Atlas draft');
  await page.locator('#agents-tree [data-agent-id="agent-3"]').click();
  await expect(child.locator('.chat-assistant')).toContainText('Lin result');
  await child.locator('#composer-input').fill('Lin draft');
  await page.locator('#agent-tabs [data-agent-id="agent-1"]').click();
  await expect(child.locator('#composer-input')).toHaveValue('Atlas draft');
  await page.locator('#agent-tabs [data-close-agent="agent-1"]').click();
  await expect(child.locator('#composer-input')).toHaveValue('Lin draft');
  await page.locator('#agent-tabs [data-close-agent="agent-3"]').click();
  await expect(page.locator('#agent-frame')).toHaveAttribute('src', 'about:blank');
  await expect(page.locator('#agents-tree .agent-row')).toHaveCount(4);
  expect(await page.evaluate(() => mockSocket.requests.filter(request => ['thread/delete', 'thread/archive', 'turn/interrupt'].includes(request.method)))).toHaveLength(0);
});

test('Agents respects parent-owned input and can stop the selected running agent', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-2"]').click();
  const child = page.frameLocator('#agent-frame');
  await expect(child.locator('#composer-input')).toBeDisabled();
  await expect(child.locator('#agent-input-note')).toContainText('receives tasks from its parent');
  const frame = page.frames().find(frame => frame.url().includes('pane=agent'));
  await frame.evaluate(() => mockSocket.emit('turn/started', { threadId: 'agent-2', turn: { id: 'nova-live', status: 'inProgress', items: [] } }));
  await expect(child.locator('#stop-turn')).toBeEnabled();
  await child.locator('#stop-turn').click();
  expect(await frame.evaluate(() => mockSocket.held.find(request => request.method === 'turn/interrupt').params)).toEqual({ threadId: 'agent-2', turnId: 'nova-live' });
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'turn/interrupt'))).toHaveLength(0);
});

test('Agents can inspect unloaded history when a parent-owned child cannot resume', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.evaluate(() => { window.mockAgentResumeErrors = { 'agent-2': 'cannot resume an unloaded multi-agent v2 sub-agent through its parent' }; });
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-2"]').click();
  const child = page.frameLocator('#agent-frame');
  await expect(child.locator('.chat-assistant')).toContainText('Nova result');
  await expect(child.locator('#agent-input-note')).toContainText('Saved history');
  await expect(child.locator('#composer-input')).toBeDisabled();
  await expect(page.locator('#agent-frame')).toBeVisible();
});

test('Agents tracks live spawn, approval, completion and deleted states without adding sessions', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.evaluate(() => {
    const agent = { ...mockBackend.agents[0], id: 'agent-new', agentNickname: 'Echo', status: { type: 'active', activeFlags: [] } };
    mockBackend.agents.push(agent);
    mockSocket.emit('thread/started', { thread: agent });
    mockSocket.emit('thread/status/changed', { threadId: 'agent-new', status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
  });
  await expect(page.locator('#agents-tree [data-agent-id="agent-new"]')).toContainText('Approval required');
  await expect(page.locator('#thread-list')).not.toContainText('Echo');
  await emit(page, 'turn/completed', { threadId: 'agent-new', turn: { id: 'echo-turn', status: 'completed', items: [] } });
  await expect(page.locator('#agents-tree [data-agent-id="agent-new"]')).toContainText('Completed');
  await emit(page, 'thread/deleted', { threadId: 'agent-new' });
  await expect(page.locator('#agents-tree [data-agent-id="agent-new"]')).toBeDisabled();
});

test('Agents supports old list servers, shows discovery errors and retries', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.evaluate(() => { window.mockAgentRejectAncestor = true; });
  await page.locator('#agents-toggle').click();
  await expect(page.locator('#agents-tree .agent-row')).toHaveCount(4);
  await page.evaluate(() => { window.mockAgentListError = 'Agent listing unavailable'; });
  await page.locator('#refresh-agents').click();
  await expect(page.locator('#agents-discovery-status')).toHaveText('Agent listing unavailable');
  await expect(page.locator('#agents-tree .agent-row')).toHaveCount(4);
  await page.evaluate(() => { window.mockAgentListError = null; });
  await page.locator('#refresh-agents').click();
  await expect(page.locator('#agents-discovery-status')).toBeEmpty();
});

test('Agents restores tabs across projects and reload without mixing parent trees', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  await expect(page.frameLocator('#agent-frame').locator('.chat-assistant')).toContainText('Atlas result');
  await page.locator('#thread-list [data-thread-id="b"]').click();
  await expect(page.locator('#agents-pane')).toBeHidden();
  await page.locator('#agents-toggle').click();
  await expect(page.locator('#agents-tree .agent-row')).toHaveCount(1);
  await expect(page.locator('#agents-tree')).toContainText('Other');
  await page.locator('#thread-list [data-thread-id="a"]').click();
  await expect(page.locator('#agents-pane')).toBeVisible();
  await expect(page.frameLocator('#agent-frame').locator('.chat-assistant')).toContainText('Atlas result');
  await page.reload();
  await page.locator('#thread-list [data-thread-id="a"]').click();
  await expect(page.locator('#agents-pane')).toBeVisible();
  await expect(page.locator('#agent-tabs [data-agent-id="agent-1"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.frameLocator('#agent-frame').locator('.chat-assistant')).toContainText('Atlas result');
});

test('Agents and question forks have separate tabs and share one split at a time', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  await expect(page.locator('#agent-frame')).toBeVisible();
  await page.locator('[data-entry="assistant-17"] [data-history-action="ask"]').click();
  await expect(page.locator('#question-frame')).toBeVisible();
  await expect(page.locator('#agents-pane')).toBeHidden();
  await page.locator('#agents-toggle').click();
  await expect(page.locator('#question-pane')).toBeHidden();
  await expect(page.locator('#agent-tabs [data-agent-id="agent-1"]')).toHaveCount(1);
  await expect(page.locator('#agent-frame')).toBeVisible();
  expect(await page.evaluate(() => mockBackend.forks.length)).toBe(1);
});

test('Agents handles stale child messages, reconnect and narrow layouts', async ({ page }, testInfo) => {
  await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  await expect(page.locator('#agent-frame')).toBeVisible();
  const previousToken = await page.evaluate(() => agentsView.token);
  await page.locator('#agents-tree [data-agent-id="agent-3"]').click();
  const child = page.frameLocator('#agent-frame');
  await expect(child.locator('.chat-assistant')).toContainText('Lin result');
  const frame = page.frames().find(frame => frame.url().includes('pane=agent'));
  await frame.evaluate(token => window.parent.postMessage({ type: 'codex:pane-error', paneToken: token, threadId: 'agent-1', error: 'stale error' }, location.origin), previousToken);
  await expect(page.locator('#agent-view-status')).toBeHidden();
  await frame.evaluate(() => mockSocket.close());
  await expect(child.locator('#connection-label')).toHaveText('Connected', { timeout: 10000 });
  await expect(child.locator('.chat-assistant')).toContainText('Lin result');
  await page.setViewportSize({ width: 900, height: 844 });
  await page.locator('#agents-divider').focus();
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('#agents-divider')).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(page.locator('#agents-divider')).toHaveAttribute('aria-valuenow', '45');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#sidebar-toggle').click();
  await expect(page.locator('#agents-pane')).toBeVisible();
  await expect(page.locator('.main-panel')).toBeHidden();
  await expect.poll(() => page.locator('.sidebar').evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('agents-mobile.png') });
});

test('Agents can attach context to the parent without sending or forking', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  await page.locator('#agent-ask-parent').click();
  await expect(page.locator('#question-context summary')).toHaveText('Selected agent');
  await expect(page.locator('#question-context blockquote')).toContainText('Thread: agent-1');
  expect(await page.evaluate(() => mockSocket.requests.filter(request => ['thread/fork', 'turn/start', 'turn/steer'].includes(request.method)))).toHaveLength(0);
});

test('Agents opens from a spawn record and its command without creating a fork', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await emit(page, 'item/completed', { item: { id: 'agent-spawn-record', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', senderThreadId: 'a', receiverThreadIds: ['agent-1'], agentsStates: { 'agent-1': { status: 'running' } } } });
  await page.locator('#work-view-toggle').click();
  await page.locator('[data-entry="agent-spawn-record"] .chat-tool-details > summary').click();
  await page.locator('[data-entry="agent-spawn-record"] [data-agent-open="agent-1"]').click();
  await expect(page.frameLocator('#agent-frame').locator('.chat-assistant')).toContainText('Atlas result');
  await page.locator('#close-agents').click();
  await send(page, '/agents');
  await expect(page.locator('#agents-pane')).toBeVisible();
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/fork'))).toHaveLength(0);
});

test('API key login saves through app-server without storing the key in the browser', async ({ page }) => {
  const errors = await setup(page);
  await page.locator('#account-button').click();
  await page.locator('#login-api-key').fill('sk-web-test-secret');
  await page.getByRole('button', { name: 'Save key', exact: true }).click();
  await expect(page.locator('#account-name')).toHaveText('API key');
  await expect(page.locator('.auth-status')).toHaveText('API key saved.');
  await expect(page.locator('#login-api-key')).toHaveValue('');
  const result = await page.evaluate(() => ({
    request: window.mockSocket.requests.find(request => request.method === 'account/login/start'),
    saved: JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
  }));
  expect(result.request.params).toEqual({ type: 'apiKey', apiKey: 'sk-web-test-secret' });
  expect(result.saved).not.toContain('sk-web-test-secret');
  expect(errors).toEqual([]);
});

test('ChatGPT login displays a safe link and completes from the matching notification', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => {
    window.mockLoginResponse = { type: 'chatgpt', loginId: 'browser-login', authUrl: 'https://auth.openai.com/test-login' };
  });
  await page.locator('#account-button').click();
  await page.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
  await expect(page.locator('#login-auth-link')).toHaveAttribute('href', 'https://auth.openai.com/test-login');
  await expect(page.locator('#login-auth-link')).toHaveAttribute('rel', 'noopener noreferrer');
  await emit(page, 'account/login/completed', { loginId: 'another-login', success: true });
  await expect(page.locator('.auth-pending')).toBeVisible();
  await page.evaluate(() => {
    window.mockAccountResponse = { account: { type: 'chatgpt', email: 'person@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
  });
  await emit(page, 'account/login/completed', { loginId: 'browser-login', success: true });
  await expect(page.locator('#account-name')).toHaveText('person@example.com');
  await expect(page.locator('.auth-pending')).toHaveCount(0);
  await expect(page.locator('.auth-status')).toHaveText('Signed in.');
  expect(errors).toEqual([]);
});

test('device sign-in survives closing the account dialog and can be canceled', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.mockAccountResponse = { account: { type: 'chatgpt', email: 'old@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
    window.mockLoginResponse = { type: 'chatgptDeviceCode', loginId: 'device-login', verificationUrl: 'https://auth.openai.com/device', userCode: 'ABCD-EFGH' };
  });
  await page.locator('#account-button').click();
  await expect(page.locator('.auth-current')).toContainText('old@example.com');
  await page.getByRole('button', { name: 'Use a device code', exact: true }).click();
  await expect(page.locator('.auth-device-code')).toHaveText('ABCD-EFGH');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('#account-button').click();
  await expect(page.locator('.auth-device-code')).toHaveText('ABCD-EFGH');
  await page.getByRole('button', { name: 'Cancel sign-in', exact: true }).click();
  await expect(page.locator('.auth-pending')).toHaveCount(0);
  await expect(page.locator('.auth-status')).toHaveText('Sign-in canceled.');
  expect(await page.evaluate(() => window.mockSocket.requests.find(request => request.method === 'account/login/cancel').params)).toEqual({ loginId: 'device-login' });
});

test('login completion arriving before the start response is retained', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockHoldMethods = ['account/login/start']; });
  await page.locator('#account-button').click();
  await page.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
  await expect(page.locator('.auth-status')).toHaveText('Please wait…');
  await page.evaluate(() => {
    window.mockAccountResponse = { account: { type: 'chatgpt', email: 'fast@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
    window.mockSocket.emit('account/login/completed', { loginId: 'fast-login', success: true });
    window.mockSocket.reply(window.mockSocket.held.find(request => request.method === 'account/login/start'), { type: 'chatgpt', loginId: 'fast-login', authUrl: 'https://auth.openai.com/test-login' });
  });
  await expect(page.locator('#account-name')).toHaveText('fast@example.com');
  await expect(page.locator('.auth-pending')).toHaveCount(0);
  await expect(page.locator('.auth-status')).toHaveText('Signed in.');
});

test('sign-in failures and rejected API keys stay visible without keeping the key', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockErrors = { 'account/login/start': 'API key login is disabled by policy.' }; });
  await page.locator('#account-button').click();
  await page.locator('#login-api-key').fill('sk-rejected');
  await page.getByRole('button', { name: 'Save key', exact: true }).click();
  await expect(page.locator('.account-dialog [role="alert"]')).toContainText('disabled by policy');
  await expect(page.locator('#login-api-key')).toHaveValue('');
  await page.evaluate(() => {
    window.mockErrors = {};
    window.mockLoginResponse = { type: 'chatgpt', loginId: 'failed-login', authUrl: 'https://auth.openai.com/test-login' };
  });
  await page.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
  await expect(page.locator('.auth-pending')).toBeVisible();
  await emit(page, 'account/login/completed', { loginId: 'failed-login', success: false, error: 'Login timed out' });
  await expect(page.locator('.account-dialog [role="alert"]')).toHaveText('Login timed out');
  await expect(page.getByRole('button', { name: 'Continue with ChatGPT', exact: true })).toBeEnabled();
});

test('app-server policy disables forbidden login methods', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.mockLoginRequirements = { allowed_login_methods: ['chatgpt'] };
    window.mockSocket.emit('account/updated', { authMode: null });
  });
  await page.locator('#account-button').click();
  await expect(page.locator('#login-api-key')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Save key', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Continue with ChatGPT', exact: true })).toBeEnabled();
});

test('external account changes refresh the sidebar and sign-out requires confirmation', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.mockAccountResponse = { account: { type: 'chatgpt', email: 'cli@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
    window.mockSocket.emit('account/updated', { authMode: 'chatgpt' });
  });
  await expect(page.locator('#account-name')).toHaveText('cli@example.com');
  await page.locator('#account-button').click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign out?' })).toBeVisible();
  expect(await page.evaluate(() => window.mockSocket.requests.filter(request => request.method === 'account/logout').length)).toBe(0);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('#account-name')).toHaveText('Sign in');
  await expect(page.locator('.auth-status')).toHaveText('Signed out.');
  await expect(page.locator('#backend-notice')).toContainText('Sign in to use Codex.');
  await expect(page.locator('#backend-notice')).toBeVisible();
});

test('no daemon shows connection instructions, disables login, and recovers on reconnect', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => window.mockSocket.close());
  await expect(page.locator('#backend-notice')).toContainText('codex app-server daemon start');
  await page.locator('#account-button').click();
  await expect(page.getByRole('button', { name: 'Continue with ChatGPT', exact: true })).toBeDisabled();
  await expect(page.locator('#login-api-key')).toBeDisabled();
  await expect(page.locator('#connection-label')).toHaveText('Connected', { timeout: 10000 });
  await expect(page.getByRole('button', { name: 'Continue with ChatGPT', exact: true })).toBeEnabled();
  await expect(page.locator('#backend-notice')).toBeHidden();
  expect(errors).toEqual([]);
});

test('custom provider without OpenAI auth does not require sign-in or start a login', async ({ page }) => {
  await setup(page);
  await expect(page.locator('#backend-notice')).toBeHidden();
  await page.locator('#account-button').click();
  await expect(page.locator('#login-panel')).toContainText('does not require OpenAI sign-in');
  expect(await page.evaluate(() => window.mockSocket.requests.filter(request => request.method === 'account/login/start').length)).toBe(0);
});

test('unsafe app-server login URLs are rejected', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockLoginResponse = { type: 'chatgpt', loginId: 'unsafe', authUrl: 'javascript:alert(1)' }; });
  await page.locator('#account-button').click();
  await page.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
  await expect(page.locator('.account-dialog [role="alert"]')).toHaveText('Invalid sign-in URL from app-server.');
  await expect(page.locator('#login-auth-link')).toHaveCount(0);
});

test('record questions open a child pane immediately and leave the parent intact', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.locator('#composer-input').fill('Parent draft');
  await page.locator('[data-entry="assistant-16"]').getByRole('button', { name: 'Ask in split view', exact: true }).click();
  await expect(page.locator('#question-pane')).toBeVisible();
  await expect(page.locator('#history-form')).toHaveCount(0);
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  await expect(page.locator('.toast').filter({ hasText: /Fork opened|已切换到独立会话/ })).toHaveCount(0);
  await expect(page.locator('#composer-input')).toHaveValue('Parent draft');
  const child = page.frameLocator('#question-frame');
  await expect(child.locator('#composer-input')).toBeVisible();
  await expect(child.locator('.chat-assistant')).toHaveCount(17);
  await expect(child.locator('#question-context')).toContainText('Response 16');
  expect(await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'turn/start'))).toEqual([]);
  await child.locator('#composer-input').fill('Why this approach?');
  await child.locator('#send-turn').click();
  const request = await page.evaluate(() => mockSocket.requests.find(r => r.method === 'thread/fork'));
  expect(request.params).toMatchObject({ threadId: 'a', lastTurnId: 'history-16', deferGoalContinuation: true });
  const childFrame = page.frames().find(frame => frame.url().includes('pane=question'));
  const sent = await childFrame.evaluate(() => mockSocket.held[0]);
  expect(sent.params.threadId).toBe('fork-1');
  expect(sent.params.input[0].text).toContain('Response 16');
  expect(sent.params.input[0].text).toContain('Why this approach?');
  expect(sent.params.input[0].text).not.toContain('Response 17');
  await childFrame.evaluate(() => {
    mockSocket.emit('turn/completed', { threadId: 'fork-1', turn: { id: 'branch-turn', status: 'completed', items: [] } });
    mockSocket.reply(mockSocket.held[0], { turn: { id: 'branch-turn', status: 'completed', items: [] } });
  });
  await expect(page.locator('.branch-row[data-thread-id="fork-1"]')).toBeVisible();
  await expect(page.locator('.chat-assistant')).toHaveCount(18);
  await page.screenshot({ path: testInfo.outputPath('question-branch-desktop.png') });
  const links = await page.evaluate(() => fetch('/api/branches').then(response => response.json()));
  expect(links['fork-1']).toMatchObject({ parentId: 'a', itemId: 'assistant-16', kind: 'question' });
  await child.locator('#composer-input').fill('Child draft');
  await page.locator('#close-question-pane').click();
  await expect(page.locator('#question-pane')).toBeHidden();
  await expect(page.locator('.chat-assistant')).toHaveCount(18);
  await expect(page.locator('#composer-input')).toHaveValue('Parent draft');
  await page.locator('#show-branches').click();
  await page.locator('.modal-dialog [data-thread-id="fork-1"]').click();
  await expect(child.locator('#composer-input')).toHaveValue('Child draft');
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  expect(await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'thread/fork').length)).toBe(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
  await expect.poll(() => page.locator('.sidebar').evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(child.locator('#send-turn')).toBeVisible();
  const modelRight = await page.locator('#model-select').evaluate(node => node.getBoundingClientRect().right);
  const themeLeft = await page.locator('#theme-toggle').evaluate(node => node.getBoundingClientRect().left);
  expect(modelRight).toBeLessThanOrEqual(themeLeft + 1);
  await page.screenshot({ path: testInfo.outputPath('question-branch-mobile.png'), animations: 'disabled' });
  await emit(page, 'thread/deleted', { threadId: 'fork-1' });
  await expect(page.locator('#branch-bar')).toBeHidden();
  expect(await page.evaluate(() => fetch('/api/branches').then(response => response.json()))).toEqual({});
  expect(errors).toEqual([]);
});

test('record actions ask in the current session or open a split, using icon-only controls', async ({ page }) => {
  await setup(page);
  const record = page.locator('[data-entry="assistant-16"]');
  const current = record.getByRole('button', { name: 'Ask in this session', exact: true });
  const split = record.getByRole('button', { name: 'Ask in split view', exact: true });
  await expect(record.locator('.record-actions button')).toHaveCount(2);
  await expect(current).toHaveText('');
  await expect(split).toHaveText('');
  await expect(current).toHaveAttribute('title', 'Ask in this session');
  await expect(split).toHaveAttribute('title', 'Ask in split view');
  await expect(record.locator('[data-history-action="fork"]')).toHaveCount(0);

  await current.click();
  await expect(page.locator('#question-pane')).toBeHidden();
  await expect(page.locator('#question-context')).toBeVisible();
  await expect(page.locator('#question-context')).toContainText('Response 16');
  await expect(page.locator('#composer-input')).toBeFocused();
  await page.locator('#composer-input').fill('Explain the tradeoff');
  await page.locator('#send-turn').click();
  const request = await page.evaluate(() => mockSocket.requests.find(row => row.method === 'turn/start'));
  expect(request.params.threadId).toBe('a');
  expect(request.params.input[0].text).toContain('Response 16');
  expect(request.params.input[0].text).toContain('Explain the tradeoff');
  await expect(page.locator('#question-context')).toBeHidden();
  expect(await page.evaluate(() => mockSocket.requests.filter(row => row.method === 'thread/fork'))).toEqual([]);
});

test('repeated record questions create sibling tabs with isolated drafts', async ({ page }, testInfo) => {
  await setup(page);
  const child = page.frameLocator('#question-frame');

  await page.locator('[data-entry="assistant-16"] [data-history-action="ask"]').click();
  await expect(child.locator('#composer-input')).toBeVisible();
  await child.locator('#composer-input').fill('Draft in first child');

  await page.locator('[data-entry="assistant-16"] [data-history-action="ask"]').click();
  await expect(child.locator('#composer-input')).toBeVisible();
  await expect(page.locator('.question-tab')).toHaveCount(2);
  await expect(page.locator('.question-tab').nth(1)).toHaveAttribute('aria-selected', 'true');
  await child.locator('#composer-input').fill('Draft in second child');

  await page.locator('.question-tab').nth(0).click();
  await expect(child.locator('#composer-input')).toHaveValue('Draft in first child');
  await page.locator('.question-tab').nth(1).click();
  await expect(child.locator('#composer-input')).toHaveValue('Draft in second child');

  await page.locator('[data-entry="assistant-17"] [data-history-action="ask"]').click();
  await expect(child.locator('#composer-input')).toBeVisible();
  await expect(page.locator('.question-tab')).toHaveCount(3);
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  await page.screenshot({ path: testInfo.outputPath('question-tabs-desktop.png'), animations: 'disabled' });
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/fork').map(request => request.params.lastTurnId))).toEqual(['history-16', 'history-16', 'history-17']);
  const links = await page.evaluate(() => fetch('/api/branches').then(response => response.json()));
  expect(Object.values(links).map(link => [link.parentId, link.itemId])).toEqual([
    ['a', 'assistant-16'],
    ['a', 'assistant-16'],
    ['a', 'assistant-17'],
  ]);

  await page.locator('.question-tab-item:has(.question-tab[aria-selected="true"]) .question-tab-close').click();
  await expect(page.locator('.question-tab')).toHaveCount(2);
  await expect(page.locator('#question-pane')).toBeVisible();
  await page.locator('#close-question-pane').click();
  await page.locator('#thread-list [data-thread-id="fork-3"]').click();
  await expect(child.locator('#composer-input')).toBeVisible();
  await expect(page.locator('.question-tab')).toHaveCount(3);
});

test('independent forks always use the current session state', async ({ page }) => {
  await setup(page);
  await send(page, '/fork Alternate implementation');
  await expect(page.locator('#history-form')).toHaveCount(0);
  await expect(page.locator('#thread-title')).toHaveText('Alternate implementation');
  await expect(page.locator('[data-thread-id="fork-1"]')).not.toHaveClass(/branch-row/);
  await expect(page.locator('#branch-bar')).toBeHidden();
  expect(await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'turn/start'))).toEqual([]);
  expect(await page.evaluate(() => fetch('/api/branches').then(response => response.json()))).toMatchObject({ 'fork-1': { kind: 'independent' } });
  await expect(page.locator('[data-history-action="fork"]')).toHaveCount(0);
  await page.locator('#fork-thread').click();
  await expect(page.locator('.chat-assistant')).toHaveCount(18);
  const forkRequests = await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'thread/fork'));
  expect(forkRequests).toHaveLength(2);
  expect(forkRequests.every(request => request.params.lastTurnId === undefined)).toBe(true);
  await expect(page.locator('.toast').filter({ hasText: '已切换到独立会话' }).last()).toBeVisible();
  await expect(page.locator('#question-pane')).toBeHidden();
});

test('unlisted forks survive list refresh and a full reload, including child ownership', async ({ page }) => {
  const errors = await setup(page);
  await send(page, '/fork Persistent independent');
  await expect(page.locator('#thread-title')).toHaveText('Persistent independent');
  await page.evaluate(() => refreshThreads());
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toBeVisible();
  await page.locator('[data-entry="assistant-16"] [data-history-action="ask"]').click();
  await expect(page.frameLocator('#question-frame').locator('#composer-input')).toBeVisible();
  await page.reload();
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toBeVisible();
  await expect(page.locator('#thread-list [data-thread-id="fork-2"]')).toHaveClass(/branch-row/);
  await page.locator('#thread-list [data-thread-id="fork-2"]').click();
  await expect(page.locator('#thread-title')).toHaveText('Persistent independent');
  await expect(page.frameLocator('#question-frame').locator('.chat-assistant')).toHaveCount(17);
  await page.locator('#close-question-pane').click();
  await page.locator('#thread-list [data-thread-id="fork-2"]').click();
  await expect(page.frameLocator('#question-frame').locator('#composer-input')).toBeVisible();
  expect(await page.evaluate(() => mockBackend.forks.length)).toBe(2);
  expect(errors).toEqual([]);
});

test('unlisted forks respect search, hidden projects, archives, deletion and project selection', async ({ page }) => {
  await setup(page);
  await send(page, '/fork Persistent independent');
  await expect(page.locator('#thread-title')).toHaveText('Persistent independent');
  await page.evaluate(async () => { state.search = 'does-not-match'; await refreshThreads(); });
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toHaveCount(0);
  await page.evaluate(async () => { state.search = 'persistent'; await refreshThreads(); });
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toBeVisible();
  await page.evaluate(() => setProjectHidden('/workspace/demo', true));
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toHaveCount(0);
  await page.evaluate(() => restoreProject('/workspace/demo'));
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toBeVisible();
  await page.evaluate(async () => { state.search = ''; await api('thread/archive', { threadId: 'fork-1' }); await refreshThreads(); });
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toHaveCount(0);
  await page.evaluate(async () => { state.archived = true; await refreshThreads(); });
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toBeVisible();
  await page.evaluate(async () => { await api('thread/unarchive', { threadId: 'fork-1' }); state.archived = false; await refreshThreads(); });
  await page.evaluate(() => deleteProjectSessions('/workspace/demo', 'demo'));
  await expect(page.locator('.bulk-delete-row')).toHaveCount(3);
  await page.evaluate(async () => { closeDialog(); await api('thread/delete', { threadId: 'fork-1' }); await forgetBranchLinks('fork-1'); await refreshThreads(); });
  await page.reload();
  await expect(page.locator('#connection-label')).toHaveText('Connected');
  await expect(page.locator('#thread-list [data-thread-id="fork-1"]')).toHaveCount(0);
});

test('split loading is independent of list refresh and optional naming', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockHoldMethods = ['thread/list']; window.mockErrors = { 'thread/name/set': 'Naming unavailable' }; });
  await page.locator('[data-entry="assistant-16"] [data-history-action="ask"]').click();
  await expect(page.locator('#question-pane')).toBeVisible();
  await expect(page.frameLocator('#question-frame').locator('#composer-input')).toBeVisible();
  await expect(page.locator('#thread-title')).toHaveText('Session a');
});

test('fork does not claim success when app-server resumes a different session', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockResumeId = 'a'; });
  await page.locator('#fork-thread').click();
  await expect(page.locator('#fork-operation')).toContainText('Fork created; opening failed');
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  await expect(page.locator('.toast').filter({ hasText: '已切换到独立会话' })).toHaveCount(0);
  await page.evaluate(() => { window.mockResumeId = null; });
  await page.locator('[data-fork-retry]').click();
  await expect(page.locator('#thread-title')).toHaveText('Fork of Session a');
  await expect(page.locator('.toast').filter({ hasText: '已切换到独立会话' })).toBeVisible();
  expect(await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'thread/fork').length)).toBe(1);
});

test('question panes isolate concurrent turns and fork into the main workspace only on explicit fork', async ({ page }, testInfo) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'parent-running', status: 'inProgress', items: [] } });
  await page.locator('[data-entry="assistant-16"] [data-history-action="ask"]').click();
  const child = page.frameLocator('#question-frame');
  await expect(child.locator('#composer-input')).toBeVisible();
  await expect(page.locator('#stop-turn')).toBeVisible();
  await expect(child.locator('#stop-turn')).toBeHidden();
  const frame = page.frames().find(frame => frame.url().includes('pane=question'));
  await child.locator('#composer-input').fill('Child question');
  await child.locator('#send-turn').click();
  await frame.evaluate(() => {
    mockSocket.emit('turn/started', { threadId: 'fork-1', turn: { id: 'child-running', status: 'inProgress', items: [] } });
    mockSocket.emit('item/agentMessage/delta', { threadId: 'fork-1', turnId: 'child-running', itemId: 'child-output', delta: 'Only in the child' });
    mockSocket.reply(mockSocket.held[0], { turn: { id: 'child-running', status: 'inProgress', items: [] } });
  });
  await expect(child.locator('#conversation')).toContainText('Only in the child');
  await expect(page.locator('#conversation')).not.toContainText('Only in the child');
  await child.locator('#stop-turn').click();
  const stop = await frame.evaluate(() => mockSocket.held.at(-1));
  expect(stop.params).toEqual({ threadId: 'fork-1', turnId: 'child-running' });
  expect(await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'turn/interrupt'))).toEqual([]);
  await frame.evaluate(() => {
    mockSocket.reply(mockSocket.held.at(-1), {});
    mockSocket.emit('turn/completed', { threadId: 'fork-1', turn: { id: 'child-running', status: 'interrupted', items: [] } });
  });
  await expect(child.locator('#stop-turn')).toBeHidden();
  await expect(page.locator('#stop-turn')).toBeVisible();
  await page.locator('#question-divider').focus();
  await page.locator('#question-divider').press('ArrowLeft');
  await expect(page.locator('#question-divider')).toHaveAttribute('aria-valuenow', '45');
  await page.locator('#theme-toggle').click();
  await expect(child.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: testInfo.outputPath('question-dark-desktop.png'), animations: 'disabled' });
  await child.locator('#composer-input').fill('/fork Independent experiment');
  await child.locator('#send-turn').click();
  await expect(page.locator('#thread-title')).toHaveText('Independent experiment');
  await expect(page.locator('#question-pane')).toBeHidden();
  const links = await page.evaluate(() => fetch('/api/branches').then(response => response.json()));
  expect(links['fork-2'].kind).toBe('independent');
});

test('closing an opening pane cancels navigation without reusing the completed child fork', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockHoldMethods = ['thread/fork']; });
  await page.locator('[data-entry="assistant-17"] [data-history-action="ask"]').click();
  await expect(page.locator('#question-pane-status')).toHaveText('Opening question branch...');
  await page.locator('#close-question-pane').click();
  await page.locator('#thread-list [data-thread-id="b"]').click();
  await page.locator('#composer-input').fill('Draft in B');
  await page.evaluate(() => {
    mockBackend.forks.push({ id: 'late-question', name: 'Question', cwd: '/workspace/demo' });
    mockBackend.histories['late-question'] = mockBackend.histories.a;
    mockSocket.reply(mockSocket.held[0], { thread: mockBackend.forks[0] });
  });
  await expect.poll(() => page.evaluate(() => Object.keys(state.branches).length)).toBe(1);
  await expect(page.locator('#question-pane')).toBeHidden();
  await expect(page.locator('#thread-title')).toHaveText('Session b');
  await expect(page.locator('#composer-input')).toHaveValue('Draft in B');
  await page.locator('#thread-list [data-thread-id="a"]').click();
  await page.evaluate(() => { window.mockHoldMethods = []; });
  await page.locator('[data-entry="assistant-17"] [data-history-action="ask"]').click();
  await expect(page.frameLocator('#question-frame').locator('#composer-input')).toBeVisible();
  expect(await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'thread/fork').length)).toBe(2);
  await expect(page.locator('.question-tab')).toHaveCount(2);
});

test('ask command prefills the child composer, supports retry, and never submits automatically', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockErrors = { 'thread/fork': 'Fork temporarily unavailable' }; });
  await send(page, '/ask Explain this result');
  await expect(page.locator('#question-pane-status')).toContainText('Fork temporarily unavailable');
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  await page.evaluate(() => { window.mockErrors = {}; });
  await page.locator('#question-pane-status button').click();
  const child = page.frameLocator('#question-frame');
  await expect(child.locator('#composer-input')).toHaveValue('Explain this result');
  await expect(page.locator('#composer-input')).toHaveValue('');
  const frame = page.frames().find(frame => frame.url().includes('pane=question'));
  expect(await frame.evaluate(() => mockSocket.requests.filter(r => r.method === 'turn/start'))).toEqual([]);
  await page.locator('#close-question-pane').click();
  await page.locator('#thread-list [data-thread-id="fork-1"]').click();
  await expect(child.locator('#composer-input')).toHaveValue('Explain this result');
  const reopened = page.frames().find(frame => frame.url().includes('pane=question'));
  await child.locator('#composer-input').fill('Keep this newer draft');
  await reopened.evaluate(() => {
    window.parent.postMessage({ type: 'codex:open-main', threadId: 'b', paneToken: 'stale' }, location.origin);
    mockSocket.close();
  });
  await expect(child.locator('#composer-input')).toBeDisabled();
  await expect(child.locator('#connection-label')).toHaveText('Connected', { timeout: 5000 });
  await expect(child.locator('#composer-input')).toHaveValue('Keep this newer draft');
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  await child.locator('#composer-input').fill('/new /workspace/fresh');
  await child.locator('#send-turn').click();
  await expect(page.locator('#thread-title')).toHaveText('Session new-2');
  await expect(page.locator('#question-pane')).toBeHidden();
});

test('rewind reverts in place, supports retries and restores the selected prompt', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockErrors = { 'thread/revert': 'Revert failed for test' }; });
  await page.locator('[data-entry="user-16"] [data-history-action="rewind"]').click();
  await expect(page.locator('.history-scope')).toContainText('Workspace files will not be reverted');
  await page.locator('#history-form [type="submit"]').click();
  await expect(page.locator('#history-error')).toContainText('Revert failed for test');
  await expect(page.locator('.chat-assistant')).toHaveCount(18);
  await page.evaluate(() => { window.mockErrors = {}; });
  await page.locator('#history-form [type="submit"]').click();
  await expect(page.locator('.chat-assistant')).toHaveCount(16);
  await expect(page.locator('#composer-input')).toHaveValue('Question 16: inspect this implementation.');
  const requests = await page.evaluate(() => mockSocket.requests);
  expect(requests.filter(r => r.method === 'thread/fork')).toHaveLength(0);
  expect(requests.filter(r => r.method === 'thread/revert')).toHaveLength(2);
  expect(requests.filter(r => r.method === 'thread/revert').at(-1).params).toEqual({ threadId: 'a', beforeTurnId: 'history-16' });
  await expect(page.locator('.branch-row')).toHaveCount(0);
  expect(await page.evaluate(() => fetch('/api/branches').then(response => response.json()))).toEqual({});
});

test('commands support navigation, arguments, errors and explicit slash text', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.commandCopy = text; } } }));
  const input = page.locator('#composer-input');
  await input.fill('/f');
  await expect(page.locator('#slash-menu [aria-selected="true"]')).toContainText('/fork');
  await input.press('Tab');
  await expect(input).toHaveValue('/fork ');
  await expect(page.locator('#slash-menu')).toHaveCount(0);
  await input.fill('/');
  await input.press('ArrowDown');
  await expect(page.locator('#slash-menu [aria-selected="true"]')).toContainText('/status');
  await input.press('Escape');
  await expect(input).toHaveValue('/');
  await send(page, '/rename A new name');
  await expect(page.locator('#thread-title')).toHaveText('A new name');
  expect(await page.evaluate(() => mockSocket.requests.find(r => r.method === 'thread/name/set').params.name)).toBe('A new name');
  await emit(page, 'thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 12345, inputTokens: 10000, outputTokens: 2345 }, last: {}, modelContextWindow: 200000 } });
  await send(page, '/status');
  await expect(page.locator('.session-status-grid')).toContainText('12,345');
  await expect(page.locator('.session-status-grid')).toContainText('test-model');
  await page.getByRole('button', { name: 'Close status' }).click();
  await send(page, '/pwd');
  await expect(page.locator('.toast').last()).toContainText('/workspace/demo');
  await send(page, '/copy');
  expect(await page.evaluate(() => window.commandCopy)).toContain('Response 17');
  await send(page, '/not-a-command');
  await expect(page.locator('.toast.error').last()).toContainText('Unknown command');
  await expect(input).toHaveValue('/not-a-command');
  expect(await page.evaluate(() => mockSocket.held.length)).toBe(0);
  await send(page, '//path is literal text');
  expect(await page.evaluate(() => mockSocket.held[0].params.input[0].text)).toBe('/path is literal text');
});

test('status content clicks stay open and context percentage uses last request usage', async ({ page }) => {
  await setup(page);
  await emit(page, 'thread/tokenUsage/updated', {
    tokenUsage: {
      total: { totalTokens: 10000000, inputTokens: 9000000, outputTokens: 1000000 },
      last: { totalTokens: 50000 },
      modelContextWindow: 200000,
    },
  });
  await send(page, '/status');
  const dialog = page.locator('.session-status-dialog');
  const resumesBeforeClick = await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/resume').length);
  await dialog.locator('.session-status-grid strong').first().click();
  await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/resume').length)).toBe(resumesBeforeClick);
  const total = dialog.locator('.session-status-grid > div').filter({ has: page.locator('span', { hasText: /^Total tokens$/ }) });
  await expect(total.locator('strong')).toHaveText('10,000,000 (25% context used)');
  await emit(page, 'thread/tokenUsage/updated', {
    tokenUsage: { total: { totalTokens: 10050000 }, last: { totalTokens: 100000 }, modelContextWindow: 200000 },
  });
  await expect(total.locator('strong')).toHaveText('10,050,000 (50% context used)');
  await total.click();
  await expect(dialog).toBeVisible();
  await emit(page, 'thread/tokenUsage/updated', {
    tokenUsage: { total: { totalTokens: 10050000 }, last: { totalTokens: 100000 }, modelContextWindow: null },
  });
  await expect(total.locator('strong')).toHaveText('10,050,000');
  await page.getByRole('button', { name: 'Close status' }).click();
  await expect(dialog).toHaveCount(0);
});

test('pending history requests cannot navigate away or overwrite another session draft', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockHoldMethods = ['thread/fork']; });
  await page.locator('#fork-thread').click();
  await expect(page.locator('#history-form')).toHaveCount(0);
  await expect(page.locator('#fork-operation')).toContainText('Forking session');
  await expect(page.locator('#fork-thread')).toBeDisabled();
  await page.locator('#thread-list [data-thread-id="b"]').click();
  await page.locator('#composer-input').fill('Unrelated draft');
  await page.evaluate(() => mockSocket.reply(mockSocket.held[0], { thread: { id: 'late-fork', cwd: '/workspace/demo' } }));
  await expect(page.locator('#fork-operation')).toContainText('Fork created');
  await expect(page.locator('#thread-title')).toHaveText('Session b');
  await expect(page.locator('#composer-input')).toHaveValue('Unrelated draft');
});

test('active turns block history mutations and controls stay neutral in both themes', async ({ page }, testInfo) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await expect(page.locator('#fork-thread')).toBeDisabled();
  await page.locator('[data-entry="user-17"] [data-history-action="rewind"]').click();
  await expect(page.locator('.toast.error')).toContainText('stop the turn first');
  expect(await page.evaluate(() => mockSocket.requests.filter(r => ['thread/fork', 'thread/revert'].includes(r.method)))).toEqual([]);
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    for (const selector of ['#new-thread', '.thread-row.selected', '.project-icon', '#send-turn']) {
      const colors = await page.locator(selector).first().evaluate(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color]);
      for (const color of colors) {
        const [r, g, b] = color.match(/\d+/g).map(Number);
        expect(r).toBe(g); expect(g).toBe(b);
      }
    }
    await page.screenshot({ path: testInfo.outputPath(`neutral-${theme}-desktop.png`) });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
    await expect.poll(() => page.locator('.sidebar').evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`neutral-${theme}-mobile.png`), animations: 'disabled' });
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.evaluate(() => document.body.classList.remove('sidebar-collapsed'));
  }
});

test('fork failures remain visible and opening retries reuse the created session', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockErrors = { 'thread/fork': 'Fork unavailable' }; });
  await page.locator('#fork-thread').click();
  await expect(page.locator('#fork-operation [role="alert"]')).toHaveText('Fork unavailable');
  await expect(page.locator('#history-form')).toHaveCount(0);
  await page.evaluate(() => { window.mockErrors = { 'thread/resume': 'Resume unavailable' }; });
  await page.locator('[data-fork-retry]').click();
  await expect(page.locator('#fork-operation')).toContainText('Fork created; opening failed');
  await expect(page.locator('[data-fork-retry]')).toHaveText('Open fork');
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  await page.evaluate(() => { window.mockErrors = {}; });
  await page.locator('[data-fork-retry]').click();
  await expect(page.locator('#thread-title')).toHaveText('Fork of Session a');
  await expect(page.locator('#fork-operation')).toBeHidden();
  expect(await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'thread/fork').length)).toBe(2);
});

test('failed optional naming does not block opening a successful fork', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockErrors = { 'thread/name/set': 'Naming unavailable' }; });
  await page.locator('#fork-thread').click();
  await expect(page.locator('#thread-title')).toHaveText('Session fork-1');
  await expect(page.locator('.chat-assistant')).toHaveCount(18);
  await expect(page.locator('.toast.error')).toContainText('name could not be saved');
  await expect(page.locator('#fork-operation')).toBeHidden();
  await expect(page.locator('#question-pane')).toBeHidden();
});

test('immediate send, single submission, echo reconciliation and late RPC after completion', async ({ page }) => {
  const errors = await setup(page);
  await expect(page.locator('#stop-turn')).toBeHidden();
  await expect(page.locator('#composer-context')).toBeHidden();
  await send(page);
  await expect(page.locator('#run-state-label')).toHaveText('Sending message');
  await expect(page.locator('.chat-user').last()).toContainText('Please investigate');
  expect(await page.evaluate(() => mockSocket.requests.filter(r => r.method === 'turn/start').length)).toBe(1);
  const request = await page.evaluate(() => mockSocket.held[0]);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await emit(page, 'item/completed', { item: { id: 'echo', clientId: request.params.clientUserMessageId, type: 'userMessage', content: request.params.input } });
  await expect(page.locator('.chat-user')).toHaveCount(19);
  await emit(page, 'turn/completed', { turn: { id: 'live', status: 'completed', items: [] } });
  await expect(page.locator('#run-state')).toBeHidden();
  await expect(page.locator('#stop-turn')).toBeHidden();
  await page.evaluate(() => mockSocket.reply(mockSocket.held[0], { turn: { id: 'live', status: 'inProgress', items: [] } }));
  await expect(page.locator('#run-state')).toBeHidden();
  expect(errors).toEqual([]);
});

test('work groups hide reasoning and tools, nested tools retain disclosure and output', async ({ page }) => {
  const errors = await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await emit(page, 'item/started', { item: { id: 'reason', type: 'reasoning', summary: [], content: ['raw private content'] } });
  await emit(page, 'item/reasoning/summaryTextDelta', { itemId: 'reason', summaryIndex: 0, delta: '**Inspecting rendering**' });
  await expect(page.locator('#run-state-detail')).toHaveText('Inspecting rendering');
  await expect(page.locator('.chat-reasoning')).toBeHidden();
  await page.locator('[data-work-turn="live"] > summary').click();
  await expect(page.locator('.chat-reasoning')).toHaveText('ThinkingInspecting rendering');
  await expect(page.locator('#conversation')).not.toContainText('raw private content');
  await emit(page, 'item/started', { item: { id: 'cmd', type: 'commandExecution', command: 'rg rendering src', status: 'inProgress', aggregatedOutput: 'src/view.js\n' } });
  const detail = page.locator('[data-entry="cmd"] details');
  await detail.locator('summary').click();
  await page.evaluate(() => { window.savedMessage = document.querySelector('[data-entry="assistant-17"] .chat-assistant'); });
  await emit(page, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'src/chat.js\n' });
  await expect(detail).toHaveAttribute('open', '');
  await expect(detail.locator('.chat-output')).toContainText('src/chat.js');
  expect(await page.evaluate(() => savedMessage === document.querySelector('[data-entry="assistant-17"] .chat-assistant'))).toBe(true);
  await emit(page, 'turn/plan/updated', { explanation: 'Fix rendering', plan: [{ step: 'Inspect UI', status: 'completed' }, { step: 'Verify scroll', status: 'inProgress' }] });
  await expect(page.locator('.chat-plan-steps li')).toHaveCount(2);
  expect(errors).toEqual([]);
});

test('global Working view expands intermediate text while tools stay folded', async ({ page }) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'expanded-one', status: 'inProgress', items: [] } });
  await emit(page, 'item/started', { turnId: 'expanded-one', item: { id: 'expanded-reason', type: 'reasoning', summary: [] } });
  await emit(page, 'item/reasoning/summaryTextDelta', { turnId: 'expanded-one', itemId: 'expanded-reason', summaryIndex: 0, delta: 'Inspecting the active turn' });
  await emit(page, 'item/agentMessage/delta', { turnId: 'expanded-one', itemId: 'expanded-note', delta: 'Intermediate commentary' });
  await emit(page, 'item/started', { turnId: 'expanded-one', item: { id: 'expanded-tool', type: 'commandExecution', command: 'npm test', status: 'inProgress' } });

  const toggle = page.locator('#work-view-toggle');
  const firstWork = page.locator('[data-work-turn="expanded-one"]');
  await expect(toggle).toHaveAttribute('title', 'Expand all Working sections');
  await expect(firstWork).not.toHaveAttribute('open', '');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(toggle).toHaveAttribute('title', 'Collapse all Working sections');
  await expect(firstWork).toHaveAttribute('open', '');
  await expect(page.locator('[data-entry="expanded-reason"]')).toBeVisible();
  await expect(page.locator('[data-entry="expanded-note"]')).toContainText('Intermediate commentary');
  await expect(page.locator('[data-entry="expanded-tool"] .chat-tool-details')).not.toHaveAttribute('open', '');
  expect(await page.evaluate(() => localStorage.getItem('codex.web.expandWorking'))).toBe('true');

  await emit(page, 'turn/completed', { turn: { id: 'expanded-one', status: 'completed', items: [] } });
  await emit(page, 'turn/started', { turn: { id: 'expanded-two', status: 'inProgress', items: [] } });
  await emit(page, 'item/started', { turnId: 'expanded-two', item: { id: 'second-reason', type: 'reasoning', summary: ['Second turn work'] } });
  const secondWork = page.locator('[data-work-turn="expanded-two"]');
  await expect(secondWork).toHaveAttribute('open', '');
  await secondWork.locator(':scope > summary').click();
  await expect(secondWork).toHaveAttribute('open', '');

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(firstWork).not.toHaveAttribute('open', '');
  await expect(secondWork).not.toHaveAttribute('open', '');
});

test('summary history hydrates whole turns with deduped bounded prefetch', async ({ page }) => {
  await setup(page);
  await page.evaluate(async () => {
    window.mockHonorItemsView = true;
    window.mockHoldMethods = ['thread/items/list'];
    mockBackend.histories.a = Array.from({ length: 5 }, (_, index) => ({
      id: `lazy-${index}`,
      status: 'completed',
      durationMs: 1000 + index,
      items: [
        { id: `lazy-user-${index}`, type: 'userMessage', content: [{ type: 'text', text: `Task ${index}` }] },
        { id: `lazy-reason-${index}`, type: 'reasoning', summary: [`Reasoning ${index}`] },
        { id: `lazy-tool-${index}`, type: 'commandExecution', command: `command-${index}`, status: 'completed', aggregatedOutput: `output-${index}` },
        { id: `lazy-answer-${index}`, type: 'agentMessage', phase: 'final_answer', text: `Answer ${index}` },
      ],
    }));
    await openThread('a');
  });

  await expect(page.locator('.chat-work')).toHaveCount(5);
  await expect(page.locator('[data-entry="lazy-answer-4"]')).toContainText('Answer 4');
  await expect(page.locator('[data-entry="lazy-tool-4"]')).toHaveCount(0);
  expect(await page.locator('[data-entry="lazy-answer-4"]').evaluate(node => getComputedStyle(node).contentVisibility)).toBe('visible');

  await page.locator('[data-work-turn="lazy-4"] > summary').click();
  await expect.poll(() => page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/items/list' && request.params.turnId === 'lazy-4').length)).toBe(1);
  await emit(page, 'item/agentMessage/delta', { turnId: 'lazy-4', itemId: 'newer-live-note', delta: 'Newer live commentary' });
  await page.evaluate(() => {
    const request = mockSocket.held.find(request => request.method === 'thread/items/list' && request.params.turnId === 'lazy-4');
    const turn = mockBackend.histories.a.find(turn => turn.id === 'lazy-4');
    mockSocket.reply(request, { data: turn.items.map(item => ({ turnId: turn.id, item })), nextCursor: null });
  });
  await expect(page.locator('[data-entry="lazy-tool-4"]')).toBeVisible();
  await expect(page.locator('[data-entry="newer-live-note"]')).toContainText('Newer live commentary');
  await expect(page.locator('[data-entry="lazy-tool-4"] .chat-tool-details')).not.toHaveAttribute('open', '');
  await expect(page.locator('[data-work-turn="lazy-4"] .chat-work-loading')).toHaveCount(0);

  await page.locator('#work-view-toggle').click();
  await expect.poll(() => page.evaluate(() => state.turnHydrationActive)).toBe(2);
  expect(await page.evaluate(() => state.turnHydrationQueue.length)).toBeGreaterThan(0);
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/items/list' && request.params.turnId === 'lazy-4').length)).toBe(1);
});

test('user message directory scans complete history and jumps to unloaded steers', async ({ page }, testInfo) => {
  await setup(page);
  await page.evaluate(async () => {
    window.mockHonorItemsView = true;
    mockBackend.histories.a = Array.from({ length: 125 }, (_, index) => ({
      id: `directory-${index}`,
      status: 'completed',
      items: [
        { id: `directory-user-${index}`, type: 'userMessage', content: [{ type: 'text', text: `Directory task ${index}` }] },
        ...(index === 2 ? [{ id: 'directory-steer-old', type: 'userMessage', content: [{ type: 'text', text: 'Old steer target' }] }] : []),
        ...(index === 114 ? [{ id: 'directory-steer-near', type: 'userMessage', content: [{ type: 'text', text: 'Near steer target' }] }] : []),
        { id: `directory-tool-${index}`, type: 'commandExecution', command: `command-${index}`, status: 'completed' },
        { id: `directory-answer-${index}`, type: 'agentMessage', phase: 'final_answer', text: `Directory answer ${index}` },
      ],
    }));
    await openThread('a');
  });

  await expect(page.locator('.chat-user')).toHaveCount(40);
  const heightBefore = await page.locator('#conversation').evaluate(node => node.scrollHeight);
  await page.locator('#message-index-toggle').click();
  await expect(page.locator('#user-message-index-status')).toHaveText('127 user messages');
  await page.screenshot({ path: testInfo.outputPath('user-message-index-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('user-message-index-mobile.png'), animations: 'disabled' });
  await page.locator('#user-message-index-search').fill('Near steer target');
  await page.locator('.user-message-index-item').click();
  await expect(page.locator('[data-entry="directory-steer-near"]')).toBeVisible();
  await expect(page.locator('[data-work-turn="directory-114"]')).toHaveAttribute('open', '');
  await expect(page.locator('[data-entry="directory-steer-near"]')).toBeInViewport();
  await page.evaluate(() => { renderConversation(true); document.querySelector('#conversation').style.paddingBottom = '24px'; });
  await expect(page.locator('[data-entry="directory-steer-near"]')).toBeInViewport();

  await page.setViewportSize({ width: 1360, height: 900 });
  await page.locator('#message-index-toggle').click();
  await expect(page.locator('#user-message-index-status')).toHaveText('127 user messages');
  await page.locator('#user-message-index-search').fill('Old steer target');
  await expect(page.locator('.user-message-index-item')).toHaveCount(1);
  await page.evaluate(() => { window.mockHoldMethods = ['thread/turns/list']; void loadOlderTurns(); });
  await page.locator('.user-message-index-item').click();
  await expect(page.locator('#user-message-index-status')).toHaveText('Loading message location');
  await page.evaluate(() => {
    window.mockHoldMethods = [];
    const request = mockSocket.held.find(request => request.method === 'thread/turns/list');
    const data = mockBackend.histories.a.slice(45, 85).map(turn => ({
      ...turn,
      itemsView: 'summary',
      items: [turn.items[0], turn.items.at(-1)],
    })).reverse();
    mockSocket.reply(request, { data, nextCursor: '45' });
  });

  await expect(page.locator('.user-message-index-dialog')).toHaveCount(0);
  const target = page.locator('[data-entry="directory-steer-old"]');
  await expect(target).toBeVisible();
  await expect(target).toBeInViewport();
  await expect(target.locator('.chat-steer')).toContainText('Old steer target');
  await expect(page.locator('[data-work-turn="directory-2"]')).toHaveAttribute('open', '');
  await expect(target).toHaveClass(/message-jump-highlight/);
  expect(await page.evaluate(() => mockSocket.requests.some(request => request.method === 'thread/turns/list' && request.params.cursor === '5'))).toBe(true);
  expect(await page.evaluate(() => mockSocket.requests.some(request => request.method === 'thread/items/list' && request.params.turnId === 'directory-2'))).toBe(true);
  const heightAfter = await page.locator('#conversation').evaluate(node => node.scrollHeight);
  expect(heightAfter).toBeGreaterThan(heightBefore);
  await page.evaluate(() => { renderConversation(true); document.querySelector('#conversation').style.paddingBottom = '36px'; });
  await expect(target).toBeInViewport();
});

test('resume proactively reads saved usage and live updates win over delayed reads', async ({ page }) => {
  await setup(page);
  const saved = { total: { totalTokens: 450, inputTokens: 400, outputTokens: 50 }, last: { totalTokens: 250 }, modelContextWindow: 200000 };
  let releaseRead;
  let shouldHold = false;
  await page.route('**/api/session-usage?**', async route => {
    if (shouldHold) await new Promise(resolve => { releaseRead = resolve; });
    await route.fulfill({ json: { tokenUsage: saved } });
  });
  await page.evaluate(async () => {
    mockBackend.forks.push({ id: 'a', name: 'Session a', cwd: '/workspace/demo', path: '/codex/sessions/a.jsonl' });
    await openThread('a');
  });
  await expect.poll(() => page.evaluate(() => runtimeFor().tokenUsage?.total.totalTokens)).toBe(450);
  await send(page, '/status');
  await expect(page.locator('.session-status-grid')).toContainText('200,000');
  await page.getByRole('button', { name: 'Close status' }).click();
  shouldHold = true;
  await page.evaluate(() => openThread('a'));
  await expect.poll(() => Boolean(releaseRead)).toBe(true);
  await emit(page, 'thread/tokenUsage/updated', { tokenUsage: { ...saved, total: { ...saved.total, totalTokens: 999 } } });
  releaseRead();
  await expect.poll(() => page.evaluate(() => runtimeFor().tokenUsage?.total.totalTokens)).toBe(999);
  expect(await page.evaluate(() => formatTokenCount(null))).toBe('Unavailable');
});

test('reading remains anchored through streaming and prepending; explicit follow resumes', async ({ page }) => {
  await setup(page);
  expect(await page.locator('#conversation').evaluate(n => n.scrollHeight - n.scrollTop - n.clientHeight)).toBeLessThan(3);
  await page.locator('#conversation').hover();
  await page.mouse.wheel(0, -550);
  await expect.poll(() => page.evaluate(() => transcript.follow)).toBe(false);
  const before = await page.locator('#conversation').evaluate(n => n.scrollTop);
  for (let i = 0; i < 4; i++) await emit(page, 'item/agentMessage/delta', { itemId: 'answer', delta: 'Streaming paragraph.\n\n'.repeat(5) });
  await expect(page.locator('#follow-latest')).toBeVisible();
  expect(Math.abs(await page.locator('#conversation').evaluate(n => n.scrollTop) - before)).toBeLessThan(3);
  const anchor = await page.evaluate(() => transcript.captureAnchor());
  await page.evaluate(() => loadOlderTurns());
  const after = await page.evaluate(() => transcript.captureAnchor());
  expect(after.key).toBe(anchor.key);
  expect(Math.abs(after.offset - anchor.offset)).toBeLessThan(3);
  await page.locator('#follow-latest').click();
  await emit(page, 'item/agentMessage/delta', { itemId: 'answer', delta: '\n\nMore output'.repeat(20) });
  await expect.poll(() => page.locator('#conversation').evaluate(n => n.scrollHeight - n.scrollTop - n.clientHeight)).toBeLessThan(3);
});

test('pending request cannot overwrite another session; failed send restores draft', async ({ page }) => {
  await setup(page);
  await send(page);
  await page.locator('[data-thread-id="b"]').click();
  await page.locator('#composer-input').fill('Draft in B');
  await page.evaluate(() => mockSocket.reply(mockSocket.held[0], { turn: { id: 'live', status: 'inProgress', items: [] } }));
  await expect(page.locator('#composer-input')).toHaveValue('Draft in B');
  await expect(page.locator('#run-state')).toBeHidden();
  await send(page, 'Failed request');
  await page.evaluate(() => mockSocket.reply(mockSocket.held[1], null, { message: 'Test send failed' }));
  await expect(page.locator('#composer-input')).toHaveValue('Failed request');
  await expect(page.locator('#run-state')).toBeHidden();
});

test('session switching pages resume data, unsubscribes old threads, and bounds caches', async ({ page }) => {
  await setup(page);
  const initialResume = await page.evaluate(() => mockSocket.requests.find(request => request.method === 'thread/resume'));
  expect(initialResume.params).toMatchObject({
    threadId: 'a',
    excludeTurns: true,
    initialTurnsPage: { limit: 40, sortDirection: 'desc', itemsView: 'summary' },
  });

  await page.locator('[data-thread-id="b"]').click();
  await expect(page.locator('#thread-title')).toHaveText('Session b');
  await expect.poll(() => page.evaluate(() => mockSocket.requests.some(request => request.method === 'thread/unsubscribe' && request.params.threadId === 'a'))).toBe(true);
  const lifecycle = await page.evaluate(() => mockSocket.requests
    .filter(request => ['thread/resume', 'thread/unsubscribe'].includes(request.method))
    .map(request => [request.method, request.params.threadId]));
  expect(lifecycle.slice(-2)).toEqual([['thread/resume', 'b'], ['thread/unsubscribe', 'a']]);

  const cache = await page.evaluate(() => {
    runtimeFor('keep-running').running = true;
    for (let index = 0; index < 24; index += 1) runtimeFor(`idle-${index}`);
    for (let index = 0; index < 18; index += 1) saveSessionDraft(`draft-${index}`, { text: `Draft ${index}`, images: [] });
    const restored = loadSessionDraft('draft-0');
    return {
      limit: SESSION_CACHE_LIMIT,
      runtimeIds: [...state.runtimes.keys()],
      runtimeCount: state.runtimes.size,
      draftCount: state.drafts.size,
      restoredText: restored?.text,
      storedText: JSON.parse(sessionStorage.getItem(`${DRAFT_STORAGE_PREFIX}draft-0`) || 'null')?.text,
    };
  });
  expect(cache.runtimeCount).toBeLessThanOrEqual(cache.limit);
  expect(cache.runtimeIds).toContain('b');
  expect(cache.runtimeIds).toContain('keep-running');
  expect(cache.draftCount).toBeLessThanOrEqual(cache.limit);
  expect(cache.restoredText).toBe('Draft 0');
  expect(cache.storedText).toBe('Draft 0');
});

test('stale session resumes release their subscriptions without replacing the latest selection', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.mockHoldMethods = ['thread/resume'];
    void openThread('b');
    void openThread('c');
  });
  await expect.poll(() => page.evaluate(() => mockSocket.held.filter(request => request.method === 'thread/resume').length)).toBe(2);
  await page.evaluate(() => mockSocket.reply(mockSocket.held[0], {
    thread: { id: 'b', name: 'Session b', cwd: '/workspace/demo' },
    model: 'test-model',
    initialTurnsPage: { data: [], nextCursor: null },
  }));
  await expect.poll(() => page.evaluate(() => mockSocket.requests.some(request => request.method === 'thread/unsubscribe' && request.params.threadId === 'b'))).toBe(true);
  await page.evaluate(() => mockSocket.reply(mockSocket.held[1], {
    thread: { id: 'c', name: 'Session c', cwd: '/workspace/demo' },
    model: 'test-model',
    initialTurnsPage: { data: [], nextCursor: null },
  }));
  await expect(page.locator('#thread-title')).toHaveText('Session c');
  await expect.poll(() => page.evaluate(() => mockSocket.requests.some(request => request.method === 'thread/unsubscribe' && request.params.threadId === 'a'))).toBe(true);
  expect(await page.evaluate(() => state.threadOpenTarget)).toBeNull();
});

test('steers queue above the composer until canonical user messages arrive', async ({ page }) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await emit(page, 'item/started', { item: { id: 'active-tool', type: 'commandExecution', command: 'npm test', status: 'inProgress' } });
  await send(page, 'First adjustment');
  await send(page, 'Second adjustment');

  const queue = page.locator('#pending-steers');
  await expect(queue).toBeVisible();
  await expect(queue.locator('.pending-steer')).toHaveCount(2);
  await expect(queue).toContainText('First adjustment');
  await expect(queue).toContainText('Second adjustment');
  await expect(page.locator('.chat-user')).toHaveCount(18);
  const requests = await page.evaluate(() => mockSocket.held.filter(request => request.method === 'turn/steer'));
  expect(requests).toHaveLength(2);

  await page.evaluate(() => mockSocket.reply(mockSocket.held[0], { turnId: 'live' }));
  await emit(page, 'item/completed', { item: { id: 'active-tool', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0 } });
  await expect(queue.locator('.pending-steer')).toHaveCount(2);
  await emit(page, 'item/started', { item: { id: 'steer-one', clientId: requests[0].params.clientUserMessageId, type: 'userMessage', content: requests[0].params.input } });
  await expect(queue.locator('.pending-steer')).toHaveCount(1);
  const firstMessage = page.locator(`[data-work-turn="live"] [data-entry="${requests[0].params.clientUserMessageId}"]`);
  await expect(page.locator(`.transcript-list > [data-entry="${requests[0].params.clientUserMessageId}"]`)).toHaveCount(0);
  await expect(firstMessage).toBeHidden();
  await page.locator('[data-work-turn="live"] > summary').click();
  await expect(firstMessage).toBeVisible();
  await expect(firstMessage.locator('.chat-steer')).toBeVisible();
  await expect(firstMessage).toContainText('First adjustment');
  const steerBackground = await firstMessage.locator('.chat-user-body').evaluate(node => getComputedStyle(node).backgroundColor);
  const normalBackground = await page.locator('[data-entry="user-17"] .chat-user-body').evaluate(node => getComputedStyle(node).backgroundColor);
  expect(steerBackground).not.toBe(normalBackground);

  await page.evaluate(() => mockSocket.reply(mockSocket.held[1], { turnId: 'live' }));
  await emit(page, 'item/started', { item: { id: 'steer-two', clientId: requests[1].params.clientUserMessageId, type: 'userMessage', content: requests[1].params.input } });
  await expect(queue).toBeHidden();
  await expect(page.locator(`[data-work-turn="live"] [data-entry="${requests[1].params.clientUserMessageId}"]`)).toBeVisible();
  await expect(page.locator(`[data-entry="${requests[1].params.clientUserMessageId}"] [data-history-action="rewind"]`)).toHaveCount(0);
  await expect(page.locator('.chat-user')).toHaveCount(20);
});

test('restored turns keep inserted user messages inside Working', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const turn = { id: 'restored-steer', status: 'completed', items: [
      { id: 'initial-user', type: 'userMessage', content: [{ type: 'text', text: 'Initial task' }] },
      { id: 'tool-before-steer', type: 'commandExecution', command: 'npm test', status: 'completed' },
      { id: 'restored-user-steer', type: 'userMessage', content: [{ type: 'text', text: 'Adjust the active work' }] },
      { id: 'restored-answer', type: 'agentMessage', phase: 'final_answer', text: 'Done' },
    ] };
    runtimeFor().turns = new Map([[turn.id, { status: turn.status, durationMs: 1000 }]]);
    state.items = hydrateTurnItems([turn]);
    renderConversation();
  });

  await expect(page.locator('.transcript-list > [data-entry="initial-user"]')).toBeVisible();
  const restoredSteer = page.locator('[data-work-turn="restored-steer"] [data-entry="restored-user-steer"]');
  await expect(restoredSteer).toBeHidden();
  await page.locator('[data-work-turn="restored-steer"] > summary').click();
  await expect(restoredSteer.locator('.chat-steer')).toContainText('Adjust the active work');
  await expect(restoredSteer.locator('[data-history-action="rewind"]')).toHaveCount(0);
});

test('steer, interrupt, retry and disconnected states follow server lifecycle', async ({ page }) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await send(page, 'Follow up');
  expect(await page.evaluate(() => mockSocket.held[0].method)).toBe('turn/steer');
  expect(await page.evaluate(() => mockSocket.held[0].params.expectedTurnId)).toBe('live');
  await expect(page.locator('#pending-steers')).toContainText('Follow up');
  await expect(page.locator('.chat-user')).toHaveCount(18);
  await page.evaluate(() => mockSocket.reply(mockSocket.held[0], { turnId: 'live' }));
  await expect(page.locator('#pending-steers')).toBeVisible();
  const steer = await page.evaluate(() => mockSocket.held[0]);
  await emit(page, 'item/started', { item: { id: 'follow-up', clientId: steer.params.clientUserMessageId, type: 'userMessage', content: steer.params.input } });
  await expect(page.locator('#pending-steers')).toBeHidden();
  await expect(page.locator(`[data-entry="${steer.params.clientUserMessageId}"]`)).toContainText('Follow up');
  await emit(page, 'error', { willRetry: true, error: { message: 'Retrying stream' } });
  await expect(page.locator('#run-state-label')).toHaveText('Retrying');
  await page.locator('#stop-turn').click();
  await expect(page.locator('#run-state-label')).toHaveText('Stopping');
  await page.evaluate(() => mockSocket.reply(mockSocket.held[1], {}));
  await expect(page.locator('#run-state-label')).toHaveText('Stopping');
  await emit(page, 'turn/completed', { turn: { id: 'live', status: 'interrupted', items: [] } });
  await expect(page.locator('#run-state')).toBeHidden();
  await expect(page.locator('.chat-notice').last()).toContainText('Turn interrupted');
  await emit(page, 'turn/started', { turn: { id: 'next', status: 'inProgress', items: [] } });
  await page.evaluate(() => mockSocket.close());
  await expect(page.locator('#run-state-label')).toHaveText('Disconnected');
  await expect(page.locator('#composer-input')).toBeDisabled();
  await expect(page.locator('#connection-label')).toHaveText('Connected', { timeout: 5000 });
  await expect(page.locator('#composer-input')).toBeEnabled();
});

test('Markdown semantics, neutral code colors and desktop/mobile layout', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await emit(page, 'item/completed', { item: { id: 'markdown', type: 'agentMessage', text: '**Result** with ``a `backtick` value`` and `code`.\n\n```js\nconst message = "hello";\nconsole.log(message);\n```\n\n| File | Status |\n| --- | --- |\n| chat.js | Updated |\n\n<img src=x onerror="window.hacked=true"><script>window.hacked=true</script>' } });
  const message = page.locator('[data-entry="markdown"]');
  await expect(message.locator('code').first()).toHaveText('a `backtick` value');
  await expect(message.locator('table')).toBeVisible();
  await expect(message.locator('pre code')).toHaveText('const message = "hello";\nconsole.log(message);\n');
  expect(await page.evaluate(() => window.hacked)).toBeUndefined();
  for (const viewport of [{ width: 1360, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    if (viewport.width < 760) {
      await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
      await expect.poll(() => page.locator('.sidebar').evaluate(n => n.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
    }
    await page.evaluate(() => transcript.pin());
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`chat-${viewport.width}.png`), animations: 'disabled' });
    const colors = await message.locator('code').first().evaluate(n => ({ color: getComputedStyle(n).color, background: getComputedStyle(n).backgroundColor }));
    for (const value of Object.values(colors)) {
      const channels = value.match(/\d+/g).map(Number);
      expect(channels[0]).toBe(channels[1]); expect(channels[1]).toBe(channels[2]);
    }
  }
  await page.locator('#theme-toggle').click();
  await page.screenshot({ path: testInfo.outputPath('chat-dark-mobile.png') });
  expect(errors).toEqual([]);
});

test('failed tools stay folded, old completion cannot stop a new turn', async ({ page }, testInfo) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await emit(page, 'item/started', { item: { id: 'tool-fail', type: 'commandExecution', command: 'npm run check', status: 'inProgress' } });
  await expect(page.locator('[data-entry="tool-fail"] details')).not.toHaveAttribute('open', '');
  await emit(page, 'item/completed', { item: { id: 'tool-fail', type: 'commandExecution', command: 'npm run check', status: 'completed', exitCode: 1, aggregatedOutput: 'src/chat.js: missing export\nCheck failed', durationMs: 1500 } });
  await expect(page.locator('[data-entry="tool-fail"] details')).not.toHaveAttribute('open', '');
  await expect(page.locator('[data-entry="tool-fail"] .chat-output')).toBeHidden();
  await expect(page.locator('[data-entry="tool-fail"] .chat-tool-state')).toHaveText('Failed');
  await emit(page, 'turn/completed', { turn: { id: 'live', status: 'failed', items: [], error: { message: 'Run failed: connection lost' } } });
  await expect(page.locator('.chat-error')).toContainText('Run failed: connection lost');
  await emit(page, 'turn/started', { turn: { id: 'next', status: 'inProgress', items: [] } });
  await emit(page, 'turn/completed', { turn: { id: 'live', status: 'failed', items: [] } });
  await expect(page.locator('#run-state')).toBeVisible();
  await emit(page, 'item/started', { turnId: 'next', item: { id: 'reason-next', type: 'reasoning', summary: ['**Checking the failed command**'], content: [] } });
  await emit(page, 'item/reasoning/summaryTextDelta', { turnId: 'next', itemId: 'reason-next', summaryIndex: 0, delta: '\nInspecting the export and its callers.' });
  await page.locator('[data-work-turn="next"] > summary').click();
  await page.evaluate(() => transcript.pin());
  await page.screenshot({ path: testInfo.outputPath('running-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
  await expect.poll(() => page.locator('.sidebar').evaluate(n => n.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath('running-mobile.png'), animations: 'disabled' });
});

test('selected streaming text survives updates and catches up when selection clears', async ({ page }) => {
  await setup(page);
  await emit(page, 'item/agentMessage/delta', { itemId: 'selected', delta: 'Text being read' });
  await expect(page.locator('[data-entry="selected"]')).toContainText('Text being read');
  await page.evaluate(() => {
    const node = document.querySelector('[data-entry="selected"] p');
    const range = document.createRange(); range.selectNodeContents(node);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await emit(page, 'item/agentMessage/delta', { itemId: 'selected', delta: ' with more details' });
  await expect(page.locator('[data-entry="selected"] p')).toHaveText('Text being read');
  expect(await page.evaluate(() => getSelection().toString())).toBe('Text being read');
  await page.evaluate(() => getSelection().removeAllRanges());
  await expect(page.locator('[data-entry="selected"] p')).toHaveText('Text being read with more details');
});

test('approval state clears when the server resolves a request elsewhere', async ({ page }) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await page.evaluate(() => {
    mockSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      id: 'approval-1', method: 'item/commandExecution/requestApproval',
      params: { threadId: 'a', turnId: 'live', command: 'npm run check', cwd: '/workspace/demo' },
    }) }));
  });
  await expect(page.locator('#run-state-label')).toHaveText('Waiting for approval');
  await expect(page.locator('#approval-layer')).toBeVisible();
  await emit(page, 'serverRequest/resolved', { requestId: 'approval-1' });
  await expect(page.locator('#approval-layer')).toBeHidden();
  await expect(page.locator('#run-state-label')).toHaveText('Working');
});

test('one work disclosure contains commentary and nested tools, with final answer outside', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', startedAt: Math.floor(Date.now() / 1000) - 65, items: [] } });
  await emit(page, 'item/completed', { item: { id: 'explain', type: 'agentMessage', phase: 'commentary', text: 'I will check the renderer and then verify the update.' } });
  await emit(page, 'item/started', { item: { id: 'check', type: 'commandExecution', command: 'npm test', status: 'inProgress', aggregatedOutput: 'First line of output\n' } });
  const work = page.locator('[data-work-turn="live"]');
  await expect(work).toHaveCount(1);
  await expect(work.locator('> summary')).toContainText('Working for 1m');
  await expect(page.locator('[data-entry="explain"]')).toBeHidden();
  await expect(page.locator('[data-entry="check"]')).toBeHidden();
  await expect(page.locator('.chat-tool-preview')).toHaveCount(0);
  await work.locator('> summary').click();
  await expect(page.locator('[data-entry="explain"]')).toBeVisible();
  const tool = page.locator('[data-entry="check"] details');
  await expect(tool.locator('summary')).toBeVisible();
  await expect(tool.locator('.chat-output')).toBeHidden();
  await tool.locator('summary').click();
  await emit(page, 'item/commandExecution/outputDelta', { itemId: 'check', delta: 'Second line of output\n' });
  await expect(tool.locator('.chat-output')).toContainText('Second line of output');
  await expect(work).toHaveAttribute('open', '');
  await expect(tool).toHaveAttribute('open', '');
  await work.locator('> summary').click();
  await emit(page, 'item/completed', { item: { id: 'check', type: 'commandExecution', command: 'npm test', status: 'completed', aggregatedOutput: 'All checks passed', exitCode: 0 } });
  await emit(page, 'item/started', { item: { id: 'final', type: 'agentMessage', phase: 'final_answer', text: '' } });
  await emit(page, 'item/agentMessage/delta', { itemId: 'final', delta: 'The update is complete. All checks passed.' });
  await expect(page.locator('.transcript-list > [data-entry="final"]')).toBeVisible();
  await expect(work).not.toHaveAttribute('open', '');
  await emit(page, 'turn/completed', { turn: { id: 'live', status: 'completed', durationMs: 83000, items: [] } });
  await expect(work.locator('> summary')).toHaveText('Worked for 1m 23s');
  await expect(page.locator('[data-entry="explain"]')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('work-collapsed-desktop.png'), animations: 'disabled' });
  await work.locator('> summary').click();
  await expect(tool).toHaveAttribute('open', '');
  await expect(tool.locator('.chat-output')).toHaveText('All checks passed');
  await page.evaluate(() => transcript.pin());
  await page.screenshot({ path: testInfo.outputPath('work-expanded-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
  await expect.poll(() => page.locator('.sidebar').evaluate(n => n.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => transcript.pin());
  await page.screenshot({ path: testInfo.outputPath('work-expanded-mobile.png'), animations: 'disabled' });
  expect(errors).toEqual([]);
});

test('restored turns use saved duration and keep legacy intermediate text inside its own group', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const turns = ['one', 'two'].map(id => ({ id, status: 'completed', durationMs: 42000, items: [
      { id: `${id}-user`, type: 'userMessage', content: [{ type: 'text', text: `Task ${id}` }] },
      { id: `${id}-comment`, type: 'agentMessage', text: 'Checking the files.' },
      { id: `${id}-tool`, type: 'commandExecution', command: 'rg test', aggregatedOutput: 'Hidden output', status: 'completed' },
      { id: `${id}-answer`, type: 'agentMessage', text: `Result ${id}` },
    ] }));
    for (const turn of turns) rememberTurn(runtimeFor(), turn);
    state.items = hydrateTurnItems(turns);
    renderConversation();
  });
  await expect(page.locator('.chat-work')).toHaveCount(2);
  await expect(page.locator('[data-work-turn="one"] > summary')).toHaveText('Worked for 42s');
  await expect(page.locator('[data-entry="one-comment"]')).toBeHidden();
  await expect(page.locator('.transcript-list > [data-entry="one-answer"]')).toBeVisible();
  await page.locator('[data-work-turn="one"] > summary').click();
  await expect(page.locator('[data-entry="one-comment"]')).toBeVisible();
  await expect(page.locator('[data-entry="two-comment"]')).toBeHidden();
  await expect(page.locator('[data-entry="one-tool"] .chat-output')).toBeHidden();
  await page.evaluate(() => {
    rememberTurn(runtimeFor(), { id: 'one', status: 'completed', startedAt: 1700000000 });
    rememberTurn(runtimeFor(), { id: 'untimed', status: 'completed', startedAt: 1700000000 });
  });
  expect(await page.evaluate(() => runtimeFor().turns.get('untimed').durationMs)).toBeNull();
  await expect(page.locator('[data-work-turn="one"] > summary')).toHaveText('Worked for 42s');
});

test('projects hide locally, stay hidden for CLI updates, and restore after reload', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await page.getByRole('button', { name: 'Hide project demo', exact: true }).click();
  await expect(page.locator('#thread-list [data-thread-id]')).toHaveCount(0);
  await expect(page.locator('#thread-title')).toHaveText('Session a');
  await expect(page.locator('#run-state')).toBeVisible();
  await expect(page.locator('#hidden-projects-count')).toHaveText('1');
  await emit(page, 'thread/started', { thread: { id: 'cli-new', name: 'CLI session', cwd: '/workspace/demo/', updatedAt: Date.now() / 1000 } });
  await expect(page.locator('#thread-list [data-thread-id]')).toHaveCount(0);
  await emit(page, 'thread/started', { thread: { id: 'other', name: 'Another project', cwd: '/workspace/demo-other', updatedAt: Date.now() / 1000 } });
  await expect(page.locator('[data-thread-id="other"]')).toBeVisible();
  expect(await page.evaluate(() => mockSocket.requests.some(r => ['thread/delete', 'thread/archive', 'turn/interrupt'].includes(r.method)))).toBe(false);
  await page.reload();
  await expect(page.locator('#connection-label')).toHaveText('Connected');
  await expect(page.locator('#thread-list [data-thread-id]')).toHaveCount(0);
  await expect(page.locator('#workspace-recents [data-path]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Hidden projects', exact: true }).click();
  await expect(page.locator('.hidden-project-row')).toHaveCount(1);
  await expect(page.locator('.hidden-project-copy small')).toHaveText('/workspace/demo');
  await page.screenshot({ path: testInfo.outputPath('hidden-projects-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('hidden-projects-mobile.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Restore project /workspace/demo', exact: true }).click();
  await expect(page.locator('#hidden-project-list')).toHaveText('No hidden projects');
  await page.getByRole('button', { name: 'Close hidden projects' }).click();
  await expect(page.locator('[data-thread-id="a"]')).toBeVisible();
  await expect(page.locator('[data-thread-id="b"]')).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('codex.web.hiddenProjects')))).toEqual([]);
  expect(errors).toEqual([]);
});

test('hidden projects are filtered in search, archives and hidden-only history pages', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: 'Hide project demo', exact: true }).click();
  await page.locator('#thread-search').fill('Session');
  await expect.poll(() => page.evaluate(() => mockSocket.requests.some(r => r.method === 'thread/search'))).toBe(true);
  await expect(page.locator('#thread-list [data-thread-id]')).toHaveCount(0);
  await page.locator('#thread-search').fill('');
  await page.locator('#archive-view-toggle').click();
  await expect(page.locator('#thread-section-label')).toHaveText('ARCHIVED PROJECTS');
  await expect(page.locator('#thread-list [data-thread-id]')).toHaveCount(0);
  await page.evaluate(() => {
    window.mockListPages = {
      first: { data: [{ id: 'hidden-1', name: 'CLI work', cwd: '/workspace/demo' }], nextCursor: 'second' },
      second: { data: [{ id: 'visible-1', name: 'Wanted session', cwd: '/workspace/visible' }], nextCursor: null },
    };
  });
  await page.locator('#refresh-threads').click();
  await expect(page.locator('[data-thread-id="visible-1"]')).toBeVisible();
  await expect(page.locator('[data-thread-id="hidden-1"]')).toHaveCount(0);
});

test('restoring an unloaded project fetches its sessions; preference updates sync across tabs', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    localStorage.setItem('codex.web.hiddenProjects', JSON.stringify(['/workspace/old-project', '/workspace/demo']));
    window.dispatchEvent(new StorageEvent('storage', { key: 'codex.web.hiddenProjects' }));
    window.mockDirectoryThreads = [{ id: 'old-session', name: 'Old session', cwd: '/workspace/old-project' }];
  });
  await expect(page.locator('#thread-list [data-thread-id]')).toHaveCount(0);
  await page.locator('#hidden-projects').click();
  await expect(page.locator('.hidden-project-row')).toHaveCount(2);
  await page.locator('#hidden-project-search').fill('old-project');
  await expect(page.locator('.hidden-project-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Restore project /workspace/old-project', exact: true }).click();
  await expect.poll(() => page.evaluate(() => mockSocket.requests.some(r => r.method === 'thread/list' && r.params.cwd === '/workspace/old-project'))).toBe(true);
  await page.getByRole('button', { name: 'Close hidden projects' }).click();
  await expect(page.locator('[data-thread-id="old-session"]')).toBeVisible();
  await expect(page.locator('[data-thread-id="a"]')).toHaveCount(0);
  await page.evaluate(() => {
    localStorage.setItem('codex.web.hiddenProjects', '[]');
    window.dispatchEvent(new StorageEvent('storage', { key: 'codex.web.hiddenProjects' }));
  });
  await expect(page.locator('[data-thread-id="a"]')).toBeVisible();
  expect(await page.evaluate(() => mockSocket.requests.some(r => ['thread/delete', 'thread/archive', 'turn/interrupt'].includes(r.method)))).toBe(false);
});

const samplePatch = '--- a/src/chat.js\n+++ b/src/chat.js\n@@ -10,3 +10,4 @@\n function render() {\n-  return "old";\n+  const text = "new";\n+  return text;\n }\n@@ -40,2 +41,2 @@\n-export const enabled = false;\n+export const enabled = true;\n // end\n';

test('file changes open complete numbered diffs with split/raw views, copy and download', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedDiff = text; } } }));
  await emit(page, 'item/completed', { item: { id: 'files', type: 'fileChange', status: 'completed', changes: [
    { path: 'src/chat.js', kind: { type: 'update' }, diff: samplePatch },
    { path: 'new file.txt', kind: { type: 'add' }, diff: 'hello\n<script>window.diffHacked=true</script>\nlast' },
    { path: 'deleted.txt', kind: { type: 'delete' }, diff: '---literal header\nsecond line\n' },
  ] } });
  await page.locator('[data-work-turn="live"] > summary').click();
  await page.locator('[data-entry="files"] summary').click();
  await expect(page.locator('[data-entry="files"] .chat-output')).toHaveCount(0);
  await page.getByRole('button', { name: 'View diff: src/chat.js', exact: true }).scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: 'View diff: src/chat.js', exact: true }).click();
  const openedScrollTop = await page.locator('#conversation').evaluate(node => node.scrollTop);
  await expect(page.locator('.diff-dialog')).toBeVisible();
  await expect(page.locator('#diff-file-select option')).toHaveCount(3);
  await expect(page.locator('.file-diff-table.unified tbody tr.added')).toHaveCount(3);
  await expect(page.locator('.file-diff-table.unified tbody tr.removed')).toHaveCount(2);
  await expect(page.locator('.file-diff-table tbody .diff-number').filter({ hasText: /^10$/ })).toHaveCount(2);
  await expect(page.locator('.file-diff-status')).toHaveText('Applied');
  await expect(page.locator('[data-diff-next]')).toBeEnabled();
  await page.getByRole('button', { name: 'Split', exact: true }).click();
  await expect(page.locator('.file-diff-table.split th')).toHaveText(['Before', 'After']);
  await expect(page.locator('.file-diff-table.split .diff-code.removed')).toHaveCount(2);
  await page.locator('#diff-wrap').check();
  await page.screenshot({ path: testInfo.outputPath('diff-split-desktop.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Raw', exact: true }).click();
  await expect(page.locator('.raw-file-diff')).toHaveText(samplePatch);
  await page.getByRole('button', { name: 'Copy diff', exact: true }).click();
  expect(await page.evaluate(() => window.copiedDiff)).toBe(samplePatch);
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download patch' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('chat.js.patch');
  expect(await readFile(await download.path(), 'utf8')).toBe(samplePatch);
  await page.locator('#diff-file-select').selectOption('1');
  await page.getByRole('button', { name: 'Unified', exact: true }).click();
  await expect(page.locator('.file-diff-table tbody tr.added')).toHaveCount(3);
  await expect(page.locator('.file-diff-table tbody tr.note')).toContainText('No newline at end of file');
  expect(await page.evaluate(() => window.diffHacked)).toBeUndefined();
  await page.locator('#diff-file-select').selectOption('2');
  await expect(page.locator('.file-diff-kind')).toHaveText('Deleted');
  await expect(page.locator('.file-diff-table tbody tr.removed')).toHaveCount(2);
  await expect(page.locator('.file-diff-table code').first()).toHaveText('---literal header');
  await page.getByRole('button', { name: 'Close diff', exact: true }).click();
  await expect(page.locator('[data-entry="files"] details')).toHaveAttribute('open', '');
  const closedScrollTop = await page.locator('#conversation').evaluate(node => node.scrollTop);
  expect(Math.abs(closedScrollTop - openedScrollTop)).toBeLessThan(3);
  await page.getByRole('button', { name: 'View diff: deleted.txt', exact: true }).click();
  await page.locator('#diff-wrap').check();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath('diff-mobile.png'), animations: 'disabled' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.getByRole('button', { name: 'Close diff', exact: true }).click();
  await expect(page.locator('[data-entry="files"] details')).toHaveAttribute('open', '');
  expect(errors).toEqual([]);
});

test('historical and aggregate changes are inspectable without overwriting an open snapshot', async ({ page }) => {
  await setup(page);
  for (const id of ['first-edit', 'second-edit']) await emit(page, 'item/completed', { item: { id, type: 'fileChange', status: 'completed', changes: [{ path: 'src/chat.js', kind: { type: 'update' }, diff: samplePatch.replace('"new"', `"${id}"`) }] } });
  await page.locator('#diff-toggle').click();
  await page.locator('#inspector [data-change-item="first-edit"]').click();
  await expect(page.locator('.file-diff-table')).toContainText('first-edit');
  await emit(page, 'item/fileChange/patchUpdated', { itemId: 'first-edit', changes: [{ path: 'src/chat.js', kind: { type: 'update' }, diff: samplePatch.replace('"new"', '"refreshed"') }] });
  await expect(page.locator('.file-diff-table')).toContainText('first-edit');
  await page.getByRole('button', { name: 'Refresh changes', exact: true }).click();
  await expect(page.locator('.file-diff-table')).toContainText('refreshed');
  await page.getByRole('button', { name: 'Close diff', exact: true }).click();
  await page.locator('#inspector [data-change-item="second-edit"]').click();
  await expect(page.locator('.file-diff-table')).toContainText('second-edit');
  await page.getByRole('button', { name: 'Close diff', exact: true }).click();
  const added = await page.evaluate(() => CodexMarkdown.createTwoFilesPatch('/dev/null', 'notes.txt', '', 'new note\n'));
  await emit(page, 'turn/diff/updated', { diff: samplePatch + added });
  await expect(page.locator('#inspector [data-diff-aggregate]')).toHaveCount(2);
  await page.locator('#inspector [data-diff-aggregate]').nth(1).click();
  await expect(page.locator('.file-diff-kind')).toHaveText('Added');
  await expect(page.locator('.file-diff-table')).toContainText('new note');
});

test('renames, empty files and unsupported patches retain accurate metadata and original text', async ({ page }) => {
  await setup(page);
  await emit(page, 'item/completed', { item: { id: 'edge-files', type: 'fileChange', status: 'declined', changes: [
    { path: 'old.js', kind: { type: 'update', move_path: 'new.js' }, diff: samplePatch + '\n\nMoved to: new.js' },
    { path: 'empty.txt', kind: { type: 'add' }, diff: '' },
    { path: 'progress.js', kind: { type: 'update' }, diff: '@@\n-old\n+new' },
  ] } });
  await page.locator('#diff-toggle').click();
  await page.locator('#inspector [data-change-item="edge-files"]').first().click();
  await expect(page.locator('.file-diff-path')).toHaveText('old.js -> new.js');
  await expect(page.locator('.file-diff-kind')).toHaveText('Renamed');
  await expect(page.locator('.file-diff-status')).toHaveText('Declined');
  await expect(page.locator('.file-diff-table')).toBeVisible();
  await page.locator('#diff-file-select').selectOption('1');
  await expect(page.locator('.file-diff-kind')).toHaveText('Added');
  await expect(page.locator('.diff-unavailable')).toHaveText('No textual changes');
  await page.locator('#diff-file-select').selectOption('2');
  await expect(page.locator('.raw-file-diff')).toHaveText('@@\n-old\n+new');
  await page.getByRole('button', { name: 'Close diff', exact: true }).click();
  const binary = 'diff --git a/icon.png b/icon.png\nBinary files a/icon.png and b/icon.png differ\n';
  await emit(page, 'turn/diff/updated', { diff: binary });
  await page.locator('#inspector [data-diff-aggregate]').click();
  await expect(page.locator('.raw-file-diff')).toHaveText(binary);
});

test('large diffs navigate hunks and contain long lines on desktop and mobile', async ({ page }, testInfo) => {
  await setup(page);
  const patch = '--- a/long.js\n+++ b/long.js\n@@ -1,61 +1,61 @@\n-old\n+new\n' + Array.from({ length: 60 }, (_, index) => ` context ${index}\n`).join('') + '@@ -200,1 +200,1 @@\n-old tail\n+' + 'long_value_'.repeat(90) + '\n';
  await emit(page, 'item/completed', { item: { id: 'large', type: 'fileChange', status: 'completed', changes: [{ path: 'long.js', kind: { type: 'update' }, diff: patch }] } });
  await page.locator('#diff-toggle').click();
  await page.locator('#inspector [data-change-item="large"]').click();
  await page.getByRole('button', { name: 'Next change', exact: true }).click();
  await expect(page.locator('.diff-hunk-position')).toHaveText('2 / 2');
  await page.getByRole('button', { name: 'Previous change', exact: true }).click();
  await expect(page.locator('.diff-hunk-position')).toHaveText('1 / 2');
  await page.getByRole('button', { name: 'Split', exact: true }).click();
  expect(await page.locator('.file-diff-body').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#diff-wrap').check();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.getByRole('button', { name: 'Next change', exact: true }).click();
  await expect.poll(() => page.locator('.file-diff-body').evaluate(node => node.scrollWidth <= node.clientWidth + 2)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('diff-dark-mobile.png'), animations: 'disabled' });
});
