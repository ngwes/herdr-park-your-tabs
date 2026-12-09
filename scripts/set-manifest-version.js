// Called by semantic-release (see .releaserc.json): writes the release's version into herdr-plugin.toml,
// whose top-level `version` is the one Herdr and its marketplace read.
const fs = require('node:fs');
const path = require('node:path');

const [version, file = path.join(__dirname, '..', 'herdr-plugin.toml')] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version ?? '')) {
  console.error(`Not a semver version: ${version}`);
  process.exit(1);
}
const text = fs.readFileSync(file, 'utf8');
const lines = text.split('\n');
// Top-level keys come before the first table header.
const end = lines.findIndex(line => /^\s*\[/.test(line));
const top = end < 0 ? lines.length : end;
const index = lines.slice(0, top).findIndex(line => /^version\s*=/.test(line));
if (index < 0) {
  console.error(`No top-level version in ${file}`);
  process.exit(1);
}
lines[index] = `version = "${version}"`;
fs.writeFileSync(file, lines.join('\n'), 'utf8');
