import { log } from '@workers-lab/engine';
import { normalizePosture, type Posture } from './policy';

/**
 * Read-only Cloudflare API access. The token needs only "Zero Trust: Read" (Account). It lives in a Worker
 * secret, is never logged, never echoed, and is never accepted through chat. The bot never writes config.
 */
export const API = 'https://api.cloudflare.com/client/v4';
const ACCOUNT_RE = /^[0-9a-f]{32}$/;

export const PATHS = {
  rules: 'gateway/rules',
  apps: 'access/apps',
  devices: 'devices/settings',
  gateway: 'gateway/configuration',
} as const;

export type SnapshotResult = { ok: true; posture: Posture; partial: string[] } | { ok: false; reason: string };

/** Fail closed: without both a token and a well-formed account id nothing is fetched. */
export function configured(token: string | undefined, accountId: string | undefined): string | null {
  if (!token) return 'CF_API_TOKEN secret is not set';
  if (!accountId || !ACCOUNT_RE.test(accountId)) return 'CF_ACCOUNT_ID is not set (32 hex characters)';
  return null;
}

export async function takeSnapshot(token: string | undefined, accountId: string | undefined, fetcher: typeof fetch = fetch): Promise<SnapshotResult> {
  const missing = configured(token, accountId);
  if (missing) return { ok: false, reason: missing };

  const partial: string[] = [];
  const raw: Record<string, unknown> = {};
  for (const [key, path] of Object.entries(PATHS)) {
    try {
      const res = await fetcher(`${API}/accounts/${accountId}/${path}`, {
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401 || res.status === 403) return { ok: false, reason: `token refused on ${path} (${res.status}): it needs Zero Trust Read` };
      const body = (await res.json().catch(() => null)) as { success?: boolean; result?: unknown } | null;
      if (!res.ok || !body?.success) {
        partial.push(path);
        continue;
      }
      raw[key] = body.result;
    } catch (err) {
      // never log the request itself: its headers carry the token
      log('warn', 'zt-drift-guard snapshot call failed', { path, error: err instanceof Error ? err.name : 'error' });
      partial.push(path);
    }
  }
  if (partial.length === Object.keys(PATHS).length) return { ok: false, reason: 'Cloudflare API unreachable' };
  return { ok: true, posture: normalizePosture(raw), partial };
}
