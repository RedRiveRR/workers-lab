import type { AdvisoryItem, SourceId } from './types';

/**
 * Do not copy this write pattern. KV allows 1,000 writes a day for the whole account, and this store writes once per
 * advisory plus cursors and a last-run record on every run. Keep such state in D1 (see lat.md/limits.md).
 */

export interface SeenRecord {
  firstSeenAt: string;
  lastSource: SourceId;
  hasPoc: boolean;
  isKev: boolean;
}

const SEEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

export function canonicalKey(item: AdvisoryItem): string {
  const id = (item.cveId || item.id).toUpperCase().trim();
  return `seen:${id}`;
}

export async function checkAndMarkSeen(
  kv: KVNamespace,
  item: AdvisoryItem,
  notifyOnPocUpgrade: boolean,
): Promise<{ status: 'new' | 'upgrade' | 'seen' }> {
  const key = canonicalKey(item);
  const existingRaw = await kv.get(key);

  const hasPoc = item.pocUrls.length > 0;
  const isKev = Boolean(item.isKev);

  if (!existingRaw) {
    const rec: SeenRecord = {
      firstSeenAt: new Date().toISOString(),
      lastSource: item.source,
      hasPoc,
      isKev,
    };
    await kv.put(key, JSON.stringify(rec), { expirationTtl: SEEN_TTL_SECONDS });
    return { status: 'new' };
  }

  let existing: SeenRecord | null = null;
  try {
    existing = JSON.parse(existingRaw) as SeenRecord;
  } catch {
    return { status: 'seen' };
  }

  const gainedPoc = notifyOnPocUpgrade && hasPoc && !existing.hasPoc;
  const gainedKev = isKev && !existing.isKev;

  if (gainedPoc || gainedKev) {
    const updated: SeenRecord = {
      ...existing,
      lastSource: item.source,
      hasPoc: existing.hasPoc || hasPoc,
      isKev: existing.isKev || isKev,
    };
    await kv.put(key, JSON.stringify(updated), { expirationTtl: SEEN_TTL_SECONDS });
    return { status: 'upgrade' };
  }

  return { status: 'seen' };
}

export async function getCursor(kv: KVNamespace, source: SourceId): Promise<string | null> {
  return kv.get(`cursor:${source}`);
}

export async function setCursor(kv: KVNamespace, source: SourceId, value: string): Promise<void> {
  await kv.put(`cursor:${source}`, value);
}

export async function saveLastRun(kv: KVNamespace, summary: unknown): Promise<void> {
  await kv.put('meta:last_run', JSON.stringify(summary));
}

export async function getLastRun(kv: KVNamespace): Promise<string | null> {
  return kv.get('meta:last_run');
}
