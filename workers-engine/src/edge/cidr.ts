/** IPv4 and IPv6 addresses as big integers, and CIDR membership. No dependencies. */

export interface ParsedIp {
  v: 4 | 6;
  n: bigint;
}

function v4(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8n) | BigInt(v);
  }
  return n;
}

function v6(ip: string): bigint | null {
  let s = ip.toLowerCase();
  if (s.includes('.')) {
    // ::ffff:1.2.3.4 — rewrite the IPv4 tail as two hex groups
    const at = s.lastIndexOf(':');
    const tail = v4(s.slice(at + 1));
    if (tail === null) return null;
    s = `${s.slice(0, at + 1)}${(tail >> 16n).toString(16)}:${(tail & 0xffffn).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (x: string | undefined) => (x ? x.split(':') : []);
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  let n = 0n;
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(`0x${g}`);
  }
  return n;
}

export function parseIp(ip: string): ParsedIp | null {
  const a = v4(ip);
  if (a !== null) return { v: 4, n: a };
  const b = v6(ip.replace(/^\[|\]$/g, ''));
  return b === null ? null : { v: 6, n: b };
}

export function inCidr(ip: string, cidr: string): boolean {
  const [base = '', lenText] = cidr.trim().split('/');
  const a = parseIp(ip);
  const b = parseIp(base);
  if (!a || !b || a.v !== b.v) return false;
  const bits = a.v === 4 ? 32 : 128;
  const len = lenText === undefined ? bits : Number(lenText);
  if (!Number.isInteger(len) || len < 0 || len > bits) return false;
  const shift = BigInt(bits - len);
  return a.n >> shift === b.n >> shift;
}

export const inAnyCidr = (ip: string, cidrs: readonly string[]) => cidrs.some((c) => inCidr(ip, c));

/** Loopback, private, link-local, CGNAT, unique-local and unspecified ranges: never a crawl or fetch target. */
export const PRIVATE_CIDRS = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.168.0.0/16', '::/128', '::1/128', 'fc00::/7', 'fe80::/10',
  '64:ff9b:1::/48', // NAT64 for local use only: always inside a private network
] as const;

/** `[prefix, prefix length]` of the IPv6 ranges that carry an IPv4 address, and where it sits. */
const V4_IN_V6: readonly [string, number, (n: bigint) => bigint][] = [
  ['::ffff:0:0', 96, (n) => n & 0xffffffffn], // IPv4-mapped: ::ffff:a.b.c.d
  ['::', 96, (n) => n & 0xffffffffn], // IPv4-compatible (deprecated): ::a.b.c.d
  ['64:ff9b::', 96, (n) => n & 0xffffffffn], // NAT64 well-known prefix
  ['2002::', 16, (n) => (n >> 80n) & 0xffffffffn], // 6to4: 2002:AABB:CCDD::
  ['2001::', 32, (n) => (n & 0xffffffffn) ^ 0xffffffffn], // Teredo: the client address, bits inverted
];

/** The IPv4 address an IPv6 literal carries (mapped, compatible, NAT64, 6to4, Teredo), else null. */
export function embeddedIpv4(ip: string): string | null {
  const a = parseIp(ip);
  if (!a || a.v !== 6) return null;
  for (const [prefix, len, extract] of V4_IN_V6) {
    if (!inCidr(ip, `${prefix}/${len}`)) continue;
    const n = extract(a.n);
    return [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 0xffn)).join('.');
  }
  return null;
}

/** In PRIVATE_CIDRS, or an IPv6 address that carries an IPv4 address in PRIVATE_CIDRS. */
export function isPrivateIp(ip: string): boolean {
  if (inAnyCidr(ip, PRIVATE_CIDRS)) return true;
  const v4 = embeddedIpv4(ip);
  return v4 !== null && inAnyCidr(v4, PRIVATE_CIDRS);
}
