import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { db, kv, onFetch, queued, reset, sent } from '../../../../workers-engine-tgcloud/testing/register.mjs';

const { bot } = await import('../tgcloud/lib/config.js');
const { CATALOG_URL, TASKS_URL, mergeCatalog } = await import('../tgcloud/lib/catalog.js');
const { hubTasks, hubWatches } = await import('../tgcloud/schema.js');
const { default: refreshCatalog } = await import('../tgcloud/tasks/refreshCatalog.js');
const { default: hubCatalog } = await import('../tgcloud/endpoints/hubCatalog.js');

beforeEach(reset);

const taskFile = JSON.parse(readFileSync(new URL('../../../../tasks/tasks.json', import.meta.url)));
const catalog = { bots: [{ id: 'WRK-00', author: { github: 'keyvanarasteh' } }], reservations: [{ id: 'WRK-01', github: 'octocat', status: 'reserved' }] };
const msg = (text) => ({ text, from: { id: 10 }, chat: { id: 10, type: 'private' } });

test('mergeCatalog keeps every task and marks the taken ones', () => {
  const rows = mergeCatalog(taskFile, catalog);
  assert.equal(rows.length, taskFile.tasks.length);
  assert.equal(rows.find((t) => t.id === 'WRK-00').status, 'example');
  assert.equal(rows.find((t) => t.id === 'WRK-01').github, 'octocat');
  assert.equal(rows.find((t) => t.id === 'WRK-02').status, 'available');
});

test('an empty catalog queues one refresh, then /tasks lists everything', async () => {
  await bot.message(msg('/tasks'));
  await bot.message(msg('/tasks'));
  assert.match(sent()[0].text, /Try again/);
  assert.deepEqual(queued.map((q) => q.name), ['refreshCatalog']);

  onFetch((url) => (url === TASKS_URL ? taskFile : url === CATALOG_URL ? catalog : undefined));
  await refreshCatalog();
  await refreshCatalog();
  assert.equal(await db.$count(hubTasks), taskFile.tasks.length);

  await bot.message(msg('/tasks'));
  const listing = sent().slice(2);
  assert.ok(listing.every((m) => m.text.length <= 4000));
  assert.match(listing.map((m) => m.text).join('\n'), /WPT-20/);
});

test('a failed download keeps the old catalog', async () => {
  await db.insert(hubTasks).values(mergeCatalog(taskFile, catalog)).run();
  onFetch(() => undefined);
  await assert.rejects(refreshCatalog, /404/);
  assert.equal(await db.$count(hubTasks), taskFile.tasks.length);
});

test('/github, /status, the endpoint and /forget', async () => {
  await db.insert(hubTasks).values(mergeCatalog(taskFile, catalog)).run();
  await bot.message(msg('/github @octocat'));
  await bot.message(msg('/status'));
  assert.match(sent()[1].text, /WRK-01/);
  assert.equal((await hubCatalog({}, { initData: { user: { id: 10 } } })).github, 'octocat');

  await bot.callbackQuery({ id: 'q', data: 'forget:confirm', from: { id: 10 } });
  assert.equal(await db.$count(hubWatches), 0);
});

test('/refresh is closed to non-admins', async () => {
  await bot.message(msg('/refresh'));
  assert.equal(sent()[0].text, 'Admins only.');
  await kv.set('admin:ids', [10]);
  await bot.message(msg('/refresh'));
  assert.equal(queued.length, 1);
});

test('mergeCatalog keeps an own-idea track open and names everyone on it', () => {
  const [row] = mergeCatalog(
    { tasks: [{ id: 'WRK-30', course: 'BGT207', title: 'Own idea', goal: 'g', open: true }] },
    { reservations: [{ id: 'WRK-30', github: 'a', status: 'reserved' }, { id: 'WRK-30', github: 'b', status: 'reserved' }] },
  );
  assert.deepEqual([row.status, row.github], ['open', 'a, @b']);
});
