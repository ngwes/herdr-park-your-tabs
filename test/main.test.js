const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const original = { workspace_id: 'w1', tab_id: 'w1:t1', focused_pane_id: 'w1:p1' };
const pane = { workspace_id: 'w1', tab_id: 'w1:t1', pane_id: 'w1:p1', terminal_id: 'term1' };
function fakeApi() {
  const calls = [];
  const api = { async call(method, params) {
    calls.push({ method, params });
    if (method === 'pane.get') return { type: 'pane_info', pane };
    if (method === 'plugin.pane.open') return { type: 'ok' };
    throw new Error('unexpected ' + method);
  }};
  return { api, calls };
}
const main = () => require('../src/main');

test('popup errors remain visible and exit unsuccessfully after acknowledgement', () => {
  const entrypoint = path.resolve(__dirname, '../src/main.js');
  const script = `
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    require('node:readline/promises').createInterface = () => ({
      question: async () => '', close() {}
    });
    process.argv[1] = ${JSON.stringify(entrypoint)};
    process.argv[2] = 'archive-popup';
    require('node:module').runMain();
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, HERDR_SOCKET_PATH: 'herdr-test-unused', HERDR_PARK_CONTEXT: '{' }
  });
  assert.ifError(child.error);
  assert.match(child.stdout, /Error:/);
  assert.equal(child.status, 1);
});

test('passes original invocation and terminal identity to popup rather than focused context', async () => {
  const { api, calls } = fakeApi();
  await main().openPopup({ api, contextJson: JSON.stringify(original), action: 'archive-tab' });
  const request = calls.find(c => c.method === 'plugin.pane.open').params;
  assert.equal(request.plugin_id, 'herdr-park-your-tabs');
  assert.equal(request.entrypoint, 'archive-popup');
  assert.equal(request.placement, 'popup');
  assert.deepEqual(JSON.parse(request.env.HERDR_PARK_CONTEXT), { ...original, terminal_id: 'term1' });
});

test('rejects missing and stale invocation contexts before opening a popup', async () => {
  const { api, calls } = fakeApi();
  await assert.rejects(main().openPopup({ api, contextJson: '{}', action: 'restore' }));
  await assert.rejects(main().openPopup({ api, contextJson: JSON.stringify({ ...original, tab_id: 'stale' }), action: 'restore' }));
  assert.equal(calls.some(c => c.method === 'plugin.pane.open'), false);
});

test('rejects stale popup identity even when public pane ID is reused', async () => {
  const { api } = fakeApi();
  await assert.rejects(main().validateContext(api, { ...original, terminal_id: 'old' }), /stale/i);
});

test('picker navigates, enters, deletes, and cancels with keyboard', () => {
  const key = main().pickerKey;
  assert.deepEqual(key('down', 0, 3), { index: 1 });
  assert.deepEqual(key('up', 0, 3), { index: 2 });
  assert.deepEqual(key('return', 1, 3), { index: 1, action: 'restore' });
  assert.deepEqual(key('d', 1, 3), { index: 1, action: 'delete' });
  assert.deepEqual(key('escape', 1, 3), { index: 1, action: 'cancel' });
  assert.deepEqual(key('q', 1, 3), { index: 1, action: 'cancel' });
});

test('sanitizes terminal escape and control bytes', () => {
  const clean = main().sanitize('label\x1b]0;bad\x07\x1b[31mred\n');
  assert.doesNotMatch(clean, /[\x00-\x1f\x7f-\x9f]/);
});

test('delete requires explicit confirmation and never restores', async () => {
  let deleted = 0;
  const { api } = fakeApi();
  const store = { list: async () => ['id'], read: async () => ({ tab_label: 'test' }),
    delete: async () => { deleted++; } };
  let picks = 0;
  const ui = { pick: async () => picks++ ? { action: 'cancel' } : { action: 'delete', index: 0 },
    confirmDelete: async () => false, print: () => {} };
  await main().runPopup({ mode: 'restore', api, store, context: { ...original, terminal_id: 'term1' }, ui });
  assert.equal(deleted, 0);
});

test('confirmed deletion removes only selected record', async () => {
  const deleted = [];
  const { api } = fakeApi();
  const store = { list: async () => deleted.length ? [] : ['first', 'second'],
    read: async id => ({ tab_label: id }), delete: async id => deleted.push(id) };
  const ui = { pick: async () => ({ action: 'delete', index: 1 }), confirmDelete: async () => true, print: () => {} };
  await main().runPopup({ mode: 'restore', api, store, context: { ...original, terminal_id: 'term1' }, ui });
  assert.deepEqual(deleted, ['second']);
});

test('cancelling picker returns immediately without requiring confirmation', async () => {
  const { api } = fakeApi();
  const store = { list: async () => ['id'], read: async () => ({ tab_label: 'test' }) };
  const ui = { pick: async () => ({ action: 'cancel' }), print: () => {} };
  const outcome = await main().runPopup({ mode: 'restore', api, store,
    context: { ...original, terminal_id: 'term1' }, ui });
  assert.deepEqual(outcome, { cancelled: true });
});

test('restores the selected archive on Enter into the workspace the picker was opened from', async () => {
  const session = '11111111-1111-4111-8111-111111111111';
  const record = { version: 1, workspace_id: 'w-old', tab_id: 'w-old:t2', tab_label: 'work',
    workspace_terminal_ids: ['gone-term'],
    layout: { type: 'pane', pane_id: 'w-old:p2' },
    panes: [{ pane_id: 'w-old:p2', terminal_id: 'term2', revision: 1, cwd: process.cwd(),
      label: null, agent: 'copilot', status: 'idle', session_id: session }] };
  const calls = [];
  const api = { async call(method, params) {
    calls.push({ method, params });
    if (method === 'pane.get') return { type: 'pane_info', pane };
    if (method === 'agent.list') return { type: 'agent_list', agents: [] };
    if (method === 'workspace.list') return { type: 'workspace_list', workspaces: [{ workspace_id: 'w1' }] };
    if (method === 'pane.list') return { type: 'pane_list', panes: [pane] };
    if (method === 'layout.apply') return { type: 'layout_apply', layout: { workspace_id: params.workspace_id, tab_id: 'w1:t3' } };
    throw new Error('unexpected ' + method);
  }};
  const store = { list: async () => ['arch-1'], read: async () => record };
  const printed = [];
  const ui = {
    pick: async () => ({ action: 'restore', index: 0 }),
    confirm: async () => { throw new Error('should not confirm'); },
    confirmDelete: async () => { throw new Error('should not delete'); },
    print: msg => printed.push(msg)
  };
  await main().runPopup({ mode: 'restore', api, store, context: { ...original, terminal_id: 'term1' }, ui });
  assert.equal(calls.some(c => c.method === 'workspace.create'), false);
  assert.equal(calls.find(c => c.method === 'layout.apply').params.workspace_id, 'w1');
  assert.match(printed[0], /Created tab w1:t3 in workspace w1/);
  assert.equal(printed[1], 'Verify the agents resumed; archive kept.');
});

test('archive review passes warnings and cancelling returns cancelled cleanly', async () => {
  const context = { ...original, terminal_id: 'term1' };
  const managed = { ...pane, cwd: process.cwd(), revision: 1, agent: null, agent_session: null,
    agent_status: 'blocked' };
  const api = { async call(method) {
    if (method === 'pane.get') return { type: 'pane_info', pane: managed };
    if (method === 'tab.get') return { type: 'tab_info', tab: { ...original, pane_count: 1, label: 'tab' } };
    if (method === 'layout.export') return { type: 'layout_export', layout: {
      workspace_id: original.workspace_id, tab_id: original.tab_id, root: { type: 'pane', pane_id: original.focused_pane_id }
    } };
    if (method === 'pane.list') return { type: 'pane_list', panes: [managed] };
    if (method === 'workspace.list') return { type: 'workspace_list', workspaces: [{ workspace_id: 'w1', tab_count: 1 }] };
    throw new Error('unexpected ' + method);
  }};
  let reviewed;
  const ui = { reviewArchive: async info => { reviewed = info; return { confirmed: false }; }, print: () => {} };
  const outcome = await main().runPopup({ mode: 'archive', api, store: {}, context, ui });
  assert.deepEqual(outcome, { cancelled: true });
  assert.equal(reviewed.hasActive, true);
  assert.equal(reviewed.lastTab, true);
  assert.equal(reviewed.hasShell, true);
});

test('terminalUI confirms on empty Enter, declines on n, supports editing dirs, optional description, and requires explicit y for delete', async () => {
  const mainPath = path.resolve(__dirname, '../src/main.js');
  const script = `
    const assert = require('node:assert/strict');
    const answers = ['x', '', '', 'n', 'e', 'C:\\\\\\\\edited', '', 'my note', ''];
    const prompts = [];
    const output = [];
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    process.stdout.write = chunk => { output.push(String(chunk)); return true; };
    require('node:readline/promises').createInterface = () => ({
      question: async q => { prompts.push(q); return answers.shift(); },
      close() {}
    });
    const { terminalUI } = require(${JSON.stringify(mainPath)});
    (async () => {
      const ui = terminalUI();
      const panes = [{ pane_id: 'w1:p1', agent: 'copilot', agent_status: 'working', cwd: 'C:\\\\\\\\orig' }];
      const r1 = await ui.reviewArchive({ tabLabel: 'dev', lastTab: true, hasActive: true, hasShell: false, panes });
      assert.deepEqual(r1, { confirmed: true, cwds: { 'w1:p1': 'C:\\\\\\\\orig' }, description: null });
      const r2 = await ui.reviewArchive({ tabLabel: 'dev', lastTab: false, hasActive: false, hasShell: false, panes });
      assert.deepEqual(r2, { confirmed: false });
      const r3 = await ui.reviewArchive({ tabLabel: 'dev', lastTab: false, hasActive: false, hasShell: false, panes });
      assert.deepEqual(r3, { confirmed: true, cwds: { 'w1:p1': 'C:\\\\\\\\edited' }, description: 'my note' });
      assert.equal(await ui.confirmDelete('Delete archive?'), false);
      assert.match(prompts[0], /\\[Y\\/n\\/e/);
      assert.match(prompts[1], /\\[Y\\/n\\/e/);
      assert.match(prompts[2], /Description/i);
      assert.match(prompts[8], /\\[y\\/N\\]/);
      const raw = output.join('');
      const rendered = raw.replace(/\\x1b\\[[0-9;]*m/g, '');
      assert.match(raw, /\\x1b\\[[0-9;]*m/);
      assert.match(rendered, /Archive tab "dev"/);
      assert.match(rendered, /cwd: C:\\\\\\\\orig/);
      assert.match(rendered, /Active, blocked, or unknown/);
      assert.match(rendered, /Last tab in workspace/);
      assert.doesNotMatch(rendered, /Chiudere|Errore|Nessun archivio/);
    })().catch(e => { console.error(e); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000, env: { ...process.env, NO_COLOR: '' } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('terminalUI respects NO_COLOR and formats picker rows cleanly', async () => {
  const mainPath = path.resolve(__dirname, '../src/main.js');
  const script = `
    const assert = require('node:assert/strict');
    const output = [];
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    process.stdin.setRawMode = () => {};
    process.stdout.write = chunk => { output.push(String(chunk)); return true; };
    const { terminalUI } = require(${JSON.stringify(mainPath)});
    (async () => {
      const ui = terminalUI();
      const pending = ui.pick([
        { id: '11111111-1111-4111-8111-111111111111', label: 'alpha - auth fix', date: '2026-12-09 15:41' },
        { id: '22222222-2222-4222-8222-222222222222', label: 'beta', date: '2026-12-08 10:15' }
      ]);
      process.stdin.emit('keypress', 'q', { name: 'q' });
      const choice = await pending;
      assert.deepEqual(choice, { action: 'cancel', index: 0 });
      const rendered = output.join('');
      assert.doesNotMatch(rendered, /\\x1b\\[[0-9;]*m/);
      assert.match(rendered, /Restore archive\\s+\\(2 saved\\)/);
      assert.match(rendered, /> \\[2026-12-09 15:41\\]  alpha - auth fix  \\(11111111\\)/);
      assert.match(rendered, /  \\[2026-12-08 10:15\\]  beta  \\(22222222\\)/);
    })().catch(e => { console.error(e); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000, env: { ...process.env, NO_COLOR: '1' } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('restore picker displays close date and description sorted newest first', async () => {
  const { api } = fakeApi();
  const store = {
    list: async () => ['old-id', 'new-id'],
    read: async id => id === 'old-id'
      ? { tab_label: 'older', archived_at: '2026-12-08T10:15:00.000Z' }
      : { tab_label: 'newer', description: 'auth fix', archived_at: '2026-12-09T14:30:00.000Z' }
  };
  let shown;
  const ui = {
    pick: async items => { shown = items; return { action: 'cancel' }; },
    print: () => {}
  };
  await main().runPopup({ mode: 'restore', api, store, context: { ...original, terminal_id: 'term1' }, ui });
  assert.equal(shown.length, 2);
  assert.equal(shown[0].id, 'new-id');
  assert.match(shown[0].label, /newer - auth fix/);
  assert.match(shown[0].date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(shown[1].id, 'old-id');
  assert.equal(shown[1].label, 'older');
  assert.match(shown[1].date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('terminalUI displays pane labels and terminal titles in archive review', async () => {
  const mainPath = path.resolve(__dirname, '../src/main.js');
  const script = `
    const assert = require('node:assert/strict');
    const output = [];
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    process.stdout.write = chunk => { output.push(String(chunk)); return true; };
    require('node:readline/promises').createInterface = () => ({
      question: async () => 'n',
      close() {}
    });
    const { terminalUI } = require(${JSON.stringify(mainPath)});
    (async () => {
      const ui = terminalUI();
      const panes = [
        { pane_id: 'w1:p1', label: 'test left', terminal_title_stripped: 'Copilot Session A', agent: 'copilot', agent_status: 'idle', cwd: 'C:\\\\one' },
        { pane_id: 'w1:p2', terminal_title_stripped: 'Copilot\\x1b[31m Session B', agent: 'copilot', agent_status: 'idle', cwd: 'C:\\\\two' }
      ];
      await ui.reviewArchive({ tabLabel: 'dev', lastTab: false, hasActive: false, hasShell: false, panes });
      const rendered = output.join('').replace(/\\x1b\\[[0-9;]*m/g, '');
      assert.match(rendered, /w1:p1 "test left \\(Copilot Session A\\)"/);
      assert.match(rendered, /w1:p2 "Copilot \\[31m Session B"/);
      assert.match(rendered, /cwd: C:\\\\one/);
    })().catch(e => { console.error(e); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('terminalUI prompts to overwrite existing archive, pre-fills editable description, and creates new copy on n', async () => {
  const mainPath = path.resolve(__dirname, '../src/main.js');
  const script = `
    const assert = require('node:assert/strict');
    const { PassThrough } = require('node:stream');
    const input = new PassThrough();
    const output = new PassThrough();
    input.isTTY = true; output.isTTY = true;
    input.setRawMode = () => {};
    Object.defineProperty(process, 'stdin', { value: input });
    Object.defineProperty(process, 'stdout', { value: output });
    const chunks = [];
    output.on('data', c => chunks.push(c.toString('utf8')));
    const { terminalUI } = require(${JSON.stringify(mainPath)});
    (async () => {
      const ui = terminalUI();
      const panes = [{ pane_id: 'w1:p1', agent: 'copilot', agent_status: 'idle', cwd: 'C:\\\\\\\\proj' }];
      const existing = {
        id: '11111111-1111-4111-8111-111111111111',
        record: { tab_label: 'dev', description: 'saved note', archived_at: '2026-12-09T10:00:00.000Z' }
      };
      const feed = lines => {
        let idx = 0;
        const next = () => { if (idx < lines.length) setTimeout(() => { input.write(lines[idx++] + '\\r'); next(); }, 20); };
        next();
      };
      feed(['', '', ' v2']);
      const r1 = await ui.reviewArchive({ tabLabel: 'dev', lastTab: false, hasActive: false, hasShell: false, panes, existing });
      assert.deepEqual(r1, { confirmed: true, cwds: { 'w1:p1': 'C:\\\\\\\\proj' }, overwriteId: existing.id, description: 'saved note v2' });
      feed(['', 'n', 'new copy']);
      const r2 = await ui.reviewArchive({ tabLabel: 'dev', lastTab: false, hasActive: false, hasShell: false, panes, existing });
      assert.deepEqual(r2, { confirmed: true, cwds: { 'w1:p1': 'C:\\\\\\\\proj' }, overwriteId: null, description: 'new copy' });
      const rendered = chunks.join('').replace(/\\x1b\\[[0-9;]*[A-Za-z]/g, '');
      assert.match(rendered, /Overwrite existing archive\\?/);
    })().catch(e => { console.error(e); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

// Renders the archive review for each set of panes and returns what the user sees, without colours.
function renderReviews(paneSets) {
  const mainPath = path.resolve(__dirname, '../src/main.js');
  const script = `
    const write = process.stdout.write.bind(process.stdout);
    const output = [];
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    process.stdout.write = chunk => { output.push(String(chunk)); return true; };
    require('node:readline/promises').createInterface = () => ({ question: async () => 'n', close() {} });
    const { terminalUI } = require(${JSON.stringify(mainPath)});
    (async () => {
      const ui = terminalUI();
      const rendered = [];
      for (const panes of ${JSON.stringify(paneSets)}) {
        output.length = 0;
        await ui.reviewArchive({ tabLabel: 'dev', lastTab: false, hasActive: false, hasShell: false, panes });
        rendered.push(output.join('').replace(/\\x1b\\[[0-9;]*m/g, ''));
      }
      write(JSON.stringify(rendered));
    })().catch(e => { console.error(e); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}
const reviewPane = (pane_id, agent) => ({ pane_id, agent, agent_status: 'idle', cwd: 'C:\\proj' });
const claudeWarning = '! Claude Code resumes a session only in the directory it was started in; check that each Claude pane shows that directory.';

test('archive review warns that Claude Code resumes only in its own directory, once, and only for Claude panes', () => {
  const [claudeOnly, mixed, twoClaude, copilotOnly, shellOnly] = renderReviews([
    [reviewPane('w1:p1', 'claude')],
    [reviewPane('w1:p1', 'copilot'), reviewPane('w1:p2', 'claude'), reviewPane('w1:p3', null)],
    [reviewPane('w1:p1', 'claude'), reviewPane('w1:p2', 'claude')],
    [reviewPane('w1:p1', 'copilot')],
    [reviewPane('w1:p1', null)]
  ]);
  for (const rendered of [claudeOnly, mixed, twoClaude]) {
    assert.equal(rendered.split(claudeWarning).length - 1, 1);
    assert.ok(rendered.indexOf('Warnings:') < rendered.indexOf(claudeWarning));
  }
  for (const rendered of [copilotOnly, shellOnly]) assert.doesNotMatch(rendered, /Claude Code resumes/);
});

test('archive review names the supported agents in the process-loss warning', () => {
  const [rendered] = renderReviews([[reviewPane('w1:p1', 'copilot')]]);
  assert.match(rendered, /! Processes will be stopped; only Copilot CLI and Claude Code sessions are restored, and Windows may not detect all of them\./);
  assert.doesNotMatch(rendered, /non-Copilot/);
});

test('restore picker keeps the selection and header on screen when a long list has labels wider than the popup, and shows the selected label in full', () => {
  const mainPath = path.resolve(__dirname, '../src/main.js');
  const script = `
    const assert = require('node:assert/strict');
    const frames = [];
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    process.stdin.setRawMode = () => {};
    process.stdout.write = chunk => { frames.push(String(chunk)); return true; };
    const { terminalUI } = require(${JSON.stringify(mainPath)});
    const cells = line => [...line].reduce((sum, char) => sum + (/[\\u4e00-\\u9fff]|\\p{Emoji_Presentation}/u.test(char) ? 2 : 1), 0);
    (async () => {
      const ui = terminalUI();
      for (const [rows, columns] of [[20, 60], [9, 40], [30, 120]]) {
        process.stdout.rows = rows;
        process.stdout.columns = columns;
        for (const text of ['short', 'x'.repeat(200), '\\u4e2d'.repeat(100), '\\u{1f680}'.repeat(100), 'some words '.repeat(12).trim(), 'y'.repeat(5000)]) {
          const items = Array.from({ length: 40 }, (_, i) => ({ id: 'id-' + i, label: 'tab' + i + ' ' + text, date: '2026-12-09 15:41' }));
          const pending = ui.pick(items);
          for (let i = 0; i < 40; i++) {
            const lines = frames.at(-1).replace(/\\x1b\\[[0-9;]*[A-Za-z]/g, '').split('\\n');
            assert.ok(lines.length <= rows, lines.length + ' lines in ' + rows + ' rows');
            for (const line of lines) assert.ok(cells(line) <= columns, 'line wraps: ' + line);
            assert.match(lines[0], /^Restore archive/);
            const selected = lines.filter(line => line.startsWith('> '));
            assert.equal(selected.length, 1);
            assert.ok((selected[0] + ' ').includes('tab' + i + ' '), selected[0]);
            const from = lines.indexOf(selected[0]);
            const to = lines.findIndex((line, n) => n >= from && line.endsWith('(id-' + i + ')'));
            assert.ok(to >= from, 'selected id missing');
            const block = lines.slice(from, to + 1).join('').replace(/\\s/g, '');
            // Only a label taller than the whole popup may still be cut.
            if (text.length < 5000 && rows > 9) assert.ok(block.includes(('tab' + i + text).replace(/\\s/g, '')), block);
            for (const line of lines.slice(4, from)) assert.match(line, /^  (\\.\\.\\.|\\[.*\\(id-\\d+\\))$/);
            for (const line of lines.slice(to + 1, -1)) assert.match(line, /^  (\\.\\.\\.|\\[.*\\(id-\\d+\\))$/);
            process.stdin.emit('keypress', undefined, { name: 'down' });
          }
          process.stdin.emit('keypress', 'q', { name: 'q' });
          await pending;
        }
      }
    })().catch(e => { console.error(e); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000, env: { ...process.env, NO_COLOR: '' } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});
