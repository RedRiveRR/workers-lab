import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scan-secrets.mjs');
// not a real token: the scanner only checks the shape
const FAKE = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';

function scan(text) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-'));
  const file = join(dir, 'sample.txt');
  try {
    writeFileSync(file, text);
    const r = spawnSync(process.execPath, [script, '--files', file], { encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('scan-secrets: a Cloudflare API token is found under either variable name, with = or :', () => {
  for (const line of [
    `CF_API_TOKEN=${FAKE}`,
    `CLOUDFLARE_API_TOKEN=${FAKE}`,
    `export CLOUDFLARE_API_TOKEN="${FAKE}"`,
    `"CLOUDFLARE_API_TOKEN": "${FAKE}"`,
    `CF_API_TOKEN: ${FAKE}`,
  ]) {
    const r = scan(`${line}\n`);
    assert.equal(r.status, 1, line);
    assert.match(r.out, /cloudflare-api-token-assignment/, line);
  }
});

test('scan-secrets: placeholders and names without a value are not findings', () => {
  for (const line of [
    'CF_API_TOKEN=REPLACE_WITH_READ_ONLY_TOKEN',
    'CLOUDFLARE_API_TOKEN=REPLACE_WITH_CLOUDFLARE_API_TOKEN_FOR_DEPLOYS',
    '"CF_API_TOKEN": "YOUR_CLOUDFLARE_API_TOKEN_WITH_READ_SCOPE"',
    'CLOUDFLARE_API_TOKEN=',
    'npx wrangler secret put CF_API_TOKEN',
    'Set a CLOUDFLARE_API_TOKEN in the environment.',
  ]) {
    assert.equal(scan(`${line}\n`).status, 0, line);
  }
});
