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
    const pathname = new URL(route.request().url()).pathname;
    const name = pathname === '/blueprints' ? 'index.html' : pathname.slice(1) || 'index.html';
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
    if (!['index.html', 'app.js', 'agents.js', 'graph.js', 'blueprint.js', 'blueprint.css', 'transcript.js', 'diff-view.js', 'vendor.js', 'style.css', 'math.css'].includes(name)) return route.fulfill({ status: 404, body: '' });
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
    const permissionSettings = window.top.mockBackend.permissionSettings ||= {};
    const modelSettings = window.top.mockBackend.modelSettings ||= {};
    const settingsFor = id => permissionSettings[id] ||= { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false }, activePermissionProfile: { id: ':workspace' } };
    const selectPermissions = (settings, params) => {
      if (params.permissions) {
        settings.activePermissionProfile = { id: params.permissions };
        settings.sandboxPolicy = { type: ({ ':read-only': 'readOnly', ':workspace': 'workspaceWrite', ':danger-full-access': 'dangerFullAccess' })[params.permissions] };
      }
      if (params.approvalPolicy) settings.approvalPolicy = params.approvalPolicy;
      return settings;
    };
    class MockSocket extends EventTarget {
      constructor() {
        super(); this.readyState = 1; window.mockSocket = this;
        this.requests = []; this.held = [];
        setTimeout(() => this.dispatchEvent(new Event('open')), 0);
      }
      emit(method, params) {
        if (method === 'thread/settings/updated') permissionSettings[params.threadId] = params.threadSettings;
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
      }
      reply(request, result, error) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: request.id, result, error }) })); }
      send(raw) {
        const request = JSON.parse(raw);
        this.requests.push(request);
        if (request.id == null) return;
        if (request.method === 'thread/read' && window.mockThreadReadErrors?.[request.params.threadId]) return queueMicrotask(() => this.reply(request, null, window.mockThreadReadErrors[request.params.threadId]));
        if (window.mockErrors?.[request.method]) { queueMicrotask(() => this.reply(request, null, { message: window.mockErrors[request.method] })); return; }
        if (window.mockHoldMethods?.includes(request.method)) { this.held.push(request); return; }
        if (['turn/start', 'turn/steer', 'turn/interrupt'].includes(request.method)) { this.held.push(request); return; }
        let result = {};
        if (request.method === 'workflow') {
          const source = window.top.mockBackend.workflow ||= { blueprints: [], bindings: {} };
          const args = request.params.request;
          if (args.action === 'worker_binding') result = { result: { binding: source.workerBindings?.[args.thread_id] || { id: 'managed-blueprint', run_id: 'managed-run', node_id: 'worker-node', attempt_id: 'managed-attempt', status: 'done', current: true, conversation: null } } };
          if (args.action === 'run_read') result = { result: { run: args.node_id ? source.runDetails?.[args.node_id] || null : source.run || null } };
          if (args.action === 'run_message') {
            const messages = source.workerMessages ||= {};
            messages[args.client_id] ||= { ...structuredClone(args), attempt_id: `followup-${Object.keys(messages).length}`, delivery: 'queued' };
            result = { result: structuredClone(messages[args.client_id]) };
          }
          if (args.action === 'run_message_read') {
            const saved = source.workerMessages?.[args.client_id];
            if (!saved) return queueMicrotask(() => this.reply(request, null, { message: 'Message receipt not found' }));
            if (saved.delivery === 'queued' && !source.holdWorkerMessages) {
              saved.delivery = 'accepted'; saved.turnId = `followup-turn-${args.client_id}`;
              const user = { id: args.client_id, clientId: args.client_id, type: 'userMessage', content: saved.input };
              const answer = { id: `answer-${args.client_id}`, type: 'agentMessage', text: saved.mode === 'continue' ? 'Additional work completed in the same worker.' : 'Here is the explanation from the saved task context.' };
              (window.top.mockBackend.histories[saved.thread_id] ||= []).push({ id: saved.turnId, status: 'completed', items: [user, answer] });
              this.emit('turn/started', { threadId: saved.thread_id, turn: { id: saved.turnId, status: 'inProgress', items: [] } });
              this.emit('item/completed', { threadId: saved.thread_id, turnId: saved.turnId, item: user });
              this.emit('item/completed', { threadId: saved.thread_id, turnId: saved.turnId, item: answer });
              this.emit('turn/completed', { threadId: saved.thread_id, turn: { id: saved.turnId, status: 'completed', items: [user, answer] } });
            }
            result = { result: structuredClone(saved) };
          }
          if (args.action === 'run_message_stop') {
            for (const saved of Object.values(source.workerMessages || {})) if (saved.attempt_id === args.attempt_id) saved.delivery = 'not_delivered';
            result = { result: { stop_requested: true } };
          }
          const binding = threadId => {
            const saved = source.bindings[threadId];
            return typeof saved === 'string' ? { id: saved, role: 'designer' } : saved;
          };
          if (args.action === 'sessions') {
            const seen = new Set();
            const sessions = Object.keys(source.bindings).filter(threadId => binding(threadId)?.role !== 'supervisor').sort().reverse().flatMap(threadId => {
              const id = binding(threadId)?.id;
              if (!id || seen.has(id)) return [];
              seen.add(id);
              const blueprint = source.blueprints.find(row => row.id === id);
              return blueprint ? [{ thread_id: threadId, blueprint_id: id, project: blueprint.project, title: blueprint.title }] : [];
            }).filter(row => !args.after || row.thread_id < args.after);
            result = { result: { sessions: sessions.slice(0, args.limit || 60), next_cursor: sessions.length > (args.limit || 60) ? sessions[(args.limit || 60) - 1].thread_id : null } };
          }
          if (args.action === 'bindings') result = { result: { bindings: args.thread_ids.filter(id => binding(id)).map(thread_id => ({ thread_id, blueprint_id: binding(thread_id).id, ...(binding(thread_id).role === 'supervisor' ? { role: 'supervisor' } : {}), project: '/workspace/demo', title: 'Blueprint' })) } };
          if (args.action === 'binding') result = { result: binding(args.thread_id) ? { id: binding(args.thread_id).id, ...(binding(args.thread_id).role === 'supervisor' ? { role: 'supervisor' } : {}) } : null };
          if (args.action === 'list') result = { result: { blueprints: source.blueprints.filter(row => row.project === args.project) } };
          if (args.action === 'read') result = { result: { blueprint: source.blueprints.find(row => row.id === args.id) } };
          if (args.action === 'apply') {
            if (window.mockBlueprintSaveError) return queueMicrotask(() => this.reply(request, null, { message: window.mockBlueprintSaveError }));
            const blueprint = source.blueprints.find(row => row.id === args.id);
            for (const operation of args.operations) {
              if (operation.op === 'add_node') blueprint.nodes.push(operation.node);
              if (operation.op === 'update_node') Object.assign(blueprint.nodes.find(node => node.id === operation.id), operation.fields);
              if (operation.op === 'update_blueprint') Object.assign(blueprint, operation.fields);
              if (operation.op === 'put_workspace') blueprint.workspaces.push(operation.workspace);
              if (operation.op === 'add_edge') blueprint.edges.push({ from: operation.from, to: operation.to });
            }
            blueprint.revision += 1;
            result = { result: { blueprint } };
          }
          if (args.action === 'designers') result = { result: { threads: Object.keys(source.bindings).filter(id => binding(id).id === args.id && binding(id).role === (args.role || 'designer')) } };
          if (args.action === 'bind') { source.bindings[args.thread_id] = args.role === 'supervisor' ? { id: args.id, role: 'supervisor' } : args.id; result = { result: { id: args.id } }; }
          if (args.action === 'subscribe' || args.action === 'unsubscribe') result = { result: { subscribed: args.action === 'subscribe' } };
          if (args.action === 'create') {
            const blueprint = { id: `blueprint-${source.blueprints.length + 1}`, title: args.title, goal: args.goal || '', project: args.project, revision: 1, published_revision: null, updated_at: Date.now(), nodes: [], edges: [], workspaces: [] };
            source.blueprints.push(blueprint);
            result = { result: { blueprint } };
          }
        }
        if (request.method === 'preferences') {
          const source = window.mockPreferences ||= {
            entries: [{ id: 'p1', key: 'language', text: 'Use Chinese', category: 'communication', scope: 'global', scope_id: '', state: 'active', origin: 'manual', revision: 2, condition: '', evidence: [], always: true }],
            session: { delivered: { entries: [{ id: 'p1', revision: 1, text: 'Use English' }] }, disabled: [] },
            snapshot: { entries: [{ id: 'p1', revision: 2 }] },
            settings: { enabled: true, auto_extract: true, idle_seconds: 3600 },
            categories: ['communication', 'development', 'environment', 'math', 'research', 'interface', 'collaboration'],
          };
          const args = request.params.request;
          if (args.op === 'settings') source.settings = args.settings;
          if (args.op === 'upsert') {
            let entry = source.entries.find(entry => entry.id === args.id);
            if (!entry) { entry = { id: `p${source.entries.length + 1}`, revision: 0, state: 'active', origin: 'manual', evidence: [] }; source.entries.push(entry); }
            Object.assign(entry, args, { revision: entry.revision + 1 });
          }
          if (args.op === 'override') source.session.disabled = args.disabled ? [args.id] : [];
          if (args.op === 'delete') source.entries.find(entry => entry.id === args.id).state = 'retracted';
          if (args.op === 'disable') source.entries.find(entry => entry.id === args.id).state = 'disabled';
          result = { result: source };
        }
        if (request.method === 'config/read') result = { config: { features: { task_graph: Boolean(window.top.mockTaskGraphDefault) }, developer_instructions: window.mockDeveloperInstructions ?? null } };
        if (request.method === 'config/batchWrite') window.top.mockTaskGraphDefault = request.params.edits.find(edit => edit.keyPath === 'features.task_graph')?.value;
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
        if (request.method === 'thread/list' && (request.params.ancestorThreadId || request.params.sourceKinds?.includes('subAgentThreadSpawn'))) {
          if (window.top.mockAgentRejectAncestor && request.params.ancestorThreadId) return queueMicrotask(() => this.reply(request, null, { message: 'unknown field ancestorThreadId' }));
          if (window.top.mockAgentListError) return queueMicrotask(() => this.reply(request, null, { message: window.top.mockAgentListError }));
          result = window.top.mockAgentPages?.[`${request.params.archived ? 'archived' : 'active'}:${request.params.cursor || 'first'}`]
            || { data: (window.top.mockBackend.agents || []).filter(row => Boolean(row.path?.includes('/archived_sessions/')) === request.params.archived) };
        }
        if (request.method === 'thread/search') result = { data: [thread('a'), thread('b')].map(thread => ({ thread, snippet: thread.name })) };
        if (request.method === 'model/list') result = { data: window.top.mockBackend.models || [{ id: 'test-model', model: 'test-model', displayName: 'Test model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] };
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
          const fork = { ...thread(`fork-${forks.length + 1}`), forkedFromId: request.params.threadId, ephemeral: Boolean(request.params.ephemeral), path: request.params.ephemeral ? null : `/codex/sessions/fork-${forks.length + 1}.jsonl` };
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
        if (request.method === 'thread/taskGraph') {
          const graph = window.mockGraph || { nodes: [], revision: 1, enabled: false };
          const args = request.params.request;
          const offset = args.offset || 0;
          const limit = Math.min(args.limit || 100, 100);
          if (args.op === 'read' && args.id) result = { result: graph.nodes.find(node => node.id === args.id) };
          else if (args.op === 'results') {
            const results = (graph.results || []).filter(row => row.node_id === args.node_id);
            result = { result: { results: results.slice(offset, offset + limit), next_offset: offset + limit < results.length ? offset + limit : null, total: results.length, revision: graph.revision } };
          } else if (args.op === 'result') result = { result: graph.results.find(row => row.id === args.result_id) };
          else if (args.op === 'section') result = { result: { text: 'Saved article summary', next_offset: offset ? null : 21 } };
          else result = { result: { ...graph, total_nodes: graph.nodes.length, nodes: graph.nodes.slice(offset, offset + limit), next_offset: offset + limit < graph.nodes.length ? offset + limit : null } };
        }
        if (request.method === 'thread/settings/update') {
          const selection = modelSettings[request.params.threadId] ||= {};
          if (request.params.model) selection.model = request.params.model;
          if (Object.hasOwn(request.params, 'effort')) selection.effort = request.params.effort;
          const settings = selectPermissions(settingsFor(request.params.threadId), request.params);
          const notification = { threadId: request.params.threadId, threadSettings: { ...settings } };
          if (window.mockHoldPermissionConfirmation) window.mockPendingPermissions = notification;
          else queueMicrotask(() => this.emit('thread/settings/updated', notification));
        }
        if (['thread/resume', 'thread/start'].includes(request.method)) {
          const selection = modelSettings[result.thread.id] ||= {};
          if (request.method === 'thread/start' && request.params.model) selection.model = request.params.model;
          Object.assign(result, { model: selection.model || result.model || 'test-model', reasoningEffort: selection.effort || null });
          const settings = request.method === 'thread/start'
            ? selectPermissions(settingsFor(result.thread.id), request.params)
            : settingsFor(result.thread.id);
          Object.assign(result, { approvalPolicy: settings.approvalPolicy, sandbox: settings.sandboxPolicy, activePermissionProfile: settings.activePermissionProfile });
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

test('Chat retires the Blueprint interface while keeping ordinary task memory', async ({ page }) => {
  const errors = await setup(page);
  await expect(page.locator('#blueprint-toggle')).toHaveCount(0);
  await expect(page.locator('a[href="/blueprints"]')).toHaveCount(0);
  await expect(page.locator('script[src*="blueprint.js"]')).toHaveCount(0);
  await expect(page.locator('#graph-toggle')).toHaveCount(1);
  await page.locator('#composer-input').fill('/blueprint');
  await expect(page.locator('#slash-menu')).toContainText('Unknown command');
  expect(errors).toEqual([]);
});

test('Activity inspector scopes, filters, expands and coalesces live session events', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => {
    mockSocket.emit('turn/started', { threadId: 'a', turn: { id: 'live', status: 'inProgress', items: [] } });
    mockSocket.emit('item/started', { threadId: 'a', turnId: 'live', item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', status: 'inProgress' } });
    mockSocket.emit('item/completed', { threadId: 'a', turnId: 'live', item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0 } });
    mockSocket.emit('error', { threadId: 'a', turnId: 'live', error: { message: 'Build failed: missing symbol' } });
    for (let index = 0; index < 6; index += 1) mockSocket.emit('item/agentMessage/delta', { threadId: 'a', turnId: 'live', itemId: 'msg-1', delta: `chunk ${index}` });
    mockSocket.emit('error', { threadId: 'b', turnId: 'other', error: { message: 'Other session failure' } });
  });
  await page.locator('#diff-toggle').click();
  await page.locator('[data-inspector-tab="activity"]').click();
  await expect(page.locator('.activity-inspector')).toBeVisible();
  await expect(page.locator('#inspector-title')).toHaveText('Activity');
  await expect(page.locator('#inspector-eyebrow')).toHaveText('SESSION');
  await expect(page.locator('.activity-event')).toHaveCount(5);
  for (const title of ['Turn started', 'Command · npm test started', 'Command · npm test completed', 'Error', 'Assistant response updated']) {
    await expect(page.locator('.activity-event').filter({ hasText: title })).toHaveCount(1);
  }
  await expect(page.locator('.activity-event').filter({ hasText: 'Assistant response updated' }).locator('.activity-count')).toHaveText('×6');
  await expect(page.getByText('Other session failure')).toHaveCount(0);

  await page.locator('[data-activity-filter="errors"]').click();
  await expect(page.locator('.activity-event')).toHaveCount(1);
  const errorEvent = page.locator('.activity-event').filter({ hasText: 'Build failed: missing symbol' });
  await expect(errorEvent).toBeVisible();
  await errorEvent.locator('summary').click();
  await expect(errorEvent.locator('.activity-payload')).toContainText('Build failed: missing symbol');
  await page.evaluate(() => mockSocket.emit('turn/completed', { threadId: 'a', turn: { id: 'live', status: 'completed', items: [] } }));
  await expect(page.locator('.activity-event[open]')).toHaveCount(1);
  await errorEvent.getByRole('button', { name: 'Copy JSON' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('"method": "error"');

  await page.locator('[data-activity-scope="all"]').click();
  await page.locator('[data-activity-filter="all"]').click();
  await expect(page.locator('.activity-event-copy small').filter({ hasText: 'Other session failure' })).toBeVisible();
  await page.locator('.activity-search input').fill('other session');
  await expect(page.locator('.activity-event')).toHaveCount(1);
  await expect(page.locator('.activity-event-copy small').filter({ hasText: 'Other session failure' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('activity-inspector.png') });
  await page.locator('[data-activity-clear]').click();
  await expect(page.locator('.activity-event')).toHaveCount(0);
  await expect(page.locator('.activity-empty')).toBeVisible();
  expect(errors).toEqual([]);
});

test('Codex Design conversations do not enter Chat projects or allocate unopened transcripts', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(async () => {
    const design = { id: 'design-worker', name: 'Workflow worker', cwd: '/workspace/demo', threadSource: 'codex_design_worker' };
    const designer = { ...design, id: 'design-author', threadSource: 'codex_design_designer' };
    const supervisor = { ...design, id: 'design-supervisor', threadSource: 'codex_design_supervisor' };
    const architect = { ...design, id: 'design-architect', threadSource: 'codex_design_architect' };
    const builder = { ...design, id: 'design-builder', threadSource: 'codex_design_builder' };
    const originatorOnly = { id: 'design-originator', name: 'Design worker', cwd: '/workspace/demo', originator: 'codex-design' };
    const designHome = { id: 'design-home', name: 'Design session', cwd: '/home/user/.codex2/design/workflows/test', originator: 'codex-web-ui' };
    window.mockListPages = { first: { data: [design, designer, supervisor, architect, builder, originatorOnly, designHome, { id: 'a', name: 'Ordinary session', cwd: '/workspace/demo' }] } };
    await refreshThreads();
    mockSocket.emit('thread/started', { thread: design });
    mockSocket.emit('turn/started', { threadId: design.id, turn: { id: 'design-turn', items: [] } });
    mockSocket.emit('thread/started', { thread: supervisor });
    mockSocket.emit('turn/started', { threadId: supervisor.id, turn: { id: 'supervisor-turn', items: [] } });
  });
  await expect(page.locator('[data-thread-id="a"]')).toBeVisible();
  await expect(page.locator('[data-thread-id="design-worker"]')).toHaveCount(0);
  await expect(page.locator('[data-thread-id="design-author"]')).toHaveCount(0);
  await expect(page.locator('[data-thread-id="design-supervisor"]')).toHaveCount(0);
  await expect(page.locator('[data-thread-id="design-architect"]')).toHaveCount(0);
  await expect(page.locator('[data-thread-id="design-builder"]')).toHaveCount(0);
  await expect(page.locator('[data-thread-id="design-originator"]')).toHaveCount(0);
  await expect(page.locator('[data-thread-id="design-home"]')).toHaveCount(0);
  expect(await page.evaluate(() => state.runtimes.has('design-worker'))).toBe(false);
  expect(await page.evaluate(() => state.runtimes.has('design-supervisor'))).toBe(false);
  expect(errors).toEqual([]);
});

test('btw streams an ephemeral question without saving a branch or changing the parent', async ({ page }) => {
  const errors = await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress', items: [] } });
  await page.locator('#composer-input').fill('/btw What does the current plan mean?');
  await page.locator('#composer-input').press('Enter');
  await expect(page.getByRole('region', { name: 'Temporary question', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => mockSocket.held.some(request => request.method === 'turn/start'))).toBe(true);
  const request = await page.evaluate(() => mockSocket.requests.find(request => request.method === 'thread/fork'));
  expect(request.params).toMatchObject({ threadId: 'a', ephemeral: true, excludeTurns: true, sandbox: 'read-only', approvalPolicy: 'never' });
  expect(request.params.deferGoalContinuation).toBeUndefined();
  expect(request.params.lastTurnId).toBeUndefined();
  expect(request.params.developerInstructions).toContain('original task continues separately');
  expect(await page.evaluate(() => mockSocket.requests.filter(request => ['turn/start', 'turn/steer', 'turn/interrupt'].includes(request.method) && request.params.threadId === 'a'))).toEqual([]);
  expect(await page.evaluate(() => mockSocket.held.find(request => request.method === 'turn/start').params.input[0].text)).toContain('What does the current plan mean?');
  const threadId = await page.evaluate(() => temporaryQuestion.threadId);
  await page.evaluate(threadId => {
    mockSocket.emit('turn/started', { threadId, turn: { id: 'btw-turn', status: 'inProgress', items: [] } });
    mockSocket.emit('item/agentMessage/delta', { threadId, turnId: 'btw-turn', itemId: 'btw-answer', delta: 'Temporary streamed answer' });
  }, threadId);
  await expect(page.locator('.btw-panel .chat-assistant')).toContainText('Temporary streamed answer');
  expect(await page.evaluate(() => Object.keys(state.branches))).not.toContain(threadId);
  expect(await page.evaluate(threadId => Object.keys(sessionStorage).some(key => key.includes(threadId)), threadId)).toBe(false);
  await expect(page.locator('#conversation')).not.toContainText('Temporary streamed answer');
  await page.evaluate(() => { window.discardedBtwView = temporaryQuestion.view; });
  await page.getByRole('button', { name: 'Close temporary question', exact: true }).click();
  await expect(page.locator('.btw-panel')).toHaveCount(0);
  expect(await page.evaluate(() => discardedBtwView.events.signal.aborted && discardedBtwView.entries.length === 0)).toBe(true);
  await expect.poll(() => page.evaluate(threadId => mockSocket.requests.some(request => request.method === 'turn/interrupt' && request.params.threadId === threadId), threadId)).toBe(true);
  expect(await page.evaluate(() => runtimeFor('a').running)).toBe(true);
  expect(errors).toEqual([]);
});





test('unopened workflow worker streams do not allocate transcripts or hide human approval requests', async ({ page }) => {
  const errors = await setup(page);
  const outcome = await page.evaluate(() => {
    const before = state.activity.length;
    handleNotification('thread/started', { thread: { id: 'workflow-worker', threadSource: 'workflow_worker' } });
    handleNotification('turn/started', { threadId: 'workflow-worker', turn: { id: 'worker-turn', status: 'inProgress', items: [] } });
    for (let index = 0; index < 500; index += 1) handleNotification('item/agentMessage/delta', { threadId: 'workflow-worker', turnId: 'worker-turn', itemId: 'worker-output', delta: 'Large worker output '.repeat(50) });
    const after = state.activity.length;
    handleServerRequest({ id: 998, method: 'item/commandExecution/requestApproval', params: { threadId: 'workflow-worker', turnId: 'worker-turn', command: 'Review this worker command', cwd: '/workspace/demo' } });
    return { allocated: state.runtimes.has('workflow-worker'), before, after };
  });
  expect(outcome.allocated).toBe(false);
  expect(outcome.after).toBe(outcome.before);
  await expect(page.locator('#approval-layer')).toBeVisible();
  await expect(page.locator('.approval-detail')).toContainText('Review this worker command');
  await emit(page, 'serverRequest/resolved', { threadId: 'workflow-worker', requestId: 998 });
  await expect(page.locator('#approval-layer')).toBeHidden();
  await expect(page.locator('.chat-assistant')).toHaveCount(18);
  expect(errors).toEqual([]);
});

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








test('error notifications stay readable, selectable and copyable in Chat and modal dialogs', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const message = 'thread not loaded: unavailable-thread\nDetails: ' + 'Long error detail / '.repeat(100);
  for (const mode of ['chat', 'modal']) {
    await page.setViewportSize({ width: mode === 'chat' ? 1360 : 390, height: mode === 'chat' ? 900 : 640 });
    if (mode === 'modal') {
      await page.locator('#settings-button').click();
      await expect(page.locator('#settings-title')).toBeVisible();
    }
    await page.evaluate(message => toast(message, 'error'), message);
    const notification = page.locator('.toast.error');
    const text = notification.locator('.toast-message');
    await expect(text).toHaveText(message);
    await text.dblclick({ position: { x: 10, y: 8 } });
    expect(await page.evaluate(() => getSelection().toString())).not.toBe('');
    await page.keyboard.press('Control+C');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await page.evaluate(() => getSelection().toString()));
    await page.evaluate(() => getSelection().removeAllRanges());
    await notification.getByRole('button', { name: 'Copy message', exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(message);
    const bounds = await notification.boundingBox();
    const viewport = page.viewportSize();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
    await page.screenshot({ path: testInfo.outputPath(`copyable-error-${mode}.png`) });
    if (mode === 'chat') {
      await page.waitForTimeout(4400);
      await expect(notification).toBeVisible();
    }
    if (mode === 'modal') {
      await page.locator('.settings-heading [data-close-dialog]').click();
      await expect(page.locator('#toast-root .toast.error')).toBeVisible();
    }
    await notification.getByRole('button', { name: 'Dismiss notification', exact: true }).click();
    await expect(notification).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test('normal sessions exclude blueprint bindings from listings, hidden pages and project deletion', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(async () => {
    mockBackend.workflow = { blueprints: [], bindings: { b: 'design' } };
    const row = id => ({ id, name: id === 'a' ? 'Blueprint: just an ordinary name' : 'Not named like a blueprint', cwd: '/workspace/demo', updatedAt: 1 });
    window.mockListPages = { first: { data: [row('b')], nextCursor: 'next' }, next: { data: [row('a')] } };
    window.mockDirectoryThreads = [row('a'), row('b')];
    await refreshThreads();
  });
  await expect(page.locator('[data-thread-id="a"]')).toBeVisible();
  await expect(page.locator('[data-thread-id="b"]')).toHaveCount(0);
  await expect(page.locator('#thread-list')).toContainText('Blueprint: just an ordinary name');
  await page.evaluate(() => deleteProjectSessions('/workspace/demo', 'demo'));
  await expect(page.locator('.bulk-delete-row')).toHaveCount(1);
  await expect(page.locator('.bulk-delete-row input')).toHaveValue('a');
  expect(await page.evaluate(() => mockSocket.requests.some(request => request.method === 'workflow' && request.params.request.action === 'bindings' && request.params.request.thread_ids.includes('b')))).toBe(true);
  expect(errors).toEqual([]);
});









test('preferences distinguish saved revisions from loaded values and preserve scope when editing', async ({ page }) => {
  const errors = await setup(page);
  await page.locator('#settings-button').click();
  await page.locator('[data-settings-tab="preferences"]').click();
  await expect(page.locator('[data-preference-id="p1"] summary')).toContainText('Pending next request');
  await page.getByText('Loaded context snapshot (1)', { exact: true }).click();
  await expect(page.locator('#preferences-manager')).toContainText('Use English');
  await page.locator('[data-preference-id="p1"] summary').click();
  await page.locator('[data-preference-edit]').click();
  await page.locator('[data-preference-form] textarea').fill('Use Chinese by default');
  await expect(page.locator('[data-preference-form] select[name="scope"]')).toHaveValue('global');
  await page.locator('[data-preference-form] button[type="submit"]').click();
  await expect(page.locator('[data-preference-id="p1"] summary')).toContainText('Use Chinese by default');
  const saved = await page.evaluate(() => mockSocket.requests.find(request => request.method === 'preferences' && request.params.request.op === 'upsert'));
  expect(saved.params.threadId).toBe('a');
  expect(saved.params.request.scope).toBe('global');
  expect(saved.params.request.id).toBe('p1');
  expect(errors).toEqual([]);
});

test('preferences allow global management without a selected session and recover from backend failure', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => { state.activeThread = null; renderConversation(); });
  await page.evaluate(() => { window.mockErrors = { preferences: 'Preferences unavailable' }; });
  await page.locator('#settings-button').click();
  await page.locator('[data-settings-tab="preferences"]').click();
  await expect(page.locator('#preferences-manager [role="alert"]')).toHaveText('Preferences unavailable');
  await page.evaluate(() => { delete window.mockErrors.preferences; });
  await page.locator('[data-preference-retry]').click();
  await expect(page.locator('[data-preference-new]')).toBeVisible();
  await page.locator('[data-preference-new]').click();
  await page.locator('[data-preference-form] textarea').fill('Preserve code source');
  await page.locator('[data-preference-form] select[name="scope"]').selectOption('global');
  await page.locator('[data-preference-form] button[type="submit"]').click();
  await expect(page.locator('#preferences-manager')).toContainText('Preserve code source');
  const saved = await page.evaluate(() => mockSocket.requests.find(request => request.method === 'preferences' && request.params.request.op === 'upsert'));
  expect(saved.params.threadId).toBeNull();
  expect(errors).toEqual([]);
});

test('permissions presets update sandbox and approvals together and survive resume', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.evaluate(() => { window.mockHoldPermissionConfirmation = true; });
  await page.locator('#approval-policy-button').click();
  await page.locator('[data-permission-preset=":danger-full-access"]').click();
  await expect(page.locator('#permission-profile')).toHaveValue(':danger-full-access');
  await expect(page.locator('#permission-approval')).toHaveValue('never');
  await page.screenshot({ path: testInfo.outputPath('permissions.png') });
  await page.locator('#permissions-form [type="submit"]').click();
  await expect(page.locator('#permissions-form [type="submit"]')).toHaveText('Applying…');
  await expect(page.locator('#approval-policy-label')).toHaveText('Default');
  const update = await page.evaluate(() => mockSocket.requests.find(request => request.method === 'thread/settings/update'));
  expect(update.params).toEqual({ threadId: 'a', permissions: ':danger-full-access', approvalPolicy: 'never' });
  await page.evaluate(() => {
    mockSocket.emit('thread/settings/updated', mockPendingPermissions);
    window.mockHoldPermissionConfirmation = false;
  });
  await expect(page.locator('#permissions-form')).toHaveCount(0);
  await expect(page.locator('#approval-policy-label')).toHaveText('Full Access');
  await page.reload();
  await page.locator('[data-thread-id="a"]').click();
  await expect(page.locator('#approval-policy-label')).toHaveText('Full Access');
  for (const [profile, label] of [[':read-only', 'Read Only'], [':workspace', 'Default']]) {
    await page.locator('#approval-policy-button').click();
    await page.locator(`[data-permission-preset="${profile}"]`).click();
    await page.locator('#permissions-form [type="submit"]').click();
    await expect(page.locator('#approval-policy-label')).toHaveText(label);
  }
  expect(await page.evaluate(() => localStorage.getItem('codex.web.permissions'))).toBeNull();
  expect(errors).toEqual([]);
});

test('approval-only changes keep the existing sandbox and custom profile', async ({ page }) => {
  const errors = await setup(page);
  await emit(page, 'thread/settings/updated', { threadSettings: { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/extra'], networkAccess: true }, activePermissionProfile: { id: 'custom-profile' } } });
  await page.locator('#approval-policy-button').click();
  await expect(page.locator('#permission-profile')).toHaveValue('');
  await page.locator('#permission-approval').selectOption('never');
  await page.locator('#permissions-form [type="submit"]').click();
  await expect(page.locator('#permissions-form')).toHaveCount(0);
  const update = await page.evaluate(() => mockSocket.requests.find(request => request.method === 'thread/settings/update'));
  expect(update.params).toEqual({ threadId: 'a', approvalPolicy: 'never' });
  expect(errors).toEqual([]);
});

test('permissions rejection and disconnect preserve confirmed values', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => { window.mockErrors = { 'thread/settings/update': 'Full Access is disallowed by server requirements' }; });
  await page.locator('#approval-policy-button').click();
  await page.locator('[data-permission-preset=":danger-full-access"]').click();
  await page.locator('#permissions-form [type="submit"]').click();
  await expect(page.locator('#permission-error')).toContainText('disallowed');
  await expect(page.locator('#approval-policy-label')).toHaveText('Default');
  expect(await page.evaluate(() => localStorage.getItem('codex.web.permissions'))).toBeNull();
  await page.evaluate(() => { window.mockErrors = {}; window.mockHoldPermissionConfirmation = true; });
  await page.locator('#permissions-form [type="submit"]').click();
  await expect(page.locator('#permissions-form [type="submit"]')).toHaveText('Applying…');
  await page.evaluate(() => mockSocket.close());
  await expect(page.locator('#permission-error')).toContainText('Disconnected');
  await expect(page.locator('#approval-policy-label')).toHaveText('Default');
  expect(errors).toEqual([]);
});

test('new session permissions are browser defaults and can be reset', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => clearActiveThread());
  await page.locator('#approval-policy-button').click();
  await page.locator('[data-permission-preset=":danger-full-access"]').click();
  await page.locator('#permissions-form [type="submit"]').click();
  expect(await page.evaluate(() => localStorage.getItem('codex.web.permissions'))).toBe(':danger-full-access');
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/settings/update'))).toHaveLength(0);
  await page.locator('#workspace-path').fill('/workspace/full-access');
  await page.locator('#start-workspace').click();
  await expect(page.locator('#approval-policy-label')).toHaveText('Full Access');
  const start = await page.evaluate(() => mockSocket.requests.find(request => request.method === 'thread/start'));
  expect(start.params.permissions).toBe(':danger-full-access');
  expect(start.params.approvalPolicy).toBe('never');
  await page.locator('[data-thread-id="a"]').click();
  await expect(page.locator('#approval-policy-label')).toHaveText('Default');
  await page.evaluate(() => clearActiveThread());
  await page.locator('#approval-policy-button').click();
  await page.locator('#permission-profile').selectOption('');
  await page.locator('#permission-approval').selectOption('');
  await page.locator('#permissions-form [type="submit"]').click();
  await page.locator('#workspace-path').fill('/workspace/server-default');
  await page.locator('#start-workspace').click();
  await expect(page.locator('#approval-policy-label')).toHaveText('Default');
  const lastStart = await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/start').at(-1));
  expect(lastStart.params).not.toHaveProperty('permissions');
  expect(lastStart.params).not.toHaveProperty('approvalPolicy');
  expect(errors).toEqual([]);
});

test('permissions notification from another session does not replace current settings', async ({ page }) => {
  const errors = await setup(page);
  await emit(page, 'thread/settings/updated', { threadId: 'b', threadSettings: { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, activePermissionProfile: { id: ':danger-full-access' } } });
  await expect(page.locator('#approval-policy-label')).toHaveText('Default');
  await emit(page, 'thread/settings/updated', { threadSettings: { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, activePermissionProfile: { id: ':danger-full-access' } } });
  await expect(page.locator('#approval-policy-label')).toHaveText('Full Access');
  expect(errors).toEqual([]);
});

test('permissions sandbox can change independently of approvals', async ({ page }) => {
  const errors = await setup(page);
  await page.locator('#approval-policy-button').click();
  await page.locator('#permission-profile').selectOption(':read-only');
  await page.locator('#permissions-form [type="submit"]').click();
  await expect(page.locator('#approval-policy-label')).toHaveText('Read Only');
  const update = await page.evaluate(() => mockSocket.requests.find(request => request.method === 'thread/settings/update'));
  expect(update.params).toEqual({ threadId: 'a', permissions: ':read-only' });
  await page.locator('#approval-policy-button').click();
  await page.locator('#permission-approval').selectOption('never');
  await page.locator('#permissions-form [type="submit"]').click();
  await expect(page.locator('#approval-policy-label')).toHaveText('Read Only · Never ask');
  expect(errors).toEqual([]);
});

test('permissions dialog fits mobile and disables edits for parent-managed agents', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.locator('#sidebar-toggle').click();
  await page.locator('#approval-policy-button').click();
  await expect(page.locator('#permission-profile')).toBeInViewport();
  await expect(page.locator('#permissions-form [type="submit"]')).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('permissions-mobile.png') });
  await page.locator('#permissions-form [data-close-dialog]').click();
  await page.evaluate(() => {
    state.activeThread.historyReadOnly = true;
  });
  await page.locator('#approval-policy-button').click();
  await expect(page.locator('#permission-profile')).toBeDisabled();
  await expect(page.locator('#permissions-form [type="submit"]')).toBeDisabled();
  expect(errors).toEqual([]);
});

for (const viewport of [{ width: 1360, height: 900 }, { width: 390, height: 700 }]) {
  test(`directory picker keeps its layout stable during searches (${viewport.width})`, async ({ page }, testInfo) => {
    const errors = await setup(page);
    await page.setViewportSize(viewport);
    await page.route('**/api/directories?**', async route => {
      const prefix = new URL(route.request().url()).searchParams.get('prefix');
      await new Promise(resolve => setTimeout(resolve, 220));
      await route.fulfill({ json: { directories: prefix?.startsWith('z') ? [] : Array.from({ length: 16 }, (_, index) => `alpha-${index}`) } });
    });
    await page.evaluate(() => document.querySelector('#new-thread').click());
    const input = page.locator('#dialog-cwd');
    const list = page.locator('#dialog-directory-suggestions');
    await expect(list.locator('.directory-option')).toHaveCount(16);
    await page.screenshot({ path: testInfo.outputPath('directory-picker.png') });
    const original = await input.boundingBox();
    await page.evaluate(() => {
      window.directoryFrames = [];
      window.trackDirectoryFrames = true;
      const track = () => {
        if (!window.trackDirectoryFrames) return;
        const input = document.querySelector('#dialog-cwd');
        const list = document.querySelector('#dialog-directory-suggestions');
        const dialog = input.closest('dialog');
        const rect = element => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        };
        window.directoryFrames.push({ input: rect(input), list: rect(list), dialog: rect(dialog), hidden: list.hidden, loading: list.textContent.includes('Loading directories') });
        requestAnimationFrame(track);
      };
      track();
    });
    await input.fill('/a');
    await expect(list).toHaveAttribute('aria-busy', 'true');
    await expect(list.locator('.directory-option')).toHaveCount(16);
    await expect(list.locator('strong').first()).toHaveText('a');
    await expect(list).not.toHaveAttribute('aria-busy', 'true');
    await input.fill('/z');
    await expect(list).toContainText('No matching directories');
    const sameResult = await list.locator('.directory-empty').elementHandle();
    await input.fill('/zz');
    await expect(list).toHaveAttribute('aria-busy', 'true');
    await expect(list).not.toHaveAttribute('aria-busy', 'true');
    expect(await sameResult.evaluate(element => element.isConnected)).toBe(true);
    const frames = await page.evaluate(() => {
      window.trackDirectoryFrames = false;
      return window.directoryFrames;
    });
    expect(frames.length).toBeGreaterThan(5);
    for (const frame of frames) {
      expect(frame.hidden).toBe(false);
      expect(frame.loading).toBe(false);
      expect(Math.abs(frame.input.y - original.y)).toBeLessThan(1);
      expect(Math.abs(frame.list.height - frames[0].list.height)).toBeLessThan(1);
      expect(Math.abs(frame.dialog.height - frames[0].dialog.height)).toBeLessThan(1);
    }
    await expect(input).toBeFocused();
    await expect(page.locator('#new-thread-form button[type="submit"]')).toBeInViewport();
    expect(errors).toEqual([]);
  });
}

test('directory picker cancels pending searches on Escape and only enters a directory with a slash', async ({ page }) => {
  const errors = await setup(page);
  const queries = [];
  await page.route('**/api/directories?**', async route => {
    const query = new URL(route.request().url()).searchParams;
    queries.push({ path: query.get('path'), prefix: query.get('prefix') });
    await new Promise(resolve => setTimeout(resolve, 180));
    await route.fulfill({ json: { directories: query.get('prefix') === 't' ? ['t', 'tmp'] : ['t', 'tmp', 'usr'] } });
  });
  await page.locator('#new-thread').click();
  const input = page.locator('#dialog-cwd');
  const list = page.locator('#dialog-directory-suggestions');
  await input.fill('/');
  await expect(list.locator('.directory-option')).toHaveCount(3);
  await input.press('ArrowDown');
  await input.fill('/t');
  await expect(input).not.toHaveAttribute('aria-activedescendant');
  await expect(list.locator('.directory-option')).toHaveCount(2);
  expect(queries.at(-1)).toEqual({ path: '/', prefix: 't' });
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(input).toHaveValue('/t/');
  await expect(list.locator('.directory-option')).toHaveCount(3);
  expect(queries.at(-1)).toEqual({ path: '/t/', prefix: '' });
  await input.fill('/tmp');
  await page.waitForRequest('**/api/directories?path=%2F&prefix=tmp');
  await input.press('Escape');
  await expect(list).toBeHidden();
  await page.waitForTimeout(350);
  await expect(list).toBeHidden();
  await expect(page.locator('#new-thread-form')).toBeVisible();
  expect(errors).toEqual([]);
});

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
  expect(requests.filter(request => request.method === 'thread/list' && request.params.ancestorThreadId).some(request => request.params.cursor === 'agents-page-2')).toBe(true);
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

test('global Working view stays synchronized with agent tabs and streamed work', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  const child = page.frameLocator('#agent-frame');
  const work = child.locator('[data-work-turn="agent-1-turn"]');
  await expect(work).not.toHaveAttribute('open', '');
  await page.locator('#work-view-toggle').click();
  await expect(child.locator('#work-view-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(work).toHaveAttribute('open', '');
  await expect(child.locator('.chat-reasoning')).toContainText('Inspect the implementation');
  await expect(child.locator('.chat-tool-details')).not.toHaveAttribute('open', '');
  const frame = page.frames().find(frame => frame.url().includes('pane=agent'));
  await frame.evaluate(() => {
    mockSocket.emit('turn/started', { threadId: 'agent-1', turn: { id: 'agent-expanded-live', status: 'inProgress', items: [] } });
    mockSocket.emit('item/started', { threadId: 'agent-1', turnId: 'agent-expanded-live', item: { id: 'agent-expanded-reason', type: 'reasoning', summary: ['Live child reasoning'] } });
  });
  await expect(child.locator('[data-work-turn="agent-expanded-live"]')).toHaveAttribute('open', '');
  await expect(child.locator('[data-entry="agent-expanded-reason"]')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('agents-working-expanded-desktop.png'), animations: 'disabled' });
  await page.locator('#work-view-toggle').click();
  await expect(work).not.toHaveAttribute('open', '');
  await expect(child.locator('[data-work-turn="agent-expanded-live"]')).not.toHaveAttribute('open', '');
  await child.locator('#work-view-toggle').click();
  await expect(page.locator('#work-view-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(work).toHaveAttribute('open', '');
  await page.locator('#agents-tree [data-agent-id="agent-3"]').click();
  await expect(child.locator('[data-work-turn="agent-3-turn"]')).toHaveAttribute('open', '');
  await expect(child.locator('.chat-reasoning')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath('agents-working-expanded-mobile.png'), animations: 'disabled' });
  await child.locator('#work-view-toggle').click();
  await expect(child.locator('[data-work-turn="agent-3-turn"]')).not.toHaveAttribute('open', '');
  await expect(child.locator('#work-view-toggle')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#work-view-toggle')).toHaveAttribute('aria-pressed', 'false');
  expect(errors).toEqual([]);
});

test('global Working view hydrates lazy agent activity without duplicate requests', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.addInitScript(() => {
    window.mockHonorItemsView = true;
    window.mockHoldMethods = ['thread/items/list'];
  });
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  const child = page.frameLocator('#agent-frame');
  await expect(child.locator('.chat-assistant')).toContainText('Atlas result');
  const frame = page.frames().find(frame => frame.url().includes('pane=agent'));
  await page.locator('#work-view-toggle').click();
  await expect(child.locator('[data-work-turn="agent-1-turn"]')).toHaveAttribute('open', '');
  await expect(child.locator('.chat-work-loading')).toBeVisible();
  await expect.poll(() => frame.evaluate(() => mockSocket.held.filter(request => request.method === 'thread/items/list' && request.params.turnId === 'agent-1-turn').length)).toBe(1);
  await frame.evaluate(() => {
    const request = mockSocket.held.find(request => request.method === 'thread/items/list' && request.params.turnId === 'agent-1-turn');
    const turn = window.top.mockBackend.histories['agent-1'][0];
    mockSocket.reply(request, { data: turn.items.map(item => ({ turnId: turn.id, item })), nextCursor: null });
  });
  await expect(child.locator('.chat-work-loading')).toHaveCount(0);
  await expect(child.locator('.chat-reasoning')).toBeVisible();
  await expect(child.locator('[data-entry="agent-1-tool"]')).toBeVisible();
  await expect(child.locator('.chat-tool-details')).not.toHaveAttribute('open', '');
  expect(await frame.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/items/list' && request.params.turnId === 'agent-1-turn').length)).toBe(1);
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

test('Agents discovers four nested V2 agents without relying on source filters or loaded activity', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await expect(page.locator('#agents-tree .agent-row')).toHaveCount(4);
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/list' && request.params.ancestorThreadId).every(request => !request.params.sourceKinds && request.params.modelProviders.length === 0))).toBe(true);
  await emit(page, 'turn/started', { turn: { id: 'v2-turn', status: 'inProgress', items: [
    { id: 'v2-start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'agent-2', agentPath: '/root/review', prompt: 'Review the task graph ownership rules.', model: 'test-model', reasoningEffort: 'high' },
  ] } });
  await page.locator('#agents-tree [data-agent-id="agent-2"]').click();
  await page.locator('#agent-task > summary').click();
  await expect(page.locator('#agent-task-text')).toHaveText('Review the task graph ownership rules.');
  await page.locator('#close-agents').click();
  await page.locator('#work-view-toggle').click();
  await page.locator('[data-entry="v2-start"] .chat-tool-details > summary').click();
  await expect(page.locator('[data-entry="v2-start"]')).toContainText('Review the task graph ownership rules.');
  await emit(page, 'item/completed', { item: { id: 'v2-parent-start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'agent-1', agentPath: '/root/a' } });
  await expect(page.locator('[data-entry="v2-parent-start"] > article > details > summary')).toContainText('1 subagent');
  await page.locator('[data-entry="v2-parent-start"] > article > details > summary').click();
  await expect(page.locator('[data-entry="v2-parent-start"] [data-agent-open="agent-3"]')).toHaveCount(1);
});

test('Agents distinguishes unavailable task text from a missing task assignment', async ({ page }) => {
  await setup(page);
  await seedAgents(page);
  await emit(page, 'turn/started', { turn: { id: 'native-turn', status: 'inProgress', items: [
    { id: 'native-start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'agent-1', agentPath: '/root/a', model: 'test-model', reasoningEffort: 'high' },
  ] } });
  await page.locator('#work-view-toggle').click();
  const record = page.locator('[data-entry="native-start"]');
  await record.locator('.chat-tool-details > summary').click();
  await expect(record).toContainText('No readable task text is available locally. Native agent messages may arrive encrypted.');
  await expect(record).not.toContainText('The saved event does not contain a task description.');
  await record.locator('[data-agent-open="agent-1"]').click();
  await page.locator('#agent-task > summary').click();
  await expect(page.locator('#agent-task-text')).toHaveText('No readable task text is available locally. Native agent messages may arrive encrypted.');
  await emit(page, 'item/completed', { item: { id: 'native-start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'agent-1', agentPath: '/root/a', prompt: 'A readable task provided by the backend.' } });
  await expect(page.locator('#agent-task-text')).toHaveText('A readable task provided by the backend.');
  await expect(record).toContainText('A readable task provided by the backend.');
  await expect(record).not.toContainText('may arrive encrypted');
});

test('Task graph wheel zoom is faster while buttons and zoom limits stay unchanged', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.mockGraph = { enabled: true, revision: 1, nodes: [
      { id: 'phase', title: 'Phase', parent: null, status: 'in_progress', version: 1 },
    ] };
  });
  await page.locator('#graph-toggle').click();
  await expect(page.locator('#graph-canvas canvas').first()).toBeVisible();
  await page.evaluate(() => { graphView.cy.zoom(1); });
  await page.locator('#graph-canvas').hover();
  await page.mouse.wheel(0, -5);
  const wheelZoom = Math.pow(10, 5 / 250 * 1);
  await expect.poll(() => page.evaluate(() => graphView.cy.zoom())).toBeCloseTo(wheelZoom, 5);
  await page.locator('#graph-zoom-in').click();
  expect(await page.evaluate(() => graphView.cy.zoom())).toBeCloseTo(wheelZoom * 1.25, 5);
  await page.locator('#graph-zoom-out').click();
  expect(await page.evaluate(() => graphView.cy.zoom())).toBeCloseTo(wheelZoom, 5);
  await page.evaluate(() => { graphView.cy.zoom(graphView.cy.maxZoom()); });
  await page.locator('#graph-canvas').hover();
  await page.mouse.wheel(0, -5);
  expect(await page.evaluate(() => graphView.cy.zoom())).toBeLessThanOrEqual(2.5);
});

test('Task graph shows hierarchy, ownership, details and lazy saved results without losing expansions', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.evaluate(() => {
    window.mockGraph = { enabled: true, revision: 4, nodes: [
      { id: 'root', title: 'Summarize articles', parent: null, position: 0, status: 'in_progress', version: 1, visibility: 'macro', owner: 'a', summary: 'Read each source once.' },
      { id: 'article', title: 'Article one', parent: 'root', position: 0, status: 'done', version: 2, visibility: 'detail', owner: 'agent-1', summary: 'Complete and validated.', assignment: { state: 'completed', child_thread_id: 'agent-1' } },
      { id: 'failed', title: 'Missing source', parent: 'root', position: 1, status: 'failed', version: 1, visibility: 'detail', needs_review: true },
    ], results: [{ id: 'result-1', node_id: 'article', title: 'Article summary', status: 'done', version: 1, published_version: 1, summary: 'Completed source.', key: { canonical_source_id: 'article://1' }, sections: { summary: { bytes: 42 } } }] };
  });
  await page.locator('#graph-toggle').click();
  await expect(page.locator('#graph-tree [data-node]')).toHaveCount(3);
  await expect(page.locator('#graph-summary')).toContainText('3 tasks · 1 done');
  await expect(page.locator('#graph-canvas canvas').first()).toBeVisible();
  await page.evaluate(() => { graphView.cy.zoom(1); graphView.cy.center(graphView.cy.getElementById('node:article')); });
  const position = await page.evaluate(() => graphView.cy.getElementById('node:article').renderedPosition());
  await page.locator('#graph-canvas').click({ position });
  await expect(page.locator('#graph-detail')).toContainText('Complete and validated.');
  await expect(page.locator('#graph-detail')).toContainText('agent-1');
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/taskGraph' && request.params.request.op === 'section'))).toHaveLength(0);
  await page.locator('[data-result="result-1"] > summary').click();
  await page.locator('[data-section="summary"] > summary').click();
  await expect(page.locator('.graph-section pre')).toHaveText('Saved article summary');
  await page.locator('#graph-refresh').click();
  await expect(page.locator('[data-result="result-1"]')).toHaveAttribute('open', '');
  await expect(page.locator('[data-section="summary"]')).toHaveAttribute('open', '');
  await page.evaluate(() => { mockGraph.revision += 1; mockGraph.nodes[2].status = 'blocked'; });
  await page.locator('#graph-refresh').click();
  await expect(page.locator('#graph-summary')).toContainText('Revision 5');
  await expect(page.locator('[data-section="summary"]')).toHaveAttribute('open', '');
  await page.locator('[data-section-more]').click();
  await expect(page.locator('.graph-section pre')).toHaveText('Saved article summarySaved article summary');
  const initialZoom = await page.evaluate(() => graphView.cy.zoom());
  await page.locator('#graph-zoom-in').click();
  expect(await page.evaluate(() => graphView.cy.zoom())).toBeGreaterThan(initialZoom);
  const viewport = await page.evaluate(() => ({ pan: graphView.cy.pan(), zoom: graphView.cy.zoom(), position: graphView.cy.getElementById('node:article').position() }));
  await page.locator('#graph-refresh').click();
  await expect(page.locator('#graph-refresh')).toBeEnabled();
  expect(await page.evaluate(() => ({ pan: graphView.cy.pan(), zoom: graphView.cy.zoom(), position: graphView.cy.getElementById('node:article').position() }))).toEqual(viewport);
  await page.locator('#graph-fit').click();
  expect(await page.evaluate(() => graphView.cy.edges().length)).toBe(2);
  await expect.poll(() => page.locator('#graph-canvas canvas').evaluateAll(canvases => canvases.reduce((painted, canvas) => {
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let index = 3; index < pixels.length; index += 4) if (pixels[index] > 0) painted += 1;
    return painted;
  }, 0))).toBeGreaterThan(100);
  await page.screenshot({ path: testInfo.outputPath('graph-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#graph-canvas')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const bounds = graphView.cy.nodes().renderedBoundingBox();
    return bounds.x1 >= 0 && bounds.y1 >= 0 && bounds.x2 <= graphView.cy.width() && bounds.y2 <= graphView.cy.height();
  })).toBe(true);
  expect(await page.locator('#task-graph').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('graph-mobile.png') });
  await page.locator('#graph-filter').selectOption('failed');
  await expect(page.locator('#graph-canvas-empty')).toHaveText('No matching tasks.');
  expect(errors).toEqual([]);
});

test('Task graph loads all title pages, handles errors and never keeps stale session details', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.mockGraph = { enabled: false, revision: 1, nodes: Array.from({ length: 205 }, (_, index) => ({ id: `node-${index}`, title: `Task ${index}`, parent: null, position: index, status: 'pending', version: 1 })) };
  });
  await send(page, '/graph');
  await expect(page.locator('#graph-tree [data-node]')).toHaveCount(205);
  await expect(page.locator('#graph-mode')).toHaveText('Not enabled');
  await page.locator('#graph-search').fill('Task 204');
  await expect(page.locator('#graph-tree [data-node]')).toHaveCount(1);
  await page.locator('#graph-view-list').click();
  await page.locator('[data-node="node-204"]').click();
  await expect(page.locator('#graph-detail h2')).toHaveText('Task 204');
  await page.locator('#graph-close').click();
  await page.locator('[data-thread-id="b"]').click();
  await page.evaluate(() => { window.mockErrors = { 'thread/taskGraph': 'Method not found' }; });
  await page.locator('#graph-toggle').click();
  await expect(page.locator('#graph-status')).toContainText('Task graph unavailable');
  await expect(page.locator('#graph-detail')).not.toContainText('Task 204');
  await expect(page.locator('#graph-enabled')).toHaveCount(0);
});

test('Task graph default writes global config without changing the selected session', async ({ page }) => {
  await setup(page);
  const toggle = page.locator('#graph-default-enabled');
  await expect(toggle).toBeEnabled();
  await toggle.check();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toBeChecked();
  const writes = await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'config/batchWrite'));
  expect(writes.at(-1).params).toEqual({ edits: [{ keyPath: 'features.task_graph', value: true, mergeStrategy: 'replace' }], reloadUserConfig: false });
  await page.locator('#graph-toggle').click();
  await expect(page.locator('#graph-mode')).toHaveText('Not enabled');
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/taskGraph' && request.params.request.op === 'configure'))).toHaveLength(0);
  await page.locator('#graph-close').click();
  await page.evaluate(() => { window.mockErrors = { 'config/batchWrite': 'Config is read-only' }; });
  await toggle.click();
  await expect(page.locator('#graph-default-status')).toHaveText('Config is read-only');
  await expect(toggle).toBeChecked();
});

test('Task graph has a distinct icon and global controls share the connection footer below the account', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await expect(page.locator('#graph-toggle use')).toHaveAttribute('href', '#icon-network');
  await expect(page.locator('#fork-thread use')).toHaveAttribute('href', '#icon-fork');
  await expect(page.locator('.topbar #theme-toggle')).toHaveCount(0);
  const theme = page.locator('.sidebar-bottom #theme-toggle');
  await expect(theme).toBeVisible();
  await theme.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(theme).toHaveAttribute('title', 'Switch to light theme');
  const checkFooterLayout = async () => {
    const bounds = await page.evaluate(() => {
      const account = document.querySelector('#account-button').getBoundingClientRect();
      const footer = document.querySelector('.sidebar-footer').getBoundingClientRect();
      const settings = document.querySelector('#settings-button').getBoundingClientRect();
      const theme = document.querySelector('#theme-toggle').getBoundingClientRect();
      const connection = document.querySelector('.connection-state').getBoundingClientRect();
      return { accountBottom: account.bottom, footerTop: footer.top, footerRight: footer.right, settingsTop: settings.top, settingsRight: settings.right, themeTop: theme.top, themeLeft: theme.left, themeRight: theme.right, connectionRight: connection.right, settingsLeft: settings.left };
    });
    expect(bounds.accountBottom).toBeLessThanOrEqual(bounds.footerTop);
    expect(bounds.connectionRight).toBeLessThanOrEqual(bounds.settingsLeft);
    expect(bounds.settingsRight).toBeLessThanOrEqual(bounds.themeLeft);
    expect(bounds.settingsTop).toBe(bounds.themeTop);
    expect(bounds.themeRight).toBeLessThanOrEqual(bounds.footerRight);
    await expect(page.locator('.sidebar-footer-actions #settings-button')).toHaveText('');
    await expect(page.locator('.sidebar-footer-actions #theme-toggle')).toHaveText('');
  };
  await checkFooterLayout();
  await page.screenshot({ path: testInfo.outputPath('global-theme-desktop.png') });
  await theme.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
  await page.locator('#sidebar-reopen').click();
  await checkFooterLayout();
  await theme.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: testInfo.outputPath('global-theme-mobile.png'), animations: 'disabled' });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(errors).toEqual([]);
});

test('Task graph ignores delayed pages from a closed session and honors root-owned mode', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => { window.mockHoldMethods = ['thread/taskGraph']; });
  await page.locator('#graph-toggle').click();
  await expect.poll(() => page.evaluate(() => mockSocket.held.filter(request => request.method === 'thread/taskGraph').length)).toBe(1);
  await page.locator('#graph-close').click();
  await page.locator('[data-thread-id="b"]').click();
  await page.evaluate(() => {
    window.mockHoldMethods = [];
    window.mockGraph = { enabled: true, revision: 1, can_configure: false, nodes: [] };
  });
  await page.locator('#graph-toggle').click();
  await expect(page.locator('#graph-summary')).toHaveText('0 tasks · 0 done · Revision 1');
  await expect(page.locator('#graph-mode')).toHaveText('Enabled');
  await page.evaluate(() => {
    const request = mockSocket.held.find(request => request.method === 'thread/taskGraph');
    mockSocket.reply(request, { result: { enabled: false, revision: 99, total_nodes: 1, nodes: [{ id: 'stale', title: 'Stale task', status: 'failed' }] } });
  });
  await expect(page.locator('#graph-tree')).not.toContainText('Stale task');
  await expect(page.locator('#graph-summary')).toContainText('Revision 1');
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
  const toolsLeft = await page.locator('#work-view-toggle').evaluate(node => node.getBoundingClientRect().left);
  expect(modelRight).toBeLessThanOrEqual(toolsLeft + 1);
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


test('committed rewind removes stale messages even when reloading fails and retries without another revert', async ({ page }) => {
  await setup(page);
  await page.locator('[data-entry="user-16"] [data-history-action="rewind"]').click();
  await page.evaluate(() => { window.mockErrors = { 'thread/resume': 'Reload temporarily unavailable' }; });
  await page.locator('#history-form [type="submit"]').click();
  await expect(page.locator('#history-error')).toContainText('History was rewound');
  await expect(page.locator('#history-form [type="submit"]')).toHaveText('Retry loading');
  await expect(page.locator('[data-entry="user-16"]')).toHaveCount(0);
  await expect(page.locator('[data-entry="user-17"]')).toHaveCount(0);
  await expect(page.locator('.chat-assistant')).toHaveCount(16);
  await expect(page.locator('#composer-input')).toHaveValue('Question 16: inspect this implementation.');
  await page.evaluate(() => { window.mockErrors = {}; });
  await page.locator('#history-form [type="submit"]').click();
  await expect(page.locator('#history-form')).toHaveCount(0);
  await expect(page.locator('.chat-assistant')).toHaveCount(16);
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/revert'))).toHaveLength(1);
});

test('same-session reload discards obsolete hydration pages and queued work without corrupting fresh activity', async ({ page }) => {
  await setup(page);
  await page.evaluate(async () => {
    window.mockHonorItemsView = true;
    window.mockHoldMethods = ['thread/items/list'];
    await openThread('a');
    requestTurnHydration('history-17', 100);
    requestTurnHydration('history-16', 100);
    requestTurnHydration('history-15', 100);
  });
  await expect.poll(() => page.evaluate(() => mockSocket.held.filter(request => request.method === 'thread/items/list').length)).toBe(2);
  await page.evaluate(async () => {
    window.oldSnapshotRequests = [...mockSocket.held];
    await openThread('a');
    window.mockHoldMethods = [];
    const request = oldSnapshotRequests.find(request => request.params.turnId === 'history-17');
    mockSocket.reply(request, { data: [{ turnId: 'history-17', item: { id: 'stale-page-message', type: 'userMessage', content: [{ type: 'text', text: 'Obsolete snapshot' }] } }], nextCursor: 'obsolete-items-page' });
  });
  await expect.poll(() => page.evaluate(() => runtimeFor().turnHydration.get('history-17'))).toBe('full');
  await page.evaluate(() => {
    const request = oldSnapshotRequests.find(request => request.params.turnId === 'history-16');
    mockSocket.reply(request, null, { code: -32600, message: 'Obsolete history error' });
  });
  await expect.poll(() => page.evaluate(() => state.turnHydrationActive)).toBe(0);
  expect(await page.evaluate(() => mockSocket.requests.some(request => request.params?.cursor === 'obsolete-items-page'))).toBe(false);
  expect(await page.evaluate(() => runtimeFor().turnHydration.get('history-16'))).toBe('full');
  await expect(page.locator('[data-entry="stale-page-message"]')).toHaveCount(0);
  await expect(page.locator('[data-entry="assistant-17"]')).toContainText('Response 17');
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

test('Code Mode activity retains source, output and failures inside Worked', async ({ page }, testInfo) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'code-mode', status: 'inProgress', items: [] } });
  const item = { id: 'code-mode-call', type: 'dynamicToolCall', namespace: 'code_mode', tool: 'exec', arguments: { code: 'text(await tools.exec_command({cmd: "pwd"}))' }, status: 'inProgress' };
  await emit(page, 'item/started', { turnId: 'code-mode', item });
  const work = page.locator('[data-work-turn="code-mode"]');
  await expect(work).not.toHaveAttribute('open', '');
  await work.locator(':scope > summary').click();
  const detail = page.locator('[data-entry="code-mode-call"] .chat-tool-details');
  await expect(detail).not.toHaveAttribute('open', '');
  await detail.locator('summary').click();
  await expect(detail.locator('.chat-command')).toContainText('exec_command');
  await emit(page, 'item/completed', { turnId: 'code-mode', item: { ...item, status: 'failed', success: false, error: 'failed to spawn code-mode host: No such file or directory', contentItems: [{ type: 'inputText', text: 'Diagnostic output' }] } });
  await emit(page, 'turn/completed', { turn: { id: 'code-mode', status: 'completed', items: [] } });
  await expect(work.locator('.chat-work-status')).toHaveText('1 failed tool');
  await expect(detail).toHaveAttribute('open', '');
  await expect(detail.locator('.chat-output')).toContainText('Diagnostic output');
  await expect(detail.locator('.chat-output')).toContainText('No such file or directory');
  await page.screenshot({ path: testInfo.outputPath('worked-code-mode-error-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#sidebar-toggle').click();
  await expect(detail).toBeVisible();
  await detail.locator('.chat-output').scrollIntoViewIfNeeded();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('worked-code-mode-error-mobile.png'), animations: 'disabled' });
});

test('activity load failures show the reason and retry without closing Worked', async ({ page }) => {
  await setup(page);
  await page.evaluate(async () => {
    window.mockHonorItemsView = true;
    window.mockErrors = { 'thread/items/list': 'History temporarily unavailable' };
    mockBackend.histories.a = [{ id: 'retry-history', status: 'completed', items: [
      { id: 'retry-user', type: 'userMessage', content: [{ type: 'text', text: 'Inspect history' }] },
      { id: 'retry-tool', type: 'commandExecution', command: 'pwd', status: 'completed', aggregatedOutput: '/workspace/demo' },
      { id: 'retry-answer', type: 'agentMessage', phase: 'final_answer', text: 'Done' },
    ] }];
    await openThread('a');
  });
  const work = page.locator('[data-work-turn="retry-history"]');
  await work.locator(':scope > summary').click();
  await expect(work.locator('.chat-work-loading')).toContainText('History temporarily unavailable');
  await page.evaluate(() => { window.mockErrors = {}; });
  await work.getByRole('button', { name: 'Retry loading activity' }).click();
  await expect(page.locator('[data-entry="retry-tool"]')).toBeVisible();
  await expect(work).toHaveAttribute('open', '');
  await expect(work.locator('.chat-work-loading')).toHaveCount(0);
});

test('request errors stay selectable in the transcript and retain turn details after hydration', async ({ page }) => {
  await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'request-error', status: 'inProgress', items: [] } });
  await emit(page, 'error', { turnId: 'request-error', willRetry: true, error: { message: 'Invalid tools schema', additionalDetails: 'Function collaboration.spawn_agent is reserved', codexErrorInfo: 'other' } });
  const error = page.locator('[data-entry="turn-error-request-error"]');
  await expect(error).toContainText('Retrying: Invalid tools schema');
  await expect(error).toContainText('collaboration.spawn_agent');
  await expect(error).not.toContainText('"other"');
  await page.evaluate(() => document.querySelectorAll('.toast').forEach(node => node.remove()));
  await expect(error).toBeVisible();
  expect(await error.locator('.chat-error-message').evaluate(node => getComputedStyle(node).userSelect)).toBe('text');
  await page.evaluate(() => {
    const error = { message: 'Turn failed', additionalDetails: 'Detailed provider response', codexErrorInfo: 'other' };
    rememberTurn(runtimeFor('a'), { id: 'request-error', status: 'failed', error });
    replaceHydratedTurn('a', 'request-error', []);
  });
  await expect(page.locator('[data-entry="turn-status-request-error"]')).toContainText('Detailed provider response');
  await expect(page.locator('[data-entry="turn-status-request-error"]')).not.toContainText('"other"');
  expect(await page.evaluate(() => turnErrorText({ message: 'Request failed', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } } }))).toContain('"httpStatusCode": 400');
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
  });
  await expect.poll(() => page.evaluate(() => mockSocket.held.filter(request => request.method === 'thread/resume').length)).toBe(1);
  await page.evaluate(() => { void openThread('c'); });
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

test('double clicking a wrapped Chinese user message copies no layout newlines', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:4178' });
  await setup(page);
  const source = '此次乃测试，创建一些简单任务进行图操作，同时创建子agent构造出： 你->A 你->B A->C A->D的局面';
  await emit(page, 'item/completed', { turnId: 'native-copy-turn', item: { id: 'native-copy-user', type: 'userMessage', content: [{ type: 'text', text: source }] } });
  const message = page.locator('[data-entry="native-copy-user"] .chat-user-text');
  for (const width of [1360, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width < 760) await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
    await page.locator('#composer-input').fill('Keep this draft');
    await message.dblclick();
    const selected = await page.evaluate(() => getSelection().getRangeAt(0).toString());
    expect(selected.length).toBeGreaterThan(0);
    expect(source).toContain(selected);
    await page.keyboard.press('Control+C');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(selected);
    expect(copied).not.toMatch(/[\r\n]/);
    await expect(page.locator('#composer-input')).toHaveValue('Keep this draft');
    await page.evaluate(() => getSelection().removeAllRanges());
  }
});

test('copying a user record boundary excludes labels, controls and rich-text breaks', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(() => {
    const record = document.querySelector('[data-entry="user-17"]');
    const range = document.createRange(); range.selectNodeContents(record);
    getSelection().removeAllRanges(); getSelection().addRange(range);
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', '<p>old formatted clipboard</p>');
    const event = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData });
    record.dispatchEvent(event);
    getSelection().removeAllRanges();
    return { prevented: event.defaultPrevented, types: [...clipboardData.types], text: clipboardData.getData('text/plain') };
  });
  expect(result).toEqual({ prevented: true, types: ['text/plain'], text: 'Question 17: inspect this implementation.' });
});

test('user message selection copies original whitespace without Markdown paragraph breaks', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:4178' });
  const errors = await setup(page);
  const source = '# Literal heading\nFirst line\nSecond line\n\n- First item\n- Second item\n\n```text\n  indented\n\twith a tab\n\nlast code line\n```\n\n\nFinal `literal` paragraph <script>window.userMarkupRan=true</script>\n';
  await emit(page, 'item/completed', { turnId: 'copy-turn', item: { id: 'copy-user', type: 'userMessage', content: [{ type: 'text', text: source }] } });
  const body = page.locator('[data-entry="copy-user"] .chat-user-body');
  await body.evaluate(node => {
    const range = document.createRange(); range.selectNodeContents(node);
    getSelection().removeAllRanges(); getSelection().addRange(range);
  });
  await page.keyboard.press('Control+C');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source);
  await expect(body.locator('h1, p, ul, pre, script')).toHaveCount(0);
  expect(await page.evaluate(() => window.userMarkupRan)).toBeUndefined();

  const start = source.indexOf('First line');
  const end = source.indexOf('Final');
  await body.locator('.chat-user-text').evaluate((node, { start, end }) => {
    const range = document.createRange(); range.setStart(node.firstChild, start); range.setEnd(node.firstChild, end);
    getSelection().removeAllRanges(); getSelection().addRange(range);
  }, { start, end });
  await page.keyboard.press('Control+C');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source.slice(start, end));
  await page.evaluate(() => getSelection().removeAllRanges());
  await expect(page.locator('[data-entry="assistant-17"] strong')).toHaveText('bold text');
  await expect(page.locator('[data-entry="assistant-17"] code')).toHaveText('inline code');
  await body.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('user-message-whitespace-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
  await body.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('user-message-whitespace-mobile.png'), animations: 'disabled' });
  expect(errors).toEqual([]);
});

test('copy message uses stored text for historical messages and inserted messages', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedUserMessage = text; } } }));
  await page.locator('[data-entry="user-17"]').getByRole('button', { name: 'Copy message', exact: true }).click();
  expect(await page.evaluate(() => window.copiedUserMessage)).toBe('Question 17: inspect this implementation.');
  const text = '  Follow up\r\n\r\nKeep indentation\n\tand tabs\n\n';
  await page.evaluate(async text => {
    mockBackend.histories.a = [{ id: 'copy-steer-turn', status: 'completed', items: [
      { id: 'copy-initial', type: 'userMessage', content: [{ type: 'text', text: 'Start' }] },
      { id: 'copy-steer', type: 'userMessage', content: [{ type: 'text', text }, { type: 'text', text: 'Last part\n' }] },
    ] }];
    await openThread('a', true);
  }, text);
  await page.locator('[data-work-turn="copy-steer-turn"] > summary').click();
  const record = page.locator('[data-entry="copy-steer"]');
  await expect(record.locator('.chat-user')).toHaveClass(/chat-steer/);
  const copy = record.getByRole('button', { name: 'Copy message', exact: true });
  await expect(copy).toHaveText('');
  await expect(copy).toHaveAttribute('title', 'Copy message');
  await copy.click();
  expect(await page.evaluate(() => window.copiedUserMessage)).toBe(`${text}\nLast part\n`);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('Clipboard permission denied'); }; });
  await copy.click();
  await expect(page.locator('.toast.error')).toContainText('Clipboard permission denied');
});

test('user copy handling leaves assistant, composer and cross-message selections alone', async ({ page }) => {
  await setup(page);
  const results = await page.evaluate(() => {
    const user = document.querySelector('[data-entry="user-17"] .chat-user-text');
    const assistant = document.querySelector('[data-entry="assistant-17"] p');
    const composer = document.querySelector('#composer-input');
    function probe(start, end, target) {
      const range = document.createRange();
      range.setStart(start, 0); range.setEnd(end, end.childNodes.length);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', 'unchanged');
      const event = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData });
      target.dispatchEvent(event);
      return { prevented: event.defaultPrevented, text: clipboardData.getData('text/plain') };
    }
    const results = [probe(assistant, assistant, assistant), probe(user, assistant, user), probe(user, user, composer)];
    getSelection().removeAllRanges();
    return results;
  });
  expect(results).toEqual(Array(3).fill({ prevented: false, text: 'unchanged' }));
});

test('code block buttons copy only code and fit desktop and mobile in both themes', async ({ page }, testInfo) => {
  await setup(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async text => { window.copiedCode = text; },
  } }));
  const source = '  const value = "<tag>&";\n\n\tconsole.log(value);\n';
  await emit(page, 'item/completed', { item: { id: 'copy-code', type: 'agentMessage', text: `Inline \`code\`.\n\n\`\`\`js\n${source}\`\`\`\n\n\`\`\`\nsecond block\n\`\`\`` } });
  const record = page.locator('[data-entry="copy-code"]');
  const buttons = record.locator('[data-copy-code]');
  await expect(buttons).toHaveCount(2);
  await expect(buttons.first()).toHaveAttribute('title', 'Copy code');
  await expect(buttons.first()).toHaveText('');
  await buttons.first().click();
  expect(await page.evaluate(() => window.copiedCode)).toBe(source);
  await expect(buttons.first()).toHaveAttribute('title', 'Copied');
  await buttons.last().click();
  expect(await page.evaluate(() => window.copiedCode)).toBe('second block\n');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    for (const viewport of [{ width: 1360, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      if (viewport.width < 760) await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
      await record.scrollIntoViewIfNeeded();
      const bounds = await record.locator('.chat-code-block').first().evaluate(block => {
        const button = block.querySelector('button').getBoundingClientRect();
        const pre = block.querySelector('pre').getBoundingClientRect();
        const frame = block.getBoundingClientRect();
        return { fits: button.left >= frame.left && button.right <= frame.right, separated: button.bottom <= pre.top, rightGap: frame.right - button.right };
      });
      expect(bounds.fits).toBe(true);
      expect(bounds.separated).toBe(true);
      expect(bounds.rightGap).toBeLessThan(10);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`code-copy-${theme}-${viewport.width}.png`), animations: 'disabled' });
    }
  }
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('Clipboard permission denied'); }; });
  await buttons.first().click();
  await expect(page.locator('.toast.error')).toContainText('Clipboard permission denied');
});

test('code copy buttons follow streamed code and include tool source and output', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async text => { window.copiedCode = text; },
  } }));
  await emit(page, 'turn/started', { turn: { id: 'copy-stream', status: 'inProgress', items: [] } });
  await page.locator('#work-view-toggle').click();
  await emit(page, 'item/agentMessage/delta', { turnId: 'copy-stream', itemId: 'stream-code', delta: '```py\nprint("first")\n' });
  const record = page.locator('[data-entry="stream-code"]');
  await expect(record.locator('[data-copy-code]')).toHaveCount(1);
  await record.locator('[data-copy-code]').click();
  expect(await page.evaluate(() => window.copiedCode)).toBe('print("first")\n');
  await emit(page, 'item/agentMessage/delta', { turnId: 'copy-stream', itemId: 'stream-code', delta: 'print("second")\n```' });
  await expect(record.locator('[data-copy-code]')).toHaveCount(1);
  await record.locator('[data-copy-code]').click();
  expect(await page.evaluate(() => window.copiedCode)).toBe('print("first")\nprint("second")\n');
  await emit(page, 'item/completed', { turnId: 'copy-stream', item: { id: 'copy-tool', type: 'commandExecution', command: 'printf test', status: 'completed', aggregatedOutput: '  output\n\n' } });
  const tool = page.locator('[data-entry="copy-tool"]');
  await tool.locator('.chat-tool-details > summary').click();
  await tool.getByRole('button', { name: 'Copy code', exact: true }).click();
  expect(await page.evaluate(() => window.copiedCode)).toBe('printf test');
  await tool.getByRole('button', { name: 'Copy output', exact: true }).click();
  expect(await page.evaluate(() => window.copiedCode)).toBe('  output\n\n');
});

test('Formula preview is opt-in, reversible and always copies the exact source', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.previewCopy = text; } } }));
  const source = 'p = student = π_θ\nq = teacher = π_E_i\n';
  const answer = '~~~text\n' + source + '~~~\n\n~~~python\nx_i = y_t\n~~~';
  await emit(page, 'item/completed', { item: { id: 'preview-source', type: 'agentMessage', phase: 'final_answer', text: answer } });
  const record = page.locator('[data-entry="preview-source"]');
  const block = record.locator('.chat-code-block').first();
  await expect(record.locator('.katex')).toHaveCount(0);
  await expect(record.getByRole('button', { name: 'Formula preview', exact: true })).toHaveCount(1);
  await expect(block.locator('pre')).toBeVisible();
  await block.getByRole('button', { name: 'Formula preview', exact: true }).click();
  await expect(block.locator('pre')).toBeHidden();
  await expect(block.locator('math mtr')).toHaveCount(2);
  await block.getByRole('button', { name: 'Copy code', exact: true }).click();
  expect(await page.evaluate(() => window.previewCopy)).toBe(source);
  await emit(page, 'item/completed', { item: { id: 'unrelated-preview-record', type: 'agentMessage', phase: 'final_answer', text: 'Another response.' } });
  await expect(block.locator('pre')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('formula-preview-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => closeMobileSidebar());
  await expect.poll(() => page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('formula-preview-mobile.png') });
  await block.getByRole('button', { name: 'Show source', exact: true }).click();
  await expect(block.locator('pre')).toBeVisible();
  await expect(block.locator('pre code')).toHaveText(source);
  await expect(block.locator('.chat-code-preview')).toBeHidden();
  expect(await page.evaluate(() => state.items.find(entry => entry.item.id === 'preview-source').item.text)).toBe(answer);
  expect(await page.evaluate(() => localStorage.getItem('codex.web.mathInCodeBlocks'))).toBeNull();
  expect(errors).toEqual([]);
});

test('Formula preview handles streaming, invalid input and unsafe LaTeX without changing tool output', async ({ page }) => {
  const errors = await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'preview-live', status: 'inProgress' } });
  await emit(page, 'item/started', { item: { id: 'preview-stream', type: 'agentMessage', phase: 'final_answer', text: '' } });
  await emit(page, 'item/agentMessage/delta', { itemId: 'preview-stream', delta: '~~~latex\n\\frac{a_i}{b_i}\n' });
  const block = page.locator('[data-entry="preview-stream"] .chat-code-block');
  await block.getByRole('button', { name: 'Formula preview', exact: true }).click();
  await expect(block.locator('.katex')).toHaveCount(1);
  await emit(page, 'item/agentMessage/delta', { itemId: 'preview-stream', delta: '+ c_j\n~~~' });
  await expect(block.getByRole('button', { name: 'Show source', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(block.locator('annotation')).toContainText('+ c_j');
  await expect(block.locator('pre')).toBeHidden();
  const cases = ['~~~text\nSome explanation with y_t and arbitrary prose.\n~~~', '~~~latex\n\\frac{1}{\n~~~', '~~~latex\n\\href{javascript:alert(1)}{unsafe}\n~~~'];
  for (const [index, text] of cases.entries()) {
    await emit(page, 'item/completed', { item: { id: `preview-invalid-${index}`, type: 'agentMessage', phase: 'final_answer', text } });
    const record = page.locator(`[data-entry="preview-invalid-${index}"]`);
    await record.getByRole('button', { name: 'Formula preview', exact: true }).click();
    await expect(record.locator('a[href^="javascript:"], script, [onclick]')).toHaveCount(0);
    if (index < 2) {
      await expect(record.locator('pre')).toBeVisible();
      await expect(record.locator('.chat-preview-notice')).toContainText('source is shown unchanged');
    }
  }
  await emit(page, 'item/completed', { item: { id: 'preview-tool', type: 'commandExecution', command: 'echo y_t', aggregatedOutput: 'p = π_θ', status: 'completed' } });
  const tool = page.locator('[data-entry="preview-tool"]');
  await expect(tool.locator('[data-math-preview]')).toHaveCount(0);
  await expect(tool.locator('.chat-command')).toHaveText('echo y_t');
  expect(errors).toEqual([]);
});

test('Math formatting instructions preserve project configuration and only affect new Web sessions', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => { window.mockDeveloperInstructions = 'Keep the original project instructions.'; });
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await expect(page.locator('#settings-math-output')).toBeChecked();
  await expect(page.locator('#settings-inline-math')).not.toBeChecked();
  await expect(page.locator('#settings-block-math')).not.toBeChecked();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  expect(await page.evaluate(() => mockSocket.requests.some(request => request.method === 'thread/resume' && request.params.developerInstructions))).toBe(false);
  await page.evaluate(() => clearActiveThread());
  await page.locator('#workspace-path').fill('/workspace/math-project');
  await page.locator('#start-workspace').click();
  await expect(page.locator('#thread-path')).toContainText('/workspace/math-project');
  const requests = await page.evaluate(() => mockSocket.requests);
  const start = requests.find(request => request.method === 'thread/start');
  expect(start.params.developerInstructions).toContain('Keep the original project instructions.\n\n');
  expect(start.params.developerInstructions).toContain('use $...$ for inline math and $$...$$ for display math');
  expect(requests.some(request => request.method === 'config/read' && request.params.cwd === '/workspace/math-project')).toBe(true);
  expect(requests.some(request => request.method === 'config/batchWrite')).toBe(false);
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await page.locator('#settings-math-output').uncheck();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await page.evaluate(() => clearActiveThread());
  await page.locator('#workspace-path').fill('/workspace/no-formatting');
  await page.locator('#start-workspace').click();
  await expect(page.locator('#thread-path')).toContainText('/workspace/no-formatting');
  const next = await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/start').at(-1));
  expect(next.params).not.toHaveProperty('developerInstructions');
  await page.reload();
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await expect(page.locator('#settings-math-output')).not.toBeChecked();
  expect(errors).toEqual([]);
});

test('Math formatting config failures do not create a thread with replacement instructions', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => { clearActiveThread(); window.mockErrors = { 'config/read': 'Cannot load project configuration' }; });
  await page.locator('#workspace-path').fill('/workspace/config-error');
  await page.locator('#start-workspace').click();
  await expect(page.locator('.toast.error').last()).toContainText('Cannot load project configuration');
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/start'))).toHaveLength(0);
  await expect(page.locator('#start-workspace')).toBeEnabled();
  expect(errors).toEqual([]);
});

test('Global settings groups preferences, supports keyboard navigation and works without a selected session', async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => { state.activeThread = null; renderConversation(); });
  await page.getByRole('button', { name: 'Global settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('tab')).toHaveCount(5);
  await expect(dialog.getByRole('tab', { name: 'Appearance' })).toHaveAttribute('aria-selected', 'true');
  await dialog.getByRole('combobox', { name: 'Theme', exact: true }).selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('#theme-toggle')).toHaveAttribute('title', 'Switch to light theme');
  await dialog.getByRole('tab', { name: 'Appearance' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('tab', { name: 'Conversation' })).toBeFocused();
  await expect(dialog.locator('#settings-inline-math')).not.toBeChecked();
  await expect(dialog.locator('#settings-block-math')).not.toBeChecked();
  await dialog.getByRole('checkbox', { name: 'Expand Working sections', exact: true }).check();
  await expect(page.locator('#work-view-toggle')).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('tab', { name: 'Conversation' }).focus();
  await page.keyboard.press('End');
  await expect(dialog.getByRole('tab', { name: 'Account', exact: true })).toBeFocused();
  await expect(dialog.locator('#settings-account-status')).not.toBeEmpty();
  await dialog.getByRole('button', { name: 'Manage account', exact: true }).click();
  await expect(page.locator('.account-dialog')).toBeVisible();
  await expect(page.locator('#global-settings')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await send(page, '/settings');
  await expect(page.locator('#global-settings')).toBeVisible();
  await expect(page.locator('#settings-theme')).toHaveValue('dark');
  await expect(page.locator('.approval-policy-menu')).toHaveCount(0);
  expect(await page.evaluate(() => mockSocket.held.length)).toBe(0);
  expect(errors).toEqual([]);
});

test('Global settings math switches independently rerender existing records and restore literal code', async ({ page }) => {
  const errors = await setup(page);
  const tick = String.fromCharCode(96);
  const answer = [
    'Standard: $z_i$. Unmarked: y_t.',
    ['y_<t', '$x_j$', 'file_name'].map(value => tick + value + tick).join(' '),
    tick.repeat(3) + 'text\ng_t = log π_θ(y_t|x, y_<t)\n' + tick.repeat(3),
    tick.repeat(3) + 'latex\n\\frac{a_i}{b_i}\n' + tick.repeat(3),
    tick.repeat(3) + 'python\nx_i = y_t\n' + tick.repeat(3),
  ].join('\n\n');
  await emit(page, 'item/completed', { item: { id: 'settings-math', type: 'agentMessage', phase: 'final_answer', text: answer } });
  const record = page.locator('[data-entry="settings-math"]');
  await expect(record.locator('.katex')).toHaveCount(1);
  await expect(record.locator('pre code')).toHaveCount(3);
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await page.locator('#settings-inline-math').check();
  await expect(record.locator('.katex')).toHaveCount(3);
  await expect(record.locator('pre code')).toHaveCount(3);
  await expect(record.locator('p code')).toHaveText('file_name');
  await page.locator('#settings-block-math').check();
  await expect(record.locator('.katex')).toHaveCount(5);
  await expect(record.locator('pre:not([hidden]) code')).toHaveText('x_i = y_t\n');
  await expect(record.locator('pre code')).toHaveCount(3);
  await page.locator('#settings-inline-math').uncheck();
  await expect(record.locator('.katex')).toHaveCount(3);
  await expect(record.locator('p code')).toHaveText(['y_<t', '$x_j$', 'file_name']);
  await page.locator('#settings-block-math').uncheck();
  await expect(record.locator('.katex')).toHaveCount(1);
  await expect(record.locator('pre code')).toHaveCount(3);
  await expect(record.locator('.chat-math-error')).toHaveCount(0);
  expect(await page.evaluate(() => mockSocket.requests.filter(request => ['config/batchWrite', 'thread/settings/update', 'turn/start'].includes(request.method)))).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('Global settings math handles named operands and preserves multiple equation rows', async ({ page }, testInfo) => {
  const errors = await setup(page);
  const tick = String.fromCharCode(96);
  const fence = tick.repeat(3);
  const source = 'p = student = π_θ\nq = teacher = π_E_i';
  const reference = 'policy = π_θ\nreference = π_E_i';
  const mixed = 'p = student = π_θ\nThis explains the formula.';
  const answer = [
    fence + 'text\n' + source + '\n' + fence,
    fence + 'text\n' + reference + '\n' + fence,
    'Inline: ' + tick + 'p = student = π_θ' + tick + ' and ' + tick + 'file_name' + tick,
    fence + 'python\n' + source + '\n' + fence,
    fence + 'text\n' + mixed + '\n' + fence,
    fence + 'text\np = current student = π_θ\n' + fence,
  ].join('\n\n');
  await emit(page, 'item/completed', { item: { id: 'named-equations', type: 'agentMessage', phase: 'final_answer', text: answer } });
  const record = page.locator('[data-entry="named-equations"]');
  await expect(record.locator('.katex')).toHaveCount(0);
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await page.locator('#settings-inline-math').check();
  await expect(record.locator('.katex')).toHaveCount(1);
  await expect(record.locator('pre code')).toHaveCount(5);
  await page.locator('#settings-block-math').check();
  await expect(record.locator('.katex')).toHaveCount(3);
  await expect(record.locator('.chat-math-error')).toHaveCount(0);
  await expect(record.locator('pre:not([hidden]) code')).toHaveCount(3);
  await expect(record.locator('pre code')).toHaveCount(5);
  const first = record.locator('.chat-math-display').first();
  await expect(first.locator('math mtr')).toHaveCount(2);
  await expect(first.locator('annotation')).toContainText('\\mathrm{student}');
  await expect(first.locator('annotation')).toContainText('\\mathrm{teacher}');
  await expect(first.locator('annotation')).toContainText('\\pi _{E_i}');
  await expect(record.locator('.chat-math-display').nth(1).locator('annotation')).toContainText('\\mathrm{reference}');
  await expect(record.locator('pre:not([hidden]) code').first()).toHaveText(source + '\n');
  await expect(record.locator('pre:not([hidden]) code').nth(1)).toHaveText(mixed + '\n');
  await expect(record.locator('p code')).toHaveText('file_name');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await record.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('named-equations.png') });
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await page.locator('#settings-block-math').uncheck();
  await expect(record.locator('pre code').first()).toHaveText(source + '\n');
  await expect(record.locator('pre code')).toHaveCount(5);
  expect(errors).toEqual([]);
});

test('Global settings persist math preferences and synchronize existing subagent panes', async ({ page }) => {
  const errors = await setup(page);
  await seedAgents(page);
  await page.locator('#agents-toggle').click();
  await page.locator('#agents-tree [data-agent-id="agent-1"]').click();
  const child = page.frameLocator('#agent-frame');
  await expect(child.locator('.chat-assistant')).toContainText('Atlas result');
  const frame = page.frames().find(frame => frame.url().includes('pane=agent'));
  const text = 'Math: ' + String.fromCharCode(96) + 'y_t' + String.fromCharCode(96);
  await frame.evaluate(text => mockSocket.emit('item/completed', { threadId: 'agent-1', turnId: 'agent-1-turn', item: { id: 'child-math-setting', type: 'agentMessage', phase: 'final_answer', text } }), text);
  const childRecord = child.locator('[data-entry="child-math-setting"]');
  await expect(childRecord.locator('code')).toHaveText('y_t');
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await page.locator('#settings-inline-math').check();
  await page.locator('#settings-block-math').check();
  await expect(childRecord.locator('.katex')).toHaveCount(1);
  await page.locator('#settings-inline-math').uncheck();
  await expect(childRecord.locator('.katex')).toHaveCount(0);
  await page.locator('#settings-inline-math').check();
  await page.reload();
  await expect(page.locator('[data-thread-id="a"]')).toBeVisible();
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await expect(page.locator('#settings-inline-math')).toBeChecked();
  await expect(page.locator('#settings-block-math')).toBeChecked();
  expect(errors).toEqual([]);
});

test('Global settings task graph mirrors backend saves, errors and connection state', async ({ page }) => {
  const errors = await setup(page);
  await page.locator('#settings-button').click();
  await page.getByRole('tab', { name: 'Task graph', exact: true }).click();
  const toggle = page.locator('#settings-task-graph');
  await expect(toggle).toBeEnabled();
  await toggle.check();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toBeChecked();
  await expect(page.locator('#graph-default-enabled')).toBeChecked();
  await page.evaluate(() => { window.mockErrors = { 'config/batchWrite': 'Config is read-only' }; });
  await toggle.click();
  await expect(page.locator('#settings-graph-status')).toHaveText('Config is read-only');
  await expect(toggle).toBeChecked();
  await page.evaluate(() => mockSocket.close());
  await expect(toggle).toBeDisabled();
  await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
  await expect(page.locator('#settings-inline-math')).toBeEnabled();
  await page.locator('#settings-inline-math').check();
  expect(await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/taskGraph' && request.params.request.op === 'configure'))).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('Global settings fits desktop and mobile in both themes without closing on content clicks', async ({ page }, testInfo) => {
  const errors = await setup(page);
  await page.locator('#settings-button').click();
  const dialog = page.locator('.settings-dialog');
  for (const theme of ['light', 'dark']) {
    await page.getByRole('tab', { name: 'Appearance', exact: true }).click();
    await page.locator('#settings-theme').selectOption(theme);
    await page.getByRole('tab', { name: 'Conversation', exact: true }).click();
    for (const width of [1360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(dialog).toBeVisible();
      const bounds = await dialog.evaluate(element => ({ width: element.scrollWidth, visible: element.clientWidth, left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right, viewport: innerWidth }));
      expect(bounds.width).toBeLessThanOrEqual(bounds.visible + 1);
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(bounds.viewport);
      await dialog.locator('h3').filter({ hasText: 'Conversation' }).click();
      await expect(dialog).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`settings-${theme}-${width}.png`), animations: 'disabled' });
    }
  }
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('LaTeX renders explicit inline and display delimiters without changing code', async ({ page }, testInfo) => {
  const errors = await setup(page);
  const formula = String.raw`E_{x\sim D, y\sim\pi_\theta} [\sum_i w_i \sum_t \sum_v \pi_\theta(v|x, y_{<t}) \cdot \log(\pi_\theta(v|x, y_{<t}) / \pi_{E_i}(v|x, y_{<t}))]`;
  const answer = String.raw`Inline $x_i^2$ and \(\pi_\theta\).

$$\mathbb{E}_{x\sim D}\left[\sum_{i=1}^n w_i\frac{a_i}{b_i}\right]$$

\[\begin{aligned}a_1 &= b^2 \\ c &= \sqrt{x}\end{aligned}\]

$$${formula}$$

Code: ` + '`x_i and $x_j$ and \\(z_k\\)`' + '\n\n```python\nvalue_name = "$$not_math$$"\n```\n\nPrices: $5 and $10. Keep file_name and __bold__.';
  await emit(page, 'item/completed', { item: { id: 'math-answer', type: 'agentMessage', phase: 'final_answer', text: answer } });
  const record = page.locator('[data-entry="math-answer"]');
  await expect(record.locator('.katex')).toHaveCount(5);
  await expect(record.locator('.chat-math-display')).toHaveCount(3);
  await expect(record.locator('math')).toHaveCount(5);
  await expect(record.locator('.chat-math-error')).toHaveCount(0);
  await expect(record.locator('annotation').last()).toContainText('\\sum');
  await expect(record.locator('annotation').last()).toContainText('_{E_i}');
  await expect(record.locator('annotation').last()).toContainText('_{<t}');
  await expect(record.locator('pre code')).toHaveText('value_name = "$$not_math$$"\n');
  await expect(record.locator('p code')).toContainText('x_i and $x_j$');
  await expect(record).toContainText('Prices: $5 and $10. Keep file_name');
  await expect(record.locator('strong')).toHaveText('bold');
  await record.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: testInfo.outputPath('math-desktop.png') });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await page.setViewportSize({ width: 390, height: 780 });
    await page.evaluate(() => closeMobileSidebar());
    await expect.poll(() => page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
    await expect(record.locator('.katex')).toHaveCount(5);
    const bounds = await record.evaluate(element => {
      const formula = element.querySelectorAll('.chat-math-display')[2];
      const visual = formula.querySelector('.katex-html');
      return { width: formula.clientWidth, contentWidth: visual.getBoundingClientRect().width, contentLeft: visual.getBoundingClientRect().left, left: formula.getBoundingClientRect().left, scrollWidth: formula.scrollWidth, viewport: document.documentElement.clientWidth, body: document.documentElement.scrollWidth };
    });
    expect(bounds.body).toBeLessThanOrEqual(bounds.viewport + 1);
    expect(bounds.scrollWidth).toBeGreaterThan(bounds.width);
    expect(bounds.contentLeft).toBeGreaterThanOrEqual(bounds.left - 1);
    const scroll = await record.locator('.chat-math-display').nth(2).evaluate(element => {
      element.scrollLeft = element.scrollWidth;
      const visual = element.querySelector('.katex-html').getBoundingClientRect();
      return { offset: element.scrollLeft, right: element.getBoundingClientRect().right, contentRight: visual.right };
    });
    expect(scroll.offset).toBeGreaterThan(0);
    expect(scroll.contentRight).toBeLessThanOrEqual(scroll.right + 1);
    await record.locator('.chat-math-display').nth(2).evaluate(element => { element.scrollLeft = 0; });
    await page.screenshot({ path: testInfo.outputPath(`math-${theme}-mobile.png`) });
  }
  expect(errors).toEqual([]);
});

test('LaTeX leaves bare notation, inline code and all code blocks literal', async ({ page }) => {
  const errors = await setup(page);
  const tick = String.fromCharCode(96);
  const formula = 'E_{x~D, y~π_θ} [\n  Σ_i w_i\n  Σ_t\n  Σ_v\n  π_θ(v|x, y_<t)\n  · log( π_θ(v|x, y_<t) / π_E_i(v|x, y_<t) )\n]';
  const code = ['y_t and $x_i$ and \\(z_k\\)', '', '$$\\sum_i w_i$$', '\\[\\pi_\\theta\\]'].join('\n');
  const languages = ['', 'text', 'txt', 'plaintext', 'math', 'latex', 'tex', 'python'];
  const blocks = languages.map(language => '~~~' + language + '\n' + code + '\n~~~');
  const answer = [
    'Unmarked: y_t, y_<t, g_t, y ~ π_θ(·|x), file_name and **bold**.',
    formula,
    ['y_<t', '$y_t$', '\\(x_i\\)', '$$x_i$$'].map(value => tick + value + tick).join(' '),
    ...blocks,
    '    $x_i$\n    \\(y_t\\)',
  ].join('\n\n');
  await emit(page, 'item/completed', { item: { id: 'math-literal', type: 'agentMessage', phase: 'final_answer', text: answer } });
  const record = page.locator('[data-entry="math-literal"]');
  await expect(record.locator('.katex, .chat-math-error, .chat-math')).toHaveCount(0);
  await expect(record.locator('pre code')).toHaveCount(languages.length + 1);
  for (const block of (await record.locator('pre code').allTextContents()).slice(0, languages.length)) {
    expect(block).toBe(code + '\n');
  }
  await expect(record.locator('p code')).toHaveText(['y_<t', '$y_t$', '\\(x_i\\)', '$$x_i$$']);
  await expect(record.locator('strong')).toHaveText('bold');
  await emit(page, 'item/completed', { item: { id: 'math-user', type: 'userMessage', content: [{ type: 'text', text: '$x_i$ and \\(y_j\\)' }] } });
  const user = page.locator('[data-entry="math-user"]');
  await expect(user).toContainText('$x_i$ and \\(y_j\\)');
  await expect(user.locator('.katex')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('LaTeX streaming preserves code and only renders a complete delimited expression outside code', async ({ page }) => {
  const errors = await setup(page);
  const tick = String.fromCharCode(96);
  const fence = tick.repeat(3);
  await emit(page, 'turn/started', { turn: { id: 'literal-math-live', status: 'inProgress' } });
  await emit(page, 'item/started', { item: { id: 'literal-math-stream', type: 'agentMessage', phase: 'final_answer', text: '' } });
  const record = page.locator('[data-entry="literal-math-stream"]');
  await emit(page, 'item/agentMessage/delta', { itemId: 'literal-math-stream', delta: '前缀是 ' + tick + 'y_' });
  await expect(record.locator('.katex')).toHaveCount(0);
  await emit(page, 'item/agentMessage/delta', { itemId: 'literal-math-stream', delta: '<t' + tick + '。\n\n' + fence + 'latex\n$g_t$ = \\log\\pi_\\theta(y_t|x, y_{<t})' });
  await expect(record.locator('.katex')).toHaveCount(0);
  await expect(record.locator('pre code')).toHaveCount(1);
  await emit(page, 'item/agentMessage/delta', { itemId: 'literal-math-stream', delta: '\n' + fence + '\n\nRendered: $y_{' });
  await expect(record.locator('.katex')).toHaveCount(0);
  await emit(page, 'item/agentMessage/delta', { itemId: 'literal-math-stream', delta: '<t}$' });
  await expect(record.locator('.katex')).toHaveCount(1);
  await expect(record.locator('pre code')).toHaveCount(1);
  await expect(record.locator('p code')).toHaveText('y_<t');
  await expect(record.locator('.chat-math-error')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('LaTeX streams safely, preserves invalid expressions and blocks unsafe commands and raw HTML', async ({ page }) => {
  const errors = await setup(page);
  await emit(page, 'turn/started', { turn: { id: 'live', status: 'inProgress' } });
  await emit(page, 'item/started', { item: { id: 'math-stream', type: 'agentMessage', phase: 'final_answer', text: '' } });
  await emit(page, 'item/agentMessage/delta', { itemId: 'math-stream', delta: 'Formula: $x_' });
  const record = page.locator('[data-entry="math-stream"]');
  await expect(record).toContainText('$x_');
  await emit(page, 'item/agentMessage/delta', { itemId: 'math-stream', delta: '{i}^2$' });
  await expect(record.locator('.katex')).toHaveCount(1);
  const hostile = String.raw`Bad: $\frac{1}{$

$$\href{javascript:alert(1)}{unsafe}$$

$\htmlStyle{position:fixed}{unsafe}$

<span style="position:fixed" onclick="alert(1)">ordinary HTML</span><script>window.mathInjected = true</script>

$\text{<img src=x onerror=alert(1)>}$`;
  await emit(page, 'item/completed', { item: { id: 'math-safe', type: 'agentMessage', phase: 'final_answer', text: hostile } });
  const safe = page.locator('[data-entry="math-safe"]');
  await expect(safe.locator('.chat-math-error')).toHaveCount(1);
  await expect(safe.locator('.chat-math-error')).toHaveText(String.raw`$\frac{1}{$`);
  await expect(safe.locator('a[href^="javascript:"], img, script, [onclick], [onerror]')).toHaveCount(0);
  await expect(safe.locator('span[style*="position:fixed"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.mathInjected)).toBeUndefined();
  expect(errors).toEqual([]);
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
  await page.locator('#sidebar-reopen').click();
  await page.locator('#theme-toggle').click();
  await page.locator('#sidebar-toggle').click();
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

test('long approval details scroll while all decision buttons stay visible across viewport sizes', async ({ page }, testInfo) => {
  const errors = await setup(page);
  const command = `printf '${'very_long_argument_'.repeat(1000)}'\n${'printf "review this step"\n'.repeat(400)}printf 'END OF COMMAND'`;
  const scenarios = [
    { width: 1360, height: 900, theme: 'light', method: 'item/commandExecution/requestApproval', action: 'accept', decision: 'accept' },
    { width: 390, height: 640, theme: 'dark', method: 'item/commandExecution/requestApproval', action: 'decline', decision: 'decline' },
    { width: 844, height: 320, theme: 'light', method: 'execCommandApproval', action: 'acceptForSession', decision: 'approved_for_session' },
    { width: 320, height: 320, theme: 'dark', method: 'item/fileChange/requestApproval', action: 'accept', decision: 'accept' },
    { width: 390, height: 420, theme: 'light', method: 'unsupported/approval', action: 'reject' },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    await test.step(`${scenario.method} in ${scenario.width} × ${scenario.height}`, async () => {
      await page.setViewportSize({ width: scenario.width, height: scenario.height });
      const id = `long-approval-${index}`;
      await page.evaluate(({ scenario, id, command }) => {
        document.documentElement.dataset.theme = scenario.theme;
        const params = { threadId: 'a', turnId: 'live', cwd: `/workspace/${'nested_directory/'.repeat(100)}` };
        if (scenario.method.includes('commandExecution') || scenario.method === 'execCommandApproval') params.command = command;
        else params.changes = [{ path: 'src/example.txt', diff: command }];
        mockSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, method: scenario.method, params }) }));
      }, { scenario, id, command });
      const root = page.locator('#approval-layer');
      await expect(root).toBeVisible();
      expect(await root.evaluate(element => element.matches(':modal'))).toBe(true);
      const details = page.getByRole('region', { name: 'Approval details' });
      expect(await details.evaluate(element => element.scrollHeight > element.clientHeight && element.clientHeight > 0)).toBe(true);
      if (scenario.method.includes('commandExecution') || scenario.method === 'execCommandApproval') expect(await root.locator('.approval-code').textContent()).toBe(command);
      for (const button of await root.locator('[data-approval]').all()) {
        const bounds = await button.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.y).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(scenario.width);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(scenario.height);
      }
      await details.focus();
      await page.keyboard.press('End');
      await expect.poll(() => details.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      const actions = await root.locator('.approval-actions').boundingBox();
      expect(actions.y + actions.height).toBeLessThanOrEqual(scenario.height);
      await page.screenshot({ path: testInfo.outputPath(`long-approval-${scenario.width}-${scenario.height}.png`) });
      await root.locator(`[data-approval="${scenario.action}"]`).click();
      await expect(root).toBeHidden();
      const response = await page.evaluate(id => mockSocket.requests.find(request => request.id === id && (request.result || request.error)), id);
      if (scenario.decision) expect(response.result).toEqual({ decision: scenario.decision });
      else expect(response.error.code).toBe(-32000);
    });
  }
  expect(errors).toEqual([]);
});


test('approval appears above another modal and Escape does not dismiss either decision or underlying settings', async ({ page }) => {
  const errors = await setup(page);
  await page.locator('#settings-button').click();
  await expect(page.locator('#settings-title')).toHaveText('Settings');
  await page.evaluate(() => mockSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: 'modal-approval', method: 'item/commandExecution/requestApproval', params: { threadId: 'a', command: 'npm run check' } }) })));
  await expect(page.locator('#approval-layer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#approval-layer')).toBeVisible();
  await page.locator('#approval-layer [data-approval="decline"]').click();
  await expect(page.locator('#approval-layer')).toBeHidden();
  await expect(page.locator('#settings-title')).toBeVisible();
  await page.locator('.settings-heading [data-close-dialog]').click();
  expect(errors).toEqual([]);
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
test('session listing includes all providers during pagination and project restoration', async ({ page }) => {
  const errors = await setup(page);
  const initial = await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/list' && !request.params.ancestorThreadId));
  expect(initial.length).toBeGreaterThan(0);
  expect(initial.every(request => Array.isArray(request.params.modelProviders) && request.params.modelProviders.length === 0)).toBe(true);
  await page.evaluate(() => { state.threadsNextCursor = 'next'; });
  await page.evaluate(() => loadMoreThreads());
  await page.evaluate(() => restoreProject('/workspace/demo'));
  const listed = await page.evaluate(() => mockSocket.requests.filter(request => request.method === 'thread/list' && !request.params.ancestorThreadId));
  expect(listed.every(request => Array.isArray(request.params.modelProviders) && request.params.modelProviders.length === 0)).toBe(true);
  expect(errors).toEqual([]);
});
