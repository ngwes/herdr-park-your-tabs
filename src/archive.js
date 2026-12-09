const fs = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function sessionId(session) {
  if (!session || session.agent !== 'copilot' || session.source !== 'herdr:copilot' ||
      session.kind !== 'id' || typeof session.value !== 'string' || !SESSION_ID.test(session.value)) {
    throw new Error('Missing or invalid Copilot session');
  }
  return session.value;
}
function isCopilotProgram(program) {
  if (typeof program !== 'string' || !program) return false;
  const base = path.win32.basename(program).toLowerCase();
  return base === 'copilot' || base === 'copilot.exe' || base === 'copilot.cmd' || base === 'copilot.bat';
}
function resumeFromArgv(argv) {
  if (!Array.isArray(argv) || !isCopilotProgram(argv[0])) return null;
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
}
function collectLayoutCommands(node, map = new Map()) {
  if (!node || typeof node !== 'object') return map;
  if (node.type === 'pane' && typeof node.pane_id === 'string') {
    if (Array.isArray(node.command)) map.set(node.pane_id, node.command);
  } else if (node.type === 'split') {
    collectLayoutCommands(node.first, map);
    collectLayoutCommands(node.second, map);
  }
  return map;
}
async function resumeFromProcessInfo(api, paneId) {
  if (typeof paneId !== 'string' || !paneId) return null;
  const result = await api.call('pane.process_info', { pane_id: paneId });
  if (result.type !== 'pane_process_info' || !Array.isArray(result.process_info?.foreground_processes)) return null;
  const found = new Set();
  let matched = null;
  for (const proc of result.process_info.foreground_processes) {
    const id = resumeFromArgv(proc?.argv);
    if (id) { found.add(id.toLowerCase()); matched = id; }
  }
  return found.size === 1 ? matched : null;
}
function treeIds(root) {
  const ids = [];
  function walk(node, depth) {
    if (!node || depth > 16 || typeof node !== 'object') throw new Error('Invalid layout');
    if (node.type === 'pane') {
      if (typeof node.pane_id !== 'string' || !node.pane_id || ids.includes(node.pane_id)) {
        throw new Error('Invalid layout pane identity');
      }
      ids.push(node.pane_id);
      if (ids.length > 24) throw new Error('Invalid layout size');
    } else if (node.type === 'split' && ['right', 'down'].includes(node.direction) &&
      Number.isFinite(node.ratio) && node.ratio > 0 && node.ratio < 1) {
      walk(node.first, depth + 1); walk(node.second, depth + 1);
    } else throw new Error('Invalid layout split');
  }
  walk(root, 1);
  return ids;
}
function archiveTree(node) {
  if (node.type === 'pane') return { type: 'pane', pane_id: node.pane_id, label: node.label ?? null };
  return { type: 'split', direction: node.direction, ratio: node.ratio,
    first: archiveTree(node.first), second: archiveTree(node.second) };
}
async function snapshot(api, context) {
  if (!context || !context.workspace_id || !context.tab_id || !context.focused_pane_id) {
    throw new Error('Missing original popup context');
  }
  const tabResult = await api.call('tab.get', { tab_id: context.tab_id });
  const layoutResult = await api.call('layout.export', { tab_id: context.tab_id });
  const panesResult = await api.call('pane.list', { workspace_id: context.workspace_id });
  const workspacesResult = await api.call('workspace.list', {});
  if (tabResult.type !== 'tab_info' || layoutResult.type !== 'layout_export' ||
      panesResult.type !== 'pane_list' || !Array.isArray(panesResult.panes) ||
      workspacesResult.type !== 'workspace_list' || !Array.isArray(workspacesResult.workspaces)) {
    throw new Error('Invalid Herdr snapshot');
  }
  const tab = tabResult.tab, layout = layoutResult.layout;
  const workspace = workspacesResult.workspaces.find(w => w.workspace_id === context.workspace_id);
  if (!tab || !layout || !workspace || !Number.isInteger(workspace.tab_count) || workspace.tab_count < 1 ||
      tab.tab_id !== context.tab_id || tab.workspace_id !== context.workspace_id ||
      layout.tab_id !== context.tab_id || layout.workspace_id !== context.workspace_id) {
    throw new Error('Stale popup context');
  }
  const panes = panesResult.panes.filter(p => p.tab_id === context.tab_id);
  const ids = treeIds(layout.root);
  if (panes.length !== tab.pane_count || ids.length !== panes.length ||
      !ids.includes(context.focused_pane_id) ||
      (context.terminal_id && !panes.some(p => p.pane_id === context.focused_pane_id &&
        p.terminal_id === context.terminal_id)) ||
      !panes.every(p => ids.includes(p.pane_id) && p.workspace_id === context.workspace_id) ||
      new Set(panes.map(p => p.pane_id)).size !== panes.length) throw new Error('Invalid layout or stale context');
  const commands = collectLayoutCommands(layout.root);
  const resolvedSessions = new Map();
  for (const pane of panes) {
    if (!pane.terminal_id || typeof pane.terminal_id !== 'string' || !Number.isSafeInteger(pane.revision) ||
        pane.revision < 0 || !['idle', 'working', 'blocked', 'done', 'unknown'].includes(pane.agent_status)) {
      throw new Error('Invalid pane identity or status');
    }
    if (pane.agent === 'copilot') {
      if (pane.agent_session != null) {
        sessionId(pane.agent_session);
        resolvedSessions.set(pane.pane_id, pane.agent_session);
      } else {
        const recovered = resumeFromArgv(commands.get(pane.pane_id)) ?? await resumeFromProcessInfo(api, pane.pane_id);
        if (!recovered) sessionId(pane.agent_session);
        resolvedSessions.set(pane.pane_id, { agent: 'copilot', source: 'herdr:copilot', kind: 'id', value: recovered });
      }
    } else if (pane.agent != null || pane.agent_session != null) throw new Error('Unsupported or mismatched agent');
  }
  return { tab, layout, panes, workspace, workspacePanes: panesResult.panes, resolvedSessions };
}
function comparison(snapshot) {
  return {
    tab: { id: snapshot.tab.tab_id, workspace: snapshot.tab.workspace_id, label: snapshot.tab.label,
      count: snapshot.tab.pane_count },
    layout: snapshot.layout.root,
    lastTab: snapshot.workspace.tab_count === 1,
    panes: snapshot.panes.map(p => ({ pane_id: p.pane_id, terminal_id: p.terminal_id, revision: p.revision,
      agent: p.agent, agent_session: snapshot.resolvedSessions.get(p.pane_id) ?? p.agent_session,
      agent_status: p.agent_status, cwd: p.cwd, label: p.label }))
      .sort((a, b) => a.pane_id.localeCompare(b.pane_id))
  };
}
async function findMatchingArchive(store, initial) {
  if (typeof store?.list !== 'function' || typeof store?.read !== 'function') return null;
  const ids = await store.list();
  if (!ids.length) return null;
  const currentSessions = initial.panes
    .filter(p => p.agent === 'copilot')
    .map(p => (initial.resolvedSessions.get(p.pane_id) ?? p.agent_session)?.value?.toLowerCase())
    .filter(Boolean);
  const currentSet = new Set(currentSessions);
  const tabLabel = typeof initial.tab.label === 'string' ? initial.tab.label.trim() : '';
  let best = null;
  for (const id of ids) {
    let record;
    try { record = await store.read(id); } catch { continue; }
    if (!record || !Array.isArray(record.panes)) continue;
    const recordSessions = record.panes
      .filter(p => p?.agent === 'copilot' && typeof p.session_id === 'string' && p.session_id)
      .map(p => p.session_id.toLowerCase());
    const recordSet = new Set(recordSessions);
    let rank = 0;
    if (currentSet.size > 0) {
      const overlaps = [...currentSet].some(s => recordSet.has(s));
      if (!overlaps) continue;
      const exact = currentSet.size === recordSet.size && [...currentSet].every(s => recordSet.has(s));
      rank = exact ? 2 : 1;
    } else if (tabLabel && recordSet.size === 0 &&
        record.workspace_id === initial.tab.workspace_id &&
        typeof record.tab_label === 'string' && record.tab_label.trim() === tabLabel &&
        record.panes.length === initial.panes.length) {
      rank = 1;
    } else {
      continue;
    }
    const rawDate = record.archived_at || (store.mtime ? await store.mtime(id).catch(() => null) : null);
    const time = rawDate ? new Date(rawDate).getTime() : 0;
    const candidate = { id, record, archived_at: rawDate, rank, time: Number.isFinite(time) ? time : 0 };
    if (!best || candidate.rank > best.rank || (candidate.rank === best.rank && candidate.time > best.time)) {
      best = candidate;
    }
  }
  return best ? { id: best.id, record: best.record, archived_at: best.archived_at } : null;
}
async function archiveTab({ api, store, context, confirmArchive }) {
  const initial = await snapshot(api, context);
  const lastTab = initial.workspace.tab_count === 1;
  const hasActive = initial.panes.some(p => ['working', 'blocked', 'unknown'].includes(p.agent_status));
  const hasShell = initial.panes.some(p => p.agent == null);
  const existing = await findMatchingArchive(store, initial);
  const decision = await confirmArchive({
    tabLabel: initial.tab.label, lastTab, hasActive, hasShell, panes: initial.panes, existing
  });
  if (!decision || decision.confirmed !== true) throw new Error('Cancelled');
  const panes = [];
  for (const pane of initial.panes) {
    const cwd = decision.cwds?.[pane.pane_id] ?? pane.cwd;
    if (typeof cwd !== 'string' || !path.win32.isAbsolute(cwd) || !(await fs.stat(cwd)).isDirectory()) {
      throw new Error('Invalid pane directory');
    }
    const resolved = initial.resolvedSessions.get(pane.pane_id) ?? pane.agent_session;
    panes.push({ pane_id: pane.pane_id, terminal_id: pane.terminal_id, revision: pane.revision,
      cwd, label: pane.label ?? null, agent: pane.agent, status: pane.agent_status,
      session_id: pane.agent === 'copilot' ? sessionId(resolved) : null });
  }
  const description = typeof decision.description === 'string' && decision.description.trim()
    ? decision.description.trim() : null;
  const record = { version: 1, archived_at: new Date().toISOString(), description,
    workspace_id: context.workspace_id, tab_id: context.tab_id,
    tab_label: initial.tab.label, layout: archiveTree(initial.layout.root), panes,
    workspace_terminal_ids: initial.workspacePanes.filter(p => p.tab_id !== context.tab_id &&
      typeof p.terminal_id === 'string').map(p => p.terminal_id) };
  const overwriteId = typeof decision.overwriteId === 'string' && decision.overwriteId ? decision.overwriteId : null;
  const id = overwriteId ? await store.overwrite(overwriteId, record) : await store.write(record);
  let final;
  try { final = await snapshot(api, context); }
  catch (error) { throw new Error(`Archive ${id} saved; tab changed or cannot be verified: ${error.message}`); }
  if (!isDeepStrictEqual(comparison(initial), comparison(final))) {
    throw new Error(`Archive ${id} saved; tab changed before close`);
  }
  try {
    const result = await api.call('tab.close', { tab_id: context.tab_id });
    if (result.type !== 'ok') throw new Error('Unexpected close response');
  } catch (error) {
    throw new Error(`Archive ${id} saved; tab may still exist or may have closed: ${error.message}`);
  }
  return { id, overwritten: Boolean(overwriteId) };
}

module.exports = { archiveTab, treeIds, sessionId, snapshot, resumeFromProcessInfo };
