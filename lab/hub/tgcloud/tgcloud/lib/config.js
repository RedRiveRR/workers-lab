import { db } from 'sdk';
import { eq } from 'sdk/db';
import { hubWatches } from '../schema.js';
import { requireAdmin } from './engine/admin.js';
import { createBot } from './engine/bot.js';
import { chunkLines, escapeHtml } from './engine/format.js';
import { UserError } from './engine/validate.js';
import { findTask, listTasks, requestRefresh, watchedHandle } from './catalog.js';

const MARK = { available: '🟢', open: '🟢', example: '⭐' };

function parseHandle(raw, usage) {
  const handle = raw.trim().replace(/^@/, '');
  if (!/^[a-zA-Z0-9-]{1,39}$/.test(handle)) throw new UserError(usage);
  return handle;
}

/** The catalog, or a "try again" answer while the first refresh runs. */
async function loaded() {
  const rows = await listTasks();
  if (rows.length) return rows;
  await requestRefresh();
  throw new UserError('Loading the catalog. Try again in a minute.');
}

export const commands = {
  tasks: {
    description: 'All tasks and their status',
    run: async ({ args, reply }) => {
      const course = args.trim().toUpperCase();
      const rows = (await loaded()).filter((t) => !course || t.course === course);
      if (!rows.length) throw new UserError('Usage: /tasks, /tasks BGT207 or /tasks MYO062');
      const lines = rows.map(
        (t) => `${MARK[t.status] ?? '🔒'} <code>${escapeHtml(t.id)}</code> ${escapeHtml(t.title)}${t.github ? ` — @${escapeHtml(t.github)}` : ''}`,
      );
      for (const part of chunkLines(['<b>workers-lab tasks</b> (🟢 free · 🔒 taken · ⭐ example)', '', ...lines])) {
        await reply(part);
      }
    },
  },
  task: {
    description: 'One task: /task WRK-01',
    run: async ({ args, reply }) => {
      const id = args.trim().toUpperCase();
      if (!/^(WRK|WPT)-[0-9]{2}$/.test(id)) throw new UserError('Usage: /task WRK-01 or /task WPT-01');
      await loaded();
      const t = await findTask(id);
      if (!t) throw new UserError(`There is no task ${id}. See /tasks.`);
      await reply(`<b>${escapeHtml(t.id)} — ${escapeHtml(t.title)}</b>\n${escapeHtml(t.course)} · ${escapeHtml(t.status)}${t.github ? ` (@${escapeHtml(t.github)})` : ''}\n\n${escapeHtml(t.goal)}`);
    },
  },
  github: {
    description: 'Save your GitHub username',
    run: async ({ userId, args, reply }) => {
      const githubHandle = parseHandle(args, 'Usage: /github <username>');
      await db.insert(hubWatches).values({ userId, githubHandle }).onConflictDoUpdate({ target: hubWatches.userId, set: { githubHandle } }).run();
      await reply(`Saved <b>@${escapeHtml(githubHandle)}</b>. Use /status. /forget deletes it.`);
    },
  },
  status: {
    description: 'Reservations of a GitHub user',
    run: async ({ userId, args, reply }) => {
      const saved = args.trim() ? null : await watchedHandle(userId);
      const handle = saved ?? parseHandle(args, 'Usage: /status <github-username>, or save yours with /github <username>');
      const mine = (await loaded()).filter((t) => t.github?.toLowerCase().split(', @').includes(handle.toLowerCase()));
      if (!mine.length) return reply(`No reservation found for @${escapeHtml(handle)}.`);
      await reply(`<b>Status for @${escapeHtml(handle)}</b>\n${mine.map((t) => `• <code>${escapeHtml(t.id)}</code> ${escapeHtml(t.title)} — ${escapeHtml(t.status)}`).join('\n')}`);
    },
  },
  refresh: {
    description: 'Reload the catalog (admin)',
    run: async ({ userId, reply }) => {
      await requireAdmin(userId);
      await requestRefresh();
      await reply('Catalog refresh queued.');
    },
  },
};

export const bot = createBot({
  title: 'workers-lab hub',
  commands,
  privacyLines: ['Only your GitHub username, if you save it with /github.'],
  forgetHooks: [(userId) => db.delete(hubWatches).where(eq(hubWatches.userId, userId)).run()],
});
