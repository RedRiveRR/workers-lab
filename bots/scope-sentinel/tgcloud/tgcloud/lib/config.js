import { db } from 'sdk';
import { eq } from 'sdk/db';
import { users } from '../schema.js';
import { createBot } from './engine/bot.js';
import { escapeHtml } from './engine/format.js';

const now = () => Math.floor(Date.now() / 1000);

export const commands = {
  ping: {
    description: 'Check that the bot is alive',
    run: ({ message, reply }) => reply(`Alive: <b>${escapeHtml(message.from.first_name)}</b>`),
  },
};

export const bot = createBot({
  title: 'Template bot',
  commands,
  privacyLines: ['Your Telegram user id, first name and the time you last used the bot, deleted after 180 days.'],
  forgetHooks: [(userId) => db.delete(users).where(eq(users.userId, userId)).run()],
  onMessage: async ({ from }) => {
    const row = { firstName: from.first_name ?? null, seenAt: now() };
    await db.insert(users).values({ userId: from.id, ...row }).onConflictDoUpdate({ target: users.userId, set: row }).run();
  },
});
