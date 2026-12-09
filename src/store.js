const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function validateId(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('Invalid archive ID');
}

function createStore(root, socket, { idFactory = randomUUID } = {}) {
  if (!root || !socket) throw new Error('Plugin state directory and server socket are required');
  const directory = path.join(root, createHash('sha256').update(socket).digest('hex'));
  async function initialize() { await fs.mkdir(directory, { recursive: true }); }
  function recordPath(id) {
    validateId(id);
    return path.join(directory, id, 'record.json');
  }
  return {
    directory, initialize,
    async write(record) {
      const id = idFactory();
      validateId(id);
      const final = recordPath(id);
      const folder = path.dirname(final);
      await initialize();
      await fs.mkdir(folder);
      let file;
      try {
        const pending = path.join(folder, 'pending');
        file = await fs.open(pending, 'wx', 0o600);
        await file.writeFile(JSON.stringify(record), 'utf8');
        await file.sync();
        await file.close();
        file = null;
        await fs.rename(pending, final);
        return id;
      } catch (error) {
        if (file) await file.close().catch(() => {});
        await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    },
    async read(id) { return JSON.parse(await fs.readFile(recordPath(id), 'utf8')); },
    async overwrite(id, record) {
      const final = recordPath(id);
      const folder = path.dirname(final);
      if (!(await fs.stat(final)).isFile()) throw new Error('Archive does not exist');
      const pending = path.join(folder, `pending-${randomUUID()}`);
      let file;
      try {
        file = await fs.open(pending, 'wx', 0o600);
        await file.writeFile(JSON.stringify(record), 'utf8');
        await file.sync();
        await file.close();
        file = null;
        await fs.rename(pending, final);
        return id;
      } catch (error) {
        if (file) await file.close().catch(() => {});
        await fs.rm(pending, { force: true }).catch(() => {});
        throw error;
      }
    },
    async mtime(id) { return (await fs.stat(recordPath(id))).mtime; },
    async list() {
      await initialize();
      const entries = await fs.readdir(directory, { withFileTypes: true });
      const found = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !ID.test(entry.name)) continue;
        try {
          if ((await fs.stat(recordPath(entry.name))).isFile()) found.push(entry.name);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return found.sort();
    },
    async delete(id) {
      const final = recordPath(id);
      await fs.unlink(final);
      await fs.rmdir(path.dirname(final));
    }
  };
}
module.exports = { createStore, validateId };
