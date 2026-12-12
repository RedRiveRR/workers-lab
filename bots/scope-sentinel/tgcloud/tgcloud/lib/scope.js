import { UserError } from './engine/validate.js';

/**
 * The scope gate, the same rules as the Workers half (workers/scope.ts), without `URL`: Serverless documents
 * no URL class. `example.com` is exact, `*.example.com` covers names under it, a CIDR covers its range.
 * An empty scope matches nothing (fail closed).
 */
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

function validDomain(name) {
  if (name.length > 253 || !name.includes('.')) return false;
  const labels = name.split('.');
  return labels.every((l) => LABEL.test(l)) && /[a-z]/.test(labels[labels.length - 1]);
}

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

function inCidr(ip, cidr) {
  const [base, len] = cidr.split('/');
  const a = parseIp(ip);
  const b = parseIp(base);
  if (!a || !b || a.v !== b.v) return false;
  const shift = BigInt((a.v === 4 ? 32 : 128) - Number(len));
  return a.n >> shift === b.n >> shift;
}

/** One scope entry as an admin typed it. Throws UserError for anything malformed or over-broad. */
export function parseScopeEntry(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/\.$/, '');
  const shown = String(raw ?? '').slice(0, 64);
  if (!s || s.length > 253) throw new UserError(`Invalid scope entry: ${shown}`);
  if (s.includes('/') || parseIp(s)) {
    const [base, len] = s.split('/');
    const ip = parseIp(base);
    if (!ip) throw new UserError(`Invalid CIDR: ${shown}`);
    const bits = ip.v === 4 ? 32 : 128;
    const n = len === undefined ? bits : Number(len);
    if (!Number.isInteger(n) || n < 0 || n > bits) throw new UserError(`Invalid CIDR prefix: ${shown}`);
    if (n < (ip.v === 4 ? 8 : 16)) throw new UserError('CIDR too broad: use /8 (IPv4) or /16 (IPv6) or narrower.');
    return { kind: 'cidr', value: `${base}/${n}` };
  }
  if (s.startsWith('*.')) {
    if (!validDomain(s.slice(2))) throw new UserError(`Invalid wildcard domain: ${shown}`);
    return { kind: 'wildcard', value: s };
  }
  if (!validDomain(s)) throw new UserError(`Invalid domain: ${shown}`);
  return { kind: 'domain', value: s };
}

/** `https://www.example.com:8443/x` → `www.example.com`; null when it is not a host. */
export function targetHost(raw) {
  let s = String(raw ?? '').trim().toLowerCase();
  if (!s || s.length > 2048) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^[^@/]*@/, '');
  let host = s.split(/[/?#]/)[0];
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else if ((host.match(/:/g) ?? []).length === 1) host = host.split(':')[0];
  host = host.replace(/\.$/, '');
  if (parseIp(host)) return host;
  return validDomain(host) ? host : null;
}

export function entryMatches(entry, host) {
  const ip = parseIp(host);
  if (entry.kind === 'cidr') return ip !== null && inCidr(host, entry.value);
  if (ip) return false;
  if (entry.kind === 'domain') return host === entry.value;
  return host.endsWith(entry.value.slice(1));
}

export function isInScope(target, scope) {
  if (!scope?.length) return false;
  const host = targetHost(target);
  return host !== null && scope.some((e) => entryMatches(e, host));
}

const TWO_LEVEL = new Set(['com.tr', 'edu.tr', 'org.tr', 'net.tr', 'gov.tr', 'gen.tr', 'av.tr', 'bel.tr', 'co.uk', 'ac.uk', 'org.uk', 'com.au', 'co.jp', 'com.br', 'co.za']);

export function registrableDomain(host) {
  const labels = host.split('.');
  return labels.slice(-(labels.length >= 3 && TWO_LEVEL.has(labels.slice(-2).join('.')) ? 3 : 2)).join('.');
}

export function ctRoots(scope) {
  const roots = [...new Set(scope.filter((e) => e.kind !== 'cidr').map((e) => registrableDomain(e.kind === 'wildcard' ? e.value.slice(2) : e.value)))];
  return roots.filter((r) => !roots.some((o) => o !== r && r.endsWith(`.${o}`))).sort();
}

/** crt.sh JSON → hostnames under `root`. The feed is untrusted data. */
export function parseCtNames(data, root, max = 500) {
  const out = new Set();
  for (const row of Array.isArray(data) ? data : []) {
    if (typeof row?.name_value !== 'string') continue;
    for (const line of row.name_value.split('\n')) {
      const host = targetHost(line.trim().replace(/^\*\./, ''));
      if (!host || (host !== root && !host.endsWith(`.${root}`))) continue;
      out.add(host);
      if (out.size >= max) return [...out].sort();
    }
  }
  return [...out].sort();
}

export const ctUrl = (root) => `https://crt.sh/?q=${encodeURIComponent(`%.${root}`)}&output=json&exclude=expired&deduplicate=Y`;
