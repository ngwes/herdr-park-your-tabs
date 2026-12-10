const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createStore } = require('../src/store');

async function fixture(fn) {
  const dir = path.join(__dirname, '..', `.restore test's-${randomUUID()}`);
  await fs.mkdir(dir);
  const session = randomUUID();
  const record = { version: 1, workspace_id: 'w1', tab_id: 'w1:t1', tab_label: 'old',
    workspace_terminal_ids: ['other-terminal'],
    layout: { type: 'pane', pane_id: 'w1:p1' },
    panes: [{ pane_id: 'w1:p1', terminal_id: 'terminal', revision: 1, cwd: dir,
      label: "Bob's pane", agent: 'copilot', status: 'idle', session_id: session }] };
  const state = { agents: [], workspaces: [{ workspace_id: 'w1' }],
    panes: [{ pane_id: 'w1:p2', terminal_id: 'other-terminal', workspace_id: 'w1', tab_id: 'w1:t2' }] };
  const calls = [];
  const api = { async call(method, params) {
    calls.push({ method, params });
    if (method === 'agent.list') return { type: 'agent_list', agents: state.agents };
    if (method === 'workspace.list') return { type: 'workspace_list', workspaces: state.workspaces };
    if (method === 'pane.list') return { type: 'pane_list', panes: state.panes };
    if (method === 'pane.process_info') return { type: 'pane_process_info', process_info: { pane_id: params.pane_id, foreground_processes: [] } };
    if (method === 'workspace.create') return { type: 'workspace_created',
      workspace: { workspace_id: 'new' }, tab: { tab_id: 'new:t1' }, root_pane: { pane_id: 'new:p1' } };
    if (method === 'layout.apply') return { type: 'layout_apply', layout: { workspace_id: params.workspace_id || 'new', tab_id: 'new:t2' } };
    throw new Error('unexpected ' + method);
  }};
  const store = createStore(dir, 'server');
  const id = await store.write(record);
  const options = { api, store, id };
  try { await fn({ dir, session, record, state, calls, api, store, id, options }); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}
const restore = options => require('../src/restore').restoreArchive(options);

test('restores nested layout with direct argv and preserves archive', () => fixture(async f => {
  const second = { ...f.record.panes[0], pane_id: 'w1:p3', terminal_id: 't3', session_id: randomUUID() };
  f.record.panes.push(second);
  f.record.layout = { type: 'split', direction: 'down', ratio: 0.6,
    first: f.record.layout, second: { type: 'pane', pane_id: 'w1:p3' } };
  f.options.id = await f.store.write(f.record);
  const result = await restore(f.options);
  const apply = f.calls.find(x => x.method === 'layout.apply').params;
  assert.equal(apply.workspace_id, 'w1');
  assert.equal(apply.root.ratio, 0.6);
  assert.equal(apply.root.first.cwd, f.dir);
  assert.equal(apply.root.first.label, "Bob's pane");
  assert.deepEqual(apply.root.first.command, ['copilot.exe', `--resume=${f.session}`]);
  assert.equal(apply.root.first.env?.COPILOT_DISABLE_RESUME_AUTO_CD, '1');
  assert.equal(result.tab_id, 'new:t2');
  assert.deepEqual(await f.store.read(f.options.id), f.record);
}));

test('creates a workspace and leaves its initial tab untouched', () => fixture(async f => {
  f.state.workspaces = [];
  await restore(f.options);
  const apply = f.calls.find(x => x.method === 'layout.apply').params;
  assert.equal(apply.tab_id, undefined);
  assert.equal(apply.workspace_id, 'new');
}));

test('restores shell panes whether the archive stores agent null or leaves it out, as 1.1.0 did', () => fixture(async f => {
  f.record.panes = [
    { pane_id: 'w1:p1', terminal_id: 't1', revision: 1, cwd: f.dir, label: null, agent: null, status: 'unknown', session_id: null },
    { pane_id: 'w1:p2', terminal_id: 't2', revision: 1, cwd: f.dir, label: 'shell', status: 'unknown', session_id: null }
  ];
  f.record.layout = { type: 'split', direction: 'right', ratio: 0.5,
    first: { type: 'pane', pane_id: 'w1:p1' }, second: { type: 'pane', pane_id: 'w1:p2' } };
  f.options.id = await f.store.write(f.record);
  await restore(f.options);
  const apply = f.calls.find(x => x.method === 'layout.apply').params;
  assert.equal(apply.root.first.command, undefined);
  assert.equal(apply.root.second.command, undefined);
  assert.equal(apply.root.second.label, 'shell');
}));

test('does not trust a reused workspace ID without surviving terminal identity', () => fixture(async f => {
  f.state.panes = [];
  await restore(f.options);
  const apply = f.calls.find(x => x.method === 'layout.apply').params;
  assert.equal(apply.workspace_id, 'new');
  assert.equal(apply.tab_id, undefined);
}));

test('restores into the given workspace, whatever the archive recorded, without creating one', () => fixture(async f => {
  f.state.workspaces = [{ workspace_id: 'w2' }];
  f.state.panes = [{ pane_id: 'w2:p1', terminal_id: 'restarted-term', workspace_id: 'w2', tab_id: 'w2:t1' }];
  const result = await restore({ ...f.options, targetWorkspaceId: 'w2' });
  const apply = f.calls.find(x => x.method === 'layout.apply').params;
  assert.equal(apply.workspace_id, 'w2');
  assert.equal(result.workspace_id, 'w2');
  assert.equal(result.created_workspace, false);
  assert.equal(result.initial_tab_id, null);
  assert.equal(f.calls.some(x => x.method === 'workspace.create'), false);
}));

test('refuses to restore when the given workspace has closed, and creates nothing', () => fixture(async f => {
  await assert.rejects(restore({ ...f.options, targetWorkspaceId: 'w-missing' }),
    /^Error: Target workspace w-missing is unavailable$/);
  assert.equal(f.calls.some(x => x.method === 'workspace.create' || x.method === 'layout.apply'), false);
}));

test('refuses duplicate and already live session IDs', () => fixture(async f => {
  f.state.agents = [{ agent: 'copilot', agent_session: { agent: 'copilot', source: 'herdr:copilot',
    kind: 'id', value: f.session } }];
  await assert.rejects(restore(f.options), /already/i);
  f.state.agents = [];
  f.record.panes.push({ ...f.record.panes[0], pane_id: 'w1:p2' });
  f.record.layout = { type: 'split', direction: 'right', ratio: 0.5,
    first: f.record.layout, second: { type: 'pane', pane_id: 'w1:p2' } };
  f.options.id = await f.store.write(f.record);
  await assert.rejects(restore(f.options), /duplicate/i);
  assert.equal(f.calls.some(x => x.method === 'layout.apply'), false);
}));

test('rejects unknown live Copilot sessions rather than assume they differ', () => fixture(async f => {
  f.state.agents = [{ pane_id: 'w1:p9', agent: 'copilot', agent_session: null }];
  await assert.rejects(restore(f.options), /^Error: Live Copilot CLI session in pane w1:p9 cannot be verified$/);
  assert.equal(f.calls.some(x => x.method === 'layout.apply'), false);
}));

test('verifies live Copilot session via pane.process_info when agent_session is absent', () => fixture(async f => {
  const other = randomUUID();
  f.state.agents = [{ pane_id: 'w1:p9', agent: 'copilot' }];
  const original = f.api.call;
  let liveSession = f.session;
  f.api.call = async (method, params) => {
    if (method === 'pane.process_info') {
      return { type: 'pane_process_info', process_info: { pane_id: params.pane_id,
        foreground_processes: [{ pid: 42, name: 'copilot.exe', argv: ['copilot.exe', `--resume=${liveSession}`] }] } };
    }
    return original(method, params);
  };
  await assert.rejects(restore(f.options), /already/i);
  liveSession = other;
  const ok = await restore(f.options);
  assert.equal(ok.tab_id, 'new:t2');
}));

test('restores directly without requiring an extra confirmation callback', () => fixture(async f => {
  const result = await restore(f.options);
  assert.equal(result.tab_id, 'new:t2');
}));

test('rejects invalid records, IDs and missing cwd before mutation', () => fixture(async f => {
  await assert.rejects(restore({ ...f.options, id: '../bad' }));
  f.record.description = 123;
  const badDesc = await f.store.write(f.record);
  await assert.rejects(restore({ ...f.options, id: badDesc }), /record/i);
  delete f.record.description;
  f.record.archived_at = 'not-a-date';
  const badDate = await f.store.write(f.record);
  await assert.rejects(restore({ ...f.options, id: badDate }), /record/i);
  delete f.record.archived_at;
  f.record.panes[0].cwd = path.join(f.dir, 'missing');
  f.options.id = await f.store.write(f.record);
  await assert.rejects(restore(f.options), /directory/i);
  assert.equal(f.calls.some(x => x.method === 'layout.apply' || x.method === 'workspace.create'), false);
}));

test('reports created workspace and tab after failed layout and keeps archive', () => fixture(async f => {
  f.state.workspaces = [];
  const original = f.api.call;
  f.api.call = async (method, params) => {
    if (method === 'layout.apply') throw Object.assign(new Error('timeout'), { ambiguous: true });
    return original(method, params);
  };
  await assert.rejects(restore(f.options), e => /new/.test(e.message) && /new:t1/.test(e.message));
  assert.deepEqual(await f.store.read(f.id), f.record);
}));

test('does not mutate when live-session query fails', () => fixture(async f => {
  const original = f.api.call;
  f.api.call = async (method, params) => {
    if (method === 'agent.list') throw new Error('disconnected');
    return original(method, params);
  };
  await assert.rejects(restore(f.options), /disconnected/);
  assert.equal(f.calls.some(x => x.method === 'layout.apply' || x.method === 'workspace.create'), false);
  assert.deepEqual(await f.store.read(f.id), f.record);
}));

const claudeSession = value => ({ agent: 'claude', source: 'herdr:claude', kind: 'id', value });
const asClaude = f => { f.record.panes[0].agent = 'claude'; return f.store.write(f.record); };

test('resumes a Claude Code session in its directory without touching the environment', () => fixture(async f => {
  f.options.id = await asClaude(f);
  await restore(f.options);
  const root = f.calls.find(x => x.method === 'layout.apply').params.root;
  assert.deepEqual(root, { type: 'pane', cwd: f.dir, label: "Bob's pane",
    command: ['claude.exe', '--resume', f.session] });
  assert.equal('env' in root, false);
}));

test('restores a tab mixing Copilot CLI, Claude Code and a plain shell', () => fixture(async f => {
  const claudeId = randomUUID();
  f.record.panes.push(
    { ...f.record.panes[0], pane_id: 'w1:p3', terminal_id: 't3', agent: 'claude', session_id: claudeId, label: null },
    { ...f.record.panes[0], pane_id: 'w1:p4', terminal_id: 't4', agent: null, session_id: null, label: null });
  f.record.layout = { type: 'split', direction: 'right', ratio: 0.5, first: f.record.layout,
    second: { type: 'split', direction: 'down', ratio: 0.5,
      first: { type: 'pane', pane_id: 'w1:p3' }, second: { type: 'pane', pane_id: 'w1:p4' } } };
  f.options.id = await f.store.write(f.record);
  await restore(f.options);
  const root = f.calls.find(x => x.method === 'layout.apply').params.root;
  assert.deepEqual(root.first, { type: 'pane', cwd: f.dir, label: "Bob's pane",
    command: ['copilot.exe', `--resume=${f.session}`], env: { COPILOT_DISABLE_RESUME_AUTO_CD: '1' } });
  assert.deepEqual(root.second.first, { type: 'pane', cwd: f.dir, label: null,
    command: ['claude.exe', '--resume', claudeId] });
  assert.deepEqual(root.second.second, { type: 'pane', cwd: f.dir, label: null });
}));

test('restores an archive saved before Claude Code support', () => fixture(async f => {
  f.record.panes.push({ ...f.record.panes[0], pane_id: 'w1:p3', terminal_id: 't3', agent: null,
    session_id: null, label: null });
  f.record.layout = { type: 'split', direction: 'right', ratio: 0.5, first: f.record.layout,
    second: { type: 'pane', pane_id: 'w1:p3' } };
  f.options.id = await f.store.write(f.record);
  const result = await restore(f.options);
  const root = f.calls.find(x => x.method === 'layout.apply').params.root;
  assert.equal(result.tab_id, 'new:t2');
  assert.deepEqual(root.first.command, ['copilot.exe', `--resume=${f.session}`]);
  assert.deepEqual(root.first.env, { COPILOT_DISABLE_RESUME_AUTO_CD: '1' });
  assert.deepEqual(root.second, { type: 'pane', cwd: f.dir, label: null });
}));

test('refuses to restore a Claude Code session that is already open', () => fixture(async f => {
  f.options.id = await asClaude(f);
  f.state.agents = [{ agent: 'claude', agent_session: claudeSession(f.session.toUpperCase()) }];
  await assert.rejects(restore(f.options), /already/i);
  assert.equal(f.calls.some(x => x.method === 'layout.apply' || x.method === 'workspace.create'), false);
}));

test('finds an open Claude Code session in any workspace pane', () => fixture(async f => {
  f.options.id = await asClaude(f);
  f.state.panes = [...f.state.panes, { pane_id: 'w1:p9', workspace_id: 'w1', tab_id: 'w1:t2',
    terminal_id: 'live', agent: 'claude', agent_session: claudeSession(f.session) }];
  await assert.rejects(restore(f.options), /already/i);
  assert.equal(f.calls.some(x => x.method === 'layout.apply'), false);
}));

test('verifies a live Claude Code session via pane.process_info when Herdr reports none', () => fixture(async f => {
  f.options.id = await asClaude(f);
  f.state.agents = [{ pane_id: 'w1:p9', agent: 'claude' }];
  const original = f.api.call;
  let liveSession = f.session;
  f.api.call = async (method, params) => {
    if (method === 'pane.process_info') {
      return { type: 'pane_process_info', process_info: { pane_id: params.pane_id,
        foreground_processes: [{ pid: 42, name: 'claude.exe', argv: ['claude.exe', '--resume', liveSession] }] } };
    }
    return original(method, params);
  };
  await assert.rejects(restore(f.options), /already/i);
  liveSession = randomUUID();
  assert.equal((await restore(f.options)).tab_id, 'new:t2');
}));

test('rejects an unknown live Claude Code session rather than assume it differs', () => fixture(async f => {
  f.options.id = await asClaude(f);
  f.state.agents = [{ pane_id: 'w1:p9', agent: 'claude', agent_session: null }];
  await assert.rejects(restore(f.options), /^Error: Live Claude Code session in pane w1:p9 cannot be verified$/);
  assert.equal(f.calls.some(x => x.method === 'layout.apply'), false);
}));

test('a Copilot-only archive restores while a live Claude pane has no verifiable session', () => fixture(async f => {
  f.state.agents = [{ pane_id: 'w1:p9', agent: 'claude', agent_session: null }];
  f.state.panes = [...f.state.panes, { pane_id: 'w1:p8', terminal_id: 'live', workspace_id: 'w1', tab_id: 'w1:t2',
    agent: 'claude', agent_session: null }];
  assert.equal((await restore(f.options)).tab_id, 'new:t2');
  assert.equal(f.calls.some(x => x.method === 'pane.process_info'), false);
}));

test('a Claude-only archive restores while a live Copilot pane has no verifiable session', () => fixture(async f => {
  f.options.id = await asClaude(f);
  f.state.agents = [{ pane_id: 'w1:p9', agent: 'copilot', agent_session: null }];
  f.state.panes = [...f.state.panes, { pane_id: 'w1:p8', terminal_id: 'live', workspace_id: 'w1', tab_id: 'w1:t2',
    agent: 'copilot', agent_session: null }];
  assert.equal((await restore(f.options)).tab_id, 'new:t2');
  assert.equal(f.calls.some(x => x.method === 'pane.process_info'), false);
}));

test('a shell-only archive restores while live agent panes have no verifiable session', () => fixture(async f => {
  f.record.panes[0].agent = null; f.record.panes[0].session_id = null;
  f.options.id = await f.store.write(f.record);
  f.state.agents = [{ pane_id: 'w1:p9', agent: 'claude', agent_session: null },
    { pane_id: 'w1:p8', agent: 'copilot', agent_session: null }];
  assert.equal((await restore(f.options)).tab_id, 'new:t2');
}));

test('still verifies a live agent the archive contains, among live agents it does not', () => fixture(async f => {
  const live = [{ pane_id: 'w1:p9', agent: 'claude', agent_session: null },
    { pane_id: 'w1:p8', agent: 'copilot', agent_session: null }];
  f.state.agents = live;
  await assert.rejects(restore(f.options), /^Error: Live Copilot CLI session in pane w1:p8 cannot be verified$/);
  f.options.id = await asClaude(f);
  await assert.rejects(restore(f.options), /^Error: Live Claude Code session in pane w1:p9 cannot be verified$/);
  assert.equal(f.calls.some(x => x.method === 'layout.apply'), false);
}));

test('a Copilot CLI and a Claude Code session with the same id do not collide', () => fixture(async f => {
  f.state.agents = [{ agent: 'claude', agent_session: claudeSession(f.session) }];
  assert.equal((await restore(f.options)).tab_id, 'new:t2');
  f.options.id = await asClaude(f);
  f.state.agents = [{ agent: 'copilot', agent_session: { agent: 'copilot', source: 'herdr:copilot',
    kind: 'id', value: f.session } }];
  assert.equal((await restore(f.options)).tab_id, 'new:t2');
}));

test('an archive may hold the same id under both agents but not twice under one', () => fixture(async f => {
  f.record.panes.push({ ...f.record.panes[0], pane_id: 'w1:p3', terminal_id: 't3', agent: 'claude' });
  f.record.layout = { type: 'split', direction: 'right', ratio: 0.5, first: f.record.layout,
    second: { type: 'pane', pane_id: 'w1:p3' } };
  f.options.id = await f.store.write(f.record);
  assert.equal((await restore(f.options)).tab_id, 'new:t2');
  f.record.panes[0].agent = 'claude';
  f.options.id = await f.store.write(f.record);
  await assert.rejects(restore(f.options), /duplicate/i);
}));

test('refuses an archived Claude Code pane without a valid session', () => fixture(async f => {
  for (const session_id of [null, '', 'not-a-uuid']) {
    f.record.panes[0].agent = 'claude'; f.record.panes[0].session_id = session_id;
    f.options.id = await f.store.write(f.record);
    await assert.rejects(restore(f.options), /Missing or invalid Claude Code session/);
  }
  assert.equal(f.calls.some(x => x.method === 'layout.apply'), false);
}));
