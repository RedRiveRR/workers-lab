import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { db, kv, onFetch, reset, sent } from '../../../../workers-engine-tgcloud/testing/register.mjs';

const { bot } = await import('../tgcloud/lib/config.js');
const schema = await import('../tgcloud/schema.js');
const { isInScope, parseScopeEntry, ctRoots, parseCtNames, targetHost } = await import('../tgcloud/lib/scope.js');
const { default: overview } = await import('../tgcloud/endpoints/overview.js');
const { default: driftSweep } = await import('../tgcloud/tasks/driftSweep.js');
const { default: cleanup } = await import('../tgcloud/tasks/cleanup.js');
const { ADMIN_KEY } = await import('../tgcloud/lib/engine/admin.js');

const ADMIN = 7;
const STRANGER = 99;

beforeEach(async () => {
  reset();
  await kv.set(ADMIN_KEY, [ADMIN]);
});

const say = (text, from = ADMIN) => bot.message({ text, from: { id: from, first_name: 'Ada' }, chat: { id: from, type: 'private' } });
const last = () => sent().at(-1)?.text ?? '';
const rows = (t) => db.select().from(t).all();

async function engagement(entries = '') {
  await say('/engage Acme web app');
  const id = (await rows(schema.engagements))[0].id;
  if (entries) await say(`/scope_add ${id} ${entries}`);
  return id;
}

test('scope gate: same rules as the Workers half, without URL', () => {
  const s = ['www.example.com', '*.api.example.com', '203.0.113.0/24', '2001:db8::/32'].map(parseScopeEntry);
  assert.equal(isInScope('x', []), false);
  assert.equal(isInScope('https://www.example.com:8443/a?b', s), true);
  assert.equal(isInScope('v1.api.example.com', s), true);
  assert.equal(isInScope('api.example.com', s), false);
  assert.equal(isInScope('www.example.com.evil.net', s), false);
  assert.equal(isInScope('203.0.113.200', s), true);
  assert.equal(isInScope('[2001:db8::1]', s), true);
  assert.equal(isInScope('2001:db9::1', s), false);
  assert.equal(targetHost('user@host.example.com/x'), 'host.example.com');
  assert.throws(() => parseScopeEntry('0.0.0.0/0'), /too broad/);
  assert.deepEqual(ctRoots(s), ['example.com']);
  assert.deepEqual(parseCtNames([{ name_value: '*.a.example.com\nevil.net' }], 'example.com'), ['a.example.com']);
});

test('admin only: a stranger can neither open nor read engagements', async () => {
  await say('/engage Acme', STRANGER);
  await say('/engagements', STRANGER);
  assert.match(sent()[0].text, /Admins only/);
  assert.equal((await rows(schema.engagements)).length, 0);
  const view = await overview({}, { initData: { user: { id: STRANGER } } });
  assert.deepEqual(view, { admin: false, engagements: [] });
});

test('empty scope refuses every check; scoped targets pass and out-of-scope ones are audited', async () => {
  const id = await engagement();
  await say(`/check ${id} www.example.com`);
  assert.match(last(), /NOT in the scope/);
  await say(`/scope_add ${id} www.example.com 0.0.0.0/0`);
  assert.match(last(), /too broad/);
  assert.equal((await rows(schema.scope)).length, 0, 'one bad entry refuses the whole command');
  await say(`/scope_add ${id} www.example.com`);
  await say(`/check ${id} www.example.com`);
  assert.match(last(), /is in the scope/);
  const checks = (await rows(schema.audit)).filter((a) => a.action === 'check').map((a) => a.outcome);
  assert.deepEqual(checks.sort(), ['ok', 'rejected:out-of-scope']);
});

test('findings are refused outside scope and stored inside it', async () => {
  const id = await engagement('www.example.com');
  await say(`/finding ${id} high evil.net | SQLi`);
  assert.match(last(), /Finding refused/);
  await say(`/finding ${id} medium www.example.com | Missing HSTS`);
  assert.match(last(), /recorded \(medium\)/);
  assert.deepEqual((await rows(schema.findings)).map((f) => f.target), ['www.example.com']);
  await say(`/report ${id}`);
  assert.match(last(), /MEDIUM \(1\)/);
});

test('drift sweep: baseline first, alert on new names, never sweep an unscoped engagement', async () => {
  await engagement(); // unscoped: must not be fetched
  const id = await engagement('www.example.com');
  const fetched = [];
  let names = ['www.example.com', 'mail.example.com'];
  onFetch((url) => (fetched.push(url), names.map((n) => ({ name_value: n }))));

  await driftSweep();
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /crt\.sh\/\?q=%25\.example\.com/);
  assert.deepEqual((await rows(schema.drift)).map((d) => [d.name, d.state]), [['mail.example.com', 'known']]);
  const before = sent().length;

  names = [...names, 'staging.example.com'];
  await driftSweep();
  const fresh = (await rows(schema.drift)).find((d) => d.name === 'staging.example.com');
  assert.equal(fresh.state, 'new');
  assert.ok(sent().length > before && /staging\.example\.com/.test(last()), 'admins are alerted');

  // the button adds it to scope; callback_data stays under Telegram's 64 bytes
  const data = `ssd:s:${fresh.ref}`;
  assert.ok(new TextEncoder().encode(data).length <= 64);
  await bot.callbackQuery({ id: 'q', data, from: { id: ADMIN }, message: { chat: { id: ADMIN } } });
  await say(`/check ${id} staging.example.com`);
  assert.match(last(), /is in the scope/);
});

test('overview shows admins their engagements with scope, finding counts and drift', async () => {
  const id = await engagement('www.example.com');
  await say(`/finding ${id} high www.example.com | IDOR`);
  const view = await overview({}, { initData: { user: { id: ADMIN } } });
  assert.equal(view.admin, true);
  assert.deepEqual(view.engagements[0].scope, ['www.example.com']);
  assert.equal(view.engagements[0].findings.high, 1);
});

test('/forget deletes every engagement the user opened and everything under it', async () => {
  const id = await engagement('www.example.com');
  await say(`/finding ${id} low www.example.com | Banner`);
  await bot.callbackQuery({ id: 'q', data: 'forget:confirm', from: { id: ADMIN } });
  for (const t of [schema.engagements, schema.scope, schema.findings, schema.audit, schema.drift]) {
    assert.equal((await rows(t)).length, 0);
  }
});

test('cleanup deletes closed engagements after 30 days', async () => {
  const id = await engagement('www.example.com');
  await say(`/close ${id}`);
  const e = (await rows(schema.engagements))[0];
  await db.insert(schema.engagements).values(e).onConflictDoUpdate({ target: schema.engagements.id, set: { closedAt: 1 } }).run();
  await cleanup();
  assert.equal((await rows(schema.engagements)).length, 0);
  assert.equal((await rows(schema.scope)).length, 0);
});

test('review #50/1 (tgcloud): an empty baseline still counts, so the first real drift alerts', async () => {
  await engagement('example.com');
  let names = ['example.com'];
  onFetch(() => names.map((n) => ({ name_value: n })));
  await driftSweep();
  assert.equal((await rows(schema.drift)).length, 0);
  names = ['example.com', 'new.example.com'];
  await driftSweep();
  assert.deepEqual((await rows(schema.drift)).map((d) => [d.name, d.state]), [['new.example.com', 'new']]);
  assert.match(last(), /new\.example\.com/);
});

test('review #50/2 (tgcloud): a large baseline is stored in full, no false "new" names later', async () => {
  await engagement('www.example.com');
  const names = Array.from({ length: 150 }, (_, i) => `h${i}.example.com`);
  onFetch(() => names.map((n) => ({ name_value: n })));
  await driftSweep();
  assert.equal((await rows(schema.drift)).length, 150);
  const before = sent().length;
  await driftSweep();
  assert.equal(sent().length, before);
});
