import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error the root typecheck has no Node types; the test runner is Node
import { readFileSync } from 'node:fs';
// @ts-expect-error the root typecheck has no Node types; the test runner is Node
import { createHmac } from 'node:crypto';
import worker from '../worker';
import type { Env } from '@workers-lab/engine';
import { fakeCore } from '../../../../workers-engine/tests/fixtures/telegram';
import { cacheDb } from './fake-d1';

const BOT_TOKEN = 'test-token-not-real';
const source = readFileSync('lab/hub/app/app.js' /* tests run from the repository root */, 'utf8');

function initData(): string {
  const fields: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 42, first_name: 'Ada' }) };
  const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const key = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  return new URLSearchParams({ ...fields, hash: createHmac('sha256', key).update(check).digest('hex') }).toString();
}

/** Runs app.js with a minimal page, its requests answered by the real hub Worker. */
async function runApp(tgInitData: string, hash = '', files: Record<string, unknown> = {}, admins = '') {
  const elements = new Map<string, Record<string, unknown>>();
  const element = () => {
    const node = {
      textContent: '', value: '', hidden: false, className: '', children: [] as unknown[], classList: { add() {}, remove() {} },
      listeners: {} as Record<string, (e: unknown) => void>,
      addEventListener(type: string, listener: (e: unknown) => void) { node.listeners[type] = listener; },
      append(...c: unknown[]) { node.children.push(...c); }, appendChild(c: unknown) { node.children.push(c); },
      replaceChildren(...c: unknown[]) { node.children = c; },
    };
    return node;
  };
  const byId = (id: string) => elements.get(id) ?? elements.set(id, element()).get(id)!;
  const document = {
    getElementById: byId, querySelector: () => null, querySelectorAll: () => [], createElement: element, head: element(),
  };
  const DB = cacheDb();
  await DB.prepare('INSERT INTO hub_cache (key, value) VALUES (?, ?)')
    .bind('hub:reservations:3', JSON.stringify({ at: Date.now(), commit: 'c', complete: true, files }))
    .run();
  const { core } = fakeCore({ TELEGRAM_BOT_TOKEN: BOT_TOKEN, ADMIN_CHAT_IDS: admins, DB, ...{ CF_TOKEN_KEY: 'test-key-not-real' } });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const paths: string[] = [];
  const fetchApp = async (path: string, init?: RequestInit) => {
    paths.push(path);
    return worker.fetch(new Request(`https://workers.qrofessor.com${path}`, init), core.env as Env, ctx);
  };
  await DB.prepare('INSERT INTO hub_cache (key, value) VALUES (?, ?)')
    .bind('hub:bots', JSON.stringify({ at: Date.now(), value: [] }))
    .run();
  const window = { Telegram: tgInitData ? { WebApp: { initData: tgInitData, ready() {} } } : undefined, addEventListener() {} };
  new Function('window', 'document', 'fetch', 'sessionStorage', 'location', 'history', source)(
    window, document, fetchApp, { getItem: () => null, setItem() {}, removeItem() {} },
    { hash, pathname: '/tg/app/', search: '' }, { replaceState() {} },
  );
  for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 2));
  return { byId, paths };
}

test('hub Mini App loads the catalog inside Telegram', async () => {
  const { byId } = await runApp(initData());
  assert.equal(byId('state-pill').textContent, 'Ready');
  assert.equal(byId('error').textContent, '');
});

test('hub Mini App offers sign-in in a browser and hides PIN while Access is not set up', async () => {
  const { byId, paths } = await runApp('');
  assert.equal(byId('login').hidden, false);
  assert.equal(byId('pin-login').hidden, true);
  assert.deepEqual(paths, ['/tg/auth/pin']);
});

/** All the text in a stub element's tree. */
const textOf = (node: unknown): string =>
  typeof node === 'string' ? node : [(node as { textContent?: string }).textContent, ...((node as { children?: unknown[] }).children ?? []).map(textOf)].join(' ');

test('hub Mini App shows a task page with its brief while nobody holds it', async () => {
  const { byId } = await runApp(initData(), '#/task/WRK-03');
  assert.equal(byId('error').textContent, '');
  assert.equal(byId('view-home').hidden, true);
  const text = textOf(byId('view-task'));
  assert.match(text, /Waiting for reservation/);
  assert.match(text, /Domain Posture/);
  assert.match(text, /Reserve this task/);
});

const click = (node: unknown) => (node as { listeners: Record<string, (e: unknown) => void> }).listeners.click!({});

test('hub Mini App splits the cards into in-progress and open', async () => {
  const held = { sha: 's', r: { id: 'WRK-03', github: 'ada', status: 'reserved' } };
  const { byId } = await runApp(initData(), '', { 'WRK-03.json': held });
  let text = textOf(byId('catalog-list'));
  assert.match(text, /WRK-03 · BGT207/);
  assert.match(text, /@ada/);
  assert.ok(!text.includes('WRK-01 · '));
  assert.equal(byId('seg-progress').textContent, 'In progress (1)');
  click(byId('seg-open'));
  text = textOf(byId('catalog-list'));
  assert.match(text, /WRK-01 · BGT207/);
  assert.ok(!text.includes('WRK-03 · '));
});

test('hub Mini App offers to connect a Cloudflare account while none is stored', async () => {
  const { byId } = await runApp(initData(), '#/cloudflare');
  assert.equal(byId('error').textContent, '');
  assert.equal(byId('view-cloudflare').hidden, false);
  assert.equal(byId('cf-form').hidden, false);
  assert.equal(byId('cf-disconnect').hidden, true);
});

test('hub Mini App shows the Admin tab only to an admin', async () => {
  const admin = await runApp(initData(), '#/admin', {}, '42');
  assert.equal(admin.byId('tab-admin').hidden, false);
  assert.equal(admin.byId('view-admin').hidden, false);
  const other = await runApp(initData(), '#/admin', {}, '7');
  assert.equal(other.byId('tab-admin').hidden, true);
  assert.equal(other.byId('view-admin').hidden, true);
  assert.equal(other.byId('view-home').hidden, false);
});
