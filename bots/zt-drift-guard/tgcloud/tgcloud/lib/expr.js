/**
 * The same Gateway expression subset as workers/expr.ts, in plain JavaScript for Telegram Serverless
 * (no npm packages, no URL class). Unsupported syntax → { ok: false }: the simulator never guesses.
 */

function v4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = (n << 8n) | BigInt(Number(p));
  }
  return n;
}

function v6(ip) {
  if (!/^[0-9a-f:]+$/.test(ip) || !ip.includes(':')) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  let n = 0n;
  for (const g of [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail]) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

export function parseIp(ip) {
  const s = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
  const a = v4(s);
  if (a !== null) return { v: 4, n: a };
  const b = v6(s);
  return b === null ? null : { v: 6, n: b };
}

export function inCidr(ip, cidr) {
  const [base, len] = cidr.split('/');
  const a = parseIp(ip);
  const b = parseIp(base);
  if (!a || !b || a.v !== b.v) return false;
  const bits = a.v === 4 ? 32 : 128;
  const l = len === undefined ? bits : Number(len);
  if (!Number.isInteger(l) || l < 0 || l > bits) return false;
  const shift = BigInt(bits - l);
  return a.n >> shift === b.n >> shift;
}

const OPS = ['==', '!=', '<=', '>=', '&&', '||', '<', '>', '!', '~'];
const WORD_OPS = new Set(['and', 'or', 'not', 'eq', 'ne', 'in', 'matches', 'contains', 'lt', 'le', 'gt', 'ge']);

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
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
    else if (WORD_OPS.has(word.toLowerCase())) out.push({ k: 'op', v: word.toLowerCase() });
    else out.push({ k: 'id', v: word });
  }
  return out;
}

const NORM = { eq: '==', ne: '!=', lt: '<', le: '<=', gt: '>', ge: '>=', '~': 'matches' };

function parser(toks) {
  let i = 0;
  const fields = new Set();
  const peek = () => toks[i];
  const take = () => toks[i++];
  const is = (v) => peek()?.v === v;

  function value(v) {
    if (v.k === 'str') return v.v;
    if (v.k === 'num') return Number(v.v);
    if (v.k === 'id' && parseIp(v.v.split('/')[0]) !== null) return v.v.includes('/') ? { cidr: v.v } : v.v;
    throw new Error(`unexpected value "${v.v}"`);
  }
  function primary() {
    const tok = take();
    if (!tok) throw new Error('unexpected end');
    if (tok.v === '(') {
      const n = expr();
      if (take()?.v !== ')') throw new Error('missing )');
      return n;
    }
    if (tok.k !== 'id') throw new Error(`unexpected "${tok.v}"`);
    if (is('(')) throw new Error(`function ${tok.v}() is not supported`);
    if (tok.v === 'true' || tok.v === 'false') return { t: 'const', value: tok.v === 'true' };
    fields.add(tok.v);
    const op = peek();
    if (!op || op.k !== 'op' || ['and', 'or', '&&', '||'].includes(op.v)) return { t: 'bool', field: tok.v };
    take();
    const norm = NORM[op.v] ?? op.v;
    if (norm === 'in') {
      if (take()?.v !== '{') throw new Error('in needs { … }');
      const set = [];
      while (!is('}')) {
        const v = take();
        if (!v) throw new Error('missing }');
        set.push(value(v));
      }
      take();
      return { t: 'cmp', field: tok.v, op: 'in', value: set };
    }
    if (!['==', '!=', '<', '<=', '>', '>=', 'matches', 'contains'].includes(norm)) throw new Error(`operator ${op.v} not supported`);
    const v = take();
    if (!v) throw new Error('missing value');
    const val = value(v);
    if (norm === 'matches') {
      try { new RegExp(String(val)); } catch { throw new Error('invalid regex'); }
    }
    return { t: 'cmp', field: tok.v, op: norm, value: val };
  }
  function not() {
    if (is('not') || is('!')) { take(); return { t: 'not', a: not() }; }
    return primary();
  }
  function and() {
    let a = not();
    while (is('and') || is('&&')) { take(); a = { t: 'and', a, b: not() }; }
    return a;
  }
  function expr() {
    let a = and();
    while (is('or') || is('||')) { take(); a = { t: 'or', a, b: and() }; }
    return a;
  }
  return { expr, done: () => i === toks.length, at: () => toks[i], fields };
}

/** Empty traffic means "everything" in Gateway. */
export function parse(src) {
  const text = String(src ?? '').trim();
  if (!text) return { ok: true, node: { t: 'const', value: true }, fields: [] };
  if (text.length > 4000) return { ok: false, reason: 'expression too long' };
  const toks = tokenize(text);
  if (typeof toks === 'string') return { ok: false, reason: toks };
  const p = parser(toks);
  try {
    const node = p.expr();
    if (!p.done()) return { ok: false, reason: `unexpected "${p.at().v}"` };
    return { ok: true, node, fields: [...p.fields] };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function eqValue(fact, v) {
  if (typeof v === 'object') return typeof fact === 'string' && parseIp(fact) !== null && inCidr(fact, v.cidr);
  if (typeof v === 'number') return Number(fact) === v;
  return String(fact).toLowerCase() === v.toLowerCase();
}

/** true / false, or undefined when a field the expression needs is not in the facts. */
export function evaluate(n, f) {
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
      if (n.op === 'in') return v.some((x) => eqValue(fact, x));
      if (n.op === '==') return eqValue(fact, v);
      if (n.op === '!=') return !eqValue(fact, v);
      if (n.op === 'matches') return new RegExp(String(v)).test(String(fact));
      if (n.op === 'contains') return String(fact).toLowerCase().includes(String(v).toLowerCase());
      const a = Number(fact);
      const b = Number(v);
      return n.op === '<' ? a < b : n.op === '<=' ? a <= b : n.op === '>' ? a > b : a >= b;
    }
    default: return undefined;
  }
}

export const canonical = (src) => String(src ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
