const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createStore } = require('../src/store');

async function fixture(fn) {
  const dir = path.join(__dirname, '..', `.archive-test-${randomUUID()}`);
  await fs.mkdir(dir);
  const id = '11111111-1111-4111-8111-111111111111';
  const pane = {
    pane_id: 'w1:p1', terminal_id: 'terminal1', workspace_id: 'w1', tab_id: 'w1:t1',
    cwd: dir, label: 'pane', agent: 'copilot', agent_status: 'idle', revision: 1,
    agent_session: { agent: 'copilot', source: 'herdr:copilot', kind: 'id', value: id }
  };
  const data = {
    tab: { tab_id: 'w1:t1', workspace_id: 'w1', label: 'tab', pane_count: 1 },
    layout: { tab_id: 'w1:t1', workspace_id: 'w1', focused_pane_id: 'w1:p1', zoomed: false,
      root: { type: 'pane', pane_id: 'w1:p1', cwd: dir, label: 'pane' } },
    panes: [pane], workspaces: [{ workspace_id: 'w1', tab_count: 1 }]
  };
  let closed = 0;
  const calls = [];
  const api = { async call(method, params) {
    calls.push({ method, params });
    if (method === 'tab.get') return { type: 'tab_info', tab: structuredClone(data.tab) };
    if (method === 'layout.export') return { type: 'layout_export', layout: structuredClone(data.layout) };
    if (method === 'pane.list') return { type: 'pane_list', panes: structuredClone(data.panes) };
    if (method === 'workspace.list') return { type: 'workspace_list', workspaces: structuredClone(data.workspaces) };
    if (method === 'pane.process_info') return { type: 'pane_process_info', process_info: { pane_id: params.pane_id, foreground_processes: [] } };
    if (method === 'tab.close') { closed++; return { type: 'ok' }; }
    throw new Error('unexpected ' + method);
  }};
  const store = createStore(dir, 'server');
  const options = { api, store, context: { workspace_id: 'w1', tab_id: 'w1:t1', focused_pane_id: 'w1:p1' },
    confirmArchive: async info => ({ confirmed: true, cwds: Object.fromEntries(info.panes.map(p => [p.pane_id, p.cwd])) }) };
  try { await fn({ dir, data, pane, api, store, options, calls, closed: () => closed }); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}
const archive = options => require('../src/archive').archiveTab(options);

test('saves before acknowledged close and retains the archive', () => fixture(async f => {
  const result = await archive(f.options);
  assert.equal(f.closed(), 1);
  const record = await f.store.read(result.id);
  assert.equal(record.panes[0].session_id, f.pane.agent_session.value);
  assert.equal(record.panes[0].terminal_id, 'terminal1');
  assert.equal(Number.isNaN(Date.parse(record.archived_at)), false);
  assert.equal(record.description, null);
  assert.equal(f.calls.at(-1).method, 'tab.close');
}));

test('persists trimmed optional description when provided during archive', () => fixture(async f => {
  f.options.confirmArchive = async info => ({
    confirmed: true,
    cwds: { 'w1:p1': info.panes[0].cwd },
    description: '  debug auth flow  '
  });
  const result = await archive(f.options);
  const record = await f.store.read(result.id);
  assert.equal(record.description, 'debug auth flow');
}));

test('captures several split Copilot panes and corrected directories in one confirmation', () => fixture(async f => {
  const second = structuredClone(f.pane);
  second.pane_id = 'w1:p2'; second.terminal_id = 'terminal2'; second.agent_session.value = randomUUID();
  f.data.panes.push(second); f.data.tab.pane_count = 2;
  f.data.layout.root = { type: 'split', direction: 'right', ratio: 0.4,
    first: f.data.layout.root, second: { type: 'pane', pane_id: 'w1:p2' } };
  let confirmCount = 0;
  f.options.confirmArchive = async info => {
    confirmCount++;
    assert.equal(info.panes.length, 2);
    return { confirmed: true, cwds: { 'w1:p1': f.dir, 'w1:p2': f.dir } };
  };
  const result = await archive(f.options);
  const record = await f.store.read(result.id);
  assert.equal(record.panes.length, 2); assert.equal(confirmCount, 1);
  assert.equal(record.layout.ratio, 0.4);
}));

test('shell panes flag process loss in archive confirmation and respect cancellation', () => fixture(async f => {
  f.pane.agent = null; f.pane.agent_session = null;
  let sawShell = false;
  f.options.confirmArchive = async info => {
    sawShell = info.hasShell;
    return { confirmed: false };
  };
  await assert.rejects(archive(f.options), /cancel/i);
  assert.equal(sawShell, true);
  assert.equal(f.closed(), 0); assert.deepEqual(await f.store.list(), []);
}));

test('a shell pane as Herdr reports it, without an agent field, is archived as a shell', () => fixture(async f => {
  delete f.pane.agent; delete f.pane.agent_session;
  const result = await archive(f.options);
  assert.equal(f.closed(), 1);
  const record = await f.store.read(result.id);
  assert.equal(record.panes[0].agent, null);
  assert.equal(record.panes[0].session_id, null);
}));

test('a shell pane with a session left over from an exited agent is archived as a shell', () => fixture(async f => {
  delete f.pane.agent;
  const result = await archive(f.options);
  assert.equal(f.closed(), 1);
  const record = await f.store.read(result.id);
  assert.equal(record.panes[0].agent, null);
  assert.equal(record.panes[0].session_id, null);
}));

test('an agent the plugin does not support blocks archiving', () => fixture(async f => {
  const codexSession = { agent: 'codex', source: 'herdr:codex', kind: 'id', value: f.pane.agent_session.value };
  for (const session of [codexSession, null]) {
    f.pane.agent = 'codex'; f.pane.agent_session = session;
    await assert.rejects(archive(f.options), /Unsupported or mismatched agent/);
  }
  assert.equal(f.closed(), 0); assert.deepEqual(await f.store.list(), []);
}));

test('missing or mismatched sessions block archiving', () => fixture(async f => {
  for (const [agent, session] of [
    ['copilot', null], ['copilot', { ...f.pane.agent_session, agent: 'claude' }],
    ['copilot', { ...f.pane.agent_session, source: 'other' }],
    ['copilot', { ...f.pane.agent_session, kind: 'path' }],
    ['copilot', { ...f.pane.agent_session, value: '' }]
  ]) {
    f.pane.agent = agent; f.pane.agent_session = session;
    await assert.rejects(archive(f.options), /Missing or invalid Copilot CLI session/);
  }
  assert.equal(f.closed(), 0); assert.deepEqual(await f.store.list(), []);
}));

const claudeSession = value => ({ agent: 'claude', source: 'herdr:claude', kind: 'id', value });
const claudePane = f => { f.pane.agent = 'claude'; f.pane.agent_session = claudeSession(randomUUID()); };

test('archives a Claude Code pane with the session Herdr reports', () => fixture(async f => {
  claudePane(f);
  const result = await archive(f.options);
  const record = await f.store.read(result.id);
  assert.equal(record.panes[0].agent, 'claude');
  assert.equal(record.panes[0].session_id, f.pane.agent_session.value);
  assert.equal(record.version, 1);
  assert.equal(f.closed(), 1);
}));

test('recovers a Claude Code session from the exported resume command when Herdr reports none', () => fixture(async f => {
  const resumed = randomUUID();
  claudePane(f); delete f.pane.agent_session;
  f.data.layout.root.command = ['claude.exe', '--resume', resumed];
  const saved = await f.store.read((await archive(f.options)).id);
  assert.equal(saved.panes[0].agent, 'claude');
  assert.equal(saved.panes[0].session_id, resumed);
  assert.equal(f.calls.some(c => c.method === 'pane.process_info'), false);
}));

test('recovers a Claude Code session from pane.process_info when Herdr reports none', () => fixture(async f => {
  const resumed = randomUUID();
  claudePane(f); delete f.pane.agent_session;
  const original = f.api.call;
  f.api.call = async (method, params) => {
    if (method === 'pane.process_info') {
      return { type: 'pane_process_info', process_info: { pane_id: params.pane_id,
        foreground_processes: [{ pid: 100, name: 'claude.exe', argv: ['C:\\Users\\me\\.local\\bin\\claude.exe', '-r', resumed] }] } };
    }
    return original(method, params);
  };
  const saved = await f.store.read((await archive(f.options)).id);
  assert.equal(saved.panes[0].session_id, resumed);
}));

test('does not take the parent of a forked Claude Code session for the pane session', () => fixture(async f => {
  const parent = randomUUID();
  claudePane(f); delete f.pane.agent_session;
  f.data.layout.root.command = ['claude.exe', '--resume', parent, '--fork-session'];
  await assert.rejects(archive(f.options), /Missing or invalid Claude Code session/);
  const original = f.api.call;
  f.api.call = async (method, params) => {
    if (method === 'pane.process_info') {
      return { type: 'pane_process_info', process_info: { pane_id: params.pane_id,
        foreground_processes: [{ pid: 100, name: 'claude.exe', argv: ['claude.exe', '--fork-session', '-r', parent] }] } };
    }
    return original(method, params);
  };
  delete f.data.layout.root.command;
  await assert.rejects(archive(f.options), /Missing or invalid Claude Code session/);
  assert.equal(f.closed(), 0); assert.deepEqual(await f.store.list(), []);
}));

test('archives a forked Claude Code pane with the session Herdr reports for it', () => fixture(async f => {
  const parent = randomUUID();
  claudePane(f);
  f.data.layout.root.command = ['claude.exe', '--resume', parent, '--fork-session'];
  const record = await f.store.read((await archive(f.options)).id);
  assert.equal(record.panes[0].session_id, f.pane.agent_session.value);
  assert.notEqual(record.panes[0].session_id, parent);
}));

test('does not take a Copilot resume command for a Claude pane session', () => fixture(async f => {
  claudePane(f); delete f.pane.agent_session;
  f.data.layout.root.command = ['copilot.exe', `--resume=${randomUUID()}`];
  await assert.rejects(archive(f.options), /Missing or invalid Claude Code session/);
  assert.equal(f.closed(), 0); assert.deepEqual(await f.store.list(), []);
}));

test('a Claude Code pane without a valid session blocks archiving', () => fixture(async f => {
  const valid = randomUUID();
  for (const session of [null, { ...claudeSession(valid), agent: 'copilot' },
    { ...claudeSession(valid), source: 'herdr:copilot' }, { ...claudeSession(valid), kind: 'path' },
    claudeSession(''), claudeSession('not-a-uuid')]) {
    f.pane.agent = 'claude'; f.pane.agent_session = session;
    await assert.rejects(archive(f.options), /Missing or invalid Claude Code session/);
  }
  assert.equal(f.closed(), 0); assert.deepEqual(await f.store.list(), []);
}));

test('archives a tab mixing Copilot CLI, Claude Code and a plain shell', () => fixture(async f => {
  const copilotId = f.pane.agent_session.value, claudeId = randomUUID();
  const claude = { ...structuredClone(f.pane), pane_id: 'w1:p2', terminal_id: 'terminal2', agent: 'claude',
    agent_session: claudeSession(claudeId) };
  const shell = { ...structuredClone(f.pane), pane_id: 'w1:p3', terminal_id: 'terminal3', agent: null,
    agent_session: null, agent_status: 'unknown' };
  f.data.panes.push(claude, shell); f.data.tab.pane_count = 3;
  f.data.layout.root = { type: 'split', direction: 'right', ratio: 0.5, first: f.data.layout.root,
    second: { type: 'split', direction: 'down', ratio: 0.5,
      first: { type: 'pane', pane_id: 'w1:p2' }, second: { type: 'pane', pane_id: 'w1:p3' } } };
  let reviewed;
  f.options.confirmArchive = async info => {
    reviewed = info;
    return { confirmed: true, cwds: Object.fromEntries(info.panes.map(p => [p.pane_id, p.cwd])) };
  };
  const record = await f.store.read((await archive(f.options)).id);
  assert.equal(reviewed.hasShell, true);
  assert.deepEqual(record.panes.map(p => [p.pane_id, p.agent, p.session_id]),
    [['w1:p1', 'copilot', copilotId], ['w1:p2', 'claude', claudeId], ['w1:p3', null, null]]);
  assert.equal(f.closed(), 1);
}));

test('the same session id under Copilot CLI and Claude Code is two different sessions', () => fixture(async f => {
  const shared = f.pane.agent_session.value;
  const claude = { ...structuredClone(f.pane), pane_id: 'w1:p2', terminal_id: 'terminal2', agent: 'claude',
    agent_session: claudeSession(shared) };
  f.data.panes.push(claude); f.data.tab.pane_count = 2;
  f.data.layout.root = { type: 'split', direction: 'right', ratio: 0.5, first: f.data.layout.root,
    second: { type: 'pane', pane_id: 'w1:p2' } };
  const record = await f.store.read((await archive(f.options)).id);
  assert.deepEqual(record.panes.map(p => [p.agent, p.session_id]), [['copilot', shared], ['claude', shared]]);
}));

test('requires confirmation of active agent and last-workspace warning', () => fixture(async f => {
  f.pane.agent_status = 'working';
  f.options.confirmArchive = async info => {
    assert.equal(info.lastTab, true);
    assert.equal(info.hasActive, true);
    return { confirmed: false };
  };
  await assert.rejects(archive(f.options), /cancel/i);
  assert.equal(f.closed(), 0); assert.deepEqual(await f.store.list(), []);
}));

test('rejects invalid layout and missing directories', () => fixture(async f => {
  f.data.layout.root.pane_id = 'w1:p999';
  await assert.rejects(archive(f.options));
  f.data.layout.root.pane_id = 'w1:p1';
  f.options.confirmArchive = async () => ({ confirmed: true, cwds: { 'w1:p1': path.join(f.dir, 'missing') } });
  await assert.rejects(archive(f.options));
  assert.equal(f.closed(), 0);
}));

test('does not close when saving fails', () => fixture(async f => {
  f.options.store = { write: async () => { throw new Error('disk error'); } };
  await assert.rejects(archive(f.options), /disk error/);
  assert.equal(f.closed(), 0);
}));

test('does not close if pane identity or layout changes after saving', () => fixture(async f => {
  const original = f.store.write.bind(f.store);
  f.store.write = async record => {
    const id = await original(record); f.pane.revision++; return id;
  };
  await assert.rejects(archive(f.options), /changed/i);
  assert.equal(f.closed(), 0); assert.equal((await f.store.list()).length, 1);
}));

test('retains the archive and reports possible close on failed response', () => fixture(async f => {
  const original = f.api.call;
  f.api.call = async (method, params) => {
    if (method === 'tab.close') throw Object.assign(new Error('timeout'), { ambiguous: true });
    return original(method, params);
  };
  await assert.rejects(archive(f.options), /may.*(exist|closed)/i);
  assert.equal((await f.store.list()).length, 1);
}));

test('rejects stale popup context rather than targeting focus', () => fixture(async f => {
  f.options.context.focused_pane_id = 'w1:p999';
  await assert.rejects(archive(f.options));
  assert.equal(f.closed(), 0);
}));

test('rejects a replaced terminal behind the original public pane ID', () => fixture(async f => {
  f.options.context.terminal_id = 'former-terminal';
  await assert.rejects(archive(f.options), /stale/i);
  assert.equal(f.closed(), 0);
}));

test('does not persist unrelated exported launch commands or environment', () => fixture(async f => {
  f.data.layout.root.command = ['other.exe', 'sensitive'];
  f.data.layout.root.env = { SECRET: 'sensitive' };
  const result = await archive(f.options);
  const saved = await f.store.read(result.id);
  assert.equal(saved.layout.command, undefined);
  assert.equal(saved.layout.env, undefined);
  assert.equal(saved.layout.pane_id, 'w1:p1');
}));

test('recovers Copilot session ID from exported resume command when agent_session is absent', () => fixture(async f => {
  delete f.pane.agent_session;
  f.data.layout.root.command = ['copilot.exe', `--resume=${f.pane.pane_id && '11111111-1111-4111-8111-111111111111'}`];
  const result = await archive(f.options);
  const saved = await f.store.read(result.id);
  assert.equal(saved.panes[0].session_id, '11111111-1111-4111-8111-111111111111');
  assert.equal(f.calls.some(c => c.method === 'pane.process_info'), false);
}));

test('recovers Copilot session ID from pane.process_info when agent_session and exported command are absent', () => fixture(async f => {
  const resumed = randomUUID();
  delete f.pane.agent_session;
  const original = f.api.call;
  f.api.call = async (method, params) => {
    if (method === 'pane.process_info') {
      return { type: 'pane_process_info', process_info: { pane_id: params.pane_id,
        foreground_processes: [{ pid: 100, name: 'copilot.exe', argv: ['C:\\scoop\\shims\\copilot.exe', '--resume', resumed] }] } };
    }
    return original(method, params);
  };
  const result = await archive(f.options);
  const saved = await f.store.read(result.id);
  assert.equal(saved.panes[0].session_id, resumed);
}));

test('detects matching existing archive and overwrites when overwriteId is returned', () => fixture(async f => {
  f.options.confirmArchive = async info => ({
    confirmed: true, cwds: { 'w1:p1': info.panes[0].cwd }, description: 'initial note'
  });
  const first = await archive(f.options);
  f.data.tab.tab_id = 'w1:t2';
  f.options.context.tab_id = 'w1:t2';
  f.pane.tab_id = 'w1:t2';
  f.pane.terminal_id = 'terminal-restored';
  f.data.layout.tab_id = 'w1:t2';
  let seenExisting;
  f.options.confirmArchive = async info => {
    seenExisting = info.existing;
    return {
      confirmed: true, cwds: { 'w1:p1': info.panes[0].cwd },
      overwriteId: info.existing.id, description: 'edited note'
    };
  };
  const second = await archive(f.options);
  assert.equal(seenExisting.id, first.id);
  assert.equal(seenExisting.record.description, 'initial note');
  assert.equal(second.id, first.id);
  assert.equal(second.overwritten, true);
  assert.deepEqual(await f.store.list(), [first.id]);
  const updated = await f.store.read(first.id);
  assert.equal(updated.tab_id, 'w1:t2');
  assert.equal(updated.description, 'edited note');
}));

test('creates a new archive entry when user declines overwriting matching archive', () => fixture(async f => {
  f.options.confirmArchive = async info => ({
    confirmed: true, cwds: { 'w1:p1': info.panes[0].cwd }, description: 'initial note'
  });
  const first = await archive(f.options);
  f.data.tab.tab_id = 'w1:t2';
  f.options.context.tab_id = 'w1:t2';
  f.pane.tab_id = 'w1:t2';
  f.pane.terminal_id = 'terminal-restored';
  f.data.layout.tab_id = 'w1:t2';
  f.options.confirmArchive = async info => {
    assert.equal(info.existing.id, first.id);
    return { confirmed: true, cwds: { 'w1:p1': info.panes[0].cwd }, overwriteId: null, description: 'new copy' };
  };
  const second = await archive(f.options);
  assert.notEqual(second.id, first.id);
  assert.equal(second.overwritten, false);
  assert.equal((await f.store.list()).length, 2);
  assert.equal((await f.store.read(first.id)).description, 'initial note');
  assert.equal((await f.store.read(second.id)).description, 'new copy');
}));
