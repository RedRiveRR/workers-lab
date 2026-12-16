/**
 * Runs an unchanged tgcloud project (handlers/, endpoints/, tasks/, schema.js, tgcloud.jsonc) as a Cloudflare
 * Worker. The project's `import ... from 'sdk'` and `'sdk/db'` resolve to ./sdk.ts and ./db.ts (Wrangler
 * `alias`); this file is the platform around them:
 *
 *   POST /tg/webhook          Telegram updates -> handlers/<update type>.js   (secret header, deduplicated)
 *   POST /tgc/api/<name>      Mini App calls   -> endpoints/<name>.js         (init data verified here)
 *   GET  /tgcloud-serverless.js                  Telegram.WebApp.Serverless.call() for the Mini App
 *   GET  /*                   the project's app/ (static assets), with that script added to HTML pages
 *   POST /admin/setup         setWebhook + tasks/setup.js                     (Bearer ADMIN_TOKEN)
 *   POST /admin/run/<task>    one task, like `tgcloud run`                    (Bearer ADMIN_TOKEN)
 *   queue                     tasks.enqueue() -> tasks/<name>.js, at most once
 *   scheduled                 "schedules" of tgcloud.jsonc -> tasks/<name>.js
 */
import { verifyInitData } from '../../../workers-engine/src/bot/initdata';
import { safeEqual } from '../../../workers-engine/src/edge/crypto';
import { HttpError } from '../../../workers-engine/src/edge/http';
import { createTableSql, type Table } from './db';
import { ADAPTER_TABLES, api, bindEnv, cache, EndpointError, sweep, type AdapterEnv, type TaskMessage } from './sdk';

type Fn = (input: any, ctx: any) => unknown;

export interface TgcloudProject {
  /** handlers/<update type>.js default exports, keyed by update type (message, callback_query, ...) */
  handlers: Record<string, Fn>;
  /** endpoints/<name>.js default exports */
  endpoints: Record<string, Fn>;
  /** tasks/<name>.js default exports */
  tasks: Record<string, Fn>;
  /** every table() exported by schema.js */
  tables: Table[];
  /** cron expression -> task names, from "schedules" in tgcloud.jsonc */
  schedules: Record<string, string[]>;
  /** "static.headers" of tgcloud.jsonc */
  staticHeaders?: { path: string; set: Record<string, string> }[];
}

export interface Env extends AdapterEnv {
  ASSETS?: Fetcher;
  TELEGRAM_WEBHOOK_SECRET?: string;
  ADMIN_TOKEN?: string;
  PUBLIC_URL?: string;
}

const SHIM_PATH = '/tgcloud-serverless.js';

/** Telegram.WebApp.Serverless.call(name, input, callback) as the platform offers it, over fetch. Also returns a promise. */
export const SERVERLESS_SHIM = `(() => {
  const tg = window.Telegram && window.Telegram.WebApp;
  if (!tg || tg.Serverless) return;
  tg.Serverless = {
    call(name, input, callback) {
      const done = fetch('/tgc/api/' + encodeURIComponent(name), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'tma ' + tg.initData },
        body: JSON.stringify(input == null ? {} : input),
      }).then((r) => r.json().then((b) => {
        if (!r.ok || !b.ok) throw new Error(b.error || 'Request failed');
        return b.result;
      }));
      if (callback) done.then((data) => callback(null, data), (err) => callback(err));
      return done;
    },
  };
})();
`;

function json(body: unknown, status = 200, extra: HeadersInit = {}) {
  const headers = new Headers(extra);
  headers.set('content-type', 'application/json');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
}

async function readBody(req: Request, max: number): Promise<unknown> {
  const text = await req.text();
  if (text.length > max) throw new HttpError(413, 'Body too large');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Body is not valid JSON');
  }
}

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}) =>
  console[level === 'info' ? 'log' : level](JSON.stringify({ level, msg, ...extra }));

/** The init data fields a tgcloud endpoint sees as ctx.initData, after the signature check. */
function initDataOf(header: string, user: unknown) {
  const p = new URLSearchParams(header.slice(4));
  const out: Record<string, unknown> = { user, auth_date: Number(p.get('auth_date')) };
  for (const k of ['query_id', 'start_param', 'chat_type', 'chat_instance']) if (p.has(k)) out[k] = p.get(k);
  return out;
}

export function createTgcloudWorker(project: TgcloudProject): ExportedHandler<Env, TaskMessage> {
  const ready = new WeakMap<D1Database, Promise<unknown>>();
  /** Once per database: the adapter's tables and every table of schema.js (CREATE TABLE IF NOT EXISTS). */
  const prepare = (env: Env) => {
    bindEnv(env);
    let p = ready.get(env.DB);
    if (!p) {
      p = env.DB.batch([...ADAPTER_TABLES, ...project.tables.map(createTableSql)].map((sql) => env.DB.prepare(sql)));
      p.catch(() => ready.delete(env.DB)); // a failed attempt is retried on the next event
      ready.set(env.DB, p);
    }
    return p;
  };

  const runTask = async (name: string, input: unknown) => {
    const task = Object.hasOwn(project.tasks, name) ? project.tasks[name] : undefined;
    if (!task) throw new HttpError(404, `No task ${name}`);
    return task(input, {});
  };

  async function requireAdmin(req: Request, env: Env) {
    if (!env.ADMIN_TOKEN) throw new HttpError(404, 'Not found'); // closed until the owner sets a token
    const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
    if ((await cache.incr(`tgc:admin:${ip}`, 1, { ttl: 60 })) > 10) throw new HttpError(429, 'Too many tries');
    const h = req.headers.get('authorization') ?? '';
    if (!h.startsWith('Bearer ') || !safeEqual(h.slice(7).trim(), env.ADMIN_TOKEN)) throw new HttpError(401, 'Unauthorized');
  }

  async function webhook(req: Request, env: Env, ctx: ExecutionContext) {
    const secret = env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret || !safeEqual(req.headers.get('x-telegram-bot-api-secret-token') ?? '', secret)) throw new HttpError(401, 'Unauthorized');
    const update = (await readBody(req, 1_000_000)) as Record<string, unknown>;
    const updateId = Number(update.update_id);
    if (!Number.isSafeInteger(updateId)) throw new HttpError(400, 'No update_id');
    const fresh = await env.DB.prepare('INSERT OR IGNORE INTO tgc_seen (update_id, seen_at) VALUES (?, ?)')
      .bind(updateId, Math.floor(Date.now() / 1000)).run();
    if (!fresh.meta.changes) return json({ ok: true, duplicate: true });

    const type = Object.keys(update).find((k) => k !== 'update_id');
    const handler = type && Object.hasOwn(project.handlers, type) ? project.handlers[type] : undefined;
    // answer Telegram at once; a slow handler must not make it resend the update
    if (handler) {
      ctx.waitUntil(Promise.resolve().then(() => handler(update[type!], { update })).catch((e) =>
        log('error', 'handler failed', { type, error: String(e instanceof Error ? e.message : e) })));
    }
    return json({ ok: true });
  }

  async function endpoint(req: Request, env: Env, name: string) {
    const fn = Object.hasOwn(project.endpoints, name) ? project.endpoints[name] : undefined;
    if (!fn) throw new HttpError(404, 'No such endpoint');
    const header = req.headers.get('authorization');
    const user = await verifyInitData(header, env.TELEGRAM_BOT_TOKEN);
    const input = await readBody(req, 16_384);
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new HttpError(400, 'Body must be a JSON object');
    try {
      return json({ ok: true, result: (await fn(input, { initData: initDataOf(header!, user) })) ?? null });
    } catch (e) {
      if (e instanceof EndpointError) return json({ ok: false, error: e.description }, 400);
      throw e;
    }
  }

  async function staticFile(req: Request, env: Env) {
    if (!env.ASSETS) throw new HttpError(404, 'Not found');
    const res = await env.ASSETS.fetch(req);
    const headers = new Headers(res.headers);
    const path = new URL(req.url).pathname;
    for (const rule of project.staticHeaders ?? []) {
      const match = rule.path.endsWith('*') ? path.startsWith(rule.path.slice(0, -1)) : path === rule.path;
      if (match) for (const [k, v] of Object.entries(rule.set)) headers.set(k, v);
    }
    headers.set('x-content-type-options', 'nosniff');
    const out = new Response(res.body, { status: res.status, headers });
    if (!(headers.get('content-type') ?? '').startsWith('text/html')) return out;
    // the shim must run after telegram-web-app.js (it extends Telegram.WebApp) and before the app's own script
    let added = false;
    const tag = `<script src="${SHIM_PATH}"></script>`;
    return new HTMLRewriter()
      .on('script[src*="telegram-web-app.js"]', { element: (e) => { e.after(tag, { html: true }); added = true; } })
      .on('body', { element: (e) => { if (!added) e.prepend(tag, { html: true }); } })
      .transform(out);
  }

  async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'POST' && path === '/tg/webhook') return webhook(req, env, ctx);
    const api_ = /^\/tgc\/api\/([A-Za-z0-9_-]{1,64})$/.exec(path);
    if (api_) {
      if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
      return endpoint(req, env, api_[1]!);
    }
    if (path === SHIM_PATH) {
      return new Response(SERVERLESS_SHIM, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
    }
    if (req.method === 'POST' && path === '/admin/setup') {
      await requireAdmin(req, env);
      const input = await readBody(req, 16_384);
      if (!env.PUBLIC_URL?.startsWith('https://')) throw new HttpError(400, 'Set PUBLIC_URL to the Worker URL first');
      if (!env.TELEGRAM_WEBHOOK_SECRET) throw new HttpError(400, 'Set TELEGRAM_WEBHOOK_SECRET first');
      await api.setWebhook!({
        url: `${env.PUBLIC_URL.replace(/\/+$/, '')}/tg/webhook`,
        secret_token: env.TELEGRAM_WEBHOOK_SECRET,
        allowed_updates: Object.keys(project.handlers),
        drop_pending_updates: true,
      });
      if (Object.hasOwn(project.tasks, 'setup')) await runTask('setup', input);
      return json({ ok: true, webhook: true, setup: Object.hasOwn(project.tasks, 'setup') });
    }
    const run = /^\/admin\/run\/([A-Za-z0-9_-]{1,64})$/.exec(path);
    if (req.method === 'POST' && run) {
      await requireAdmin(req, env);
      const result = await runTask(run[1]!, await readBody(req, 16_384));
      return json({ ok: true, result: result ?? null });
    }
    if (req.method === 'GET' || req.method === 'HEAD') return staticFile(req, env);
    throw new HttpError(404, 'Not found');
  }

  return {
    async fetch(req, env, ctx) {
      try {
        await prepare(env);
        return await route(req, env, ctx);
      } catch (e) {
        if (e instanceof HttpError) return json({ ok: false, error: e.message }, e.status, e.headers);
        log('error', 'request failed', { error: String(e instanceof Error ? e.message : e) });
        return json({ ok: false, error: 'Internal error' }, 500);
      }
    },

    /** At most once, like the platform: every message is acked; a task that must continue enqueues itself. */
    async queue(batch, env) {
      await prepare(env);
      for (const m of batch.messages) {
        try {
          await runTask(m.body.name, m.body.input);
        } catch (e) {
          log('error', 'task failed', { task: m.body.name, error: String(e instanceof Error ? e.message : e) });
        } finally {
          m.ack();
        }
      }
    },

    async scheduled(event, env, ctx) {
      await prepare(env);
      const names = project.schedules[event.cron] ?? [];
      const runs = names.map((name) => runTask(name, {}).catch((e) =>
        log('error', 'scheduled task failed', { task: name, error: String(e instanceof Error ? e.message : e) })));
      ctx.waitUntil(Promise.all([...runs, sweep(env.DB)]));
    },
  };
}
