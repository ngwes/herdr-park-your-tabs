const net = require('node:net');
const { randomUUID } = require('node:crypto');

function createApi(socketPath, { timeout = 10000, maxBytes = 1024 * 1024 } = {}) {
  if (typeof socketPath !== 'string' || !socketPath) throw new Error('Missing HERDR_SOCKET_PATH');
  return {
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = randomUUID();
        let written = false;
        let settled = false;
        let bytes = 0;
        const chunks = [];
        const socket = net.createConnection(`\\\\.\\pipe\\${socketPath}`);
        const timer = setTimeout(() => fail('Herdr request timed out'), timeout);
        function finish(error, result) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          if (error) reject(error); else resolve(result);
        }
        function fail(message, code) {
          const error = new Error(message);
          error.code = code;
          error.ambiguous = written;
          finish(error);
        }
        socket.on('connect', () => {
          written = true;
          socket.write(JSON.stringify({ id, method, params }) + '\n');
        });
        socket.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxBytes) return fail('Herdr response exceeds size limit');
          chunks.push(chunk);
          const buffer = Buffer.concat(chunks);
          const end = buffer.indexOf(10);
          if (end < 0) return;
          let response;
          try { response = JSON.parse(buffer.subarray(0, end).toString('utf8')); }
          catch { return fail('Invalid Herdr response JSON'); }
          if (!response || typeof response !== 'object' || Array.isArray(response) || response.id !== id ||
              (Object.hasOwn(response, 'result') === Object.hasOwn(response, 'error'))) {
            return fail('Invalid Herdr response envelope');
          }
          if (Object.hasOwn(response, 'error')) {
            if (!response.error || typeof response.error.code !== 'string' ||
                typeof response.error.message !== 'string') return fail('Invalid Herdr error');
            const error = new Error(response.error.message);
            error.code = response.error.code;
            error.ambiguous = false;
            return finish(error);
          }
          if (!response.result || typeof response.result !== 'object' || Array.isArray(response.result) ||
              typeof response.result.type !== 'string') return fail('Invalid Herdr result');
          finish(null, response.result);
        });
        socket.on('end', () => fail('Herdr closed the connection without a complete response'));
        socket.on('error', error => fail(error.message, error.code));
        socket.on('close', () => { if (!settled) fail('Herdr connection closed'); });
      });
    }
  };
}

module.exports = { createApi };
