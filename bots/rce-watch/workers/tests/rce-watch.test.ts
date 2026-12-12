import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basics, createBot, handleMessage, TelegramError, type TaskContext } from '@workers-lab/engine';
import { fakeCore, fakeMessage } from '../../../../workers-engine/tests/fixtures/telegram';
import rceWatch, { parseMinCvss, pollSources, sendAlert } from '../module';
import { isRceAdvisory } from '../feeds';

test('rce-watch: parseMinCvss validates range and rejects invalid thresholds', () => {
  assert.equal(parseMinCvss(''), 9.0);
  assert.equal(parseMinCvss('7.5'), 7.5);
  assert.throws(() => parseMinCvss('11'), /between 0.0 and 10.0/);
  assert.throws(() => parseMinCvss('abc'), /between 0.0 and 10.0/);
});

test('rce-watch: isRceAdvisory matches RCE keywords', () => {
  assert.equal(isRceAdvisory('Pre-auth remote code execution in Foo'), true);
  assert.equal(isRceAdvisory('OS command injection in Bar'), true);
  assert.equal(isRceAdvisory('Minor CSS alignment issue'), false);
});

test('rce-watch: /cves reads cached advisories and /subscribe refuses non-admin', async () => {
  const bot = createBot([basics, rceWatch]);
  const { core, api, db } = fakeCore();
  const sample = [{
    id: 'CVE-2026-0001',
    title: 'Remote code execution in Edge Demo',
    source: 'cisa-kev',
    cvss: 9.8,
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-0001',
    publishedAt: '2026-12-12',
  }];
  const botCore = {
    ...core,
    bot,
    env: {
      ...core.env,
      CACHE: {
        async get(k: string) { return k === 'rce:latest' ? JSON.stringify(sample) : null; },
        async put() {},
      } as unknown as KVNamespace,
    },
  };

  await handleMessage(bot.registry, fakeMessage('/cves'), botCore);
  await handleMessage(bot.registry, fakeMessage('/subscribe 9.0'), botCore);

  const texts = api.sent().map((p) => String(p.text));
  assert.match(texts[0] ?? '', /CVE-2026-0001/);
  assert.match(texts[1] ?? '', /admins/i);
  assert.equal(db.statements.some((s) => /INSERT INTO rce_subscriptions/.test(s.sql)), false);
});

test('rce-watch: forget deletes chat subscription', async () => {
  const db = fakeCore().db;
  await rceWatch.forget?.(db as unknown as D1Database, 42);
  assert.ok(db.statements.some((s) => /DELETE FROM rce_subscriptions/.test(s.sql) && s.binds[0] === 42));
});

test('rce-watch: a refused KV write neither stops the poll nor queues an unmarked advisory', async () => {
  const queued: string[] = [];
  const { core } = fakeCore();
  const stored = new Set<string>();
  const CACHE = {
    async get(k: string) { return stored.has(k) ? '1' : null; },
    async put(k: string) {
      if (k !== 'rce:seen:CVE-2026-0002') throw new Error('KV put() limit exceeded for the day.');
      stored.add(k);
    },
  } as unknown as KVNamespace;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    vulnerabilities: ['CVE-2026-0001', 'CVE-2026-0002'].map((cveID) => ({ cveID, vulnerabilityName: 'Remote code execution' })),
  })) as typeof fetch;
  try {
    await pollSources({ ...core, env: { ...core.env, CACHE }, enqueue: async (_name, input) => { queued.push((input as { id: string }).id); } });
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(queued, ['CVE-2026-0002']);
});

/** A task context over `count` subscribed chats (ids 1..count). */
function alertContext(count: number, send: (chatId: number) => void = () => {}) {
  const sent: number[] = [];
  const queued: { input: { cursor?: number }; delay?: number }[] = [];
  const chats = Array.from({ length: count }, (_, i) => ({ chat_id: i + 1 }));
  const c = {
    env: {
      DB: {
        prepare: () => ({
          bind: (_cvss: number, after: number, limit: number) => ({
            all: async () => ({ results: chats.filter((r) => r.chat_id > after).slice(0, limit) }),
          }),
        }),
      },
    },
    api: { sendMessage: async (p: { chat_id: number }) => (send(p.chat_id), sent.push(p.chat_id)) },
    enqueue: async (_name: string, input: { cursor?: number }, opts?: { delay?: number }) => void queued.push({ input, delay: opts?.delay }),
  } as unknown as TaskContext;
  return { c, sent, queued };
}

const advisory = { id: 'CVE-2026-0003', title: 'RCE', source: 'cisa-kev', cvss: 9.8, url: 'https://nvd.nist.gov/' };

test('rce-watch: alerts go out in batches of 25 until every chat has one', async () => {
  const { c, sent, queued } = alertContext(60);
  await sendAlert(advisory, c);
  for (let i = 0; i < queued.length; i++) await sendAlert(queued[i]!.input, c);
  assert.equal(queued.length, 2);
  assert.deepEqual(sent, Array.from({ length: 60 }, (_, i) => i + 1));
});

test('rce-watch: flood control continues from the same chat after the wait', async () => {
  let refused = false;
  const { c, sent, queued } = alertContext(3, (chatId) => {
    if (chatId === 2 && !refused) {
      refused = true;
      throw new TelegramError('sendMessage', 429, 'Too Many Requests', 7);
    }
  });
  await sendAlert(advisory, c);
  assert.equal(queued[0]!.delay, 7);
  await sendAlert(queued[0]!.input, c);
  assert.deepEqual(sent, [1, 2, 3]);
});
