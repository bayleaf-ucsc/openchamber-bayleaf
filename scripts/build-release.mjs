// Builds dist/openchamber-bayleaf.zip, the release asset that installs without Git:
// OpenChamber downloads it from
// https://github.com/bayleaf-ucsc/openchamber-bayleaf/releases/latest/download/openchamber-bayleaf.zip
//
// The ZIP holds only what runs, with package.json at its root, and the plugin stamped
// CHANNEL = 'release' so the doctor knows OpenChamber will not offer it updates.
// CI (.github/workflows/check.yml) runs this for each new version on main, checks the
// unpacked ZIP with openchamber-guest-check, and publishes it as release v<version>.
//
// Usage: bun scripts/build-release.mjs   (needs the `zip` program)

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Everything the manifest points at, plus the README for people who unpack it.
export const FILES = [
  'package.json',
  'README.md',
  'plugin/index.js',
  'service/main.js',
  'panel/index.html',
  'panel/main.js',
  'panel/main.ts',
  'assets/bayleaf.png',
];

export const ZIP_NAME = 'openchamber-bayleaf.zip'; // the stable URL depends on this name
export const MAX_ZIP_BYTES = 20 * 1024 * 1024; // OpenChamber 2.8.2 refuses larger downloads

const SOURCE_LINE = "const CHANNEL = 'source';";
const RELEASE_LINE = "const CHANNEL = 'release';";

// The plugin source with its channel set to 'release'. Throws unless the line is there
// exactly once, so a refactor cannot silently ship a release that thinks it is Git.
export const stampRelease = (code) => {
  const parts = code.split(SOURCE_LINE);
  if (parts.length !== 2) throw new Error(`plugin/index.js must contain ${SOURCE_LINE} exactly once`);
  return parts.join(RELEASE_LINE);
};

export function buildRelease(root, outDir = join(root, 'dist')) {
  const stage = join(outDir, 'stage');
  const zip = join(outDir, ZIP_NAME);
  rmSync(outDir, { recursive: true, force: true });
  for (const file of FILES) {
    mkdirSync(dirname(join(stage, file)), { recursive: true });
    cpSync(join(root, file), join(stage, file));
  }
  const plugin = join(stage, 'plugin/index.js');
  writeFileSync(plugin, stampRelease(readFileSync(plugin, 'utf8')));
  // -X drops extra attributes; files are added in sorted order for a stable listing.
  const zipped = spawnSync('zip', ['-X', '-q', zip, ...[...FILES].sort()], { cwd: stage, stdio: 'inherit' });
  if (zipped.status !== 0) throw new Error('zip failed');
  const { size } = statSync(zip);
  if (size > MAX_ZIP_BYTES) throw new Error(`${ZIP_NAME} is ${size} bytes, over OpenChamber's ${MAX_ZIP_BYTES}`);
  rmSync(stage, { recursive: true, force: true });
  return { zip, size };
}

if (import.meta.main) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const { zip, size } = buildRelease(root);
  console.log(`${zip}: version ${version}, ${size} bytes`);
}
