import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { db, kv, reset, sent } from '../../../../workers-engine-tgcloud/testing/register.mjs';

const { bot } = await import('../tgcloud/lib/config.js');
const schema = await import('../tgcloud/schema.js');
const { parse, evaluate } = await import('../tgcloud/lib/expr.js');
const { auditPosture, parseRuleset } = await import('../tgcloud/lib/policy.js');
const { RULESET_KEY } = await import('../tgcloud/lib/store.js');
const { default: posture } = await import('../tgcloud/endpoints/posture.js');
const { default: simulateEp } = await import('../tgcloud/endpoints/simulate.js');
const { default: importRules } = await import('../tgcloud/endpoints/importRules.js');
const { default: reminder } = await import('../tgcloud/tasks/reminder.js');
const { ADMIN_KEY } = await import('../tgcloud/lib/engine/admin.js');

const ADMIN = 7;
const STRANGER = 99;

beforeEach(async () => {
  reset();
  await kv.set(ADMIN_KEY, [ADMIN]);
});

const say = (text, from = ADMIN) => bot.message({ text, from: { id: from, first_name: 'Ada' }, chat: { id: from, type: 'private' } });
const last = () => sent().at(-1)?.text ?? '';
const ctx = (id = ADMIN) => ({ initData: { user: { id } } });

const RULES = [
  { id: 'allow-office', name: 'Allow office', action: 'allow', enabled: true, precedence: 10, filters: ['dns'], traffic: 'dns.fqdn == "intranet.example"' },
  { id: 'path', name: 'Block admin paths', action: 'block', enabled: true, precedence: 20, filters: ['http'], traffic: 'http.request.uri matches ".*/admin.*"' },
  { id: 'ssh', name: 'Block SSH', action: 'block', enabled: true, precedence: 30, filters: ['l4'], traffic: 'net.dst.port == 22' },
];

test('expr port: same subset and refusals as the Workers half', () => {
  const p = parse('net.dst.ip in {10.0.0.0/8} and not net.dst.port == 443');
  assert.ok(p.ok);
  assert.equal(evaluate(p.node, { 'net.dst.ip': '10.9.8.7', 'net.dst.port': 22 }), true);
  assert.equal(evaluate(p.node, { 'net.dst.ip': '11.0.0.1', 'net.dst.port': 22 }), false);
  assert.equal(parse('any(x[*] in {1})').ok, false);
  assert.equal(parse('h in $abc').ok, false);
});

test('ruleset import accepts the API answer shape and refuses junk', () => {
  assert.equal(parseRuleset({ result: RULES }).length, 3);
  assert.match(parseRuleset({ nope: 1 }), /JSON array/);
  assert.match(parseRuleset([{ id: 'a', action: 'block' }, { id: 'a', action: 'allow' }]), /same id/);
  assert.match(parseRuleset([{ id: 'a' }]), /no action/);
});

test('admins only: strangers cannot import, read or simulate', async () => {
  await say(`/import ${JSON.stringify(RULES)}`, STRANGER);
  assert.match(last(), /Admins only/);
  assert.equal((await db.select().from(schema.rules).all()).length, 0);
  assert.deepEqual(await posture({}, ctx(STRANGER)), { admin: false });
  assert.deepEqual(await simulateEp({ candidate: {} }, ctx(STRANGER)), { error: 'Admins only.' });
});

test('import + settings: declaring proxy and TLS off surfaces both course traps', async () => {
  await say(`/import ${JSON.stringify({ result: RULES })}`);
  assert.match(last(), /Imported 3 rule/);
  await say('/posture');
  assert.match(last(), /None of the known traps/);

  await say('/settings proxy off');
  await say('/settings tls off');
  await say('/posture');
  assert.match(last(), /PROXY_OFF/);
  assert.match(last(), /TLS_OFF_PATH_RULE/);
  const keyboard = sent().at(-1).reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(keyboard.includes('zte:PROXY_OFF'));

  await bot.callbackQuery({ id: 'q', data: 'zte:PROXY_OFF', from: { id: ADMIN }, message: { chat: { id: ADMIN } } });
  assert.match(last(), /proxies the traffic/);
});

test('re-import replaces the whole ruleset', async () => {
  await say(`/import ${JSON.stringify(RULES)}`);
  await say(`/import ${JSON.stringify([RULES[0]])}`);
  assert.equal((await db.select().from(schema.rules).all()).length, 1);
});

test('simulator: catches a catch-all block above the office allow, by command and from the Mini App', async () => {
  await say(`/import ${JSON.stringify(RULES)}`);
  await say('/simulate {"name":"Block all DNS","action":"block","filters":["dns"],"precedence":5,"sample":{"filter":"dns","dns.fqdn":"intranet.example"}}');
  assert.match(last(), /would make these rules dead: Allow office/);
  assert.match(last(), /before: allow by &quot;Allow office&quot;|before: allow by "Allow office"/);

  const r = await simulateEp({ candidate: { name: 'Allow wiki', action: 'allow', filters: ['dns'], traffic: 'dns.fqdn == "wiki.example"' } }, ctx());
  assert.deepEqual(r.result.warnings, []);
  assert.match((await simulateEp({ candidate: { action: 'block', filters: ['ftp'] } }, ctx())).error, /filters/);
  assert.equal((await db.select().from(schema.simulations).all()).length, 2, 'only valid simulations are recorded');
});

test('Mini App import and posture endpoints', async () => {
  assert.equal((await importRules({ ruleset: RULES }, ctx())).count, 3);
  const p = await posture({}, ctx());
  assert.equal(p.admin, true);
  assert.equal(p.rules.length, 3);
  assert.equal(p.score, 90, 'unknown proxy and TLS settings cost 5 points each');
});

test('reminder: silent for a fresh, clean ruleset; nags when it is a week old', async () => {
  await say(`/import ${JSON.stringify(RULES)}`);
  const before = sent().length;
  await reminder();
  assert.equal(sent().length, before);
  const meta = await kv.get(RULESET_KEY);
  await kv.set(RULESET_KEY, { ...meta, importedAt: meta.importedAt - 8 * 86_400 });
  await reminder();
  assert.match(last(), /8 days old/);
});

test('/forget deletes the user\'s simulations and the ruleset they imported', async () => {
  await say(`/import ${JSON.stringify(RULES)}`);
  await say('/simulate {"name":"x","action":"block","filters":["dns"]}');
  await bot.callbackQuery({ id: 'q', data: 'forget:confirm', from: { id: ADMIN } });
  assert.equal((await db.select().from(schema.simulations).all()).length, 0);
  assert.equal((await db.select().from(schema.rules).all()).length, 0);
  assert.equal(await kv.get(RULESET_KEY), null);
});

test('audit port agrees with the Workers half on the deny-all-above-allow trap', () => {
  const rules = parseRuleset([{ id: 'deny', action: 'block', filters: ['dns'], precedence: 1 }, { id: 'ok', action: 'allow', filters: ['dns'], traffic: 'dns.fqdn == "a.example"', precedence: 2 }]);
  assert.deepEqual(auditPosture({ rules, proxyTcp: true, tlsDecrypt: true }).map((i) => i.code), ['DENY_ALL_ABOVE_ALLOW']);
});

const { decide, postureScore } = await import('../tgcloud/lib/policy.js');

test('review #51/2 (tgcloud): a block limited by device posture is not a catch-all', () => {
  const rules = parseRuleset([
    { id: 'unmanaged', action: 'block', filters: ['dns'], precedence: 1, device_posture: 'any(device_posture.checks.failed[*] in {"disk"})' },
    { id: 'ok', action: 'allow', filters: ['dns'], traffic: 'dns.fqdn == "a.example"', precedence: 2 },
  ]);
  assert.deepEqual(auditPosture({ rules, proxyTcp: true, tlsDecrypt: true }).map((i) => i.code), []);
});

test('review #51/3 (tgcloud): HTTP Do Not Inspect runs before a block-everything rule', () => {
  const rules = parseRuleset([
    { id: 'block-all', action: 'block', filters: ['http'], precedence: 10 },
    { id: 'dni', name: 'DNI bank', action: 'off', filters: ['http'], traffic: 'http.request.host == "bank.example"', precedence: 20 },
  ]);
  assert.deepEqual(auditPosture({ rules, proxyTcp: true, tlsDecrypt: true }), []);
  assert.deepEqual(decide(rules, 'http', { 'http.request.host': 'bank.example' }), { rule: 'DNI bank', action: 'off' });
});

test('review #51/5 (tgcloud): an expression the bot cannot analyse does not lower the score', () => {
  const rules = parseRuleset([{ id: 'x', action: 'off', filters: ['http'], traffic: 'any(a[*] in {1})' }]);
  const p = { rules, proxyTcp: true, tlsDecrypt: true };
  assert.equal(postureScore(p, auditPosture(p)), 100);
});
