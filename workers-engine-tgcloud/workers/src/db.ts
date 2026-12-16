/**
 * `sdk/db` on D1: the table and query builder tgcloud projects use (`table()` in schema.js, `db.select()`,
 * `db.insert()`, ...), compiled to SQL. Rows use the JS property names of `table()`; the database uses the
 * column names given to `text('...')`, `integer('...')`, `real('...')`.
 */

type SqlType = 'TEXT' | 'INTEGER' | 'REAL';

export interface Column {
  readonly name: string;
  readonly type: SqlType;
  /** the row property, set by table() */
  key: string;
  primaryKey(): Column;
  notNull(): Column;
  unique(): Column;
  default(value: string | number): Column;
  /** @internal */ _pk: boolean;
  /** @internal */ _notNull: boolean;
  /** @internal */ _unique: boolean;
  /** @internal */ _default?: string | number;
}

const column = (type: SqlType) => (name: string): Column => {
  const c: Column = {
    name, type, key: name, _pk: false, _notNull: false, _unique: false,
    primaryKey: () => ((c._pk = true), c),
    notNull: () => ((c._notNull = true), c),
    unique: () => ((c._unique = true), c),
    default: (value) => ((c._default = value), c),
  };
  return c;
};

export const text = column('TEXT');
export const integer = column('INTEGER');
export const real = column('REAL');

const TABLE = Symbol('table');
export type Table = Record<string, Column> & { [TABLE]: { name: string; columns: Column[] } };

export function table(name: string, columns: Record<string, Column>): Table {
  const t = { [TABLE]: { name, columns: [] as Column[] } } as Table;
  for (const [key, col] of Object.entries(columns)) {
    col.key = key;
    t[TABLE].columns.push(col);
    (t as Record<string, Column>)[key] = col;
  }
  return t;
}

export const isTable = (value: unknown): value is Table => typeof value === 'object' && value !== null && TABLE in value;

const id = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** CREATE TABLE IF NOT EXISTS for one table; what `tgcloud migrate` does for a new table. */
export function createTableSql(t: Table): string {
  const { name, columns } = t[TABLE];
  const defs = columns.map((c) => {
    let d = `${id(c.name)} ${c.type}`;
    if (c._pk) d += ' PRIMARY KEY';
    if (c._notNull) d += ' NOT NULL';
    if (c._unique) d += ' UNIQUE';
    if (c._default !== undefined) d += ` DEFAULT ${typeof c._default === 'number' ? c._default : `'${String(c._default).replace(/'/g, "''")}'`}`;
    return d;
  });
  return `CREATE TABLE IF NOT EXISTS ${id(name)} (${defs.join(', ')})`;
}

// ---- conditions and ordering ----

export interface Condition { sql: string; params: unknown[] }
interface Order { sql: string }

const value = (v: unknown) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
const cmp = (op: string) => (c: Column, v: unknown): Condition => ({ sql: `${id(c.name)} ${op} ?`, params: [value(v)] });

export const eq = cmp('=');
export const ne = cmp('<>');
export const gt = cmp('>');
export const gte = cmp('>=');
export const lt = cmp('<');
export const lte = cmp('<=');
export const inArray = (c: Column, list: readonly unknown[]): Condition =>
  list.length ? { sql: `${id(c.name)} IN (${list.map(() => '?').join(', ')})`, params: list.map(value) } : { sql: '0', params: [] };
export const isNull = (c: Column): Condition => ({ sql: `${id(c.name)} IS NULL`, params: [] });
const join = (op: string) => (...conds: (Condition | undefined)[]): Condition => {
  const list = conds.filter((c): c is Condition => !!c);
  return { sql: list.length ? `(${list.map((c) => c.sql).join(` ${op} `)})` : '1', params: list.flatMap((c) => c.params) };
};
export const and = join('AND');
export const or = join('OR');
export const asc = (c: Column): Order => ({ sql: `${id(c.name)} ASC` });
export const desc = (c: Column): Order => ({ sql: `${id(c.name)} DESC` });

// ---- the query builder ----

let d1: D1Database | null = null;
/** The runtime binds the Worker's D1 database before any project code runs. */
export const bindDb = (database: D1Database) => { d1 = database; };
const database = () => {
  if (!d1) throw new Error('sdk/db used before the runtime bound a database');
  return d1;
};

const where = (c?: Condition) => (c ? { sql: ` WHERE ${c.sql}`, params: c.params } : { sql: '', params: [] as unknown[] });

/** A row from D1 (column names) as the project sees it (property names). */
function toRow(t: Table, raw: Record<string, unknown>) {
  const row: Record<string, unknown> = {};
  for (const c of t[TABLE].columns) row[c.key] = raw[c.name] ?? null;
  return row;
}

/** The SET / VALUES part of a row object; unknown properties are an error, as in the platform's typed builder. */
function columnsOf(t: Table, row: Record<string, unknown>) {
  const out: [Column, unknown][] = [];
  for (const [key, v] of Object.entries(row)) {
    if (v === undefined) continue;
    const c = (t as Record<string, Column>)[key];
    if (!c || typeof c !== 'object' || !('name' in c)) throw new Error(`${t[TABLE].name} has no column "${key}"`);
    out.push([c, value(v)]);
  }
  return out;
}

export const db = {
  select: () => ({
    from(t: Table) {
      let cond: Condition | undefined;
      let order: Order[] = [];
      let max: number | undefined;
      const statement = () => {
        const w = where(cond);
        let sql = `SELECT * FROM ${id(t[TABLE].name)}${w.sql}`;
        if (order.length) sql += ` ORDER BY ${order.map((o) => o.sql).join(', ')}`;
        const params = [...w.params];
        if (max !== undefined) { sql += ' LIMIT ?'; params.push(max); }
        return database().prepare(sql).bind(...params);
      };
      const q = {
        where: (c: Condition) => ((cond = c), q),
        orderBy: (...o: Order[]) => ((order = o), q),
        limit: (n: number) => ((max = n), q),
        all: async () => (await statement().all<Record<string, unknown>>()).results.map((r) => toRow(t, r)),
        get: async () => {
          if (max === undefined) max = 1;
          const r = await statement().first<Record<string, unknown>>();
          return r ? toRow(t, r) : null;
        },
      };
      return q;
    },
  }),

  insert: (t: Table) => ({
    values(rows: Record<string, unknown> | Record<string, unknown>[]) {
      let conflict: { target: Column; set: Record<string, unknown> } | null = null;
      let ignore = false;
      const q = {
        onConflictDoUpdate: (c: { target: Column; set: Record<string, unknown> }) => ((conflict = c), q),
        onConflictDoNothing: () => ((ignore = true), q),
        run: async () => {
          const list = [rows].flat();
          if (!list.length) return { changes: 0 };
          const stmts = list.map((row) => {
            const cols = columnsOf(t, row);
            let sql = `INSERT${ignore ? ' OR IGNORE' : ''} INTO ${id(t[TABLE].name)} (${cols.map(([c]) => id(c.name)).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
            const params = cols.map(([, v]) => v);
            if (conflict) {
              const set = columnsOf(t, conflict.set);
              sql += ` ON CONFLICT (${id(conflict.target.name)}) DO UPDATE SET ${set.map(([c]) => `${id(c.name)} = ?`).join(', ')}`;
              params.push(...set.map(([, v]) => v));
            }
            return database().prepare(sql).bind(...params);
          });
          const results = await database().batch(stmts);
          return { changes: results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0) };
        },
      };
      return q;
    },
  }),

  update: (t: Table) => ({
    set(values: Record<string, unknown>) {
      let cond: Condition | undefined;
      const q = {
        where: (c: Condition) => ((cond = c), q),
        run: async () => {
          const set = columnsOf(t, values);
          const w = where(cond);
          const r = await database()
            .prepare(`UPDATE ${id(t[TABLE].name)} SET ${set.map(([c]) => `${id(c.name)} = ?`).join(', ')}${w.sql}`)
            .bind(...set.map(([, v]) => v), ...w.params)
            .run();
          return { changes: r.meta.changes };
        },
      };
      return q;
    },
  }),

  delete: (t: Table) => {
    let cond: Condition | undefined;
    const q = {
      where: (c: Condition) => ((cond = c), q),
      run: async () => {
        const w = where(cond);
        const r = await database().prepare(`DELETE FROM ${id(t[TABLE].name)}${w.sql}`).bind(...w.params).run();
        return { changes: r.meta.changes };
      },
    };
    return q;
  },

  $count: async (t: Table, c?: Condition) => {
    const w = where(c);
    const r = await database().prepare(`SELECT COUNT(*) AS n FROM ${id(t[TABLE].name)}${w.sql}`).bind(...w.params).first<{ n: number }>();
    return r?.n ?? 0;
  },
};
