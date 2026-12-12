import { inCidr, parseIp, UserError } from '@workers-lab/engine';

/**
 * The authorized scope of one engagement and the single gate every target-touching feature goes through.
 *
 * - `example.com`    matches exactly `example.com`
 * - `*.example.com`  matches any name under `example.com`, but not `example.com` itself
 * - `203.0.113.0/24` matches IPv4/IPv6 literals inside the range (a bare IP is a /32 or /128)
 *
 * An empty scope matches nothing: fail closed.
 */
export type ScopeKind = 'domain' | 'wildcard' | 'cidr';

export interface ScopeEntry {
  kind: ScopeKind;
  value: string;
}

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const MAX_ENTRY = 253;

function validDomain(name: string): boolean {
  if (name.length > MAX_ENTRY || !name.includes('.')) return false;
  const labels = name.split('.');
  return labels.every((l) => LABEL.test(l)) && /[a-z]/.test(labels[labels.length - 1]!);
}

/** Parses one scope entry typed by an admin. Throws UserError for anything malformed. */
export function parseScopeEntry(raw: string): ScopeEntry {
  const s = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!s || s.length > MAX_ENTRY) throw new UserError(`Invalid scope entry: ${raw.slice(0, 64)}`);

  if (s.includes('/') || parseIp(s)) {
    const [base = '', len] = s.split('/');
    const ip = parseIp(base);
    if (!ip) throw new UserError(`Invalid CIDR: ${raw.slice(0, 64)}`);
    const bits = ip.v === 4 ? 32 : 128;
    const n = len === undefined ? bits : Number(len);
    if (!Number.isInteger(n) || n < 0 || n > bits) throw new UserError(`Invalid CIDR prefix: ${raw.slice(0, 64)}`);
    // a /0 is "the whole internet": never a valid authorization
    if (n < (ip.v === 4 ? 8 : 16)) throw new UserError('CIDR too broad: use /8 (IPv4) or /16 (IPv6) or narrower.');
    return { kind: 'cidr', value: `${base}/${n}` };
  }

  if (s.startsWith('*.')) {
    const base = s.slice(2);
    if (!validDomain(base)) throw new UserError(`Invalid wildcard domain: ${raw.slice(0, 64)}`);
    return { kind: 'wildcard', value: `*.${base}` };
  }
  if (!validDomain(s)) throw new UserError(`Invalid domain: ${raw.slice(0, 64)}`);
  return { kind: 'domain', value: s };
}

/** A target as a tester types it: a hostname, an IP, or a URL. Returns the bare host, or null. */
export function targetHost(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 2048) return null;
  let host = s;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      host = new URL(s).hostname;
    } catch {
      return null;
    }
  } else {
    host = s.split('/')[0]!.replace(/:\d+$/, '');
  }
  host = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (parseIp(host)) return host;
  return validDomain(host) ? host : null;
}

export function entryMatches(entry: ScopeEntry, host: string): boolean {
  const ip = parseIp(host);
  if (entry.kind === 'cidr') return ip !== null && inCidr(host, entry.value);
  if (ip) return false;
  if (entry.kind === 'domain') return host === entry.value;
  return host.endsWith(entry.value.slice(1)); // '*.example.com' → '.example.com'
}

/** The gate. Empty scope, unparsable target or no matching entry → false. */
export function isInScope(target: string, scope: readonly ScopeEntry[]): boolean {
  if (!scope.length) return false;
  const host = targetHost(target);
  if (!host) return false;
  return scope.some((e) => entryMatches(e, host));
}

/** Second-level public suffixes common in this course's region; not a full Public Suffix List. */
const TWO_LEVEL_SUFFIXES = new Set([
  'com.tr', 'edu.tr', 'org.tr', 'net.tr', 'gov.tr', 'gen.tr', 'av.tr', 'bel.tr',
  'co.uk', 'ac.uk', 'org.uk', 'com.au', 'co.jp', 'com.br', 'co.za',
]);

/** `api.dev.example.com.tr` → `example.com.tr`. */
export function registrableDomain(host: string): string {
  const labels = host.split('.');
  const keep = labels.length >= 3 && TWO_LEVEL_SUFFIXES.has(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

/**
 * Root domains whose Certificate Transparency logs are watched for this scope: the registrable domain of
 * every domain entry, because drift is exactly "a new name appeared next to the ones you were authorized for".
 */
export function ctRoots(scope: readonly ScopeEntry[]): string[] {
  const roots = new Set<string>();
  for (const e of scope) {
    if (e.kind === 'cidr') continue;
    roots.add(registrableDomain(e.kind === 'wildcard' ? e.value.slice(2) : e.value));
  }
  // a root under another root adds nothing: example.com already covers api.example.com
  const all = [...roots];
  return all.filter((r) => !all.some((o) => o !== r && r.endsWith(`.${o}`))).sort();
}
