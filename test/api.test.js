const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const crypto = require('node:crypto');

async function withServer(handler, run) {
  const logical = `herdr-park-test-${crypto.randomUUID()}`;
  const pipe = `\\\\.\\pipe\\${logical}`;
  const server = net.createServer(handler);
  await new Promise((resolve, reject) => server.listen(pipe, resolve).once('error', reject));
  try { await run(logical); } finally { await new Promise(resolve => server.close(resolve)); }
}

function request(socket, fn) {
  let data = '';
  socket.on('data', chunk => {
    data += chunk;
    if (data.includes('\n')) fn(JSON.parse(data.split('\n')[0]));
  });
}

function client(pipe, timeout = 100) {
  return require('../src/api').createApi(pipe, { timeout });
}

test('receives a response split across chunks and verifies request ID', async () => {
  await withServer(socket => request(socket, req => {
    assert.equal(req.method, 'ping');
    assert.deepEqual(req.params, {});
    const text = JSON.stringify({ id: req.id, result: { type: 'ok' } }) + '\n';
    socket.write(text.slice(0, 7));
    setTimeout(() => socket.end(text.slice(7)), 5);
  }), async pipe => assert.deepEqual(await client(pipe).call('ping', {}), { type: 'ok' }));
});

test('maps Herdr Windows socket paths to the interprocess named-pipe namespace', async () => {
  const logical = `C:\\herdr-test-${crypto.randomUUID()}\\herdr.sock`;
  const pipe = `\\\\.\\pipe\\${logical}`;
  const server = net.createServer(socket => request(socket, req =>
    socket.end(JSON.stringify({ id: req.id, result: { type: 'ok' } }) + '\n')));
  await new Promise((resolve, reject) => server.listen(pipe, resolve).once('error', reject));
  try { assert.deepEqual(await client(logical).call('ping', {}), { type: 'ok' }); }
  finally { await new Promise(resolve => server.close(resolve)); }
});

test('rejects a server error with its code', async () => {
  await withServer(socket => request(socket, req => socket.end(JSON.stringify({
    id: req.id, error: { code: 'invalid_params', message: 'bad request' }
  }) + '\n')), async pipe => {
    await assert.rejects(client(pipe).call('ping', {}), e => e.code === 'invalid_params');
  });
});

test('rejects malformed JSON after a request as ambiguous', async () => {
  await withServer(socket => request(socket, () => socket.end('{bad\n')), async pipe => {
    await assert.rejects(client(pipe).call('tab.close', {}), e => e.ambiguous === true);
  });
});

test('rejects EOF without a response as ambiguous', async () => {
  await withServer(socket => request(socket, () => socket.end()), async pipe => {
    await assert.rejects(client(pipe).call('tab.close', {}), e => e.ambiguous === true);
  });
});

test('rejects a response with a mismatched ID', async () => {
  await withServer(socket => request(socket, () => socket.end('{"id":"other","result":{"type":"ok"}}\n')), async pipe => {
    await assert.rejects(client(pipe).call('ping', {}), e => e.ambiguous === true);
  });
});

test('times out a written request as ambiguous', async () => {
  await withServer(socket => request(socket, () => {}), async pipe => {
    await assert.rejects(client(pipe, 40).call('tab.close', {}), e => e.ambiguous === true);
  });
});

test('reports connection failure before write as non-ambiguous', async () => {
  const pipe = `\\\\.\\pipe\\herdr-park-missing-${crypto.randomUUID()}`;
  await assert.rejects(client(pipe).call('tab.close', {}), e => e.ambiguous === false);
});

test('rejects invalid envelopes and oversized responses', async () => {
  for (const body of [req => ({ id: req.id }), req => ({ id: req.id, result: { type: 'ok', text: 'a'.repeat(1_100_000) } })]) {
    await withServer(socket => request(socket, req => socket.end(JSON.stringify(body(req)) + '\n')), async pipe => {
      await assert.rejects(client(pipe).call('ping', {}), e => e.ambiguous === true);
    });
  }
});
