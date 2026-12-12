// @ts-expect-error the root typecheck has no Node types; the test runner is Node
import { readFileSync } from 'node:fs';
// @ts-expect-error the root typecheck has no Node types; the test runner is Node
import { DatabaseSync } from 'node:sqlite';

/** `hub_cache` and `hub_cards` in a real SQLite database, built from their migrations (tests run from the repository root). */
export function cacheDb(): D1Database {
  const sql = new DatabaseSync(':memory:');
  for (const file of ['0103_hub_cache.sql', '0104_hub_cards.sql', '0105_hub_cards_text.sql']) {
    sql.exec(readFileSync(`lab/hub/workers/migrations/${file}`, 'utf8'));
  }
  const real = (query: string) => query.includes('hub_cache') || query.includes('hub_cards');
  return {
    prepare(query: string) {
      let binds: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) { binds = values; return statement; },
        // other tables are not modelled: they read as empty and ignore writes
        async first() { return real(query) ? (sql.prepare(query).get(...binds) ?? null) : null; },
        async all() { return { results: real(query) ? sql.prepare(query).all(...binds) : [] }; },
        async run() { return { meta: { changes: real(query) ? Number(sql.prepare(query).run(...binds).changes) : 0 } }; },
      };
      return statement;
    },
  } as unknown as D1Database;
}
