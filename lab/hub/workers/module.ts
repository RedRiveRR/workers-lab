import {
  adminOnly,
  defineEndpoint,
  defineModule,
  escapeHtml,
  guarded,
  isGlobalAdmin,
  json,
  ownerOnly,
  safeEqual,
  UserError,
  type BotContext,
  type EndpointContext,
  type Env,
  type TaskContext,
} from '@workers-lab/engine';
import { expireReservations, fetchPrCiStatus, itemsOf, loadBots, loadCatalog, loadContributors, loadTask, TASKS, type CatalogItem } from './catalog';
import {
  CARD_ACTIONS,
  cardDate,
  claimCard,
  listCards,
  prCard,
  queuePost,
  receiveCard,
  recordText,
  releaseCard,
  type CardEnv,
  type GroupPost,
} from './cards';
import { deleteOwnCfAccount, getOwnCfUsage, saveOwnCfAccount, type CfAccountEnv } from './cf-accounts';
import { pollForHub } from './rce';
import { buildShowcasePost, cut, hashtags, isDependencyBot, prTags, renderMarkdown, tagged, type PullRequestPayload } from './showcase';

export interface HubEnv extends Env {
  GITHUB_WEBHOOK_SECRET?: string;
  GITHUB_REPO?: string;
  GITHUB_TOKEN?: string;
  HUB_BASE_URL?: string;
  HUB_GROUP_ID?: string;
  HUB_TOPIC_ANNOUNCEMENTS?: string;
  HUB_TOPIC_PRS?: string;
  HUB_TOPIC_SHOWCASE?: string;
  HUB_TOPIC_SECURITY?: string;
}

export async function verifyGithubSignature(secret: string, body: string, header: string | null): Promise<boolean> {
  if (!secret || !header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  const expected =
    'sha256=' +
    Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  return safeEqual(expected, header);
}

function topicIdFor(env: HubEnv, topicKey: string): number | undefined {
  const map: Record<string, string | undefined> = {
    announcements: env.HUB_TOPIC_ANNOUNCEMENTS,
    prs: env.HUB_TOPIC_PRS,
    showcase: env.HUB_TOPIC_SHOWCASE,
    security: env.HUB_TOPIC_SECURITY,
  };
  const raw = map[topicKey.toLowerCase()];
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** 00 and 12 UTC: rce-watch poll · 03: the engine's nightly cleanup · 09: daily digest. */
export async function runHubCron(c: BotContext, hour: number): Promise<void> {
  if (hour === 0 || hour === 12) await pollForHub(c);
  if (hour === 3) await c.enqueue('cleanup', {});
  if (hour !== 9) return;
  const env = c.env as HubEnv;
  if (!env.HUB_GROUP_ID) return;
  const { live, items } = await loadCatalog(env);
  if (!live) return;
  const open = items.filter((i) => i.status === 'available').length;
  const taken = items.reduce((n, i) => n + (i.takers?.length ?? (i.github ? 1 : 0)), 0);
  const now = new Date();
  await queuePost(env as CardEnv, {
    key: `digest:${now.toISOString().slice(0, 10)}`,
    template: 'digest',
    props: { free_tasks: String(open), taken_tasks: String(taken), total_tasks: String(items.length), date: cardDate(now) },
    post: {
      chatId: Number(env.HUB_GROUP_ID),
      threadId: topicIdFor(env, 'announcements'),
      text: `<b>workers-lab daily digest</b>\nFree tasks: ${open} · taken: ${taken}`,
      tags: hashtags('digest'),
    },
  }, 3600);
}

/** One cron for everything: the free plan allows only 5 cron triggers per account. */
export const HUB_CRON = '0 0,3,9,12 * * *';

async function watchedHandle(db: D1Database, userId: number): Promise<string | null> {
  const row = await db.prepare('SELECT github_handle FROM hub_watches WHERE user_id = ?')
    .bind(userId)
    .first<{ github_handle: string }>();
  return row?.github_handle ?? null;
}

/** Who holds a task, after its title or status. */
function holders(item: CatalogItem): string {
  const names = item.open ? (item.takers ?? []).map((t) => t.github) : item.github ? [item.github] : [];
  return names.map((n) => `@${escapeHtml(n)}`).join(', ');
}

function parseHandle(raw: string, usage: string): string {
  const handle = raw.trim().replace(/^@/, '');
  if (!/^[a-zA-Z0-9-]{1,39}$/.test(handle)) throw new UserError(usage);
  return handle;
}

const STALE_NOTE = '\n\n⚠️ Reservation data is not available right now; try again in a few minutes.';

/** The catalog plus what the Mini App's cards show: each task's goal and, once finished, its bot. */
const hubCatalogEndpoint = defineEndpoint('hubCatalog', async (_input: Record<string, unknown>, c: EndpointContext) => {
  const env = c.env as HubEnv;
  const [{ live, items }, bots] = await Promise.all([loadCatalog(env), loadBots(env)]);
  return {
    ok: true,
    live,
    items: items.map((item) => {
      const bot = bots?.find((b) => b.id === item.id);
      return {
        ...item,
        goal: TASKS.find((t) => t.id === item.id)?.goal,
        ...(bot ? { bot: { name: bot.name, summary: bot.summary, github: bot.author.github, features: bot.features } } : {}),
      };
    }),
  };
});

/** The engine answers a thrown error with a bare 500, so a form's mistake is returned as an answer instead. */
async function explained<T>(work: () => Promise<T>): Promise<T | { ok: false; message: string }> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof UserError) return { ok: false, message: e.userMessage };
    throw e;
  }
}

const hubMyProgressEndpoint = defineEndpoint('hubMyProgress', async (_input: Record<string, unknown>, c: EndpointContext) => {
  const github = await watchedHandle(c.env.DB, c.user.id);
  const { live, items } = await loadCatalog(c.env as HubEnv);
  // `admin` only decides whether the app shows the Admin tab; what that tab leads to checks for itself
  return { ok: true, userId: c.user.id, admin: isGlobalAdmin(c as unknown as Parameters<typeof isGlobalAdmin>[0], c.user.id), github, live, items: github ? itemsOf(items, github) : [] };
});

const hubTaskEndpoint = defineEndpoint('hubTask', async (input: Record<string, unknown>, c: EndpointContext) => {
  const page = await loadTask(c.env as HubEnv, String(input.id ?? ''));
  return page ? { ok: true, ...page } : { ok: false };
});

const hubContributorsEndpoint = defineEndpoint('hubContributors', async (_input: Record<string, unknown>, c: EndpointContext) => {
  return { ok: true, ...(await loadContributors(c.env as HubEnv)) };
});

/** Sends a post without a card; returns the ids of the messages it became. */
async function sendPost(input: GroupPost, c: TaskContext): Promise<number[]> {
  const ids = (sent: unknown) => [sent].flat().map((m) => (m as { message_id?: number } | undefined)?.message_id).filter((id): id is number => typeof id === 'number');
  const { chatId, threadId, media, linkPreview, silent } = input;
  if (!chatId || !input.text) return [];
  const text = tagged(input.text, input.tags, media?.length ? 1024 : 4096);
  const fallbackText = input.fallbackText && tagged(input.fallbackText, input.tags, 4096);
  // where and how every variant below is delivered
  const thread = {
    ...(threadId ? { message_thread_id: threadId } : {}),
    ...(silent ? { disable_notification: true } : {}),
  };

  if (media && media.length > 0) {
    try {
      if (media.length === 1) {
        const item = media[0]!;
        if (item.type === 'video') {
          return ids(await c.api.call('sendVideo', {
            chat_id: chatId,
            video: item.url,
            caption: text,
            parse_mode: 'HTML',
            ...thread,
          }));
        } else {
          return ids(await c.api.call('sendPhoto', {
            chat_id: chatId,
            photo: item.url,
            caption: text,
            parse_mode: 'HTML',
            ...thread,
          }));
        }
      } else {
        return ids(await c.api.call('sendMediaGroup', {
          chat_id: chatId,
          media: media.slice(0, 10).map((m, i) => ({
            type: m.type,
            media: m.url,
            ...(i === 0 ? { caption: text, parse_mode: 'HTML' } : {}),
          })),
          ...thread,
        }));
      }
    } catch {
      // Telegram refused a file or URL — fall back to sending the text post.
    }
  }

  return ids(await c.api.sendMessage({
    chat_id: chatId,
    text: fallbackText ?? text,
    parse_mode: 'HTML',
    ...(linkPreview ? { link_preview_options: { is_disabled: false } } : {}),
    ...thread,
  }));
}

export const hubModule = defineModule({
  name: 'hub',
  commands: [
    { command: 'tasks', description: { tr: 'Tüm görevleri ve durumlarını listele', en: 'List all tasks and their status' } },
    { command: 'task', description: { tr: 'Tek bir görevin detayını göster', en: 'Show one task detail' } },
    { command: 'github', description: { tr: 'GitHub kullanıcı adını kaydet', en: 'Save your GitHub username' } },
    { command: 'status', description: { tr: 'Rezervasyon ve PR durumu', en: 'Reservation and PR status' } },
    { command: 'topicid', description: { tr: 'Bulunulan konunun thread ID bilgisini yazdır', en: 'Print current topic thread ID' }, admin: true },
    { command: 'announce', description: { tr: 'Belirtilen grup konusuna duyuru gönder', en: 'Post announcement to a group topic' }, admin: true },
  ],

  register(r) {
    r.onCommand('tasks', async (c, cmd) => {
      const course = cmd.args.trim().toUpperCase();
      const { live, items } = await loadCatalog(c.env as HubEnv);
      const lines = items
        .filter((t) => !course || t.course === course)
        .map((t) => {
          const mark = t.status === 'available' ? '🟢' : t.status === 'unknown' ? '❔' : t.status === 'example' ? '⭐' : '🔒';
          return `${mark} <code>${escapeHtml(t.id)}</code> ${escapeHtml(t.title)}${holders(t) ? ` — ${holders(t)}` : ''}`;
        });
      if (!lines.length) throw new UserError('Usage: /tasks, /tasks BGT207 or /tasks MYO062');
      await c.reply(
        `<b>workers-lab tasks</b> (🟢 free · 🔒 taken · ⭐ example)\n\n${lines.join('\n')}\n\nDetails: <code>/task WRK-01</code>${live ? '' : STALE_NOTE}`
      );
    });

    r.onCommand('task', async (c, cmd) => {
      const id = cmd.args.trim().toUpperCase();
      if (!/^(WRK|WPT)-[0-9]{2}$/.test(id)) {
        throw new UserError('Usage: /task WRK-01 or /task WPT-01');
      }
      const task = TASKS.find((t) => t.id === id);
      if (!task) throw new UserError(`There is no task ${id}. See /tasks.`);
      const { live, items } = await loadCatalog(c.env as HubEnv);
      const item = items.find((t) => t.id === id)!;
      await c.reply(
        [
          `<b>${escapeHtml(task.id)} — ${escapeHtml(task.title)}</b>`,
          `${escapeHtml(task.course)} · ${item.open ? 'open to everyone' : escapeHtml(item.status)}${holders(item) ? ` (${holders(item)})` : ''}`,
          '',
          escapeHtml(task.goal),
          '',
          `<b>Features:</b> ${escapeHtml(task.features.join(', '))}`,
          `<b>Commands:</b> ${escapeHtml(task.commands.map((x) => `/${x}`).join(' '))}`,
          `<b>Security focus:</b> ${escapeHtml(task.securityFocus)}`,
          '<b>Done when:</b>',
          ...task.doneWhen.map((d) => `• ${escapeHtml(d)}`),
        ].join('\n') + (live ? '' : STALE_NOTE)
      );
    });

    r.onCommand('github', async (c, cmd) => {
      const userId = c.userId;
      if (userId === null) return;
      const handle = parseHandle(cmd.args, 'Usage: /github <username>');
      await c.env.DB.prepare(
        'INSERT INTO hub_watches (user_id, github_handle, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(user_id) DO UPDATE SET github_handle = excluded.github_handle, updated_at = excluded.updated_at'
      ).bind(userId, handle, Math.floor(Date.now() / 1000)).run();
      await c.reply(`Saved <b>@${escapeHtml(handle)}</b>. Use /status, or open “My Progress” in the Mini App. /forget deletes it.`);
    });

    r.onCommand('status', async (c, cmd) => {
      const usage = 'Usage: /status <github-username>, or save yours with /github <username>';
      const saved = !cmd.args.trim() && c.userId !== null ? await watchedHandle(c.env.DB, c.userId) : null;
      const handle = saved ?? parseHandle(cmd.args, usage);
      const { live, items } = await loadCatalog(c.env as HubEnv);
      const matches = itemsOf(items, handle);
      if (matches.length === 0) {
        await c.reply(
          (live ? `No reservation found for @${escapeHtml(handle)}.` : `Cannot check @${escapeHtml(handle)}.`) + (live ? '' : STALE_NOTE)
        );
        return;
      }
      const hubEnv = c.env as HubEnv;
      const repo = hubEnv.GITHUB_REPO ?? 'keyvanarasteh/workers-lab';
      const ciStates = await Promise.all(
        matches.map((m) => (m.pr ? fetchPrCiStatus(repo, m.pr, hubEnv.GITHUB_TOKEN) : Promise.resolve(null)))
      );
      const ciBadge = (s: Awaited<ReturnType<typeof fetchPrCiStatus>>) =>
        s === 'passing' ? ' · CI: passing' : s === 'failing' ? ' · CI: failing' : s === 'pending' ? ' · CI: pending' : '';
      const lines = matches.map(
        (m, idx) =>
          `• <code>${escapeHtml(m.id)}</code> ${escapeHtml(m.title)} — ${escapeHtml(m.status)}${ciBadge(ciStates[idx] ?? null)}${m.pr ? `\n  ${escapeHtml(m.pr)}` : ''}`
      );
      await c.reply(`<b>Status for @${escapeHtml(handle)}</b>\n${lines.join('\n')}${live ? '' : STALE_NOTE}`);
    });

    r.onCommand('topicid', guarded(adminOnly(), async (c) => {
      const msg = c.update?.message as { chat?: { id?: number }; message_thread_id?: number } | undefined;
      const chatId = msg?.chat?.id ?? c.chatId;
      const threadId = msg?.message_thread_id ?? 'none (General)';
      await c.reply(`chat_id: <code>${escapeHtml(String(chatId))}</code>\nthread_id: <code>${escapeHtml(String(threadId))}</code>`);
    }));

    r.onCommand('announce', guarded(ownerOnly(), async (c, cmd) => {
      const [topicKey, ...rest] = cmd.args.trim().split(/\s+/);
      const text = rest.join(' ').trim();
      if (!topicKey || !text) {
        throw new UserError('Usage: /announce <announcements|prs|showcase|security> <message>');
      }
      const env = c.env as HubEnv;
      if (!env.HUB_GROUP_ID) {
        throw new UserError('HUB_GROUP_ID is not configured.');
      }
      const threadId = topicIdFor(env, topicKey);
      await env.TASKS?.send({
        name: 'sendTopicAlert',
        input: {
          chatId: Number(env.HUB_GROUP_ID),
          threadId,
          text: escapeHtml(text),
          tags: hashtags('announce'),
        },
        enqueuedAt: Date.now(),
      });
      await c.reply(`Queued announcement for <b>${escapeHtml(topicKey)}</b>.`);
    }));
  },

  endpoints: {
    hubCatalog: hubCatalogEndpoint,
    hubMyProgress: hubMyProgressEndpoint,
    hubTask: hubTaskEndpoint,
    hubContributors: hubContributorsEndpoint,
    saveCfAccount: defineEndpoint('saveCfAccount', async (input: unknown, c: EndpointContext) => {
      const body = (input ?? {}) as { accountId?: string; token?: string };
      const env = c.env as CfAccountEnv;
      return explained(() => saveOwnCfAccount(env.DB, env.CF_TOKEN_KEY ?? '', c.user.id, String(body.accountId ?? ''), String(body.token ?? '')));
    }),
    getCfAccountUsage: defineEndpoint('getCfAccountUsage', async (_input: unknown, c: EndpointContext) => {
      const env = c.env as CfAccountEnv;
      return explained(() => getOwnCfUsage(env.DB, env.CF_TOKEN_KEY ?? '', c.user.id));
    }),
    deleteCfAccount: defineEndpoint('deleteCfAccount', async (_input: unknown, c: EndpointContext) => {
      return deleteOwnCfAccount(c.env.DB, c.user.id);
    }),
  },

  routes: [
    { method: 'GET', path: '/card', handler: (req, env) => listCards(req, env as CardEnv) },
    { method: 'POST', path: '/card', handler: (req, env) => receiveCard(req, env as CardEnv) },
    {
      method: 'POST',
      path: '/github',
      handler: async (req, env) => {
        const hubEnv = env as HubEnv;
        const body = await req.text();
        const sig = req.headers.get('X-Hub-Signature-256');
        if (!(await verifyGithubSignature(hubEnv.GITHUB_WEBHOOK_SECRET ?? '', body, sig))) {
          return json({ error: 'Invalid signature' }, { status: 401 });
        }

        const delivery = req.headers.get('X-GitHub-Delivery') ?? '';
        const event = req.headers.get('X-GitHub-Event') ?? 'unknown';
        if (delivery) {
          const existing = await env.DB.prepare('SELECT delivery_id FROM hub_deliveries WHERE delivery_id = ?')
            .bind(delivery)
            .first();
          if (existing) return json({ ok: true, duplicate: true });
          await env.DB.prepare('INSERT INTO hub_deliveries (delivery_id, event, created_at) VALUES (?, ?, ?)')
            .bind(delivery, event, Math.floor(Date.now() / 1000))
            .run();
        }

        if (event === 'push') await expireReservations(hubEnv);

        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(body) as Record<string, unknown>;
        } catch {
          return json({ error: 'Invalid JSON' }, { status: 400 });
        }

        if (hubEnv.HUB_GROUP_ID && hubEnv.TASKS) {
          const pr = payload.pull_request as PullRequestPayload | undefined;
          const action = typeof payload.action === 'string' ? payload.action : '';
          // merged pull requests are posted once, to the showcase; bot accounts post nothing
          if (event === 'pull_request' && pr && CARD_ACTIONS.has(action) && !isDependencyBot(pr.user) && (!pr.merged || action === 'closed')) {
            const post: GroupPost = {
              chatId: Number(hubEnv.HUB_GROUP_ID),
              threadId: topicIdFor(hubEnv, pr.merged ? 'showcase' : 'prs'),
              silent: true,
              text: '',
            };
            if (pr.merged) {
              const showcase = buildShowcasePost(pr);
              Object.assign(post, {
                text: showcase.text,
                caption: showcase.caption,
                fallbackText: showcase.fallbackText,
                tags: showcase.tags,
                media: showcase.media,
                linkPreview: showcase.hasProofPreview,
              });
            } else {
              const num = typeof pr.number === 'number' ? ` #${pr.number}` : '';
              const title = renderMarkdown(cut(pr.title ?? '(untitled)', 300));
              post.text = `<b>PR ${escapeHtml(action)}${num}</b>: ${title}\nby <code>${escapeHtml(pr.user?.login ?? 'unknown')}</code>`;
              post.tags = prTags(pr, action);
            }
            const key = `pr:${pr.number ?? 0}:${action}:${pr.updated_at ?? delivery}`;
            await queuePost(hubEnv as CardEnv, { key, ...prCard(pr, action, new Date()), post }, 240);
          }
        }

        return json({ ok: true, event });
      },
    },
  ],

  tasks: {
    sendTopicAlert: async (input: unknown, c: TaskContext) => {
      const post = input as GroupPost & { cardKey?: string };
      // the card route sends this post itself when its image arrives in time
      if (post.cardKey && !(await claimCard(c.env.DB, post.cardKey))) return;
      try {
        const sent = await sendPost(post, c);
        // remembered so that a late card can take the text's place
        if (post.cardKey) await recordText(c.env.DB, post.cardKey, sent);
      } catch (error) {
        if (post.cardKey) await releaseCard(c.env.DB, post.cardKey);
        throw error;
      }
    },
  },

  schedules: {
    [HUB_CRON]: (c: BotContext) => runHubCron(c, new Date().getUTCHours()),
  },

  privacy: {
    tr: 'Hub botu yalnızca isteğe bağlı GitHub kullanıcı eşlemenizi ve Mini App’te bağlarsanız Cloudflare hesap kimliğinizle şifrelenmiş API token’ınızı saklar; /forget ile silinir.',
    en: 'The hub bot stores only your optional GitHub handle link and, if you connect it in the Mini App, your Cloudflare account ID and encrypted API token; deleted by /forget.',
  },

  async forget(db, userId) {
    await db.prepare('DELETE FROM hub_watches WHERE user_id = ?').bind(userId).run();
    await db.prepare('DELETE FROM hub_cf_accounts WHERE user_id = ?').bind(userId).run();
  },
});
