import { hex, hmacSha256, HttpError, safeEqual } from '@workers-lab/engine';
import { SEVERITIES, type Severity } from './store';

/**
 * The os-lab bridge. Active testing happens only on the student's own lab VMs; they report a passive summary
 * here, signed with a shared secret:
 *
 *   X-SS-Timestamp: <unix seconds>
 *   X-SS-Signature: hex(HMAC-SHA256(INGEST_SECRET, "<timestamp>.<raw body>"))
 */
export const MAX_SKEW_SEC = 300;
export const MAX_BODY = 16 * 1024;
export const EVENTS = ['started', 'finished', 'failed', 'finding'] as const;
export type IngestEvent = (typeof EVENTS)[number];

export interface IngestReport {
  engagement: number;
  vm: string;
  event: IngestEvent;
  target: string;
  summary: string;
  severity?: Severity;
}

export async function sign(secret: string, timestamp: string, body: string): Promise<string> {
  return hex(await hmacSha256(secret, `${timestamp}.${body}`));
}

/** Throws HttpError unless the request carries a fresh, valid signature. The secret missing = closed. */
export async function verifySignature(
  secret: string | undefined,
  timestamp: string | null,
  signature: string | null,
  body: string,
  now: number,
): Promise<void> {
  if (!secret) throw new HttpError(503, 'Ingest is not configured');
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) {
    throw new HttpError(401, 'Missing or malformed signature');
  }
  if (Math.abs(now - Number(timestamp)) > MAX_SKEW_SEC) throw new HttpError(401, 'Stale timestamp');
  if (!safeEqual(await sign(secret, timestamp, body), signature)) throw new HttpError(401, 'Bad signature');
}

const VM_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Validates the JSON a VM sent. Everything in it is untrusted text. */
export function parseReport(data: unknown): IngestReport {
  const d = (data ?? {}) as Record<string, unknown>;
  const engagement = Number(d.engagement);
  if (!Number.isSafeInteger(engagement) || engagement <= 0) throw new HttpError(400, 'engagement must be a positive integer');
  const vm = String(d.vm ?? '').toLowerCase();
  if (!VM_RE.test(vm)) throw new HttpError(400, 'vm must be 1-32 chars of a-z, 0-9, -');
  const event = String(d.event ?? '') as IngestEvent;
  if (!EVENTS.includes(event)) throw new HttpError(400, `event must be one of ${EVENTS.join(', ')}`);
  const target = String(d.target ?? '').trim();
  if (!target || target.length > 253) throw new HttpError(400, 'target is required');
  const summary = String(d.summary ?? '').trim().slice(0, 500);
  if (!summary) throw new HttpError(400, 'summary is required');
  let severity: Severity | undefined;
  if (event === 'finding') {
    severity = String(d.severity ?? '') as Severity;
    if (!SEVERITIES.includes(severity)) throw new HttpError(400, `severity must be one of ${SEVERITIES.join(', ')}`);
  }
  return { engagement, vm, event, target, summary, ...(severity ? { severity } : {}) };
}
