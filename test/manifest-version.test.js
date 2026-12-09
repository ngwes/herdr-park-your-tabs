const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'set-manifest-version.js');

async function manifestWith(text) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'park-manifest-'));
  const file = path.join(dir, 'herdr-plugin.toml');
  await fs.writeFile(file, text, 'utf8');
  return file;
}
function run(version, file) {
  return spawnSync(process.execPath, [script, version, file], { encoding: 'utf8' });
}

test('a release writes its version into the plugin manifest and leaves the rest alone', async () => {
  const file = await manifestWith('id = "x"\nversion = "0.1.0"\n\n[[actions]]\nid = "a"\nversion = "keep"\n');
  const result = run('1.2.3', file);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await fs.readFile(file, 'utf8'), 'id = "x"\nversion = "1.2.3"\n\n[[actions]]\nid = "a"\nversion = "keep"\n');
});

test('the repository manifest has the version the release updates', async () => {
  const text = await fs.readFile(path.join(__dirname, '..', 'herdr-plugin.toml'), 'utf8');
  const pkg = require('../package.json');
  assert.match(text, new RegExp(`^version = "${pkg.version.replace(/\./g, '\\.')}"$`, 'm'));
});

test('a version that is not semver is refused without touching the manifest', async () => {
  const original = 'version = "0.1.0"\n';
  const file = await manifestWith(original);
  const result = run('1.2', file);
  assert.notEqual(result.status, 0);
  assert.equal(await fs.readFile(file, 'utf8'), original);
});

test('a manifest without a top-level version is an error', async () => {
  const file = await manifestWith('id = "x"\n[[actions]]\nversion = "0.1.0"\n');
  const result = run('1.2.3', file);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /version/);
});
