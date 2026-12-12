/**
 * A small, honest subset of the Wireshark-like expression language Cloudflare Gateway rules are written in:
 *
 *   dns.fqdn == "x.example.com" and not (net.dst.port in {22 3389}) or http.request.uri matches ".*admin.*"
 *
 * Supported: `and` `or` `not` `&&` `||` `!`, parentheses, `==` `!=` `eq` `ne` `<` `<=` `>` `>=`, `in {…}` with
 * strings, numbers, IPs and CIDRs, `matches` / `~` (regex), `contains`, and a bare boolean field.
 * Anything else — `any(...)`, lists (`$uuid`), unknown syntax — makes `parse` return `{ ok: false }`, and the
 * simulator says it cannot tell instead of guessing.
 */
import { inCidr, parseIp } from '@workers-lab/engine';

export type Value = string | number | { cidr: string };
export type Node =
  | { t: 'and' | 'or'; a: Node; b: Node }
  | { t: 'not'; a: Node }
  | { t: 'cmp'; field: string; op: string; value: Value | Value[] }
  | { t: 'bool'; field: string }
  | { t: 'const'; value: boolean };

export type Facts = Record<string, string | number | boolean | undefined>;
export type Parsed = { ok: true; node: Node; fields: string[] } | { ok: false; reason: string };

type Tok = { k: 'id' | 'str' | 'num' | 'op' | 'p'; v: string };

const OPS = ['==', '!=', '<=', '>=', '&&', '||', '<', '>', '!', '~'];
const WORD_OPS = new Set(['and', 'or', 'not', 'eq', 'ne', 'in', 'matches', 'contains', 'lt', 'le', 'gt', 'ge']);

function tokenize(src: string): Tok[] | string {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"') {
      let s = '';
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < src.length) { s += src[i + 1]; i += 2; continue; }
        s += src[i++];
      }
      if (src[i] !== '"') return 'unterminated string';
      i++;
      out.push({ k: 'str', v: s });
      continue;
    }
    if ('(){}'.includes(ch)) { out.push({ k: 'p', v: ch }); i++; continue; }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) { out.push({ k: 'op', v: op }); i += op.length; continue; }
    const m = /^[A-Za-z0-9_.:\/\[\]*$-]+/.exec(src.slice(i));
    if (!m) return `unexpected "${ch}"`;
    const word = m[0];
    i += word.length;
    if (word.startsWith('$')) return 'lists ($id) are not supported';
    if (/^-?\d+(\.\d+)?$/.test(word)) out.push({ k: 'num', v: word });
    else out.push({ k: WORD_OPS.has(word.toLowerCase()) ? 'op' : 'id', v: WORD_OPS.has(word.toLowerCase()) ? word.toLowerCase() : word });
  }
  return out;
}

class Parser {
  i = 0;
  fields = new Set<string>();
  constructor(private readonly toks: Tok[]) {}
  peek() { return this.toks[this.i]; }
  take() { return this.toks[this.i++]; }
  is(v: string) { return this.peek()?.v === v; }

  expr(): Node {
    let a = this.and();
    while (this.is('or') || this.is('||')) { this.take(); a = { t: 'or', a, b: this.and() }; }
    return a;
  }
  and(): Node {
    let a = this.not();
    while (this.is('and') || this.is('&&')) { this.take(); a = { t: 'and', a, b: this.not() }; }
    return a;
  }
  not(): Node {
    if (this.is('not') || this.is('!')) { this.take(); return { t: 'not', a: this.not() }; }
    return this.primary();
  }
  primary(): Node {
    const tok = this.take();
    if (!tok) throw new Error('unexpected end');
    if (tok.v === '(') {
      const n = this.expr();
      if (this.take()?.v !== ')') throw new Error('missing )');
      return n;
    }
    if (tok.k !== 'id') throw new Error(`unexpected "${tok.v}"`);
    if (this.is('(')) throw new Error(`function ${tok.v}() is not supported`);
    if (tok.v === 'true' || tok.v === 'false') return { t: 'const', value: tok.v === 'true' };
    this.fields.add(tok.v);
    const op = this.peek();
    if (!op || op.k !== 'op' || ['and', 'or', '&&', '||'].includes(op.v)) return { t: 'bool', field: tok.v };
    this.take();
    const norm = ({ eq: '==', ne: '!=', lt: '<', le: '<=', gt: '>', ge: '>=', '~': 'matches' } as Record<string, string>)[op.v] ?? op.v;
    if (norm === 'in') {
      if (this.take()?.v !== '{') throw new Error('in needs { … }');
      const set: Value[] = [];
      while (!this.is('}')) {
        const v = this.take();
        if (!v) throw new Error('missing }');
        set.push(this.value(v));
      }
      this.take();
      return { t: 'cmp', field: tok.v, op: 'in', value: set };
    }
    if (!['==', '!=', '<', '<=', '>', '>=', 'matches', 'contains'].includes(norm)) throw new Error(`operator ${op.v} not supported`);
    const v = this.take();
    if (!v) throw new Error('missing value');
    const value = this.value(v);
    if (norm === 'matches') {
      try { new RegExp(String(value)); } catch { throw new Error('invalid regex'); }
    }
    return { t: 'cmp', field: tok.v, op: norm, value };
  }
  value(v: Tok): Value {
    if (v.k === 'str') return v.v;
    if (v.k === 'num') return Number(v.v);
    if (v.k === 'id' && (parseIp(v.v.split('/')[0]!) !== null)) return v.v.includes('/') ? { cidr: v.v } : v.v;
    throw new Error(`unexpected value "${v.v}"`);
  }
}

/** Empty traffic means "everything" in Gateway: it parses to `true`. */
export function parse(src: string | undefined | null): Parsed {
  const text = (src ?? '').trim();
  if (!text) return { ok: true, node: { t: 'const', value: true }, fields: [] };
  if (text.length > 4000) return { ok: false, reason: 'expression too long' };
  const toks = tokenize(text);
  if (typeof toks === 'string') return { ok: false, reason: toks };
  const p = new Parser(toks);
  try {
    const node = p.expr();
    if (p.i !== toks.length) return { ok: false, reason: `unexpected "${toks[p.i]!.v}"` };
    return { ok: true, node, fields: [...p.fields] };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

function eqValue(fact: string | number | boolean, v: Value): boolean {
  if (typeof v === 'object') return typeof fact === 'string' && parseIp(fact) !== null && inCidr(fact, v.cidr);
  if (typeof v === 'number') return Number(fact) === v;
  return String(fact).toLowerCase() === v.toLowerCase();
}

/** true / false, or undefined when a field the expression needs is not in the facts. */
export function evaluate(n: Node, f: Facts): boolean | undefined {
  switch (n.t) {
    case 'const': return n.value;
    case 'not': { const a = evaluate(n.a, f); return a === undefined ? undefined : !a; }
    case 'and': {
      const a = evaluate(n.a, f);
      if (a === false) return false;
      const b = evaluate(n.b, f);
      return b === false ? false : a === undefined || b === undefined ? undefined : true;
    }
    case 'or': {
      const a = evaluate(n.a, f);
      if (a === true) return true;
      const b = evaluate(n.b, f);
      return b === true ? true : a === undefined || b === undefined ? undefined : false;
    }
    case 'bool': { const v = f[n.field]; return v === undefined ? undefined : Boolean(v); }
    case 'cmp': {
      const fact = f[n.field];
      if (fact === undefined) return undefined;
      const v = n.value;
      if (n.op === 'in') return (v as Value[]).some((x) => eqValue(fact, x));
      if (Array.isArray(v)) return undefined;
      if (n.op === '==') return eqValue(fact, v);
      if (n.op === '!=') return !eqValue(fact, v);
      if (n.op === 'matches') return new RegExp(String(v)).test(String(fact));
      if (n.op === 'contains') return String(fact).toLowerCase().includes(String(v).toLowerCase());
      const a = Number(fact);
      const b = Number(v);
      return n.op === '<' ? a < b : n.op === '<=' ? a <= b : n.op === '>' ? a > b : a >= b;
    }
  }
}

/** A canonical spelling, so two rules that say the same thing compare equal. */
export function canonical(src: string | undefined | null): string {
  return (src ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}
