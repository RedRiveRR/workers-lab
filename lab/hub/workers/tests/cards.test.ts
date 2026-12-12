import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Env, TaskContext } from '@workers-lab/engine';
import { isCardWorkflow, listCards, prCard, queuePost, receiveCard, titleLines, type CardEnv } from '../cards';
import { hubModule } from '../module';
import { fakeCore } from '../../../../workers-engine/tests/fixtures/telegram';
import { cacheDb } from './fake-d1';

const REPO = 'keyvanarasteh/workers-lab';
const realFetch = globalThis.fetch;
/** puts the real fetch back after a test that stubbed the network */
const restore = () => {
  globalThis.fetch = realFetch;
};

const b64 = (value: ArrayBuffer | string) =>
  Buffer.from(typeof value === 'string' ? value : new Uint8Array(value)).toString('base64url');

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
) as CryptoKeyPair;
const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' };

async function token(overrides: Record<string, unknown> = {}) {
  const claims = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: 'workers-lab-hub',
    exp: Math.floor(Date.now() / 1000) + 300,
    repository: REPO,
    workflow_ref: `${REPO}/.github/workflows/cards.yml@refs/heads/master`,
    ...overrides,
  };
  const data = `${b64(JSON.stringify({ alg: 'RS256', kid: 'k1' }))}.${b64(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(data));
  return `Bearer ${data}.${b64(signature)}`;
}

/** GitHub's keys, and Telegram answering with `status`. Returns what was uploaded to Telegram. */
function stubNetwork(status = 200) {
  const uploads: { method: string; form: FormData }[] = [];
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (input.endsWith('/.well-known/jwks')) return Response.json({ keys: [jwk] });
    uploads.push({ method: input.split('/').pop()!, form: init!.body as FormData });
    return new Response('{}', { status });
  }) as unknown as typeof fetch;
  return uploads;
}

function setup() {
  const queued: { input: Record<string, unknown>; options?: { delaySeconds?: number } }[] = [];
  const env = {
    DB: cacheDb(),
    TELEGRAM_BOT_TOKEN: 'test-token',
    TASKS: { send: async (msg: { input: Record<string, unknown> }, options?: { delaySeconds?: number }) => { queued.push({ ...msg, options }); } },
  } as unknown as CardEnv;
  const card = {
    key: 'pr:1:opened:x',
    template: 'pr' as const,
    props: { number: '1' },
    post: { chatId: -100, threadId: 6, text: 'PR opened', silent: true },
  };
  return { env, queued, card };
}

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const upload = async (env: CardEnv, key: string, auth?: string) =>
  receiveCard(new Request(`https://x/m/hub/card?key=${key}`, { method: 'POST', body: png, headers: { authorization: auth ?? (await token()) } }), env);

async function runTask(env: CardEnv, input: unknown) {
  const { core, api } = fakeCore();
  const ctx = { env: { ...core.env, DB: env.DB } as Env, api, sessions: core.sessions, bot: core.bot,
    task: { name: 'sendTopicAlert', enqueuedAt: 0, attempts: 1 }, enqueue: async () => {}, waitUntil: () => {} } as unknown as TaskContext;
  await hubModule.tasks!.sendTopicAlert(input, ctx);
  return api;
}

test('cards: only the master cards workflow of this repository may hand one in', async () => {
  stubNetwork();
  assert.equal(await isCardWorkflow(await token(), REPO), true);
  for (const wrong of [
    { aud: 'other' }, { repository: 'x/y' }, { exp: 1 },
    { workflow_ref: `${REPO}/.github/workflows/cards.yml@refs/pull/1/merge` },
    { workflow_ref: `${REPO}/.github/workflows/ci.yml@refs/heads/master` },
  ]) {
    assert.equal(await isCardWorkflow(await token(wrong), REPO), false, JSON.stringify(wrong));
  }
  const forged = (await token()).slice(0, -6) + 'AAAAAA';
  assert.equal(await isCardWorkflow(forged, REPO), false);
  assert.equal(await isCardWorkflow(null, REPO), false);
  const { env } = setup();
  assert.equal((await listCards(new Request('https://x/m/hub/card'), env)).status, 401);
  restore();
});

test('cards: the card is sent with the post once, and the delayed text then does nothing', async () => {
  const uploads = stubNetwork();
  const { env, queued, card } = setup();
  await queuePost(env, card, 240);
  assert.equal(queued[0]!.options!.delaySeconds, 240);

  const listed = await listCards(new Request('https://x/m/hub/card', { headers: { authorization: await token() } }), env);
  assert.deepEqual(await listed.json(), { cards: [{ key: card.key, template: 'pr', props: { number: '1' } }] });

  assert.deepEqual(await (await upload(env, card.key)).json(), { ok: true, sent: true });
  assert.deepEqual(await (await upload(env, card.key)).json(), { ok: true, sent: false });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]!.method, 'sendPhoto');
  assert.equal(uploads[0]!.form.get('caption'), 'PR opened');
  assert.equal(uploads[0]!.form.get('disable_notification'), 'true');
  assert.equal(uploads[0]!.form.get('message_thread_id'), '6');

  const api = await runTask(env, queued[0]!.input);
  assert.equal(api.sent('sendMessage').length, 0);
  restore();
});

test('cards: without a card, or when Telegram refuses it, the text still goes out', async () => {
  stubNetwork(400);
  const { env, queued, card } = setup();
  await queuePost(env, card, 240);
  assert.equal((await upload(env, card.key)).status, 502);
  const api = await runTask(env, queued[0]!.input);
  assert.equal(api.sent('sendMessage').length, 1);
  restore();
});

test('cards: values are cut to fit and carry no mentions or student numbers', () => {
  const lines = titleLines(`reserve: ${'word '.repeat(30)}`);
  assert.ok(Array.from(String(lines.title_line1)).length <= 50);
  assert.ok(Array.from(String(lines.title_line2)).length <= 50);
  assert.ok(String(lines.title_line2).endsWith('…'));
  const card = prCard({ number: 1, title: 'reserve: WPT-04 by @bob 220102001', user: { login: 'x' } }, 'opened', new Date(0));
  assert.equal(card.template, 'reservation');
  assert.equal(card.props.kind_label, 'RESERVED');
  assert.ok(!/@bob|220102001/.test(JSON.stringify(card.props)));
});

test('cards: a card that comes after the text replaces it, silently and once', async () => {
  const uploads = stubNetwork();
  const { env, queued, card } = setup();
  await queuePost(env, { ...card, post: { ...card.post, silent: false } }, 3600);
  const api = await runTask(env, queued[0]!.input); // the workflow was late: the text went out
  assert.equal(api.sent('sendMessage').length, 1);

  const listed = await listCards(new Request('https://x/m/hub/card', { headers: { authorization: await token() } }), env);
  assert.equal(((await listed.json()) as { cards: unknown[] }).cards.length, 1);
  assert.deepEqual(await (await upload(env, card.key)).json(), { ok: true, sent: true });
  assert.deepEqual(uploads.map((u) => u.method), ['sendPhoto', 'deleteMessage']);
  assert.equal(uploads[0]!.form.get('disable_notification'), 'true');
  assert.ok(Number(uploads[1]!.form.get('message_id')) > 0);

  assert.deepEqual(await (await upload(env, card.key)).json(), { ok: true, sent: false });
  assert.equal(uploads.length, 2);
  restore();
});

test('cards: a refused replacement leaves the text in place for the next run', async () => {
  const uploads = stubNetwork(400);
  const { env, queued, card } = setup();
  await queuePost(env, card, 240);
  await runTask(env, queued[0]!.input);
  assert.equal((await upload(env, card.key)).status, 502);
  assert.ok(!uploads.some((u) => u.method === 'deleteMessage'));
  const listed = await listCards(new Request('https://x/m/hub/card', { headers: { authorization: await token() } }), env);
  assert.equal(((await listed.json()) as { cards: unknown[] }).cards.length, 1);
  restore();
});
