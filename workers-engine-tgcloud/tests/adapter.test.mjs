/**
 * The Workers adapter, end to end: the rce-watch tgcloud project, unchanged, is generated into a Worker by
 * scripts/tgcloud-worker.mjs, bundled with esbuild and the same `sdk` / `sdk/db` aliases Wrangler uses, and
 * driven through fetch, queue and scheduled against a real SQLite database behind the D1 API.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { generate } from '../../scripts/tgcloud-worker.mjs';

const adapter = resolve('workers-engine-tgcloud/workers/src');
const alias = { 'sdk/db': join(adapter, 'db.ts'), sdk: join(adapter, 'sdk.ts') };
const work = mkdtempSync(join(tmpdir(), 'tgc-adapter-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

async function bundle(name, entryFile) {
  const outfile = join(work, `${name}.mjs`);
  await build({ entryPoints: [entryFile], bundle: true, platform: 'node', format: 'esm', outfile, alias, logLevel: 'error' });
  return import(pathToFileURL(outfile).href);
}

/** The D1 API over node:sqlite: prepare/bind/first/all/run/batch. */
function d1() {
  const sql = new DatabaseSync(':memory:');
  const stmt = (query, binds = []) => ({
    bind: (...values) => stmt(query, values),
    first: async () => { const r = sql.prepare(query).get(...binds); return r ? { ...r } : null; },
    all: async () => ({ results: sql.prepare(query).all(...binds).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(sql.prepare(query).run(...binds).changes) } }),
  });
  return {
    sql,
    prepare: (query) => stmt(query),
    batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; },
  };
}

const TOKEN = '123456:TEST-not-a-real-token';
const HOOK = 'hook-secret';

/** A Worker env with fakes, and every Bot API call recorded. */
function harness(extra = {}) {
  const calls = [];
  const queued = [];
  const feeds = {};
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const m = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/.exec(u);
    if (m) {
      calls.push([m[1], JSON.parse(init.body ?? '{}')]);
      return Response.json({ ok: true, result: m[1] === 'sendMessage' ? { message_id: calls.length } : true });
    }
    if (feeds[u]) return Response.json(feeds[u]);
    return new Response('not found', { status: 404 });
  };
  const env = {
    DB: d1(),
    TASKS: { send: async (body, opts) => void queued.push({ body, opts }) },
    TELEGRAM_BOT_TOKEN: TOKEN,
    TELEGRAM_WEBHOOK_SECRET: HOOK,
    ...extra,
  };
  const pending = [];
  const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} };
  return { env, ctx, calls, queued, feeds, settle: () => Promise.all(pending.splice(0)) };
}

const signedInitData = (user, token = TOKEN) => {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'q1', user: JSON.stringify(user) };
  const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  return new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(check).digest('hex') }).toString();
};

const outDir = join(work, 'rce-watch');
const generated = generate({ project: 'bots/rce-watch/tgcloud', out: outDir });
mkdirSync(outDir, { recursive: true });
for (const [f, text] of Object.entries(generated.files)) writeFileSync(join(outDir, f), text);
const { default: worker } = await bundle('rce-worker', join(outDir, 'entry.js'));
const lib = await bundle('lib', (() => {
  const f = join(work, 'lib-entry.ts');
  writeFileSync(f, `export * from ${JSON.stringify(join(adapter, 'sdk.ts'))};\nexport { table, text, integer, real, eq, gt, lt, inArray, and, asc, desc, createTableSql } from ${JSON.stringify(join(adapter, 'db.ts'))};\nexport { SERVERLESS_SHIM } from ${JSON.stringify(join(adapter, 'runtime.ts'))};\n`);
  return f;
})());

const post = (path, body, headers = {}) => new Request(`https://bot.example${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const update = (id, text, from = 42) => ({ update_id: id, message: { message_id: id, date: 0, text, from: { id: from, is_bot: false, first_name: 'A' }, chat: { id: from, type: 'private' } } });

test('generator: lists every handler, endpoint, task and schedule of the project; the project is not touched', () => {
  const entry = generated.files['entry.js'];
  for (const f of ['handlers/message.js', 'handlers/callback_query.js', 'endpoints/latest.js', 'tasks/notify.js', 'tasks/pollKev.js', 'tasks/setup.js']) {
    assert.match(entry, new RegExp(f.replace('/', '\\/')), f);
  }
  assert.match(entry, /"0 \*\/12 \* \* \*":\["pollKev"\]/);
  const cfg = JSON.parse(generated.files['wrangler.jsonc'].replace(/^\/\/.*$/m, ''));
  assert.deepEqual(cfg.triggers.crons, ['0 */12 * * *']);
  assert.equal(cfg.d1_databases[0].database_id, 'REPLACE_WITH_D1_ID');
  assert.match(cfg.alias.sdk, /sdk\.ts$/);
  assert.match(cfg.alias['sdk/db'], /db\.ts$/);
  assert.equal(cfg.assets.run_worker_first, true);
});

test('webhook: closed without the secret, runs handlers/message.js, ignores a repeated update', async () => {
  const noSecret = harness({ TELEGRAM_WEBHOOK_SECRET: undefined });
  assert.equal((await worker.fetch(post('/tg/webhook', update(1, '/start'), { 'x-telegram-bot-api-secret-token': '' }), noSecret.env, noSecret.ctx)).status, 401);
  const h = harness(); // the harness that records Bot API calls is the last one created
  assert.equal((await worker.fetch(post('/tg/webhook', update(1, '/start')), h.env, h.ctx)).status, 401);

  const ok = await worker.fetch(post('/tg/webhook', update(1, '/start'), { 'x-telegram-bot-api-secret-token': HOOK }), h.env, h.ctx);
  assert.deepEqual(await ok.json(), { ok: true });
  await h.settle();
  const sends = h.calls.filter(([m]) => m === 'sendMessage');
  assert.equal(sends.length, 1);
  assert.equal(sends[0][1].chat_id, 42);
  assert.match(sends[0][1].text, /\/cves/);

  const again = await worker.fetch(post('/tg/webhook', update(1, '/start'), { 'x-telegram-bot-api-secret-token': HOOK }), h.env, h.ctx);
  assert.deepEqual(await again.json(), { ok: true, duplicate: true });
});

test('scheduled + queue: the cron runs tasks/pollKev.js, whose tasks.enqueue() reaches tasks/notify.js', async () => {
  const h = harness();
  const KEV = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
  const vuln = (cveID) => ({ cveID, vulnerabilityName: 'Demo Remote Code Execution', dateAdded: '2026-12-01' });
  h.feeds[KEV] = { vulnerabilities: [vuln('CVE-1')] };
  await worker.scheduled({ cron: '0 */12 * * *', scheduledTime: Date.now() }, h.env, h.ctx);
  await h.settle();
  assert.equal(h.env.DB.sql.prepare('SELECT COUNT(*) AS n FROM rce_advisories').get().n, 1, 'schema.js table created and filled');
  assert.equal(h.queued.length, 0, 'the first run only fills the table');

  h.env.DB.sql.prepare('INSERT INTO rce_subscriptions (chat_id, min_cvss, created_at) VALUES (-100, 0, 0)').run();
  h.feeds[KEV].vulnerabilities.push(vuln('CVE-2'));
  await worker.scheduled({ cron: '0 */12 * * *', scheduledTime: Date.now() }, h.env, h.ctx);
  await h.settle();
  assert.deepEqual(h.queued.map((q) => q.body), [{ name: 'notify', input: { ids: ['CVE-2'] } }]);

  let acked = 0;
  await worker.queue({ messages: h.queued.map((q) => ({ body: q.body, ack: () => acked++ })) }, h.env, h.ctx);
  assert.equal(acked, 1);
  const alert = h.calls.find(([m, p]) => m === 'sendMessage' && p.chat_id === -100);
  assert.ok(alert, 'notify sent the alert to the subscribed chat');
  assert.match(alert[1].text, /CVE-2/);
});

test('endpoints: init data is required and checked; ctx.initData.user reaches the endpoint', async () => {
  const h = harness();
  assert.equal((await worker.fetch(post('/tgc/api/latest', {}), h.env, h.ctx)).status, 401);
  const forged = signedInitData({ id: 7, first_name: 'M' }, '999:another-bot');
  assert.equal((await worker.fetch(post('/tgc/api/latest', {}, { authorization: `tma ${forged}` }), h.env, h.ctx)).status, 401);
  const res = await worker.fetch(post('/tgc/api/latest', {}, { authorization: `tma ${signedInitData({ id: 7, first_name: 'M' })}` }), h.env, h.ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, result: { advisories: [] } });
  assert.equal((await worker.fetch(post('/tgc/api/nope', {}), h.env, h.ctx)).status, 404);
});

test('admin: closed without ADMIN_TOKEN; with it, /admin/setup sets the webhook and runs tasks/setup.js', async () => {
  const closed = harness({ PUBLIC_URL: 'https://bot.example' });
  assert.equal((await worker.fetch(post('/admin/setup', {}), closed.env, closed.ctx)).status, 404);

  const h = harness({ ADMIN_TOKEN: 'admin-secret', PUBLIC_URL: 'https://bot.example' });
  assert.equal((await worker.fetch(post('/admin/setup', {}, { authorization: 'Bearer wrong' }), h.env, h.ctx)).status, 401);
  const res = await worker.fetch(post('/admin/setup', { adminIds: [42] }, { authorization: 'Bearer admin-secret' }), h.env, h.ctx);
  assert.equal(res.status, 200);
  const hook = h.calls.find(([m]) => m === 'setWebhook')[1];
  assert.equal(hook.url, 'https://bot.example/tg/webhook');
  assert.equal(hook.secret_token, HOOK);
  assert.deepEqual(hook.allowed_updates.sort(), ['callback_query', 'message']);
  assert.ok(h.calls.some(([m]) => m === 'setMyCommands'));
  assert.equal(h.env.DB.sql.prepare("SELECT value FROM tgc_kv WHERE key = 'admin:ids'").get().value, '[42]');
});

test('sdk/db: tables from table(), column names mapped, upsert, filters, order, limit, count, update, delete', async () => {
  const DB = d1();
  lib.bindEnv({ DB, TASKS: { send: async () => {} }, TELEGRAM_BOT_TOKEN: TOKEN });
  const items = lib.table('t_items', { id: lib.text('id').primaryKey(), ownerId: lib.integer('owner_id').notNull(), score: lib.real('score') });
  DB.sql.exec(lib.createTableSql(items));
  await lib.db.insert(items).values([{ id: 'a', ownerId: 1, score: 2.5 }, { id: 'b', ownerId: 2, score: 1 }, { id: 'c', ownerId: 1 }]).run();
  await lib.db.insert(items).values({ id: 'a', ownerId: 1 }).onConflictDoUpdate({ target: items.id, set: { score: 9 } }).run();

  assert.deepEqual(await lib.db.select().from(items).where(lib.eq(items.id, 'a')).get(), { id: 'a', ownerId: 1, score: 9 });
  assert.deepEqual((await lib.db.select().from(items).where(lib.eq(items.ownerId, 1)).orderBy(lib.desc(items.id)).all()).map((r) => r.id), ['c', 'a']);
  assert.deepEqual((await lib.db.select().from(items).where(lib.inArray(items.id, ['b', 'c'])).orderBy(lib.asc(items.id)).limit(1).all()).map((r) => r.id), ['b']);
  assert.deepEqual(await lib.db.select().from(items).where(lib.inArray(items.id, [])).all(), []);
  assert.equal(await lib.db.$count(items, lib.gt(items.score, 1.5)), 1);
  assert.equal((await lib.db.update(items).set({ score: 0 }).where(lib.lt(items.ownerId, 2)).run()).changes, 2);
  await lib.db.delete(items).where(lib.and(lib.eq(items.ownerId, 1), lib.eq(items.id, 'c'))).run();
  assert.equal(await lib.db.$count(items), 2);
  await assert.rejects(lib.db.insert(items).values({ id: 'x', ownerId: 1, nope: 1 }).run(), /no column "nope"/);
  // a value is always a bound parameter, never SQL
  await lib.db.insert(items).values({ id: "x'); DROP TABLE t_items; --", ownerId: 3 }).run();
  assert.equal(await lib.db.$count(items), 3);
});

test('sdk kv and cache: kept values, ttl expiry, atomic incr that restarts after expiry', async () => {
  const DB = d1();
  lib.bindEnv({ DB, TASKS: { send: async () => {} }, TELEGRAM_BOT_TOKEN: TOKEN });
  for (const sql of lib.ADAPTER_TABLES) DB.sql.exec(sql);
  const realNow = Date.now;
  let t = 1_800_000_000_000;
  Date.now = () => t;
  try {
    assert.equal(await lib.kv.get('k'), null);
    await lib.kv.set('k', { a: [1, 2] });
    assert.deepEqual(await lib.kv.get('k'), { a: [1, 2] });
    assert.equal(await lib.kv.add('k', 1), false);
    assert.equal(await lib.kv.delete('k'), true);

    assert.equal(await lib.cache.incr('rl', 1, { ttl: 60 }), 1);
    assert.equal(await lib.cache.incr('rl', 1, { ttl: 60 }), 2);
    t += 30_000;
    assert.equal(await lib.cache.incr('rl', 1, { ttl: 60 }), 3, 'a live counter keeps its first expiry');
    t += 31_000;
    assert.equal(await lib.cache.incr('rl', 1, { ttl: 60 }), 1, 'an expired counter starts over');
    await lib.cache.set('s', 'v', { ttl: 10 });
    assert.equal(await lib.cache.get('s'), 'v');
    t += 11_000;
    assert.equal(await lib.cache.get('s'), null);
    assert.equal(await lib.cache.add('s', 'w'), true, 'an expired value can be added again');
  } finally {
    Date.now = realNow;
  }
});

test('Mini App shim: Telegram.WebApp.Serverless.call posts to /tgc/api/<name> with the init data', async () => {
  const seen = [];
  const window = { Telegram: { WebApp: { initData: 'auth_date=1&hash=x' } } };
  const fakeFetch = async (url, init) => {
    seen.push([url, init]);
    return { ok: true, json: async () => ({ ok: true, result: { n: 1 } }) };
  };
  new Function('window', 'fetch', lib.SERVERLESS_SHIM)(window, fakeFetch);
  const data = await new Promise((done, fail) => window.Telegram.WebApp.Serverless.call('posture', { a: 1 }, (err, d) => (err ? fail(err) : done(d))));
  assert.deepEqual(data, { n: 1 });
  assert.equal(seen[0][0], '/tgc/api/posture');
  assert.equal(seen[0][1].headers.authorization, 'tma auth_date=1&hash=x');
  assert.equal(seen[0][1].body, '{"a":1}');
});
