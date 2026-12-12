import {
  adminOnly, defineEndpoint, defineModule, escapeHtml, guarded, log, nowSec, TelegramError, UserError,
  type BotContext, type EndpointContext, type TaskContext,
} from '@workers-lab/engine';
import { fetchKevAdvisories, type Advisory } from './feeds';
import { en, tr } from './locales';

const LATEST_KEY = 'rce:latest';
const SEEN_PREFIX = 'rce:seen:';
const SEEN_TTL_SEC = 30 * 86_400;

export function parseMinCvss(raw: string): number {
  if (!raw.trim()) return 9.0;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0 || n > 10) throw new UserError('CVSS threshold must be between 0.0 and 10.0.');
  return Math.round(n * 10) / 10;
}

async function readLatest(cache: KVNamespace): Promise<Advisory[]> {
  const raw = await cache.get(LATEST_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Advisory[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** KV allows 1,000 writes a day for the whole account: a refused write is logged and the poll goes on. */
async function tryPut(cache: KVNamespace, key: string, value: string): Promise<boolean> {
  try {
    await cache.put(key, value, { expirationTtl: SEEN_TTL_SEC });
    return true;
  } catch (e) {
    log('warn', 'rce-watch cache write failed', { key, error: String(e) });
    return false;
  }
}

export async function pollSources(c: BotContext): Promise<void> {
  const items = await fetchKevAdvisories(15);
  if (!items.length) return;
  await tryPut(c.env.CACHE, LATEST_KEY, JSON.stringify(items));
  for (const item of items) {
    const key = `${SEEN_PREFIX}${item.id}`;
    if (await c.env.CACHE.get(key)) continue;
    // unmarked means not queued: the next poll sends it once, instead of every poll sending it again
    if (await tryPut(c.env.CACHE, key, '1')) await c.enqueue('notify', item);
  }
}

/** The free plan allows 50 subrequests per invocation, so one run alerts one batch of chats. */
const ALERT_BATCH = 25;

/** Alerts one batch, then queues itself with a cursor until every subscribed chat has the advisory. */
export async function sendAlert(input: unknown, c: TaskContext): Promise<void> {
  const { cursor, ...item } = (input ?? {}) as Advisory & { cursor?: number };
  if (!item.id) return;
  const { results } = await c.env.DB.prepare(
    'SELECT chat_id FROM rce_subscriptions WHERE min_cvss <= ? AND chat_id > ? ORDER BY chat_id LIMIT ?',
  )
    .bind(item.cvss ?? 0, cursor ?? Number.MIN_SAFE_INTEGER, ALERT_BATCH)
    .all<{ chat_id: number }>();
  const text =
    `<b>${escapeHtml(item.id)}</b> (${escapeHtml(item.source)}, CVSS ${item.cvss})\n` +
    `${escapeHtml(item.title)}\n` +
    `<a href="${escapeHtml(item.url)}">Advisory</a>`;

  let last = cursor ?? Number.MIN_SAFE_INTEGER;
  for (const row of results) {
    try {
      await c.api.sendMessage({ chat_id: row.chat_id, text, parse_mode: 'HTML' });
    } catch (err) {
      if (err instanceof TelegramError && err.retryAfter) {
        // flood control: go on from this same chat, later
        await c.enqueue('notify', { ...item, cursor: last }, { delay: err.retryAfter });
        return;
      }
      log('warn', 'rce-watch alert failed', { chatId: row.chat_id, error: String(err) });
    }
    last = row.chat_id;
  }
  if (results.length === ALERT_BATCH) await c.enqueue('notify', { ...item, cursor: last }, { delay: 1 });
}

const getLatest = defineEndpoint('latest', async (_input: Record<string, unknown>, c: EndpointContext) => {
  return { advisories: await readLatest(c.env.CACHE) };
});

export default defineModule({
  name: 'rce-watch',
  commands: [
    { command: 'cves', description: { tr: 'Son RCE uyarılarını listele', en: 'List latest RCE advisories' } },
    { command: 'subscribe', description: { tr: 'Bu sohbeti uyarılara ekle', en: 'Subscribe this chat to alerts' }, admin: true },
    { command: 'unsubscribe', description: { tr: 'Bu sohbeti uyarılardan çıkar', en: 'Unsubscribe this chat from alerts' }, admin: true },
  ],
  locales: { tr, en },
  register(r) {
    r.onCommand('cves', async (c) => {
      const list = await readLatest(c.env.CACHE);
      if (!list.length) return c.reply(c.t('cves_empty'));
      const top = list.slice(0, 5);
      const lines = top.map((a) => `• <b>${escapeHtml(a.id)}</b> — ${escapeHtml(a.title)}`);
      const kb = top.map((a) => [{ text: a.id, data: `cve:${a.id}` }]);
      return c.replyWithKeyboard(`${c.t('cves_title')}\n\n${lines.join('\n')}`, kb);
    });

    r.onCallbackPrefix('cve:', async (c, { rest }) => {
      const list = await readLatest(c.env.CACHE);
      const item = list.find((a) => a.id === rest);
      if (!item) return c.answer(c.t('cve_not_found'), { show_alert: true });
      await c.answer();
      return c.reply(
        `<b>${escapeHtml(item.id)}</b> (${escapeHtml(item.source)}, CVSS ${item.cvss})\n` +
        `${escapeHtml(item.title)}\n` +
        `<a href="${escapeHtml(item.url)}">NVD</a>`,
      );
    });

    r.onCommand('subscribe', guarded(adminOnly(), async (c, cmd) => {
      if (c.chatId == null) throw new UserError('Chat required.');
      const cvss = parseMinCvss(cmd.args);
      await c.env.DB.prepare(
        'INSERT INTO rce_subscriptions (chat_id, min_cvss, created_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(chat_id) DO UPDATE SET min_cvss = excluded.min_cvss',
      ).bind(c.chatId, cvss, nowSec()).run();
      return c.reply(c.t('sub_ok', { cvss: cvss.toFixed(1) }));
    }));

    r.onCommand('unsubscribe', guarded(adminOnly(), async (c) => {
      if (c.chatId == null) throw new UserError('Chat required.');
      await c.env.DB.prepare('DELETE FROM rce_subscriptions WHERE chat_id = ?').bind(c.chatId).run();
      return c.reply(c.t('unsub_ok'));
    }));
  },
  schedules: {
    '0 */12 * * *': pollSources,
  },
  tasks: {
    notify: sendAlert,
  },
  endpoints: {
    latest: getLatest,
  },
  privacy: {
    tr: 'rce-watch yalnızca abone olan sohbet kimliğini ve CVSS eşiğini saklar.',
    en: 'rce-watch stores only subscribed chat IDs and CVSS thresholds.',
  },
  async forget(db, userId) {
    await db.prepare('DELETE FROM rce_subscriptions WHERE chat_id = ?').bind(userId).run();
  },
});
