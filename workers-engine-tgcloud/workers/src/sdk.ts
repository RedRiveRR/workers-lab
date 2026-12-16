/**
 * `sdk` on Cloudflare Workers: what a tgcloud project imports (`api`, `db`, `kv`, `cache`, `tasks`, `fetch`,
 * `BotApiError`, `EndpointError`), backed by the Worker's bindings. `kv` and `cache` live in D1, not in
 * Cloudflare KV: KV allows 1,000 writes a day per account, and `cache.incr` runs on every message.
 */
import { bindDb, db } from './db';

export { db };

export interface AdapterEnv {
  DB: D1Database;
  TASKS: Queue<TaskMessage>;
  TELEGRAM_BOT_TOKEN: string;
}

export interface TaskMessage { name: string; input: unknown }

let env: AdapterEnv | null = null;

/** Called by the runtime at the start of every fetch, queue and scheduled event. Bindings are per deployment. */
export function bindEnv(e: AdapterEnv): void {
  env = e;
  bindDb(e.DB);
}

const current = () => {
  if (!env) throw new Error('sdk used before the runtime bound the Worker environment');
  return env;
};

const now = () => Math.floor(Date.now() / 1000);

/** A failed Bot API call, shaped like the platform's: `code`, `description`, `parameters.retry_after`. */
export class BotApiError extends Error {
  constructor(readonly method: string, readonly code: number, readonly description: string, readonly parameters: { retry_after?: number } = {}) {
    super(`${method}: ${code} ${description}`);
    this.name = 'BotApiError';
  }
}

/** Thrown by an endpoint: the Mini App receives `description` as the error. */
export class EndpointError extends Error {
  constructor(readonly description: string, readonly parameters?: unknown) {
    super(description);
    this.name = 'EndpointError';
  }
}

/** `api.<method>(params)`: the Bot API. The token is in the URL, so neither URLs nor tokens are logged. */
export const api: Record<string, (params?: object) => Promise<any>> = new Proxy({}, {
  get: (_, method) => async (params: object = {}) => {
    if (typeof method !== 'string' || !/^[A-Za-z]+$/.test(method)) throw new Error('bad Bot API method');
    const res = await fetch(`https://api.telegram.org/bot${current().TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number };
    };
    if (!body.ok) throw new BotApiError(method, body.error_code ?? res.status, body.description ?? 'request failed', body.parameters);
    return body.result;
  },
});

type Json = unknown;
const parse = (text: string | null | undefined): Json => (text == null ? null : JSON.parse(text));

/** Durable key-value store: a D1 table. */
export const kv = {
  async get(key: string): Promise<Json> {
    const r = await current().DB.prepare('SELECT value FROM tgc_kv WHERE key = ?').bind(key).first<{ value: string }>();
    return parse(r?.value);
  },
  async set(key: string, value: Json): Promise<boolean> {
    await current().DB.prepare('INSERT INTO tgc_kv (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2')
      .bind(key, JSON.stringify(value)).run();
    return true;
  },
  async add(key: string, value: Json): Promise<boolean> {
    const r = await current().DB.prepare('INSERT OR IGNORE INTO tgc_kv (key, value) VALUES (?, ?)').bind(key, JSON.stringify(value)).run();
    return r.meta.changes > 0;
  },
  async delete(key: string): Promise<boolean> {
    return (await current().DB.prepare('DELETE FROM tgc_kv WHERE key = ?').bind(key).run()).meta.changes > 0;
  },
};

interface TtlOptions { ttl?: number }
const expiry = (opts?: TtlOptions) => (opts?.ttl ? now() + Math.max(1, Math.round(opts.ttl)) : null);

/** Short-lived values with an optional `ttl` in seconds: a D1 table; expired rows read as missing. */
export const cache = {
  async get(key: string): Promise<Json> {
    const r = await current().DB.prepare('SELECT value FROM tgc_cache WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)')
      .bind(key, now()).first<{ value: string }>();
    return parse(r?.value);
  },
  async set(key: string, value: Json, opts?: TtlOptions): Promise<boolean> {
    await current().DB.prepare('INSERT INTO tgc_cache (key, value, expires_at) VALUES (?1, ?2, ?3) ON CONFLICT (key) DO UPDATE SET value = ?2, expires_at = ?3')
      .bind(key, JSON.stringify(value), expiry(opts)).run();
    return true;
  },
  async add(key: string, value: Json, opts?: TtlOptions): Promise<boolean> {
    const r = await current().DB.prepare(
      `INSERT INTO tgc_cache (key, value, expires_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value = ?2, expires_at = ?3 WHERE tgc_cache.expires_at IS NOT NULL AND tgc_cache.expires_at <= ?4`,
    ).bind(key, JSON.stringify(value), expiry(opts), now()).run();
    return r.meta.changes > 0;
  },
  /** Atomic: one upsert. An expired value starts again from `delta` with a fresh `ttl`; a live one keeps its expiry. */
  async incr(key: string, delta = 1, opts?: TtlOptions): Promise<number> {
    const r = await current().DB.prepare(
      `INSERT INTO tgc_cache (key, value, expires_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET
         value = CASE WHEN tgc_cache.expires_at IS NOT NULL AND tgc_cache.expires_at <= ?4 THEN ?2 ELSE CAST(tgc_cache.value AS INTEGER) + ?2 END,
         expires_at = CASE WHEN tgc_cache.expires_at IS NOT NULL AND tgc_cache.expires_at <= ?4 THEN ?3 ELSE tgc_cache.expires_at END
       RETURNING value`,
    ).bind(key, delta, expiry(opts), now()).first<{ value: number | string }>();
    return Number(r?.value ?? delta);
  },
  async delete(key: string): Promise<boolean> {
    return (await current().DB.prepare('DELETE FROM tgc_cache WHERE key = ?').bind(key).run()).meta.changes > 0;
  },
};

/** Background tasks on Cloudflare Queues. `delay` is in seconds; Queues caps it at 12 hours. */
export const tasks = {
  async enqueue(name: string, input: unknown = {}, opts: { delay?: number } = {}): Promise<void> {
    const delaySeconds = Math.max(0, Math.min(43_200, Math.round(opts.delay ?? 0)));
    await current().TASKS.send({ name, input }, { delaySeconds });
  },
};

const outbound = (...args: Parameters<typeof fetch>) => globalThis.fetch(...args);
export { outbound as fetch };

/** Tables the adapter itself needs, next to the project's own. */
export const ADAPTER_TABLES = [
  'CREATE TABLE IF NOT EXISTS tgc_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS tgc_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)',
  'CREATE TABLE IF NOT EXISTS tgc_seen (update_id INTEGER PRIMARY KEY, seen_at INTEGER NOT NULL)',
];

/** Nightly: expired cache rows and update ids older than a day. */
export async function sweep(database: D1Database): Promise<void> {
  const t = now();
  await database.batch([
    database.prepare('DELETE FROM tgc_cache WHERE expires_at IS NOT NULL AND expires_at <= ?').bind(t),
    database.prepare('DELETE FROM tgc_seen WHERE seen_at < ?').bind(t - 86_400),
  ]);
}
