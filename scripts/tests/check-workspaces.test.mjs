import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { workspaceErrors } from '../check-workspaces.mjs';

const good = { name: '@workers-lab/x-workers', private: true, type: 'module', scripts: { dev: 'wrangler dev' }, dependencies: { '@workers-lab/engine': '*' } };

function errorsFor(pkg, extra) {
  const root = mkdtempSync(join(tmpdir(), 'ws-'));
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  try {
    put('bots/x/workers/package.json', JSON.stringify(pkg));
    if (extra) put(extra, '{}');
    return workspaceErrors(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('the bots in this repository pass', () => {
  assert.deepEqual(workspaceErrors(resolve(import.meta.dirname, '..', '..')), []);
  assert.deepEqual(errorsFor(good), []);
});

test('a bot package cannot pull in other code or run scripts on install', () => {
  for (const change of [
    { dependencies: { 'left-pad': '*' } },
    { dependencies: { '@workers-lab/engine': 'https://example.com/engine.tgz' } },
    { devDependencies: { wrangler: '*' } },
    { bin: { tsc: 'x.js' } },
    { scripts: { postinstall: 'node x.js' } },
    { name: 'wrangler' },
  ]) {
    assert.equal(errorsFor({ ...good, ...change }).length, 1, JSON.stringify(change));
  }
  assert.equal(errorsFor(good, 'bots/x/workers/binding.gyp').length, 1);
});
