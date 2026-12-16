import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error the root typecheck has no Node types; the test runner is Node
import { readFileSync } from 'node:fs';
// @ts-expect-error the root typecheck has no Node types; the test runner is Node
import { DatabaseSync } from 'node:sqlite';
import { MAX_WINDOW_SEC, rateLimit, sweep } from '../src/core/ratelimit';

/** The engine schema in a real SQLite database, behind the part of the D1 API the limiter uses. */
function engineDb() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync('workers-engine/migrations/0001_engine.sql', 'utf8'));
  const prepare = (query: string) => {
    let binds: unknown[] = [];
    const st = {
      bind(...values: unknown[]) { binds = values; return st; },
      async first() { return (sql.prepare(query).get(...binds) as object | undefined) ?? null; },
      async run() { return { meta: { changes: Number((sql.prepare(query).run(...binds) as { changes: number }).changes) } }; },
    };
    return st;
  };
  const db = { prepare, batch: async (stmts: { run(): Promise<unknown> }[]) => Promise.all(stmts.map((s) => s.run())) };
  const rows = () => sql.prepare('SELECT key, win, hits FROM counters ORDER BY key').all() as { key: string; win: number; hits: number }[];
  return { db: db as unknown as D1Database, rows };
}

/** Runs `fn` with the clock at `unixSec`. */
async function at<T>(unixSec: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => unixSec * 1000;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

const T0 = 1_796_947_200; // a UTC day boundary, so a window of every length starts here

test('ratelimit: allows up to the limit per window, then refuses', async () => {
  const { db } = engineDb();
  const results = await at(T0, async () => {
    const out: boolean[] = [];
    for (let i = 0; i < 4; i++) out.push(await rateLimit(db, 'k', 3, 60));
    return out;
  });
  assert.deepEqual(results, [true, true, true, false]);
  assert.equal(await at(T0 + 60, () => rateLimit(db, 'k', 3, 60)), true, 'a new window starts over');
});

test('ratelimit: the nightly sweep removes counters of every window length once they are 2 days old', async () => {
  const { db, rows } = engineDb();
  for (const w of [60, 600, 3600, 86_400]) await at(T0, () => rateLimit(db, `old:${w}`, 5, w));
  await at(T0 + 3 * 86_400, () => rateLimit(db, 'fresh:60', 5, 60));

  const { counters } = await at(T0 + 3 * 86_400, () => sweep(db));
  assert.equal(counters, 4);
  assert.deepEqual(rows().map((r) => r.key), ['fresh:60/60']);
});

test('ratelimit: rows written in the old window-index format are removed by the next sweep', async () => {
  const { db, rows } = engineDb();
  // before this fix `win` was floor(now / windowSec): a 60 s window at T0 was stored as ~29.9 million
  await db.prepare('INSERT INTO counters (key, win, hits) VALUES (?, ?, ?)').bind('legacy:60', Math.floor(T0 / 60), 3).run();
  await at(T0, () => rateLimit(db, 'current:60', 5, 60));
  await at(T0, () => sweep(db));
  assert.deepEqual(rows().map((r) => r.key), ['current:60/60']);
});

test('ratelimit: the sweep keeps a 1-day window that is still running', async () => {
  const { db, rows } = engineDb();
  await at(T0 + 3600, () => rateLimit(db, 'daily', 5, 86_400)); // window started at T0
  await at(T0 + 86_399, () => sweep(db)); // the last second of that window
  assert.deepEqual(rows().map((r) => r.key), ['daily/86400']);
  assert.equal(await at(T0 + 86_399, () => rateLimit(db, 'daily', 2, 86_400)), true);
  assert.equal(await at(T0 + 86_399, () => rateLimit(db, 'daily', 2, 86_400)), false, 'the count survived the sweep');
});

test('ratelimit: one key under two window lengths keeps two counters', async () => {
  const { db } = engineDb();
  const minute = () => rateLimit(db, 'k', 1, 60);
  const hour = () => rateLimit(db, 'k', 1, 3600);
  assert.deepEqual(await at(T0, async () => [await minute(), await hour()]), [true, true]);
});

test('ratelimit: a window longer than the sweep keeps counters is refused', async () => {
  const { db } = engineDb();
  await assert.rejects(rateLimit(db, 'k', 1, MAX_WINDOW_SEC + 1), /rate-limit window must be/);
  await assert.rejects(rateLimit(db, 'k', 1, 0), /rate-limit window must be/);
});
