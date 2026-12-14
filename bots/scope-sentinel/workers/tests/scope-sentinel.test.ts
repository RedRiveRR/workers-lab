import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  basics, createBot, handleCallbackQuery, handleMessage, useBot, type Env, type TaskContext,
} from '@workers-lab/engine';
import { fakeCallback, fakeCore, fakeMessage } from '../../../../workers-engine/tests/fixtures/telegram';
import scopeSentinel, { ctSweep, ingest, oobHit, parseFindingArgs } from '../module';
import { ctRoots, isInScope, parseScopeEntry, registrableDomain, type ScopeEntry } from '../scope';
import { MAX_CT_BYTES, parseCtNames, readCapped } from '../ct';
import { sign, verifySignature } from '../ingest';
import { sqliteD1 } from './sqlite-d1';

const ADMIN = 42; // fakeUser's id
const SECRET = 'test-ingest-secret-not-real';

// ── Pure scope logic ─────────────────────────────────────────────────────────────────────────────────────────

test('scope: an empty scope matches nothing (fail closed)', () => {
  assert.equal(isInScope('example.com', []), false);
  assert.equal(isInScope('203.0.113.5', []), false);
});

test('scope: exact, wildcard and CIDR entries match only what they say', () => {
  const scope: ScopeEntry[] = ['www.example.com', '*.api.example.com', '203.0.113.0/24'].map(parseScopeEntry);
  assert.equal(isInScope('www.example.com', scope), true);
  assert.equal(isInScope('https://www.example.com/login?x=1', scope), true);
  assert.equal(isInScope('v2.api.example.com', scope), true);
  assert.equal(isInScope('api.example.com', scope), false, 'a wildcard does not cover its apex');
  assert.equal(isInScope('dev.example.com', scope), false);
  assert.equal(isInScope('www.example.com.evil.net', scope), false);
  assert.equal(isInScope('203.0.113.77', scope), true);
  assert.equal(isInScope('203.0.114.1', scope), false);
  assert.equal(isInScope('not a host', scope), false);
});

test('scope: malformed and over-broad entries are refused', () => {
  assert.throws(() => parseScopeEntry('0.0.0.0/0'), /too broad/);
  assert.throws(() => parseScopeEntry('10.0.0.0/7'), /too broad/);
  assert.throws(() => parseScopeEntry('exa mple.com'), /Invalid/);
  assert.throws(() => parseScopeEntry('-bad.example.com'), /Invalid/);
  assert.throws(() => parseScopeEntry('localhost'), /Invalid/);
  assert.deepEqual(parseScopeEntry('WWW.Example.COM.'), { kind: 'domain', value: 'www.example.com' });
  assert.deepEqual(parseScopeEntry('192.168.56.10'), { kind: 'cidr', value: '192.168.56.10/32' });
});

test('scope: CT roots are the registrable domains, de-duplicated', () => {
  assert.equal(registrableDomain('a.b.example.com.tr'), 'example.com.tr');
  const scope = ['www.example.com', '*.api.example.com', 'shop.example.com.tr', '198.51.100.0/24'].map(parseScopeEntry);
  assert.deepEqual(ctRoots(scope), ['example.com', 'example.com.tr']);
});

test('ct: only names under the root survive, wildcards are stripped, junk is ignored', () => {
  const data = [
    { name_value: 'www.example.com\n*.dev.example.com' },
    { name_value: 'evil.net' },
    { name_value: 42 },
    { name_value: 'example.com\nnot a name' },
  ];
  assert.deepEqual(parseCtNames(data, 'example.com'), ['dev.example.com', 'example.com', 'www.example.com']);
  assert.deepEqual(parseCtNames({ not: 'an array' }, 'example.com'), []);
});

test('findings: arguments are parsed strictly', () => {
  assert.deepEqual(parseFindingArgs('3 high app.example.com | Stored XSS in profile'), {
    id: 3, severity: 'high', target: 'app.example.com', title: 'Stored XSS in profile',
  });
  assert.throws(() => parseFindingArgs('3 urgent app.example.com | x'), /Severity/);
  assert.throws(() => parseFindingArgs('3 high app.example.com'), /Usage/);
});

// ── Ingest signature ─────────────────────────────────────────────────────────────────────────────────────────

test('ingest: signature must be present, fresh and valid; no secret means closed', async () => {
  const body = '{"a":1}';
  const now = 1_800_000_000;
  const sig = await sign(SECRET, String(now), body);
  await verifySignature(SECRET, String(now), sig, body, now);
  await assert.rejects(verifySignature(undefined, String(now), sig, body, now), (e: { status?: number }) => e.status === 503);
  await assert.rejects(verifySignature(SECRET, null, sig, body, now), (e: { status?: number }) => e.status === 401);
  await assert.rejects(verifySignature(SECRET, String(now - 3600), sig, body, now), /Stale/);
  await assert.rejects(verifySignature(SECRET, String(now), sig, '{"a":2}', now), /Bad signature/);
});

// ── The bot, end to end over a real SQLite D1 ────────────────────────────────────────────────────────────────

function harness(envOverrides: Partial<Env> = {}) {
  const bot = createBot([basics, scopeSentinel]);
  useBot(bot);
  const { core, api } = fakeCore();
  const { db, rows } = sqliteD1();
  const queued: { name: string; input: unknown }[] = [];
  const env = {
    ...core.env,
    DB: db,
    ADMIN_CHAT_IDS: String(ADMIN),
    PUBLIC_URL: 'https://scope-sentinel.example.workers.dev',
    TASKS: { send: async (b: { name: string; input: unknown }) => void queued.push(b) },
    INGEST_SECRET: SECRET,
    ...envOverrides,
  } as unknown as Env;
  const botCore = { ...core, bot, env, enqueue: async (name: string, input: unknown) => void queued.push({ name, input }) };
  const say = (text: string) => handleMessage(bot.registry, fakeMessage(text), botCore);
  const replies = () => api.sent().map((p) => String(p.text));
  const last = () => replies().at(-1) ?? '';
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return { bot, botCore, env, db, rows, api, queued, say, replies, last, ctx };
}

test('bot: non-admins cannot open engagements or read anything', async () => {
  const h = harness({ ADMIN_CHAT_IDS: '' });
  await h.say('/engage Acme');
  await h.say('/engagements');
  assert.match(h.replies()[0] ?? '', /admin/i);
  assert.equal(h.rows('SELECT * FROM ss_engagements').length, 0);
});

test('bot: empty scope refuses every target action, then the gate decides', async () => {
  const h = harness();
  await h.say('/engage Acme web app');
  assert.match(h.last(), /#1/);

  await h.say('/check 1 app.example.com');
  assert.match(h.last(), /NOT in the scope/);
  await h.say('/oob 1 blind-ssrf');
  assert.match(h.last(), /EMPTY/);
  assert.equal(h.rows('SELECT * FROM ss_tokens').length, 0);

  await h.say('/scope_add 1 www.example.com *.api.example.com');
  await h.say('/check 1 www.example.com');
  assert.match(h.last(), /is in the scope/);
  await h.say('/check 1 dev.example.com');
  assert.match(h.last(), /NOT in the scope/);

  await h.say('/scope_add 1 www.example.com 0.0.0.0/0');
  assert.match(h.last(), /too broad/);
  assert.equal(h.rows('SELECT * FROM ss_scope').length, 2, 'one bad entry refuses the whole command');

  const outcomes = h.rows<{ action: string; outcome: string }>("SELECT action, outcome FROM ss_audit WHERE action = 'check'");
  assert.deepEqual(outcomes.map((o) => o.outcome), ['rejected:out-of-scope', 'ok', 'rejected:out-of-scope']);
});

test('bot: findings on out-of-scope targets are refused and audited', async () => {
  const h = harness();
  await h.say('/engage Acme');
  await h.say('/scope_add 1 www.example.com');
  await h.say('/finding 1 high evil.example.net | SQLi');
  assert.match(h.last(), /NOT in the scope/);
  await h.say('/finding 1 high www.example.com | Reflected XSS in search');
  assert.match(h.last(), /Finding #1/);
  assert.deepEqual(h.rows('SELECT target, severity FROM ss_findings'), [{ target: 'www.example.com', severity: 'high' }]);
  assert.equal(h.rows("SELECT * FROM ss_audit WHERE action = 'finding' AND outcome = 'rejected:out-of-scope'").length, 1);
});

test('bot: closed engagements refuse new work', async () => {
  const h = harness();
  await h.say('/engage Acme');
  await h.say('/scope_add 1 www.example.com');
  await h.say('/close 1');
  await h.say('/scope_add 1 api.example.com');
  assert.match(h.last(), /closed/);
});

// ── OOB callbacks ────────────────────────────────────────────────────────────────────────────────────────────

async function withToken(h: ReturnType<typeof harness>): Promise<string> {
  await h.say('/engage Acme');
  await h.say('/scope_add 1 www.example.com');
  await h.say('/oob 1 blind-ssrf');
  const token = h.rows<{ token: string }>('SELECT token FROM ss_tokens')[0]!.token;
  assert.match(h.last(), new RegExp(`/m/scope-sentinel/o/${token}`));
  return token;
}

const hit = (h: ReturnType<typeof harness>, token: string, query = '') =>
  oobHit(new Request(`https://w.example/m/scope-sentinel/o/${token}${query}`, { headers: { 'cf-connecting-ip': '198.51.100.9' } }), h.env, h.ctx, { token });

test('oob: unknown or malformed tokens get the same 404 and record nothing', async () => {
  const h = harness();
  await withToken(h);
  assert.equal((await hit(h, 'nope')).status, 404);
  assert.equal((await hit(h, '0'.repeat(32))).status, 404);
  assert.equal(h.rows('SELECT * FROM ss_hits').length, 0);
});

test('oob: a hit is minimized, scope-checked by its planted host, and alerted', async () => {
  const h = harness();
  const token = await withToken(h);
  assert.equal((await hit(h, token, '?from=www.example.com')).status, 204);
  assert.equal((await hit(h, token, '?from=evil.example.net')).status, 204);
  const stored = h.rows<{ planted_at: string; in_scope: number; src_hash: string }>('SELECT planted_at, in_scope, src_hash FROM ss_hits ORDER BY id');
  assert.deepEqual(stored.map((s) => [s.planted_at, s.in_scope]), [['www.example.com', 1], ['evil.example.net', 0]]);
  assert.ok(stored.every((s) => /^[0-9a-f]{16}$/.test(s.src_hash) && !s.src_hash.includes('198')), 'IP is stored only as a hash');
  const alerts = h.queued.filter((q) => q.name === 'alert').map((q) => String((q.input as { text: string }).text));
  assert.equal(alerts.length, 2);
  assert.match(alerts[1]!, /NOT in scope/);
});

test('oob: once the scope is emptied the canary stops recording (fail closed)', async () => {
  const h = harness();
  const token = await withToken(h);
  await h.say('/scope_rm 1 www.example.com');
  assert.equal((await hit(h, token, '?from=www.example.com')).status, 404);
  assert.equal(h.rows('SELECT * FROM ss_hits').length, 0);
});

// ── os-lab VM ingest ─────────────────────────────────────────────────────────────────────────────────────────

async function signedIngest(h: ReturnType<typeof harness>, payload: object, secret = SECRET) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const req = new Request('https://w.example/m/scope-sentinel/ingest', {
    method: 'POST',
    body,
    headers: { 'x-ss-timestamp': ts, 'x-ss-signature': await sign(secret, ts, body) },
  });
  return ingest(req, h.env, h.ctx);
}

test('ingest: unsigned, wrongly signed and unconfigured requests are refused', async () => {
  const h = harness();
  await h.say('/engage Acme');
  const unsigned = await ingest(new Request('https://w.example/m/scope-sentinel/ingest', { method: 'POST', body: '{}' }), h.env, h.ctx);
  assert.equal(unsigned.status, 401);
  assert.equal((await signedIngest(h, { engagement: 1 }, 'another-secret')).status, 401);
  const closed = harness({ INGEST_SECRET: '' } as Partial<Env>);
  assert.equal((await signedIngest(closed, { engagement: 1 })).status, 503);
});

test('ingest: an out-of-scope target is refused and audited; an in-scope finding is stored', async () => {
  const h = harness();
  await h.say('/engage Lab');
  await h.say('/scope_add 1 192.168.56.0/24');
  const out = await signedIngest(h, { engagement: 1, vm: 'kali-01', event: 'finding', target: '8.8.8.8', summary: 'open port', severity: 'low' });
  assert.equal(out.status, 403);
  const ok = await signedIngest(h, { engagement: 1, vm: 'kali-01', event: 'finding', target: '192.168.56.10', summary: 'Outdated OpenSSH', severity: 'medium' });
  assert.equal(ok.status, 202);
  assert.deepEqual(h.rows('SELECT target, severity, source FROM ss_findings'), [{ target: '192.168.56.10', severity: 'medium', source: 'vm:kali-01' }]);
  const audits = h.rows<{ outcome: string }>("SELECT outcome FROM ss_audit WHERE actor = 'vm:kali-01' ORDER BY id");
  assert.deepEqual(audits.map((a) => a.outcome), ['rejected:out-of-scope', 'ok']);
});

// ── Scope drift ──────────────────────────────────────────────────────────────────────────────────────────────

const ctFetch = (names: string[]) => (async () =>
  new Response(JSON.stringify(names.map((n) => ({ name_value: n }))), { status: 200 })) as unknown as typeof fetch;

test('drift: the first sweep is a silent baseline, later new names alert, in-scope names never drift', async () => {
  const h = harness();
  await h.say('/engage Acme');
  await h.say('/scope_add 1 www.example.com');
  const c = { ...h.botCore, task: { name: 'ctSweep', enqueuedAt: 0, attempts: 1 } } as unknown as TaskContext;

  await ctSweep({ engagementId: 1, root: 'example.com' }, c, ctFetch(['www.example.com', 'mail.example.com']));
  assert.deepEqual(h.rows('SELECT name, state FROM ss_drift'), [{ name: 'mail.example.com', state: 'known' }]);
  assert.equal(h.queued.filter((q) => q.name === 'alert').length, 0);

  await ctSweep({ engagementId: 1, root: 'example.com' }, c, ctFetch(['www.example.com', 'mail.example.com', 'staging.example.com']));
  assert.deepEqual(h.rows("SELECT name FROM ss_drift WHERE state = 'new'"), [{ name: 'staging.example.com' }]);
  const alert = h.queued.find((q) => q.name === 'alert');
  assert.match(String((alert?.input as { text: string }).text), /staging\.example\.com/);

  // the admin adds it to scope from the button: from then on it is authorized
  const driftId = h.rows<{ id: number }>("SELECT id FROM ss_drift WHERE state = 'new'")[0]!.id;
  await handleCallbackQuery(h.bot.registry, fakeCallback(`ssd:s:${driftId}`), h.botCore);
  await h.say('/check 1 staging.example.com');
  assert.match(h.last(), /is in the scope/);
});

test('drift: no scope, no sweep', async () => {
  const h = harness();
  await h.say('/engage Acme');
  let called = false;
  const c = { ...h.botCore } as unknown as TaskContext;
  await ctSweep({ engagementId: 1, root: 'example.com' }, c, (async () => { called = true; return new Response('[]'); }) as unknown as typeof fetch);
  assert.equal(called, false);
});

// ── Privacy ──────────────────────────────────────────────────────────────────────────────────────────────────

test('forget: deletes every engagement the user opened and everything under it', async () => {
  const h = harness();
  const token = await withToken(h);
  await hit(h, token, '?from=www.example.com');
  await h.say('/finding 1 low www.example.com | Banner disclosure');
  await scopeSentinel.forget!(h.db, ADMIN);
  for (const t of ['ss_engagements', 'ss_scope', 'ss_tokens', 'ss_hits', 'ss_findings', 'ss_drift', 'ss_audit']) {
    assert.equal(h.rows(`SELECT * FROM ${t}`).length, 0, `${t} is empty after /forget`);
  }
});

// ── Review of #50: the cases the instructor reproduced ───────────────────────────────────────────────────────

test('review #50/1: a baseline that finds nothing out of scope still counts; the first real drift alerts', async () => {
  const h = harness();
  await h.say('/engage Acme');
  await h.say('/scope_add 1 example.com');
  const c = { ...h.botCore } as unknown as TaskContext;
  await ctSweep({ engagementId: 1, root: 'example.com' }, c, ctFetch(['example.com']));
  assert.equal(h.rows('SELECT * FROM ss_drift').length, 0);
  await ctSweep({ engagementId: 1, root: 'example.com' }, c, ctFetch(['example.com', 'new.example.com']));
  assert.deepEqual(h.rows('SELECT name, state FROM ss_drift'), [{ name: 'new.example.com', state: 'new' }]);
  assert.match(String((h.queued.find((q) => q.name === 'alert')?.input as { text: string }).text), /new\.example\.com/);
});

test('review #50/2: a large baseline is stored in full, so an unchanged domain raises nothing later', async () => {
  const h = harness();
  await h.say('/engage Acme');
  await h.say('/scope_add 1 www.example.com');
  const names = Array.from({ length: 150 }, (_, i) => `h${i}.example.com`);
  const c = { ...h.botCore } as unknown as TaskContext;
  await ctSweep({ engagementId: 1, root: 'example.com' }, c, ctFetch(names));
  assert.equal(h.rows("SELECT * FROM ss_drift WHERE state = 'known'").length, 150);
  await ctSweep({ engagementId: 1, root: 'example.com' }, c, ctFetch(names));
  assert.equal(h.queued.filter((q) => q.name === 'alert').length, 0, 'no false "new" names');
});

test('review #50/3: an oversized crt.sh answer is refused without reading it to the end', async () => {
  const declared = new Response('[]', { headers: { 'content-length': String(MAX_CT_BYTES + 1) } });
  assert.equal(await readCapped(declared, MAX_CT_BYTES), null);
  let pulled = 0;
  const chunk = new Uint8Array(64 * 1024);
  const endless = new ReadableStream({ pull(ctl) { pulled++; ctl.enqueue(chunk); } });
  assert.equal(await readCapped(new Response(endless), MAX_CT_BYTES), null);
  assert.ok(pulled <= MAX_CT_BYTES / chunk.byteLength + 2, 'download stopped at the cap');
  assert.equal(await readCapped(new Response('[{"a":1}]'), MAX_CT_BYTES), '[{"a":1}]');
});

test('review #50/4: a canary URL cannot flood the admins; every hit is still recorded', async () => {
  const h = harness();
  const token = await withToken(h);
  for (let i = 0; i < 7; i++) assert.equal((await hit(h, token, '?from=www.example.com')).status, 204);
  assert.equal(h.rows('SELECT * FROM ss_hits').length, 7);
  assert.equal(h.queued.filter((q) => q.name === 'alert').length, 5);
});

test('review #50/5: a signed report is accepted once; a replay inside the window is refused', async () => {
  const h = harness();
  await h.say('/engage Lab');
  await h.say('/scope_add 1 192.168.56.0/24');
  const body = JSON.stringify({ engagement: 1, vm: 'kali-01', event: 'finding', target: '192.168.56.10', summary: 'Outdated OpenSSH', severity: 'medium' });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await sign(SECRET, ts, body);
  const send = () => ingest(new Request('https://w.example/m/scope-sentinel/ingest', {
    method: 'POST', body, headers: { 'x-ss-timestamp': ts, 'x-ss-signature': sig },
  }), h.env, h.ctx);
  assert.equal((await send()).status, 202);
  assert.equal((await send()).status, 409);
  assert.equal(h.rows('SELECT * FROM ss_findings').length, 1);
});
