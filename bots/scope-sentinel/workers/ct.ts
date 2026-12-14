import { isPublicTarget, log } from '@workers-lab/engine';
import { targetHost } from './scope';

/**
 * Passive reconnaissance only: Certificate Transparency logs are public records of issued certificates.
 * Nothing here sends a single packet to the target itself.
 */
export const CT_SOURCE = 'https://crt.sh/';
/**
 * A large crt.sh answer costs CPU to parse, and the free plan allows 10 ms per invocation: a root whose answer is
 * bigger is skipped and reported. The body is read in chunks and the download stops as soon as it passes the cap.
 */
export const MAX_CT_BYTES = 512 * 1024;

/** The body as text, or null once it would pass `max` bytes (the rest is never downloaded). */
export async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
export const MAX_NAMES = 500;

export function ctUrl(root: string): string {
  const u = new URL(CT_SOURCE);
  u.searchParams.set('q', `%.${root}`);
  u.searchParams.set('output', 'json');
  u.searchParams.set('exclude', 'expired');
  u.searchParams.set('deduplicate', 'Y');
  return u.toString();
}

/** Every distinct hostname under `root` in a crt.sh JSON answer. The feed is untrusted data. */
export function parseCtNames(data: unknown, root: string): string[] {
  if (!Array.isArray(data)) return [];
  const out = new Set<string>();
  for (const row of data) {
    const raw = (row as { name_value?: unknown })?.name_value;
    if (typeof raw !== 'string') continue;
    for (const line of raw.split('\n')) {
      const host = targetHost(line.trim().replace(/^\*\./, ''));
      if (!host || (host !== root && !host.endsWith(`.${root}`))) continue;
      out.add(host);
      if (out.size >= MAX_NAMES) return [...out].sort();
    }
  }
  return [...out].sort();
}

export type CtResult = { ok: true; names: string[] } | { ok: false; reason: string };

export async function fetchCtNames(root: string, fetcher: typeof fetch = fetch): Promise<CtResult> {
  const url = ctUrl(root);
  if (!isPublicTarget(url)) return { ok: false, reason: 'source not public' };
  let res: Response;
  try {
    res = await fetcher(url, { headers: { 'user-agent': 'workers-lab-scope-sentinel/1.0 (passive CT lookup)' } });
  } catch (err) {
    log('warn', 'ct fetch failed', { root, error: String(err) });
    return { ok: false, reason: 'fetch failed' };
  }
  if (!res.ok) return { ok: false, reason: `crt.sh answered ${res.status}` };
  const text = await readCapped(res, MAX_CT_BYTES);
  if (text === null) return { ok: false, reason: 'answer too large' };
  try {
    return { ok: true, names: parseCtNames(JSON.parse(text), root) };
  } catch {
    return { ok: false, reason: 'answer not JSON' };
  }
}
