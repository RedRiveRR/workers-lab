import { db } from 'sdk';
import { eq, lt } from 'sdk/db';
import { audit, engagements } from '../schema.js';
import { deleteEngagement, now } from '../lib/config.js';

const AUDIT_KEEP_SEC = 90 * 86_400;
const CLOSED_KEEP_SEC = 30 * 86_400;

/** Nightly retention: old audit lines, and closed engagements in full after 30 days. */
export default async function () {
  await db.delete(audit).where(lt(audit.at, now() - AUDIT_KEEP_SEC)).run();
  const closed = await db.select().from(engagements).where(eq(engagements.status, 'closed')).all();
  for (const e of closed) if ((e.closedAt ?? 0) < now() - CLOSED_KEEP_SEC) await deleteEngagement(e.id);
}
