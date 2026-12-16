import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cache, calls, kv, reset, sent } from '../testing/register.mjs';

const { chunkLines, escapeHtml } = await import('../tgcloud/lib/format.js');
const { inlineKeyboard, utf8Length } = await import('../tgcloud/lib/keyboard.js');
const { UserError, requireInt, requireText, requireUrl } = await import('../tgcloud/lib/validate.js');
const { rateLimit } = await import('../tgcloud/lib/ratelimit.js');
const { isAdmin } = await import('../tgcloud/lib/admin.js');
const { createBot } = await import('../tgcloud/lib/bot.js');
const { runSetup } = await import('../tgcloud/lib/setup.js');

beforeEach(reset);

const msg = (text, id = 42) => ({ text, from: { id }, chat: { id, type: 'private' } });

test('format: escapes HTML and never cuts a line', () => {
  assert.equal(escapeHtml('<b>"a&b"</b>'), '&lt;b&gt;&quot;a&amp;b&quot;&lt;/b&gt;');
  assert.deepEqual(chunkLines(['aaa', 'bbb', 'cc'], 7), ['aaa\nbbb', 'cc']);
});

test('keyboard: enforces 64 bytes of UTF-8, not 64 characters', () => {
  assert.equal(utf8Length('aç€😀'), 10);
  assert.equal(inlineKeyboard([[{ text: 'OK', data: 'ok:1' }]]).inline_keyboard[0][0].callback_data, 'ok:1');
  assert.throws(() => inlineKeyboard([[{ text: 'x', data: 'ç'.repeat(33) }]]), /64 bytes/);
});

test('validate: rejects bad text, URL and integer', () => {
  assert.equal(requireText('  hi  ', 1, 10), 'hi');
  assert.throws(() => requireText(''), UserError);
  assert.equal(requireUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  for (const bad of ['ftp://example.com', 'https://user@example.com', 'https://', 'javascript:alert(1)']) {
    assert.throws(() => requireUrl(bad), UserError, bad);
  }
  assert.equal(requireInt('5', 1, 10), 5);
  assert.throws(() => requireInt('', 0, 10), UserError);
});

test('ratelimit: blocks over the limit and when the store fails', async () => {
  assert.equal(await rateLimit('u1', 1), true);
  assert.equal(await rateLimit('u1', 1), false);
  const incr = cache.incr;
  cache.incr = async () => { throw new Error('UNAVAILABLE'); };
  assert.equal(await rateLimit('u2', 1), false);
  cache.incr = incr;
});

test('admin: closed until setup stores ids', async () => {
  assert.equal(await isAdmin(42), false);
  await runSetup({ adminIds: [42, -1, '7'] }, { ping: { description: 'Ping' } });
  assert.equal(await isAdmin(42), true);
  assert.deepEqual(kv.map.get('admin:ids'), [42]);
  assert.deepEqual(calls[0][1].commands.map((c) => c.command), ['ping', 'privacy', 'forget']);
});

test('bot: help, privacy, forget confirmation and UserError replies', async () => {
  const forgotten = [];
  const bot = createBot({
    privacyLines: ['Custom line'],
    forgetHooks: [async (id) => forgotten.push(id)],
    commands: { bad: { description: 'Fails', run: () => { throw new UserError('a <b> c'); } } },
  });

  await bot.message(msg('/help'));
  await bot.message(msg('/privacy'));
  await bot.message(msg('/forget'));
  await bot.message(msg('/bad'));
  await bot.message(msg('/toString'));
  await bot.message(msg('hello'));

  const out = sent();
  assert.match(out[0].text, /\/bad — Fails/);
  assert.match(out[1].text, /Custom line/);
  assert.equal(out[2].reply_markup.inline_keyboard[0][0].callback_data, 'forget:confirm');
  assert.equal(out[3].text, 'a &lt;b&gt; c');
  assert.match(out[4].text, /Unknown command/);
  assert.equal(out.length, 5);

  await bot.callbackQuery({ id: 'q1', data: 'forget:confirm', from: { id: 42 } });
  assert.deepEqual(forgotten, [42]);
  assert.equal(calls.at(-1)[0], 'answerCallbackQuery');
});

test('bot: a flood gets one warning per window, not one reply per message', async () => {
  const bot = createBot({ commands: { ping: { description: 'Ping', run: ({ reply }) => reply('pong') } } });
  for (let i = 0; i < 30; i++) await bot.message(msg('/ping'));
  const out = sent();
  assert.equal(out.filter((m) => m.text === 'pong').length, 20);
  assert.equal(out.filter((m) => /Too many requests/.test(m.text)).length, 1);
  assert.equal(out.length, 21);
});

test('bot: the warning comes back with the next window, and a failing store stays silent', async () => {
  const bot = createBot({ commands: { ping: { description: 'Ping', run: ({ reply }) => reply('pong') } } });
  for (let i = 0; i < 25; i++) await bot.message(msg('/ping'));
  cache.map.clear(); // the window ends: the message counter expires
  for (let i = 0; i < 25; i++) await bot.message(msg('/ping'));
  assert.equal(sent().filter((m) => /Too many requests/.test(m.text)).length, 2);

  reset();
  const incr = cache.incr;
  cache.incr = async () => { throw new Error('UNAVAILABLE'); };
  for (let i = 0; i < 5; i++) await bot.message(msg('/ping'));
  cache.incr = incr;
  assert.equal(sent().length, 0);
});
