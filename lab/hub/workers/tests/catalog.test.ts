import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basics, createBot, handleMessage, type BotContext } from '@workers-lab/engine';
import { fetchPrCiStatus, itemsOf, loadCatalog, loadContributors, loadTask, TASKS } from '../catalog';
import { hubModule, runHubCron } from '../module';
import { hubRceWatch, pollForHub } from '../rce';
import { fakeCore, fakeMessage } from '../../../../workers-engine/tests/fixtures/telegram';
import { cacheDb } from './fake-d1';

function fakeKv() {
  const m = new Map<string, string>();
  return {
    async get(k: string, type?: string) { const v = m.get(k); return v === undefined ? null : type === 'json' ? JSON.parse(v) : v; },
    async put(k: string, v: string) { m.set(k, v); },
  } as unknown as KVNamespace;
}

async function withFetch<T>(handler: (url: string) => Response, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request) => handler(String(u))) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = real; }
}

const github = (url: string) => {
  if (url.endsWith('/commits/master')) return new Response('abc123');
  if (url.includes('/contents/reservations')) {
    return Response.json([{ name: '_schema.json', sha: 's', type: 'file' }, { name: 'WRK-01.json', sha: '1', type: 'file' }]);
  }
  if (url.endsWith('/abc123/reservations/WRK-01.json')) return Response.json({ id: 'WRK-01', github: 'octocat', status: 'reserved', date: '2026-12-18' });
  return new Response('no', { status: 404 });
};

test('hub catalog lists every task and applies reservations from master', async () => {
  const { live, items } = await withFetch(github, () => loadCatalog({ DB: cacheDb() }));
  assert.equal(live, true);
  assert.equal(items.length, TASKS.length);
  assert.ok(items.length >= 20);
  assert.deepEqual([items.find((i) => i.id === 'WRK-01')?.status, items.find((i) => i.id === 'WRK-01')?.github], ['reserved', 'octocat']);
  assert.equal(items.find((i) => i.id === 'WRK-02')?.status, 'available');
});

test('an own-idea track stays open and lists everyone who joined', async () => {
  const names = ['WRK-30.json', 'WRK-30-hubot.json', 'WRK-30-imposter.json'];
  const { items } = await withFetch((url) => {
    if (url.endsWith('/commits/master')) return new Response('abc123');
    if (url.includes('/contents/reservations')) return Response.json(names.map((name, i) => ({ name, sha: String(i), type: 'file' })));
    const user = url.includes('hubot') ? 'hubot' : 'octocat';
    return Response.json({ id: 'WRK-30', github: user, status: 'reserved', date: '2026-12-18' });
  }, () => loadCatalog({ DB: cacheDb() }));
  const track = items.find((i) => i.id === 'WRK-30')!;
  assert.equal(track.status, 'available');
  // a file named after somebody else is not accepted
  assert.deepEqual(track.takers?.map((t) => t.github).sort(), ['hubot', 'octocat']);
  assert.deepEqual(itemsOf(items, 'OctoCat').map((i) => [i.id, i.status]), [['WRK-30', 'reserved']]);
});

const everything = (url: string) => {
  if (url.includes('/contributors')) {
    return Response.json([{ login: 'keyvanarasteh', type: 'User', contributions: 9 }, { login: 'dependabot[bot]', type: 'Bot', contributions: 3 }]);
  }
  if (url.endsWith('/catalog/catalog.json')) {
    return Response.json({ bots: [{ id: 'WRK-00', slug: 'rce-watch', name: 'RCE Watch', author: { github: 'keyvanarasteh' }, videoUrl: 'javascript:alert(1)' }] });
  }
  return github(url);
};

test('a task page carries the brief, its holders and what was built', async () => {
  const env = { DB: cacheDb() };
  await withFetch(everything, async () => {
    const held = await loadTask(env, 'WRK-01');
    assert.deepEqual([held?.reservations[0]?.github, held?.reservations[0]?.date, held?.bots.length], ['octocat', '2026-12-18', 0]);
    const built = await loadTask(env, 'WRK-00');
    assert.equal(built?.bots[0]?.slug, 'rce-watch');
    assert.equal(built?.bots[0]?.videoUrl, undefined);
    assert.equal(await loadTask(env, 'WRK-99'), null);
  });
});

test('contributors are people with commits or a reservation, the maintainer first', async () => {
  const { live, people } = await withFetch(everything, () => loadContributors({ DB: cacheDb() }));
  assert.equal(live, true);
  assert.deepEqual(people.map((p) => [p.github, p.maintainer, p.commits, p.tasks.length]), [['keyvanarasteh', true, 9, 0], ['octocat', false, 0, 1]]);
});

test('hub catalog never shows a task as free when GitHub cannot be read', async () => {
  const { live, items } = await withFetch(() => new Response('limited', { status: 403 }), () => loadCatalog({ DB: cacheDb() }));
  assert.equal(live, false);
  assert.equal(items.some((i) => i.status === 'available'), false);
});

test('hub catalog keeps the snapshot in D1 and does not read GitHub again while it is fresh', async () => {
  const DB = cacheDb();
  await withFetch(github, () => loadCatalog({ DB }));
  const { live, items } = await withFetch(() => new Response('down', { status: 500 }), () => loadCatalog({ DB }));
  assert.equal(live, true);
  assert.equal(items.find((i) => i.id === 'WRK-01')?.status, 'reserved');
});

test('hub catalog still answers when the cache database fails', async () => {
  const DB = { prepare() { throw new Error('D1 down'); } } as unknown as D1Database;
  const { live, items } = await withFetch(github, () => loadCatalog({ DB }));
  assert.equal(live, true);
  assert.equal(items.find((i) => i.id === 'WRK-01')?.status, 'reserved');
});

test('/tasks sends all ids and /status finds the reservation', async () => {
  const bot = createBot([basics, hubModule, hubRceWatch]);
  const { core, api } = fakeCore({ CACHE: fakeKv(), DB: cacheDb() });
  await withFetch(github, async () => {
    await handleMessage(bot.registry, fakeMessage('/tasks'), { ...core, bot });
    await handleMessage(bot.registry, fakeMessage('/status octocat'), { ...core, bot });
  });
  const all = api.sent().map((p) => String(p.text)).join('\n');
  for (const t of TASKS) assert.match(all, new RegExp(t.id));
  assert.match(all, /Status for @octocat[\s\S]*WRK-01/);
});

test('fetchPrCiStatus returns passing, failing, pending, or null', async () => {
  await withFetch(
    (url) => {
      if (url.endsWith('/pulls/42')) return Response.json({ head: { sha: 'abc123' } });
      if (url.endsWith('/commits/abc123/check-runs')) {
        return Response.json({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
      }
      return new Response('nope', { status: 404 });
    },
    async () => {
      assert.equal(await fetchPrCiStatus('keyvanarasteh/workers-lab', 'https://github.com/keyvanarasteh/workers-lab/pull/42'), 'passing');
    },
  );
  await withFetch(
    () => new Response('down', { status: 500 }),
    async () => {
      assert.equal(await fetchPrCiStatus('keyvanarasteh/workers-lab', 'https://github.com/keyvanarasteh/workers-lab/pull/42'), null);
    },
  );
});

test('rce-watch: the first poll records silently, a new advisory is queued', async () => {
  const queued: string[] = [];
  const { core } = fakeCore({ CACHE: fakeKv() });
  const c: BotContext = { ...core, enqueue: async (name) => { queued.push(name); } };
  const feed = (ids: string[]) => () =>
    Response.json({ vulnerabilities: ids.map((cveID) => ({ cveID, vulnerabilityName: 'Remote code execution' })) });
  await withFetch(feed(['CVE-2026-0001']), () => pollForHub(c));
  assert.deepEqual(queued, []);
  await withFetch(feed(['CVE-2026-0002', 'CVE-2026-0001']), () => pollForHub(c));
  assert.deepEqual(queued, ['notify']);
});

test('the single hub cron runs cleanup at 03 UTC', async () => {
  const queued: string[] = [];
  const { core } = fakeCore({ CACHE: fakeKv() });
  await runHubCron({ ...core, enqueue: async (name) => { queued.push(name); } }, 3);
  assert.deepEqual(queued, ['cleanup']);
});
