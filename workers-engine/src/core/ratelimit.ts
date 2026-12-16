import { nowUtc } from './time';

/** The longest window: the nightly sweep keeps counters for 2 days, so a longer one would be reset early. */
export const MAX_WINDOW_SEC = 86_400;

/**
 * Fixed-window limiter in D1: one atomic upsert per hit. True when the caller is still under `limit`
 * in the current `windowSec` window. `win` is the window's start in Unix seconds, so windows of every length
 * share one unit and the nightly sweep can compare them with a time; the stored key carries the window length,
 * so the same key under two window lengths never shares a row.
 */
export async function rateLimit(db: D1Database, key: string, limit: number, windowSec: number): Promise<boolean> {
  if (!Number.isInteger(windowSec) || windowSec < 1 || windowSec > MAX_WINDOW_SEC) {
    throw new RangeError(`rate-limit window must be 1..${MAX_WINDOW_SEC} s`);
  }
  const now = nowUtc();
  const win = now - (now % windowSec);
  const row = await db
    .prepare('INSERT INTO counters (key, win, hits) VALUES (?, ?, 1) ON CONFLICT (key, win) DO UPDATE SET hits = hits + 1 RETURNING hits')
    .bind(`${key}/${windowSec}`, win)
    .first<{ hits: number }>();
  return (row?.hits ?? 1) <= limit;
}

/** One-shot lock. True if you took it; an expired lock can be taken again. */
export async function acquireLock(db: D1Database, key: string, ttlSec = 30): Promise<boolean> {
  const now = nowUtc();
  const row = await db
    .prepare('INSERT INTO locks (key, until) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET until = ?2 WHERE locks.until <= ?3 RETURNING until')
    .bind(key, now + ttlSec, now)
    .first();
  return row !== null;
}

export async function releaseLock(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM locks WHERE key = ?').bind(key).run();
}

/** Nightly: old counters, expired locks and sessions. */
export async function sweep(db: D1Database): Promise<{ counters: number; locks: number; sessions: number }> {
  const now = nowUtc();
  const [c, l, s] = await db.batch([
    // windows are never longer than MAX_WINDOW_SEC, so a window that started 2 days ago is over. Rows written before
    // `win` held a start time hold a window index, a far smaller number, and go on the first run.
    db.prepare('DELETE FROM counters WHERE win < ?').bind(now - 2 * 86_400),
    db.prepare('DELETE FROM locks WHERE until <= ?').bind(now),
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
  ]);
  return { counters: c!.meta.changes, locks: l!.meta.changes, sessions: s!.meta.changes };
}
