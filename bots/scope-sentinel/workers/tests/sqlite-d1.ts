// @ts-expect-error the root typecheck has no Node types; the test runner is Node
import { readdirSync, readFileSync } from 'node:fs';
// @ts-expect-error the root typecheck has no Node types; the test runner is Node
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS = 'bots/scope-sentinel/workers/migrations';

/**
 * A real SQLite database behind the subset of the D1 API this bot uses, built from the bot's own migrations
 * (tests run from the repository root). Statements are recorded so tests can assert what was never written.
 */
export function sqliteD1() {
  const sql = new DatabaseSync(':memory:');
  for (const f of (readdirSync(MIGRATIONS) as string[]).filter((n) => n.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(`${MIGRATIONS}/${f}`, 'utf8'));
  }
  const log: string[] = [];
  const norm = (v: unknown) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);

  const prepare = (query: string) => {
    let binds: unknown[] = [];
    const st = {
      bind(...values: unknown[]) { binds = values.map(norm); return st; },
      async first<T>(col?: string): Promise<T | null> {
        log.push(query);
        const row = sql.prepare(query).get(...binds) as Record<string, unknown> | undefined;
        if (!row) return null;
        return (col ? row[col] : { ...row }) as T;
      },
      async all<T>() {
        log.push(query);
        return { results: (sql.prepare(query).all(...binds) as object[]).map((r) => ({ ...r })) as T[] };
      },
      async run() {
        log.push(query);
        const r = sql.prepare(query).run(...binds) as { changes: number | bigint };
        return { meta: { changes: Number(r.changes) } };
      },
    };
    return st;
  };

  const db = {
    prepare,
    async batch(stmts: { run(): Promise<unknown> }[]) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
  /** Direct read access for assertions. */
  const rows = <T = Record<string, unknown>>(query: string, ...binds: unknown[]) =>
    (sql.prepare(query).all(...binds) as object[]).map((r) => ({ ...r })) as T[];
  return { db: db as unknown as D1Database, rows, log };
}
