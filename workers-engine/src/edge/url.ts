import { isPrivateIp, parseIp } from './cidr';

const TRACKING = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid)$/i;

/** One spelling per page: http(s) only, no credentials, no fragment, no tracking parameters, sorted query. */
export function normalizeUrl(href: string, base?: string | URL): string | null {
  let u: URL;
  try {
    u = new URL(href.trim(), base);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  return u.toString();
}

/**
 * SSRF guard: never a loopback, private or internal target. Workers cannot reach private networks
 * anyway, and they cannot resolve DNS first, so this is defence in depth on the names and literals we see.
 * Use it before every fetch of a URL a user gave you (security rule 8).
 */
export function isPublicTarget(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) return false;
  if (parseIp(host)) return !isPrivateIp(host);
  return host.includes('.');
}
