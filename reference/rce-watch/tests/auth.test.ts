import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/index';
import type { Env } from '../src/types';

function makeEnv(ADMIN_TOKEN?: string): Env {
  return {
    STATE: {} as KVNamespace,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '-100',
    ...(ADMIN_TOKEN !== undefined ? { ADMIN_TOKEN } : {}),
  };
}

test('reference/rce-watch refuses admin routes when ADMIN_TOKEN is unset', async () => {
  for (const [method, path] of [['GET', '/status'], ['POST', '/run'], ['POST', '/test-telegram']] as const) {
    const res = await worker.fetch(new Request(`https://example.com${path}`, { method }), makeEnv(undefined));
    assert.equal(res.status, 401, `${method} ${path} should return 401 when ADMIN_TOKEN is unset`);
  }
});

test('reference/rce-watch refuses webhooks without a matching WEBHOOK_SECRET', async () => {
  const send = (path: string, env: Env, headers: Record<string, string> = {}) =>
    worker.fetch(new Request(`https://example.com${path}`, { method: 'POST', body: '{}', headers }), env);
  for (const path of ['/webhooks/github', '/webhooks/opencve']) {
    assert.equal((await send(path, makeEnv())).status, 401, `${path} must refuse when no secret is set`);
    const withSecret = { ...makeEnv(), WEBHOOK_SECRET: 's3cret' };
    assert.equal((await send(path, withSecret)).status, 401, `${path} must refuse an unsigned request`);
    assert.equal((await send(path, withSecret, { 'x-webhook-secret': 'wrong', 'x-hub-signature-256': 'sha256=00' })).status, 401);
  }
});
