const readline = require('node:readline');
const { createInterface } = require('node:readline/promises');
const { createApi } = require('./api');
const { createStore } = require('./store');
const { archiveTab } = require('./archive');
const { restoreArchive } = require('./restore');
const { AGENTS } = require('./agents');

function sanitize(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
}
const graphemes = new Intl.Segmenter();
// Terminal cells taken by one grapheme: CJK, fullwidth forms and emoji take two.
function cellWidth(grapheme) {
  return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\ufe0f\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u.test(grapheme) ? 2 : 1;
}
// Cuts text to a number of terminal cells, so that a line never wraps onto a second row.
function truncate(text, width) {
  let used = 0, kept = '', full = '';
  for (const { segment } of graphemes.segment(text)) {
    used += cellWidth(segment);
    full += segment;
    if (used <= width - 1) kept = full;
    if (used > width) return width > 0 ? kept + '…' : '';
  }
  return full;
}
// Splits text into lines of at most `width` cells, at spaces where possible. Past `maxLines` the last line is cut.
function wrap(text, width, maxLines) {
  const lines = [];
  let rest = text;
  while (lines.length < maxLines - 1) {
    let used = 0, end = 0;
    for (const { segment } of graphemes.segment(rest)) {
      used += cellWidth(segment);
      if (used > width) break;
      end += segment.length;
    }
    if (end >= rest.length || !end) break;
    const space = rest.lastIndexOf(' ', end);
    if (space > 0 && rest.slice(0, space).trim()) end = space;
    lines.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  return [...lines, truncate(rest, width)];
}
function useColor() {
  return !process.env.NO_COLOR;
}
function ansi(code, text) {
  return useColor() ? `\x1b[${code}m${text}\x1b[0m` : String(text);
}
const style = {
  bold: text => ansi('1', text),
  dim: text => ansi('2', text),
  cyan: text => ansi('36', text),
  boldCyan: text => ansi('1;36', text),
  green: text => ansi('32', text),
  boldGreen: text => ansi('1;32', text),
  yellow: text => ansi('33', text),
  boldYellow: text => ansi('1;33', text),
  boldRed: text => ansi('1;31', text),
  inverse: text => ansi('7', text)
};
function supportedAgentNames() {
  const names = Object.values(AGENTS).map(agent => agent.name);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
}
function formatDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function paneLabel(pane) {
  const label = typeof pane?.label === 'string' && pane.label.trim() ? pane.label.trim() : null;
  const title = [pane?.title, pane?.terminal_title_stripped, pane?.terminal_title]
    .find(v => typeof v === 'string' && v.trim())?.trim() || null;
  if (label && title && title !== label) return `${label} (${title})`;
  return label || title || null;
}
async function validateContext(api, context) {
  if (!context || !['workspace_id', 'tab_id', 'focused_pane_id'].every(k =>
    typeof context[k] === 'string' && context[k])) throw new Error('Missing original context');
  const result = await api.call('pane.get', { pane_id: context.focused_pane_id });
  const pane = result.pane;
  if (result.type !== 'pane_info' || !pane || pane.pane_id !== context.focused_pane_id ||
      pane.workspace_id !== context.workspace_id || pane.tab_id !== context.tab_id ||
      typeof pane.terminal_id !== 'string' || !pane.terminal_id ||
      (context.terminal_id && pane.terminal_id !== context.terminal_id)) {
    throw new Error('Stale original context');
  }
  return pane;
}
async function openPopup({ api, contextJson, action }) {
  if (!['archive-tab', 'restore'].includes(action)) throw new Error('Unknown action');
  let context;
  try { context = JSON.parse(contextJson); } catch { throw new Error('Missing original context'); }
  const pane = await validateContext(api, context);
  const original = { workspace_id: context.workspace_id, tab_id: context.tab_id,
    focused_pane_id: context.focused_pane_id, terminal_id: pane.terminal_id };
  const result = await api.call('plugin.pane.open', { plugin_id: 'herdr-park-your-tabs',
    entrypoint: action === 'restore' ? 'restore-popup' : 'archive-popup',
    placement: 'popup', env: { HERDR_PARK_CONTEXT: JSON.stringify(original) } });
  if (result.type !== 'ok') throw new Error('Unexpected popup response');
}
function pickerKey(name, index, length) {
  if (name === 'escape' || name === 'q') return { index, action: 'cancel' };
  if (name === 'return' && length) return { index, action: 'restore' };
  if (name === 'd' && length) return { index, action: 'delete' };
  if (name === 'up' && length) return { index: (index + length - 1) % length };
  if (name === 'down' && length) return { index: (index + 1) % length };
  return { index };
}
function parseDefaultYes(answer) {
  const value = String(answer ?? '').trim().toLowerCase();
  if (value === '' || value === 'y' || value === 'yes') return true;
  if (value === 'n' || value === 'no') return false;
  return null;
}
function parseArchiveDecision(answer) {
  const value = String(answer ?? '').trim().toLowerCase();
  if (value === '' || value === 'y' || value === 'yes') return 'confirm';
  if (value === 'n' || value === 'no' || value === 'q') return 'cancel';
  if (value === 'e' || value === 'edit') return 'edit';
  return null;
}
function parseDefaultNo(answer) {
  const value = String(answer ?? '').trim().toLowerCase();
  return value === 'y' || value === 'yes';
}
function terminalUI() {
  const input = process.stdin, output = process.stdout;
  if (!input.isTTY || !output.isTTY) throw new Error('Popup requires an interactive terminal');
  async function askRaw(prompt, initialValue = '') {
    const rl = createInterface({ input, output });
    try {
      const pending = rl.question(prompt);
      if (initialValue) rl.write?.(sanitize(initialValue));
      return await pending;
    } finally { rl.close(); }
  }
  function writeRaw(text) {
    output.write(text);
  }
  function print(text) {
    writeRaw(sanitize(text) + '\n');
  }
  function success(text) {
    writeRaw(`\n${style.green(sanitize(text))}\n`);
  }
  function warn(text) {
    writeRaw(`${style.yellow(sanitize(text))}\n`);
  }
  function error(text) {
    writeRaw(`\n${style.boldRed('Error:')} ${sanitize(text)}\n`);
  }
  async function confirm(message) {
    while (true) {
      const parsed = parseDefaultYes(await askRaw(`${style.boldGreen(sanitize(message))} ${style.dim('[Y/n]')} `));
      if (parsed !== null) return parsed;
    }
  }
  async function confirmDelete(message) {
    return parseDefaultNo(await askRaw(`${style.boldRed(sanitize(message))} ${style.dim('[y/N]')} `));
  }
  async function cwd(pane) {
    const name = paneLabel(pane);
    const target = name ? `${pane.pane_id} "${name}"` : pane.pane_id;
    const answer = await askRaw(`${style.cyan('Directory for')} ${style.bold(sanitize(target))} ${style.dim(`[${sanitize(pane.cwd)}]`)} ${style.dim('(Enter keeps, q cancels):')} `);
    return answer.trim().toLowerCase() === 'q' ? null : answer.trim() || pane.cwd;
  }
  async function reviewArchive({ tabLabel, panes, lastTab, hasActive, existing }) {
    writeRaw(`\n${style.boldCyan('Archive tab')} ${style.bold(`"${sanitize(tabLabel || 'unnamed')}"`)}\n\n`);
    writeRaw(`${style.bold(`Panes (${panes.length}):`)}\n`);
    for (const pane of panes) {
      const id = sanitize(pane.pane_id);
      const name = paneLabel(pane) ? sanitize(paneLabel(pane)) : null;
      const agent = sanitize(pane.agent || 'shell');
      const statusText = sanitize(pane.agent_status || 'unknown');
      const statusStyled = ['idle', 'done'].includes(pane.agent_status)
        ? style.green(statusText) : style.yellow(statusText);
      const header = name ? `${style.cyan(id)} ${style.bold(`"${name}"`)}` : style.cyan(id);
      writeRaw(`  • ${header} ${style.dim(`[${agent},`)} ${statusStyled}${style.dim(']')}\n`);
      writeRaw(`    ${style.dim('cwd:')} ${sanitize(pane.cwd || '')}\n`);
    }
    if (existing) {
      const oldLabel = sanitize(existing.record?.tab_label || existing.id);
      const oldDesc = typeof existing.record?.description === 'string' && existing.record.description.trim()
        ? ` - ${sanitize(existing.record.description.trim())}` : '';
      const oldDate = formatDate(existing.archived_at || existing.record?.archived_at);
      const oldDatePart = oldDate ? ` [${sanitize(oldDate)}]` : '';
      const oldShort = sanitize(String(existing.id).slice(0, 8));
      writeRaw(`\n${style.boldCyan('Existing archive match:')}\n`);
      writeRaw(`  ${oldLabel}${oldDesc}${oldDatePart ? ` ${style.dim(oldDatePart)}` : ''} ${style.dim(`(${oldShort})`)}\n`);
    }
    writeRaw(`\n${style.boldYellow('Warnings:')}\n`);
    if (hasActive) writeRaw(`  ${style.yellow('! Active, blocked, or unknown agent status.')}\n`);
    if (lastTab) writeRaw(`  ${style.yellow('! Last tab in workspace: closing also closes the workspace.')}\n`);
    writeRaw(`  ${style.yellow(`! Processes will be stopped; only ${supportedAgentNames()} sessions are restored, and Windows may not detect all of them.`)}\n`);
    if (panes.some(pane => pane.agent === 'claude')) {
      writeRaw(`  ${style.yellow('! Claude Code resumes a session only in the directory it was started in; check that each Claude pane shows that directory.')}\n`);
    }
    writeRaw(`  ${style.yellow('! Check and close are not atomic.')}\n\n`);
    while (true) {
      const decision = parseArchiveDecision(await askRaw(`${style.boldGreen('Archive and close?')} ${style.dim('[Y/n/e to edit dirs]')} `));
      if (!decision) continue;
      if (decision === 'cancel') return { confirmed: false };
      let cwds;
      if (decision === 'confirm') {
        cwds = Object.fromEntries(panes.map(p => [p.pane_id, p.cwd]));
      } else if (decision === 'edit') {
        cwds = {};
        for (const pane of panes) {
          const edited = await cwd(pane);
          if (!edited) return { confirmed: false };
          cwds[pane.pane_id] = edited;
        }
        if (!await confirm('Archive and close with updated directories?')) return { confirmed: false };
      }
      let overwriteId;
      let initialDescription = '';
      if (existing) {
        const overwrite = await confirm('Overwrite existing archive?');
        overwriteId = overwrite ? existing.id : null;
        if (overwrite && typeof existing.record?.description === 'string') {
          initialDescription = existing.record.description;
        }
      }
      const description = (await askRaw(`${style.boldCyan('Description')} ${style.dim('(optional, Enter to skip):')} `, initialDescription)).trim() || null;
      return existing
        ? { confirmed: true, cwds, overwriteId, description }
        : { confirmed: true, cwds, description };
    }
  }
  return {
    print, success, warn, error, confirm, confirmDelete, cwd, reviewArchive,
    async pick(items) {
      if (!items.length) return { action: 'cancel' };
      readline.emitKeypressEvents(input);
      const previousRaw = input.isRaw;
      input.setRawMode(true); input.resume();
      return new Promise((resolve, reject) => {
        let index = 0;
        function draw() {
          // Four header lines, two "..." markers and the row the cursor ends on.
          const maxRows = Math.max(1, (output.rows || 24) - 7);
          const width = (output.columns || 80) - 1;
          const parts = item => ({
            dateText: item.date ? `[${sanitize(item.date)}]  ` : '',
            shortId: sanitize(String(item.id).slice(0, 8))
          });
          // The selected archive shows its whole label, on as many rows as it needs; the others take one row each.
          const current = parts(items[index]);
          const idText = `  (${current.shortId})`;
          const selected = wrap(current.dateText + sanitize(items[index].label), width - 4 - idText.length, maxRows);
          const count = maxRows - selected.length + 1;
          let start = 0;
          if (items.length > count) {
            start = Math.max(0, Math.min(index - Math.floor(count / 2), items.length - count));
          }
          const end = Math.min(items.length, start + count);
          const lines = [
            `${style.boldCyan('Restore archive')}  ${style.dim(`(${items.length} saved)`)}`,
            style.dim(truncate('Restores into this workspace; other Herdr servers not checked.', width)),
            style.dim(truncate('Up/Down: select | Enter: restore | d: delete | q/Esc: cancel', width)),
            ''
          ];
          if (start > 0) lines.push(style.dim('  ...'));
          for (let i = start; i < end; i++) {
            const item = items[i];
            if (i === index) {
              selected.forEach((line, n) => lines.push(style.inverse(
                `${n ? '    ' : '> '}${line}${n === selected.length - 1 ? idText : ''}`)));
              continue;
            }
            const { dateText, shortId } = parts(item);
            const labelText = truncate(sanitize(item.label), width - dateText.length - shortId.length - 6);
            lines.push(`  ${dateText ? style.dim(dateText) : ''}${labelText}  ${style.dim(`(${shortId})`)}`);
          }
          if (end < items.length) lines.push(style.dim('  ...'));
          writeRaw('\x1b[2J\x1b[H' + lines.join('\n') + '\n');
        }
        function finish(value, err) {
          input.removeListener('keypress', onKey);
          input.removeListener('error', onError);
          input.setRawMode(Boolean(previousRaw));
          input.pause();
          if (err) reject(err); else resolve(value);
        }
        function onError(err) { finish(null, err); }
        function onKey(text, key) {
          const next = pickerKey(key?.name || text, index, items.length);
          index = next.index;
          if (next.action) finish(next); else draw();
        }
        input.on('keypress', onKey); input.once('error', onError); draw();
      });
    },
    async wait() { await askRaw(`\n${style.dim('Press Enter to close.')}`); }
  };
}
async function runPopup({ mode, api, store, context, ui }) {
  await validateContext(api, context);
  if (mode === 'archive') {
    let cancelled = false;
    try {
      const result = await archiveTab({ api, store, context,
        confirmArchive: async info => {
          const res = await ui.reviewArchive(info);
          if (!res || res.confirmed !== true) cancelled = true;
          return res;
        }
      });
      (ui.success || ui.print)(result.overwritten
        ? `Updated archive ${result.id} and closed tab.`
        : `Archived ${result.id} and closed tab.`);
      return;
    } catch (error) {
      if (cancelled && error.message === 'Cancelled') return { cancelled: true };
      throw error;
    }
  }
  if (mode !== 'restore') throw new Error('Unknown popup');
  while (true) {
    const ids = await store.list();
    if (!ids.length) { ui.print('\nNo archives found.'); return; }
    const items = [];
    for (const id of ids) {
      try {
        const record = await store.read(id);
        const rawDate = record.archived_at || (store.mtime ? await store.mtime(id) : null);
        const date = formatDate(rawDate);
        const sortTime = rawDate ? new Date(rawDate).getTime() : NaN;
        const base = record.tab_label || id;
        const desc = typeof record.description === 'string' && record.description.trim() ? record.description.trim() : null;
        items.push({ id, label: sanitize(desc ? `${base} - ${desc}` : base), date, sortTime });
      } catch {
        items.push({ id, label: '[unreadable archive]', date: null, sortTime: NaN });
      }
    }
    items.sort((a, b) => {
      const ta = Number.isFinite(a.sortTime) ? a.sortTime : -Infinity;
      const tb = Number.isFinite(b.sortTime) ? b.sortTime : -Infinity;
      return tb - ta;
    });
    const choice = await ui.pick(items);
    if (choice.action === 'cancel') return { cancelled: true };
    if (!Number.isInteger(choice.index) || !items[choice.index]) throw new Error('Invalid selection');
    await validateContext(api, context);
    const selected = items[choice.index];
    if (choice.action === 'delete') {
      if (await ui.confirmDelete(`Permanently delete archive ${sanitize(selected.id)}?`)) await store.delete(selected.id);
      continue;
    }
    if (choice.action !== 'restore') throw new Error('Invalid selection');
    const result = await restoreArchive({ api, store, id: selected.id, targetWorkspaceId: context.workspace_id });
    (ui.success || ui.print)(`Created tab ${result.tab_id} in workspace ${result.workspace_id}.`);
    (ui.warn || ui.print)('Verify the agents resumed; archive kept.');
    if (result.initial_tab_id) ui.print(`Initial tab kept: ${result.initial_tab_id}.`);
    return;
  }
}
async function main() {
  const mode = process.argv[2];
  const api = createApi(process.env.HERDR_SOCKET_PATH);
  if (mode === 'archive-tab' || mode === 'restore') {
    try { await openPopup({ api, contextJson: process.env.HERDR_PLUGIN_CONTEXT_JSON, action: mode }); }
    catch (error) {
      try { await api.call('notification.show', { title: 'Herdr Park: error', body: sanitize(error.message) }); }
      catch {}
      throw error;
    }
    return;
  }
  const ui = terminalUI();
  try {
    const context = JSON.parse(process.env.HERDR_PARK_CONTEXT || 'null');
    const store = createStore(process.env.HERDR_PLUGIN_STATE_DIR, process.env.HERDR_SOCKET_PATH);
    const outcome = await runPopup({ mode: mode === 'archive-popup' ? 'archive' : mode === 'restore-popup' ? 'restore' : mode,
      api, store, context, ui });
    if (outcome?.cancelled) return;
  } catch (error) {
    (ui.error || (msg => ui.print(`Error: ${msg}`)))(error.message);
    process.exitCode = 1;
  }
  await ui.wait();
}
if (require.main === module) main().catch(error => { console.error(sanitize(error.message)); process.exitCode = 1; });
module.exports = { sanitize, validateContext, openPopup, pickerKey, runPopup, terminalUI };
