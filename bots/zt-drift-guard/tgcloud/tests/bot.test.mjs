import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { db, reset, sent } from '../../../../workers-engine-tgcloud/testing/register.mjs';

const { bot } = await import('../tgcloud/lib/config.js');
const { users } = await import('../tgcloud/schema.js');
const { default: getProfile } = await import('../tgcloud/endpoints/getProfile.js');
const { default: cleanup } = await import('../tgcloud/tasks/cleanup.js');

beforeEach(reset);

const msg = (text) => ({ text, from: { id: 7, first_name: '<Ada>' }, chat: { id: 7, type: 'private' } });

test('/ping escapes the name, remembers the user, and /forget deletes them', async () => {
  await bot.message(msg('/ping'));
  assert.equal(sent()[0].text, 'Alive: <b>&lt;Ada&gt;</b>');
  assert.equal(await db.$count(users), 1);
  assert.equal((await getProfile({}, { initData: { user: { id: 7, first_name: 'Ada' } } })).name, 'Ada');

  await bot.callbackQuery({ id: 'q', data: 'forget:confirm', from: { id: 7 } });
  assert.equal(await db.$count(users), 0);
});

test('cleanup removes users not seen for 180 days', async () => {
  await db.insert(users).values([{ userId: 1, seenAt: 0 }, { userId: 2, seenAt: Math.floor(Date.now() / 1000) }]).run();
  await cleanup();
  assert.equal(await db.$count(users), 1);
});
