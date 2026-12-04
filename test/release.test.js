// Offline tests for scripts/build-release.mjs: the ZIP OpenChamber installs without Git.
// Needs the `zip` and `unzip` programs. Run with `bun test`.

import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILES, MAX_ZIP_BYTES, ZIP_NAME, buildRelease, stampRelease } from '../scripts/build-release.mjs';

const root = join(import.meta.dir, '..');
const read = (file) => readFileSync(join(root, file), 'utf8');

test('stampRelease flips the channel once, and refuses a plugin without the line', () => {
  const stamped = stampRelease(read('plugin/index.js'));
  expect(stamped).toContain("const CHANNEL = 'release';");
  expect(stamped).not.toContain("const CHANNEL = 'source';");
  expect(() => stampRelease('const VERSION = 1;')).toThrow();
  expect(() => stampRelease("const CHANNEL = 'source';\nconst CHANNEL = 'source';")).toThrow();
});

test('the release ZIP holds every file the manifest points at, package.json at its root', () => {
  const manifest = JSON.parse(read('package.json')).openchamber.contributes;
  const pointed = [
    `${manifest.opencodePlugin}/index.js`,
    manifest.service.entry,
    manifest.panel.entry,
    ...Object.values(manifest.providerLogos),
  ];
  for (const file of pointed) expect(FILES).toContain(file);
  // The panel page loads its bundled script.
  expect(read('panel/index.html')).toContain('main.js');

  const out = mkdtempSync(join(tmpdir(), 'bayleaf-release-'));
  try {
    const { zip, size } = buildRelease(root, out);
    expect(zip.endsWith(ZIP_NAME)).toBe(true);
    expect(size).toBeLessThan(MAX_ZIP_BYTES);
    const listing = spawnSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).stdout.trim().split('\n');
    expect(listing.sort()).toEqual([...FILES].sort());
    const plugin = spawnSync('unzip', ['-p', zip, 'plugin/index.js'], { encoding: 'utf8' }).stdout;
    expect(plugin).toContain("const CHANNEL = 'release';");
    const pkg = JSON.parse(spawnSync('unzip', ['-p', zip, 'package.json'], { encoding: 'utf8' }).stdout);
    expect(pkg.version).toBe(JSON.parse(read('package.json')).version);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
