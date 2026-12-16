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
  // IPv4 inside IPv6: mapped (::ffff:127.0.0.1), the deprecated compatible form (::127.0.0.1) and NAT64
  // (64:ff9b::/96, 64:ff9b:1::/48) would otherwise carry any private IPv4 address past the list above
  '::ffff:0:0/96', '::/96', '64:ff9b::/96', '64:ff9b:1::/48',
] as const;
