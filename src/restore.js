const fs = require('node:fs/promises');
const path = require('node:path');
const { treeIds, resumeFromProcessInfo } = require('./archive');
const { adapterFor, sessionId, sessionKey } = require('./agents');

async function validateRecord(record) {
  if (!record || record.version !== 1 || typeof record.workspace_id !== 'string' ||
      !record.workspace_id || typeof record.tab_id !== 'string' || !record.tab_id ||
      typeof record.tab_label !== 'string' || !Array.isArray(record.panes) ||
      (record.description != null && typeof record.description !== 'string') ||
      (record.archived_at != null && (typeof record.archived_at !== 'string' || Number.isNaN(Date.parse(record.archived_at)))) ||
      !Array.isArray(record.workspace_terminal_ids) ||
      !record.workspace_terminal_ids.every(id => typeof id === 'string' && id)) {
    throw new Error('Invalid archive record');
  }
  const ids = treeIds(record.layout);
  if (ids.length !== record.panes.length ||
      new Set(record.panes.map(p => p && p.pane_id)).size !== ids.length ||
      !record.panes.every(p => p && ids.includes(p.pane_id))) throw new Error('Invalid archive layout');
  const sessions = new Set();
  for (const pane of record.panes) {
    if (typeof pane.terminal_id !== 'string' || !pane.terminal_id ||
        !Number.isSafeInteger(pane.revision) || pane.revision < 0 ||
        (pane.label != null && typeof pane.label !== 'string') ||
        typeof pane.cwd !== 'string' || !path.win32.isAbsolute(pane.cwd)) {
      throw new Error('Invalid archive pane');
    }
    let stat;
    try { stat = await fs.stat(pane.cwd); }
    catch { throw new Error('Archive directory is unavailable'); }
    if (!stat.isDirectory()) throw new Error('Archive directory is unavailable');
    const adapter = adapterFor(pane.agent);
    if (adapter) {
      const id = sessionId({ agent: adapter.id, source: `herdr:${adapter.id}`, kind: 'id', value: pane.session_id }, adapter.id);
      const key = sessionKey(adapter.id, id);
      if (sessions.has(key)) throw new Error('Duplicate session in archive');
      sessions.add(key);
    } else if (pane.agent !== null || pane.session_id !== null) {
      throw new Error('Unsupported archived agent');
    }
  }
  return sessions;
}

function buildTree(node, panes) {
  if (node.type === 'split') return { type: 'split', direction: node.direction, ratio: node.ratio,
    first: buildTree(node.first, panes), second: buildTree(node.second, panes) };
  const pane = panes.find(p => p.pane_id === node.pane_id);
  const result = { type: 'pane', cwd: pane.cwd, label: pane.label };
  const adapter = adapterFor(pane.agent);
  if (adapter) {
    const { command, env } = adapter.restore(pane.session_id);
    result.command = command;
    if (env) result.env = env;
  }
  return result;
}

async function restoreArchive({ api, store, id, targetWorkspaceId = null }) {
  const record = await store.read(id);
  const sessions = await validateRecord(record);
  const agents = await api.call('agent.list', {});
  const workspaces = await api.call('workspace.list', {});
  if (agents.type !== 'agent_list' || !Array.isArray(agents.agents) ||
      workspaces.type !== 'workspace_list' || !Array.isArray(workspaces.workspaces)) {
    throw new Error('Invalid live session response');
  }
  // Session keys are per agent, so a live session of an agent the archive does not contain can never collide.
  const archivedAgents = new Set(record.panes.map(p => p.agent).filter(a => adapterFor(a)));
  const resolvedLive = new Map();
  async function checkLive(pane) {
    const agent = adapterFor(pane.agent) ? pane.agent : pane.agent_session?.agent;
    const adapter = adapterFor(agent);
    if (!adapter || !archivedAgents.has(agent)) return;
    let live;
    if (pane.agent_session) {
      live = sessionKey(agent, sessionId(pane.agent_session, agent));
    } else {
      if (!resolvedLive.has(pane.pane_id)) {
        resolvedLive.set(pane.pane_id, await resumeFromProcessInfo(api, pane.pane_id, agent));
      }
      const recovered = resolvedLive.get(pane.pane_id);
      if (!recovered) throw new Error(`Live ${adapter.name} session in pane ${pane.pane_id} cannot be verified`);
      live = sessionKey(agent, recovered);
    }
    if (sessions.has(live)) throw new Error('Agent session is already open');
  }
  for (const agent of agents.agents) await checkLive(agent);
  // With a target the tab goes into that workspace; without one, into the archive's workspace if it survives,
  // else into a new one.
  const hasTarget = typeof targetWorkspaceId === 'string' && targetWorkspaceId.length > 0;
  let originalExists = false, targetExists = false;
  for (const workspace of workspaces.workspaces) {
    if (!workspace || typeof workspace.workspace_id !== 'string' || !workspace.workspace_id) {
      throw new Error('Invalid workspace identity');
    }
    const result = await api.call('pane.list', { workspace_id: workspace.workspace_id });
    if (result.type !== 'pane_list' || !Array.isArray(result.panes)) throw new Error('Invalid live pane response');
    for (const pane of result.panes) await checkLive(pane);
    if (hasTarget && workspace.workspace_id === targetWorkspaceId) targetExists = true;
    if (workspace.workspace_id === record.workspace_id && result.panes.some(p =>
      p.workspace_id === record.workspace_id && record.workspace_terminal_ids.includes(p.terminal_id))) {
      originalExists = true;
    }
  }
  if (hasTarget && !targetExists) throw new Error(`Target workspace ${targetWorkspaceId} is unavailable`);
  let workspaceId = hasTarget ? targetWorkspaceId : record.workspace_id, initialTabId = null, createdWorkspace = false;
  if (!hasTarget && !originalExists) {
    let created;
    try { created = await api.call('workspace.create', { cwd: record.panes[0].cwd, focus: false }); }
    catch (error) { throw new Error(`Workspace creation failed; a workspace may have been created: ${error.message}`); }
    if (created.type !== 'workspace_created' || !created.workspace?.workspace_id || !created.tab?.tab_id) {
      throw new Error('Workspace creation response invalid; a workspace may have been created');
    }
    workspaceId = created.workspace.workspace_id;
    initialTabId = created.tab.tab_id;
    createdWorkspace = true;
  }
  try {
    const result = await api.call('layout.apply', { workspace_id: workspaceId, tab_label: record.tab_label,
      focus: true, root: buildTree(record.layout, record.panes) });
    if (result.type !== 'layout_apply' || result.layout?.workspace_id !== workspaceId || !result.layout?.tab_id) {
      throw new Error('Invalid layout response; a tab may have been created');
    }
    return { workspace_id: workspaceId, tab_id: result.layout.tab_id,
      initial_tab_id: initialTabId, created_workspace: createdWorkspace };
  } catch (error) {
    throw new Error(`Restore incomplete; workspace ${workspaceId}${initialTabId ? `, initial tab ${initialTabId}` : ''}; a new tab may exist: ${error.message}`);
  }
}
module.exports = { restoreArchive, validateRecord, buildTree };
