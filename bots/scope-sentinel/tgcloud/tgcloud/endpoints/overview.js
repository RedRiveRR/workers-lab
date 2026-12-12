import { db } from 'sdk';
import { desc, eq } from 'sdk/db';
import { drift, engagements, findings } from '../schema.js';
import { isAdmin } from '../lib/engine/admin.js';
import { loadScope } from '../lib/config.js';

/**
 * The Mini App dashboard. The platform has verified ctx.initData before this runs; findings are confidential,
 * so anyone who is not a bot admin gets nothing but `admin: false`.
 */
export default async function (input, ctx) {
  if (!(await isAdmin(ctx.initData.user.id))) return { admin: false, engagements: [] };
  const list = await db.select().from(engagements).orderBy(desc(engagements.createdAt)).limit(20).all();
  const out = [];
  for (const e of list) {
    const f = await db.select().from(findings).where(eq(findings.engagementId, e.id)).all();
    const d = await db.select().from(drift).where(eq(drift.engagementId, e.id)).all();
    out.push({
      id: e.id,
      label: e.label,
      status: e.status,
      scope: (await loadScope(e.id)).map((s) => s.value),
      findings: Object.fromEntries(['critical', 'high', 'medium', 'low', 'info'].map((s) => [s, f.filter((x) => x.severity === s).length])),
      drift: d.filter((x) => x.state === 'new').map((x) => x.name).slice(0, 20),
    });
  }
  return { admin: true, engagements: out };
}
