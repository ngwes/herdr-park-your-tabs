const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AGENTS, adapterFor, sessionId, sessionKey, agentFromArgv } = require('../src/agents');

const ID = '11111111-1111-4111-8111-111111111111';
const herdrSession = (overrides = {}) =>
  ({ agent: 'copilot', source: 'herdr:copilot', kind: 'id', value: ID, ...overrides });

test('Copilot CLI is the registered agent, found by its Herdr id', () => {
  assert.equal(adapterFor('copilot'), AGENTS.copilot);
  assert.equal(AGENTS.copilot.id, 'copilot');
  assert.equal(AGENTS.copilot.name, 'Copilot CLI');
});

test('Claude Code is a registered agent, found by its Herdr id', () => {
  assert.equal(adapterFor('claude'), AGENTS.claude);
  assert.equal(AGENTS.claude.id, 'claude');
  assert.equal(AGENTS.claude.name, 'Claude Code');
});

test('agents Herdr recognizes but the plugin does not support have no adapter', () => {
  for (const agent of ['codex', 'constructor', '__proto__', '', null, undefined, 42]) {
    assert.equal(adapterFor(agent), null, String(agent));
  }
});

test('the registry cannot be changed at runtime', () => {
  assert.equal(Object.isFrozen(AGENTS), true);
  assert.throws(() => { 'use strict'; AGENTS.codex = {}; }, TypeError);
});

test('accepts the session Herdr reports for a Copilot pane and returns its id', () => {
  assert.equal(sessionId(herdrSession(), 'copilot'), ID);
});

test('accepts the session Herdr reports for a Claude pane and returns its id', () => {
  const session = herdrSession({ agent: 'claude', source: 'herdr:claude' });
  assert.equal(sessionId(session, 'claude'), ID);
});

test('a session reported for one agent is not accepted for the other', () => {
  const claudeSession = herdrSession({ agent: 'claude', source: 'herdr:claude' });
  assert.throws(() => sessionId(claudeSession, 'copilot'), { message: 'Missing or invalid Copilot CLI session' });
  assert.throws(() => sessionId(herdrSession(), 'claude'), { message: 'Missing or invalid Claude Code session' });
  assert.throws(() => sessionId(null, 'claude'), { message: 'Missing or invalid Claude Code session' });
  assert.throws(() => sessionId({ ...claudeSession, value: 'nope' }, 'claude'),
    { message: 'Missing or invalid Claude Code session' });
});

test('rejects a session that Herdr did not report for that agent', () => {
  const message = 'Missing or invalid Copilot CLI session';
  assert.throws(() => sessionId(null, 'copilot'), { message });
  assert.throws(() => sessionId(undefined, 'copilot'), { message });
  assert.throws(() => sessionId(herdrSession({ source: 'other' }), 'copilot'), { message });
  assert.throws(() => sessionId(herdrSession({ source: 'herdr:claude' }), 'copilot'), { message });
  assert.throws(() => sessionId(herdrSession({ agent: 'claude' }), 'copilot'), { message });
  assert.throws(() => sessionId(herdrSession({ kind: 'path' }), 'copilot'), { message });
});

test('rejects a session value that is not a session id', () => {
  const message = 'Missing or invalid Copilot CLI session';
  for (const value of ['', 'not-a-uuid', `${ID}0`, ` ${ID}`, null, 42]) {
    assert.throws(() => sessionId(herdrSession({ value }), 'copilot'), { message }, String(value));
  }
});

test('refuses to read a session for an agent the plugin does not support', () => {
  assert.throws(() => sessionId(herdrSession({ agent: 'codex', source: 'herdr:codex' }), 'codex'),
    { message: 'Unsupported or mismatched agent' });
  assert.throws(() => sessionId(herdrSession(), null), { message: 'Unsupported or mismatched agent' });
});

test('session identity is per agent and case-insensitive', () => {
  assert.equal(sessionKey('copilot', 'ABCDEF12-1111-4111-8111-111111111111'),
    'copilot:abcdef12-1111-4111-8111-111111111111');
  assert.equal(sessionKey('copilot', ID), sessionKey('copilot', ID.toUpperCase()));
  assert.notEqual(sessionKey('copilot', ID), sessionKey('claude', ID));
});

test('finds the Copilot session in a --resume=<id> command', () => {
  assert.deepEqual(agentFromArgv(['copilot.exe', `--resume=${ID}`]), { agent: 'copilot', id: ID });
});

test('finds the Copilot session in a --resume <id> command', () => {
  assert.deepEqual(agentFromArgv(['copilot.exe', '--resume', ID]), { agent: 'copilot', id: ID });
});

test('finds the session when Copilot is launched by full path, shim or other casing', () => {
  for (const program of ['C:\\scoop\\shims\\copilot.exe', 'C:/tools/copilot.cmd', 'copilot', 'copilot.bat', 'COPILOT.EXE']) {
    assert.deepEqual(agentFromArgv([program, '--allow-all', '--resume', ID]), { agent: 'copilot', id: ID }, program);
  }
});

test('ignores commands from programs that are not a supported agent', () => {
  assert.equal(agentFromArgv(['node.exe', `--resume=${ID}`]), null);
  assert.equal(agentFromArgv(['C:\\tools\\copilot-helper.exe', `--resume=${ID}`]), null);
  assert.equal(agentFromArgv(['pwsh.exe', '-Command', `copilot --resume=${ID}`]), null);
});

test('finds no session when the command does not resume one', () => {
  assert.equal(agentFromArgv(['copilot.exe']), null);
  assert.equal(agentFromArgv(['copilot.exe', '--resume']), null);
  assert.equal(agentFromArgv(['copilot.exe', '--resume=not-a-uuid']), null);
  assert.equal(agentFromArgv(['copilot.exe', '--resume', 'not-a-uuid']), null);
  assert.equal(agentFromArgv(['copilot.exe', '--model', 'gpt-5']), null);
});

test('finds no session in a command that is missing or malformed', () => {
  for (const argv of [undefined, null, 'copilot.exe', [], [''], [42, `--resume=${ID}`], {}]) {
    assert.equal(agentFromArgv(argv), null, JSON.stringify(argv));
  }
});

test('skips non-string arguments while looking for the resumed session', () => {
  assert.deepEqual(agentFromArgv(['copilot.exe', 7, null, `--resume=${ID}`]), { agent: 'copilot', id: ID });
});

test('resumes a Copilot session with its own command and environment', () => {
  assert.deepEqual(AGENTS.copilot.restore(ID), {
    command: ['copilot.exe', `--resume=${ID}`],
    env: { COPILOT_DISABLE_RESUME_AUTO_CD: '1' }
  });
});

test('finds the Claude session in every form of its resume and session-id flags', () => {
  const forms = [
    ['--resume', ID], [`--resume=${ID}`], ['-r', ID], ['--session-id', ID], [`--session-id=${ID}`]
  ];
  for (const flags of forms) {
    assert.deepEqual(agentFromArgv(['claude.exe', ...flags]), { agent: 'claude', id: ID }, flags.join(' '));
  }
});

test('finds the Claude session when Claude is launched by full path, shim or other casing', () => {
  for (const program of ['C:\\Users\\me\\.local\\bin\\claude.exe', 'C:/tools/claude.cmd', 'claude', 'CLAUDE.EXE']) {
    assert.deepEqual(agentFromArgv([program, '--model', 'opus', '--resume', ID]), { agent: 'claude', id: ID }, program);
  }
});

test('finds no Claude session when the command does not resume one', () => {
  for (const flags of [[], ['--resume'], ['-r'], ['--session-id'], [`-r=${ID}`], ['--resume=not-a-uuid'],
    ['--resume', 'not-a-uuid'], ['-r', 'not-a-uuid'], ['--session-id', 'not-a-uuid'], ['--continue'],
    ['--model', 'opus']]) {
    assert.equal(agentFromArgv(['claude.exe', ...flags]), null, flags.join(' '));
  }
});

test('takes the first valid Claude session when an earlier flag has no valid value', () => {
  assert.deepEqual(agentFromArgv(['claude.exe', '--resume', 'nope', '-r', ID]), { agent: 'claude', id: ID });
  assert.deepEqual(agentFromArgv(['claude.exe', 7, null, `--resume=${ID}`]), { agent: 'claude', id: ID });
});

test('a forked Claude session runs under a new id, so its parent id is not taken for it', () => {
  for (const flags of [['--resume', ID, '--fork-session'], ['--fork-session', '--resume', ID],
    ['-r', ID, '--fork-session'], [`--resume=${ID}`, '--fork-session'], ['--session-id', ID, '--fork-session'],
    [`--session-id=${ID}`, '--fork-session']]) {
    assert.equal(agentFromArgv(['claude.exe', ...flags]), null, flags.join(' '));
    assert.equal(AGENTS.claude.resumeFromArgv(['claude.exe', ...flags]), null, flags.join(' '));
  }
});

test('--fork-session only matters to Claude, and only as a flag of its own', () => {
  assert.deepEqual(agentFromArgv(['copilot.exe', `--resume=${ID}`, '--fork-session']), { agent: 'copilot', id: ID });
  assert.deepEqual(agentFromArgv(['claude.exe', '--resume', ID, '--fork-session-not']), { agent: 'claude', id: ID });
  assert.deepEqual(agentFromArgv(['claude.exe', '--resume', ID, '-p', '--fork-sessions']), { agent: 'claude', id: ID });
});

test('Claude flags are not mistaken for Copilot ones, nor the other way round', () => {
  assert.equal(agentFromArgv(['copilot.exe', '-r', ID]), null);
  assert.equal(agentFromArgv(['copilot.exe', '--session-id', ID]), null);
  assert.equal(agentFromArgv(['copilot.exe', `--session-id=${ID}`]), null);
  assert.deepEqual(agentFromArgv(['copilot.exe', `--resume=${ID}`]), { agent: 'copilot', id: ID });
  assert.deepEqual(agentFromArgv(['claude.exe', `--resume=${ID}`]), { agent: 'claude', id: ID });
});

test('resumes a Claude session with its own command and no environment change', () => {
  const restored = AGENTS.claude.restore(ID);
  assert.deepEqual(restored, { command: ['claude.exe', '--resume', ID] });
  assert.equal('env' in restored, false);
});
