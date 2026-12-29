// After `changeset version`: drops the parts of a peer range on one of our own
// packages that its new version no longer satisfies. A new major needs both the
// old and the new range while the workspace still has the old version, but a
// published package must not accept the old one.
import fs from 'node:fs';
import semver from 'semver';

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, json) =>
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);

const folders = fs
  .readdirSync('packages')
  .map((name) => `packages/${name}`)
  .filter((folder) => fs.existsSync(`${folder}/package.json`));
const versions = Object.fromEntries(
  folders.map((folder) => {
    const { name, version } = read(`${folder}/package.json`);
    return [name, version];
  }),
);
const lock = read('package-lock.json');

for (const folder of folders) {
  const pkg = read(`${folder}/package.json`);
  let changed = false;
  for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
    if (!versions[name] || !range.includes('||')) continue;
    const kept = range
      .split('||')
      .map((part) => part.trim())
      .filter((part) => semver.satisfies(versions[name], part))
      .join(' || ');
    if (!kept)
      throw new Error(
        `${pkg.name}: ${name} ${versions[name]} is outside its peer range ${range}`,
      );
    if (kept === range) continue;
    console.log(`${pkg.name}: peer ${name} ${range} -> ${kept}`);
    pkg.peerDependencies[name] = kept;
    const locked = lock.packages[folder]?.peerDependencies;
    if (locked?.[name]) locked[name] = kept;
    changed = true;
  }
  if (changed) {
    write(`${folder}/package.json`, pkg);
    write('package-lock.json', lock);
  }
}
