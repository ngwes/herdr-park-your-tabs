const path = require('node:path');

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const copilot = Object.freeze({
  id: 'copilot',
  name: 'Copilot CLI',
  programs: Object.freeze(['copilot', 'copilot.exe', 'copilot.cmd', 'copilot.bat']),
  resumeFromArgv(argv) {
    if (!Array.isArray(argv)) return null;
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (typeof arg !== 'string') continue;
      if (arg.startsWith('--resume=')) {
        const value = arg.slice('--resume='.length);
        if (SESSION_ID.test(value)) return value;
      } else if (arg === '--resume' && typeof argv[i + 1] === 'string' && SESSION_ID.test(argv[i + 1])) {
        return argv[i + 1];
      }
    }
    return null;
  },
  restore(id) {
    return { command: ['copilot.exe', `--resume=${id}`], env: { COPILOT_DISABLE_RESUME_AUTO_CD: '1' } };
  }
});

const AGENTS = Object.freeze({ copilot });

function adapterFor(agent) {
  return typeof agent === 'string' && Object.hasOwn(AGENTS, agent) ? AGENTS[agent] : null;
}

function sessionId(session, agent) {
  const adapter = adapterFor(agent);
  if (!adapter) throw new Error('Unsupported or mismatched agent');
  if (!session || session.agent !== agent || session.source !== `herdr:${agent}` ||
      session.kind !== 'id' || typeof session.value !== 'string' || !SESSION_ID.test(session.value)) {
    throw new Error(`Missing or invalid ${adapter.name} session`);
  }
  return session.value;
}

function sessionKey(agent, id) {
  return `${agent}:${id.toLowerCase()}`;
}

function agentFromArgv(argv) {
  if (!Array.isArray(argv) || typeof argv[0] !== 'string' || !argv[0]) return null;
  const program = path.win32.basename(argv[0]).toLowerCase();
  const adapter = Object.values(AGENTS).find(a => a.programs.includes(program));
  if (!adapter) return null;
  const id = adapter.resumeFromArgv(argv);
  return id ? { agent: adapter.id, id } : null;
}

module.exports = { AGENTS, adapterFor, sessionId, sessionKey, agentFromArgv };
