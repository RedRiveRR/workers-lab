#!/usr/bin/env node
/**
 * Unit test runner across all workspaces.
 * Bundles `*.test.ts` with esbuild's JS API into `$TMPDIR/workers-lab-tests`
 * (or `.wrangler/tests` when `TMPDIR` is unset), and runs all `*.test.{ts,mjs}` via `node --test`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outBase = process.env.TMPDIR
  ? resolve(process.env.TMPDIR, 'workers-lab-tests') // absolute: esbuild and node --test run from different directories
  : join(root, '.wrangler', 'tests');

function findTestDirs() {
  const dirs = [];
  const candidates = [
    join(root, 'scripts'),
    join(root, 'workers-engine'),
    join(root, 'workers-engine-tgcloud'),
    join(root, 'lab', 'hub', 'workers'),
    join(root, 'lab', 'hub', 'tgcloud'),
  ];
  for (const parent of ['reference', 'bots']) {
    const p = join(root, parent);
    if (!existsSync(p)) continue;
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (parent === 'bots') {
        candidates.push(join(p, entry.name, 'workers'), join(p, entry.name, 'tgcloud'));
      } else {
        candidates.push(join(p, entry.name));
      }
    }
  }
  for (const ws of candidates) {
    const t = join(ws, 'tests');
    if (existsSync(t)) dirs.push(t);
  }
  return dirs;
}

const tsFiles = [];
const mjsFiles = [];
for (const dir of findTestDirs()) {
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.test.ts')) tsFiles.push(join(dir, name));
    else if (name.endsWith('.test.mjs')) mjsFiles.push(join(dir, name));
  }
}

if (tsFiles.length === 0 && mjsFiles.length === 0) {
  console.log('No test files found.');
  process.exit(0);
}

rmSync(outBase, { recursive: true, force: true });
mkdirSync(outBase, { recursive: true });

// esbuild's JS API, not node_modules/.bin/esbuild: on Windows that shim is a shell script, spawnSync cannot
// start it (ENOENT), and the run used to end with exit code 1 and no message.
const { build } = await import('esbuild');

const built = [];
for (const file of tsFiles) {
  const rel = relative(root, file).replace(/\.ts$/, '.mjs');
  const outfile = join(outBase, rel);
  mkdirSync(dirname(outfile), { recursive: true });
  try {
    await build({ entryPoints: [file], bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'warning' });
  } catch {
    // esbuild has already printed the errors
    console.error(`test: could not bundle ${relative(root, file)}`);
    process.exit(1);
  }
  built.push(outfile);
}

const result = spawnSync(process.execPath, ['--test', ...built, ...mjsFiles], { cwd: root, stdio: 'inherit' });
if (result.error) console.error(`test: could not start node --test: ${result.error.message}`);
process.exit(result.status ?? 1);
