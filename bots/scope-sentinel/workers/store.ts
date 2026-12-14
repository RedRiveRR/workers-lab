import { nowSec, UserError } from '@workers-lab/engine';
import type { ScopeEntry, ScopeKind } from './scope';

export interface Engagement {
  id: number;
  owner_id: number;
  label: string;
  roe: string;
  status: 'active' | 'closed';
  created_at: number;
  closed_at: number | null;
}

export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Engagement ids come from chat text: positive integers only. */
export function parseId(raw: string | undefined): number {
  const n = Number((raw ?? '').trim());
  if (!Number.isSafeInteger(n) || n <= 0) throw new UserError('Engagement id must be a positive number (see /engagements).');
  return n;
}

export async function getEngagement(db: D1Database, id: number): Promise<Engagement | null> {
  return db.prepare('SELECT * FROM ss_engagements WHERE id = ?').bind(id).first<Engagement>();
}

/** An engagement that exists and is still active; anything else is refused. */
export async function activeEngagement(db: D1Database, id: number): Promise<Engagement> {
  const e = await getEngagement(db, id);
  if (!e) throw new UserError(`No engagement #${id}.`);
  if (e.status !== 'active') throw new UserError(`Engagement #${id} is closed.`);
  return e;
}

export async function loadScope(db: D1Database, engagementId: number): Promise<ScopeEntry[]> {
  const { results } = await db
    .prepare('SELECT kind, value FROM ss_scope WHERE engagement_id = ? ORDER BY value')
    .bind(engagementId)
    .all<{ kind: ScopeKind; value: string }>();
  return results.map((r) => ({ kind: r.kind, value: r.value }));
}

export async function audit(
  db: D1Database,
  entry: { engagementId: number | null; actor: string; action: string; target?: string; outcome: string },
): Promise<void> {
  await db
    .prepare('INSERT INTO ss_audit (engagement_id, actor, action, target, outcome, at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(entry.engagementId, entry.actor, entry.action, (entry.target ?? '').slice(0, 253), entry.outcome, nowSec())
    .run();
}

/** Random 128-bit token as 32 hex chars: the only secret in an OOB callback URL. */
export function newToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export const TOKEN_RE = /^[0-9a-f]{32}$/;

/** Every table of this bot that hangs off an engagement, in delete order. */
const CHILD_TABLES = ['ss_scope', 'ss_tokens', 'ss_hits', 'ss_drift', 'ss_ct_roots', 'ss_findings', 'ss_audit'] as const;

export function deleteEngagementStatements(db: D1Database, engagementId: number): D1PreparedStatement[] {
  return [
    ...CHILD_TABLES.map((t) => db.prepare(`DELETE FROM ${t} WHERE engagement_id = ?`).bind(engagementId)),
    db.prepare('DELETE FROM ss_engagements WHERE id = ?').bind(engagementId),
  ];
}
