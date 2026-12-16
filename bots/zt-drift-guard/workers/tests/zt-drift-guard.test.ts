import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basics, createBot, handleCallbackQuery, handleMessage, useBot, type Env } from '@workers-lab/engine';
import { fakeCallback, fakeCore, fakeMessage } from '../../../../workers-engine/tests/fixtures/telegram';
import ztDriftGuard, { mergePartial, runSnapshot } from '../module';
import { evaluate, parse } from '../expr';
import { auditPosture, decide, diffPosture, normalizePosture, parseCandidate, postureScore, simulate, type GwRule, type Posture } from '../policy';
import { takeSnapshot } from '../cf';
import { sqliteD1 } from './sqlite-d1';

const ADMIN = 42;
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TOKEN = 'test-token-not-real';

const rule = (o: Partial<GwRule> & { id: string }): GwRule => ({
  name: o.id, action: 'block', enabled: true, precedence: 1000, filters: ['dns'], traffic: '', identity: '', ...o,
});
const posture = (rules: GwRule[], o: Partial<Posture> = {}): Posture => ({ rules, apps: [], proxyTcp: true, proxyUdp: true, tlsDecrypt: true, ...o });
const codes = (p: Posture) => auditPosture(p).map((i) => `${i.code}:${i.ruleId}`).sort();

// ── Expression subset ────────────────────────────────────────────────────────────────────────────────────────

test('expr: evaluates the supported subset and reports unknown fields as undefined', () => {
  const p = parse('dns.fqdn == "x.example.com" and not (net.dst.ip in {10.0.0.0/8 192.168.1.5}) or http.request.uri matches ".*admin.*"');
  assert.ok(p.ok);
  if (!p.ok) return;
  assert.deepEqual(p.fields.sort(), ['dns.fqdn', 'http.request.uri', 'net.dst.ip']);
  assert.equal(evaluate(p.node, { 'dns.fqdn': 'X.example.com', 'net.dst.ip': '8.8.8.8', 'http.request.uri': '/' }), true);
  assert.equal(evaluate(p.node, { 'dns.fqdn': 'x.example.com', 'net.dst.ip': '10.1.2.3', 'http.request.uri': '/' }), false);
  assert.equal(evaluate(p.node, { 'http.request.uri': '/wp-admin/' }), true, 'or short-circuits on a known true');
  assert.equal(evaluate(p.node, { 'dns.fqdn': 'x.example.com' }), undefined);
  const port = parse('net.dst.port == 22 && net.protocol eq "tcp"');
  assert.ok(port.ok && evaluate(port.node, { 'net.dst.port': 22, 'net.protocol': 'tcp' }) === true);
});

test('expr: refuses what it cannot evaluate instead of guessing', () => {
  assert.equal(parse('any(dns.content_category[*] in {1 2})').ok, false);
  assert.equal(parse('http.request.host in $01302951-49f9-47c9-a400-0297e60b6a10').ok, false);
  assert.equal(parse('dns.fqdn == "unterminated').ok, false);
  assert.equal(parse('dns.fqdn matches "("').ok, false);
  const empty = parse('');
  assert.ok(empty.ok && evaluate(empty.node, {}) === true, 'empty traffic means everything');
});

// ── Posture audit: the course's traps ────────────────────────────────────────────────────────────────────────

test('audit: proxy off makes HTTP and L4 rules dead (the "Allow Secure Web Gateway to proxy" trap)', () => {
  const p = posture([rule({ id: 'ssh', filters: ['l4'], traffic: 'net.dst.port == 22' }), rule({ id: 'dns1', traffic: 'dns.fqdn == "a.example"' })], { proxyTcp: false });
  assert.deepEqual(codes(p), ['PROXY_OFF:ssh']);
});

test('audit: TLS decryption off makes path rules see only the host (the root certificate trap)', () => {
  const p = posture([
    rule({ id: 'path', filters: ['http'], traffic: 'http.request.uri matches ".*/admin.*"' }),
    rule({ id: 'host', filters: ['http'], traffic: 'http.request.host == "files.example"' }),
  ], { tlsDecrypt: false });
  assert.deepEqual(codes(p), ['TLS_OFF_PATH_RULE:path']);
});

test('audit: a catch-all block above an allow kills it; duplicates and shadows are found', () => {
  const p = posture([
    rule({ id: 'dup1', precedence: 10, traffic: 'dns.fqdn == "a.example"' }),
    rule({ id: 'dup2', precedence: 20, traffic: 'dns.fqdn  ==  "A.example"' }),
    rule({ id: 'deny-all', precedence: 30 }),
    rule({ id: 'allow-office', precedence: 40, action: 'allow', traffic: 'dns.fqdn == "intranet.example"' }),
    rule({ id: 'block-late', precedence: 50, traffic: 'dns.fqdn == "b.example"' }),
    rule({ id: 'http-ok', precedence: 60, filters: ['http'], traffic: 'http.request.host == "c.example"' }),
  ]);
  assert.deepEqual(codes(p), ['DENY_ALL_ABOVE_ALLOW:allow-office', 'DUPLICATE:dup2', 'SHADOWED:block-late']);
});

test('audit: disabled rules decide nothing and are not judged', () => {
  const p = posture([rule({ id: 'deny-all', precedence: 1, enabled: false }), rule({ id: 'allow', precedence: 2, action: 'allow', traffic: 'dns.fqdn == "x.example"' })]);
  assert.deepEqual(codes(p), []);
});

test('diff: added, removed, changed rules and settings', () => {
  const a = posture([rule({ id: 'r1' }), rule({ id: 'r2' })]);
  const b = posture([rule({ id: 'r1', enabled: false }), rule({ id: 'r3' })], { proxyTcp: false });
  const d = diffPosture(a, b).map((c) => `${c.kind}:${c.op}:${c.id}:${c.fields.join('|')}`);
  assert.deepEqual(d, ['rule:changed:r1:enabled', 'rule:added:r3:', 'rule:removed:r2:', 'setting:changed:proxyTcp:true → false']);
});

test('normalize: the Cloudflare API shapes become one sorted posture; unknown shapes are empty, not a crash', () => {
  const p = normalizePosture({
    rules: [{ id: 'b', name: 'B', action: 'Block', enabled: true, precedence: 20, filters: ['dns'], traffic: 'x' }, { id: 'a', precedence: 10, action: 'allow' }, 'junk'],
    apps: [{ id: 'app1', name: 'Wiki', domain: 'wiki.example', type: 'self_hosted', policies: [{}, {}] }],
    devices: { gateway_proxy_enabled: false, gateway_udp_proxy_enabled: true },
    gateway: { settings: { tls_decrypt: { enabled: true } } },
  });
  assert.deepEqual(p.rules.map((r) => r.id), ['a', 'b']);
  assert.equal(p.rules[1]!.action, 'block');
  assert.equal(p.apps[0]!.policies, 2);
  assert.deepEqual([p.proxyTcp, p.proxyUdp, p.tlsDecrypt], [false, true, true]);
  assert.deepEqual(normalizePosture({ rules: 'nope', devices: null }), { rules: [], apps: [], proxyTcp: null, proxyUdp: null, tlsDecrypt: null });
});

// ── Simulator ────────────────────────────────────────────────────────────────────────────────────────────────

test('simulate: a catch-all block placed above an allow is caught before deployment, with a sample verdict', () => {
  const p = posture([rule({ id: 'allow-office', name: 'Allow office', precedence: 100, action: 'allow', traffic: 'dns.fqdn == "intranet.example"' })]);
  const cand = parseCandidate({ name: 'Block everything', action: 'block', filters: ['dns'], precedence: 50, sample: { filter: 'dns', 'dns.fqdn': 'intranet.example' } });
  assert.ok(typeof cand !== 'string');
  if (typeof cand === 'string') return;
  const r = simulate(p, cand);
  assert.deepEqual(r.wouldShadow, ['Allow office']);
  assert.deepEqual(r.before, { rule: 'Allow office', action: 'allow' });
  assert.deepEqual(r.after, { rule: 'Block everything', action: 'block' });
});

test('simulate: a rule placed below a catch-all is reported dead, and bad input is refused', () => {
  const p = posture([rule({ id: 'deny-all', name: 'Deny all', precedence: 10 })]);
  const cand = parseCandidate({ name: 'Allow wiki', action: 'allow', filters: ['dns'], traffic: 'dns.fqdn == "wiki.example"' });
  assert.ok(typeof cand !== 'string');
  if (typeof cand === 'string') return;
  assert.deepEqual(simulate(p, cand).warnings.map((w) => w.code), ['DENY_ALL_ABOVE_ALLOW']);
  assert.match(String(parseCandidate({ name: 'x', action: 'block', filters: ['ftp'] })), /filters/);
  assert.match(String(parseCandidate({ action: 'block', filters: ['dns'], traffic: 'any(x[*] in {1})' })), /cannot be analysed/);
  assert.match(String(parseCandidate([1, 2])), /JSON object/);
});

test('decide: stops honestly at a rule it cannot evaluate; falls through to Gateway\'s default allow', () => {
  const rules = [rule({ id: 'id', name: 'Finance only', identity: 'identity.email == "a@b.example"', traffic: 'dns.fqdn == "x.example"' })];
  assert.deepEqual(decide(rules, 'dns', { 'dns.fqdn': 'x.example' }), { rule: null, action: 'unknown', undecidedAt: 'Finance only' });
  assert.deepEqual(decide(rules, 'dns', { 'dns.fqdn': 'y.example' }), { rule: null, action: 'allow (default)' });
});

// ── Cloudflare client ────────────────────────────────────────────────────────────────────────────────────────

interface FakeApi { rules?: unknown; apps?: unknown; devices?: unknown; gateway?: unknown; status?: number; fail?: string[] }

function cfFetch(api: FakeApi, calls: { url: string; auth: string }[] = []) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: String(new Headers(init?.headers).get('authorization')) });
    if (api.status) return new Response('{}', { status: api.status });
    const key = url.endsWith('gateway/rules') ? 'rules' : url.endsWith('access/apps') ? 'apps' : url.endsWith('devices/settings') ? 'devices' : 'gateway';
    if (api.fail?.includes(key)) return new Response('{"success":false}', { status: 500 });
    return new Response(JSON.stringify({ success: true, result: api[key as keyof FakeApi] ?? [] }), { status: 200 });
  }) as unknown as typeof fetch;
}

test('cf: no token or account means no request at all (fail closed); a refused token is reported', async () => {
  const calls: { url: string; auth: string }[] = [];
  assert.deepEqual(await takeSnapshot(undefined, ACCOUNT, cfFetch({}, calls)), { ok: false, reason: 'CF_API_TOKEN secret is not set' });
  assert.equal((await takeSnapshot(TOKEN, 'not-an-account', cfFetch({}, calls))).ok, false);
  assert.equal(calls.length, 0);
  const refused = await takeSnapshot(TOKEN, ACCOUNT, cfFetch({ status: 403 }, calls));
  assert.match(refused.ok ? '' : refused.reason, /Zero Trust Read/);
  const ok = await takeSnapshot(TOKEN, ACCOUNT, cfFetch({ devices: { gateway_proxy_enabled: true } }, calls));
  assert.ok(ok.ok);
  assert.ok(calls.every((c) => c.url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/`) && c.auth === `Bearer ${TOKEN}`));
});

test('mergePartial: an unreadable API path is carried over instead of looking deleted', () => {
  const prev = posture([rule({ id: 'r1' })]);
  const next = posture([], { proxyTcp: null });
  const merged = mergePartial(prev, next, ['gateway/rules', 'devices/settings']);
  assert.deepEqual(merged.rules.map((r) => r.id), ['r1']);
  assert.equal(merged.proxyTcp, true);
  assert.deepEqual(diffPosture(prev, merged), []);
});

// ── The bot over a real SQLite D1 ────────────────────────────────────────────────────────────────────────────

function harness(envOverrides: Record<string, unknown> = {}) {
  const bot = createBot([basics, ztDriftGuard]);
  useBot(bot);
  const { core, api } = fakeCore();
  const { db, rows } = sqliteD1();
  const queued: { name: string; input: unknown; delay?: number }[] = [];
  const env = { ...core.env, DB: db, ADMIN_CHAT_IDS: String(ADMIN), CF_API_TOKEN: TOKEN, CF_ACCOUNT_ID: ACCOUNT, ...envOverrides } as unknown as Env;
  const botCore = { ...core, bot, env, enqueue: async (name: string, input: unknown, o?: { delay?: number }) => void queued.push({ name, input, delay: o?.delay }) };
  const say = (text: string) => handleMessage(bot.registry, fakeMessage(text), botCore);
  const last = () => String(api.sent().at(-1)?.text ?? '');
  return { bot, botCore, env, rows, api, queued, say, last };
}

const API_GOOD: FakeApi = {
  rules: [
    { id: 'allow-office', name: 'Allow office', action: 'allow', enabled: true, precedence: 10, filters: ['dns'], traffic: 'dns.fqdn == "intranet.example"' },
    { id: 'ssh', name: 'Block SSH', action: 'block', enabled: true, precedence: 20, filters: ['l4'], traffic: 'net.dst.port == 22' },
  ],
  apps: [{ id: 'app1', name: 'Wiki', domain: 'wiki.example', type: 'self_hosted', policies: [{}] }],
  devices: { gateway_proxy_enabled: true, gateway_udp_proxy_enabled: true },
  gateway: { settings: { tls_decrypt: { enabled: true } } },
};

test('bot: non-admins are refused; without a token every command says so and fetches nothing', async () => {
  const stranger = harness({ ADMIN_CHAT_IDS: '' });
  await stranger.say('/posture');
  assert.match(stranger.last(), /admin/i);
  const h = harness({ CF_API_TOKEN: '' });
  await h.say('/connect');
  assert.match(h.last(), /Not connected: CF_API_TOKEN/);
  assert.equal(/test-token/.test(h.last()), false, 'the token is never echoed');
});

test('snapshot flow: baseline, no-op on an unchanged posture, then the proxy trap appears and resolves', async () => {
  const h = harness();
  let r = await runSnapshot(h.botCore as never, cfFetch(API_GOOD));
  assert.deepEqual([r.ok, r.changed, r.open], [true, true, 0]);
  assert.equal(h.rows('SELECT * FROM zt_snapshots').length, 1);
  assert.equal(h.queued.length, 0, 'a clean first snapshot alerts nobody');

  r = await runSnapshot(h.botCore as never, cfFetch(API_GOOD));
  assert.equal(r.changed, false);
  assert.equal(h.rows('SELECT * FROM zt_snapshots').length, 1, 'an unchanged posture adds no row');

  const proxyOff = { ...API_GOOD, devices: { gateway_proxy_enabled: false, gateway_udp_proxy_enabled: true } };
  r = await runSnapshot(h.botCore as never, cfFetch(proxyOff));
  assert.equal(r.open, 1);
  const alert = String((h.queued.at(-1)?.input as { text: string }).text);
  assert.match(alert, /proxyTcp/);
  assert.match(alert, /never matches/);

  await runSnapshot(h.botCore as never, cfFetch(proxyOff));
  assert.equal(h.queued.length, 1, 'an open finding is not re-alerted every run');

  await runSnapshot(h.botCore as never, cfFetch(API_GOOD));
  assert.match(String((h.queued.at(-1)?.input as { text: string }).text), /1 finding\(s\) resolved/);
  assert.deepEqual(h.rows("SELECT state FROM zt_alerts WHERE kind = 'issue'"), [{ state: 'resolved' }]);
});

test('snapshot flow: a failing API path is carried over, so nothing looks deleted', async () => {
  const h = harness();
  await runSnapshot(h.botCore as never, cfFetch(API_GOOD));
  const r = await runSnapshot(h.botCore as never, cfFetch({ ...API_GOOD, fail: ['rules'] }));
  assert.equal(r.changes, 0);
  assert.equal(h.rows("SELECT * FROM zt_alerts WHERE kind = 'change'").length, 0);
});

test('buttons: explain, remind in an hour, acknowledge; /simulate uses the latest snapshot', async () => {
  const h = harness();
  await runSnapshot(h.botCore as never, cfFetch({ ...API_GOOD, devices: { gateway_proxy_enabled: false } }));
  const id = h.rows<{ id: number }>("SELECT id FROM zt_alerts WHERE kind = 'issue'")[0]!.id;

  await handleCallbackQuery(h.bot.registry, fakeCallback(`ztd:e:${id}`), h.botCore);
  assert.match(h.last(), /Proxy is off/);
  await handleCallbackQuery(h.bot.registry, fakeCallback(`ztd:r:${id}`), h.botCore);
  assert.deepEqual(h.queued.at(-1), { name: 'remind', input: { id }, delay: 3600 });
  await handleCallbackQuery(h.bot.registry, fakeCallback(`ztd:a:${id}`), h.botCore);
  assert.deepEqual(h.rows('SELECT state, acked_by FROM zt_alerts WHERE id = ?', id), [{ state: 'ack', acked_by: ADMIN }]);

  await h.say('/simulate {"name":"Block all DNS","action":"block","filters":["dns"],"precedence":5,"sample":{"filter":"dns","dns.fqdn":"intranet.example"}}');
  assert.match(h.last(), /would make these rules dead: Allow office/);
  assert.match(h.last(), /before: allow by "Allow office"/);
  assert.match(h.last(), /after: block by "Block all DNS"/);
  await h.say('/simulate {not json');
  assert.match(h.last(), /not valid JSON/);

  await ztDriftGuard.forget!(h.env.DB, ADMIN);
  assert.equal(h.rows('SELECT * FROM zt_simulations').length, 0);
  assert.deepEqual(h.rows('SELECT acked_by FROM zt_alerts WHERE id = ?', id), [{ acked_by: null }]);
});

// ── Review of #51: the cases the instructor reproduced ───────────────────────────────────────────────────────

const apiRule = (o: Record<string, unknown>) => ({ id: 'r1', name: 'R1', action: 'block', enabled: true, precedence: 10, filters: ['dns'], traffic: 'dns.fqdn == "a.example"', ...o });

test('review #51/1: device posture, rule settings, schedule and Access policy contents are drift', () => {
  const base = normalizePosture({
    rules: [apiRule({ rule_settings: { override_ips: ['1.1.1.1'] }, device_posture: '', schedule: { mon: '08:00-17:00' } })],
    apps: [{ id: 'app1', name: 'Wiki', domain: 'wiki.example', policies: [{ decision: 'allow', include: [{ email_domain: { domain: 'corp.example' } }] }] }],
  });
  const changed = normalizePosture({
    rules: [apiRule({ rule_settings: { override_ips: ['6.6.6.6'] }, device_posture: 'any(device_posture.checks.passed[*] in {"x"})', schedule: { mon: '00:00-23:59' } })],
    apps: [{ id: 'app1', name: 'Wiki', domain: 'wiki.example', policies: [{ decision: 'allow', include: [{ everyone: {} }] }] }],
  });
  const fields = Object.fromEntries(diffPosture(base, changed).map((c) => [c.kind, c.fields.sort()]));
  assert.deepEqual(fields.rule, ['devicePosture', 'schedule', 'settings']);
  assert.deepEqual(fields.app, ['policiesHash'], 'same policy count, different contents');
  // timestamps alone are not a change
  const touched = normalizePosture({ rules: [apiRule({ rule_settings: { override_ips: ['1.1.1.1'], updated_at: 'x' }, schedule: { mon: '08:00-17:00' } })], apps: base.apps.map(() => ({ id: 'app1', name: 'Wiki', domain: 'wiki.example', policies: [{ decision: 'allow', include: [{ email_domain: { domain: 'corp.example' } }], updated_at: 'y' }] })) });
  assert.deepEqual(diffPosture(base, touched), []);
});

test('review #51/1: a snapshot from before these fields were tracked does not report every rule as changed', () => {
  const old = posture([rule({ id: 'r1' })]);
  for (const r of old.rules) { delete r.devicePosture; delete r.settings; delete r.schedule; }
  const now = normalizePosture({ rules: [apiRule({ name: 'r1', traffic: '', filters: ['dns'], precedence: 1000 })] });
  assert.deepEqual(diffPosture(old, now).filter((c) => c.kind === 'rule'), []);
});

test('review #51/2: a block limited by device posture is not a catch-all', () => {
  const p = posture([
    rule({ id: 'unmanaged', precedence: 10, devicePosture: 'any(device_posture.checks.failed[*] in {"disk"})' }),
    rule({ id: 'allow-office', precedence: 20, action: 'allow', traffic: 'dns.fqdn == "intranet.example"' }),
  ]);
  assert.deepEqual(codes(p).filter((c) => !c.startsWith('UNPARSABLE')), []);
});

test('review #51/3: HTTP order of enforcement — Do Not Inspect runs before Allow/Block', () => {
  const p = posture([
    rule({ id: 'block-all', precedence: 10, filters: ['http'] }),
    rule({ id: 'dni', name: 'Do Not Inspect bank', precedence: 20, filters: ['http'], action: 'off', traffic: 'http.request.host == "bank.example"' }),
  ]);
  assert.deepEqual(codes(p), [], 'Do Not Inspect is evaluated first, so it is not dead');
  assert.deepEqual(decide(p.rules, 'http', { 'http.request.host': 'bank.example' }), { rule: 'Do Not Inspect bank', action: 'off' });
  // the same order on DNS rules goes by precedence: there the late rule is dead
  const dns = posture([rule({ id: 'block-all', precedence: 10 }), rule({ id: 'late', precedence: 20, action: 'allow', traffic: 'dns.fqdn == "x.example"' })]);
  assert.deepEqual(codes(dns), ['DENY_ALL_ABOVE_ALLOW:late']);
});

test('review #51/4: the audit stays far inside the CPU budget for 200 rules', () => {
  const rules = Array.from({ length: 200 }, (_, i) => rule({
    id: `r${i}`, precedence: i * 10, action: i % 3 ? 'block' : 'allow', filters: [['dns', 'http', 'l4'][i % 3]!],
    traffic: `dns.fqdn == "h${i}.example.com" and not net.dst.port in {22 3389}`,
  }));
  const p = posture(rules);
  auditPosture(p);
  const times: number[] = [];
  for (let k = 0; k < 5; k++) { const t = performance.now(); auditPosture(p); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  assert.ok(times[2]! < 10, `median ${times[2]!.toFixed(2)} ms for 200 rules`);
});

test('review #51/5: an expression the bot cannot analyse is reported but does not lower the score', () => {
  const p = posture([rule({ id: 'dni', action: 'off', filters: ['http'], traffic: 'any(http.request.uri.content_category[*] in {1})' })]);
  const issues = auditPosture(p);
  assert.deepEqual(issues.map((i) => [i.code, i.severity]), [['UNPARSABLE', 'info']]);
  assert.equal(postureScore(p, issues), 100);
});

test('an existing alert takes the current severity (e.g. UNPARSABLE moved from low to info)', async () => {
  const h = harness();
  const withAny = { ...API_GOOD, rules: [{ id: 'dni', name: 'Do Not Inspect', action: 'off', enabled: true, precedence: 1, filters: ['http'], traffic: 'any(http.x[*] in {1})' }] };
  await runSnapshot(h.botCore as never, cfFetch(withAny));
  // simulate a row stored before UNPARSABLE became 'info'
  await h.env.DB.prepare("UPDATE zt_alerts SET severity = 'low'").run();
  await runSnapshot(h.botCore as never, cfFetch(withAny));
  assert.deepEqual(h.rows("SELECT severity FROM zt_alerts WHERE code = 'UNPARSABLE'"), [{ severity: 'info' }]);
});

test('approval condition 1: /connect never accepts a token typed in chat', async () => {
  const h = harness();
  await h.say('/connect cfut_this-is-not-a-real-token-1234567890');
  assert.match(h.last(), /delete your message/);
  assert.equal(/cfut_/.test(h.last()), false, 'the typed value is not echoed');
  assert.equal(h.rows('SELECT * FROM zt_snapshots').length, 0);
});
