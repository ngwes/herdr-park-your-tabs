const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

async function fixture(fn) {
  const dir = path.join(__dirname, '..', `.store-test-${randomUUID()}`);
  await fs.mkdir(dir);
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
function store(dir, socket = '\\\\.\\pipe\\one', options = {}) {
  return require('../src/store').createStore(dir, socket, options);
}

test('writes, lists, reads and deletes archives', async () => fixture(async dir => {
  const s = store(dir);
  const id = await s.write({ label: 'example' });
  assert.deepEqual(await s.read(id), { label: 'example' });
  assert.ok((await s.mtime(id)) instanceof Date);
  assert.deepEqual(await s.list(), [id]);
  await s.delete(id);
  assert.deepEqual(await s.list(), []);
}));

test('isolates archives by server socket', async () => fixture(async dir => {
  const first = store(dir, 'server-one');
  await first.write({ value: 1 });
  assert.deepEqual(await store(dir, 'server-two').list(), []);
}));

test('never overwrites an archive on an ID collision', async () => fixture(async dir => {
  const id = '11111111-1111-4111-8111-111111111111';
  const s = store(dir, 'same', { idFactory: () => id });
  await s.write({ value: 1 });
  await assert.rejects(s.write({ value: 2 }));
  assert.deepEqual(await s.read(id), { value: 1 });
}));

test('rejects invalid IDs and traversal', async () => fixture(async dir => {
  const s = store(dir);
  await s.initialize();
  await fs.mkdir(path.join(dir, 'other'));
  await fs.writeFile(path.join(dir, 'other', 'record.json'), '{"outside":true}');
  for (const id of ['../other', 'x', 'CON', '11111111-1111-4111-8111-111111111111\\x']) {
    await assert.rejects(s.read(id));
    await assert.rejects(s.delete(id));
  }
}));

test('reports corrupted records instead of discarding them', async () => fixture(async dir => {
  const s = store(dir);
  const id = await s.write({ value: 1 });
  const filename = path.join(s.directory, id, 'record.json');
  await fs.writeFile(filename, '{invalid');
  await assert.rejects(s.read(id));
  assert.equal(await fs.readFile(filename, 'utf8'), '{invalid');
}));

test('ignores incomplete publications', async () => fixture(async dir => {
  const s = store(dir);
  await s.initialize();
  const id = '11111111-1111-4111-8111-111111111111';
  await fs.mkdir(path.join(s.directory, id));
  await fs.writeFile(path.join(s.directory, id, 'pending'), 'partial');
  assert.deepEqual(await s.list(), []);
}));

test('surfaces filesystem failures without deleting existing data', async () => fixture(async dir => {
  const s = store(dir);
  const id = await s.write({ value: 1 });
  const invalidRoot = path.join(dir, 'not-a-directory');
  await fs.writeFile(invalidRoot, 'keep');
  await assert.rejects(store(invalidRoot).write({ value: 2 }));
  assert.deepEqual(await s.read(id), { value: 1 });
}));

test('overwrites an existing archive in place and preserves it on invalid target', async () => fixture(async dir => {
  const s = store(dir);
  const id = await s.write({ value: 1, description: 'first' });
  await s.overwrite(id, { value: 2, description: 'updated' });
  assert.deepEqual(await s.read(id), { value: 2, description: 'updated' });
  assert.deepEqual(await s.list(), [id]);
  await assert.rejects(s.overwrite('11111111-1111-4111-8111-111111111111', { value: 3 }));
  await assert.rejects(s.overwrite('../bad', { value: 3 }));
  assert.deepEqual(await s.read(id), { value: 2, description: 'updated' });
}));
