import { db, fetch, kv } from 'sdk';
import { eq } from 'sdk/db';
import { ctBaselines, drift, engagements } from '../schema.js';
import { ADMIN_KEY, normalizeIds } from '../lib/engine/admin.js';
import { send } from '../lib/engine/bot.js';
import { escapeHtml } from '../lib/engine/format.js';
import { loadScope, newId, now, record } from '../lib/config.js';
import { ctRoots, ctUrl, isInScope, parseCtNames } from '../lib/scope.js';

/** Roots swept per run; a cursor in kv rotates through the rest on the next runs (one kv write per run). */
export const ROOTS_PER_RUN = 5;
/** Names shown in one alert; every unseen name is stored and listed by /drift. */
const MAX_ALERT_NAMES = 15;
const CURSOR_KEY = 'ss:ct:cursor';

/**
 * Passive recon only: reads public Certificate Transparency records from crt.sh. Nothing is ever sent to a
 * target. The first sweep of a root is a silent baseline; later, a name that is not in scope is "drift".
 */
export default async function () {
  const active = (await db.select().from(engagements).where(eq(engagements.status, 'active')).all());
  const jobs = [];
  for (const e of active) {
    const s = await loadScope(e.id);
    if (!s.length) continue; // fail closed: an unscoped engagement is never swept
    for (const root of ctRoots(s)) jobs.push({ e, s, root });
  }
  if (!jobs.length) return;

  const start = Number(await kv.get(CURSOR_KEY)) % jobs.length || 0;
  const batch = Array.from({ length: Math.min(ROOTS_PER_RUN, jobs.length) }, (_, i) => jobs[(start + i) % jobs.length]);
  try {
    await kv.set(CURSOR_KEY, (start + batch.length) % jobs.length);
  } catch (e) {
    console.warn('cursor write refused', e?.code); // a refused write only repeats the same roots next time
  }
  for (const job of batch) await sweepRoot(job);
}

export async function sweepRoot({ e, s, root }) {
  const res = await fetch(ctUrl(root), { headers: { 'user-agent': 'workers-lab-scope-sentinel-tgcloud/1.0 (passive CT lookup)' } });
  if (!res.ok) return record(e.id, 'cron', 'ct_sweep', root, `rejected:crt.sh ${res.status}`);
  let names;
  try {
    names = parseCtNames(await res.json(), root);
  } catch {
    return record(e.id, 'cron', 'ct_sweep', root, 'rejected:answer not JSON');
  }
  // the baseline marker is its own row: a first sweep that found nothing out of scope still counts as done
  const rootKey = `${e.id}|${root}`;
  const baseline = !(await db.select().from(ctBaselines).where(eq(ctBaselines.key, rootKey)).get());
  if (baseline) await db.insert(ctBaselines).values({ key: rootKey, engagementId: e.id, baselineAt: now() }).run();
  const seen = new Set((await db.select().from(drift).where(eq(drift.engagementId, e.id)).all())
    .filter((d) => d.name === root || d.name.endsWith(`.${root}`)).map((d) => d.name));
  // every unseen name is stored (the parser caps a root at 500); only the alert is shortened
  const fresh = names.filter((n) => !seen.has(n) && !isInScope(n, s));
  await record(e.id, 'cron', 'ct_sweep', root, `ok:${names.length}/${fresh.length}`);
  if (!fresh.length) return;

  const state = baseline ? 'known' : 'new';
  const rows = fresh.map((name) => ({ key: `${e.id}|${name}`, ref: newId(), engagementId: e.id, name, state, firstSeen: now() }));
  for (let i = 0; i < rows.length; i += 50) await db.insert(drift).values(rows.slice(i, i + 50)).run();
  if (baseline) return;

  const text = `⚠️ <b>Scope drift</b> — ${e.id} ${escapeHtml(e.label)}\n${fresh.length} new name(s) under <code>${escapeHtml(root)}</code> are <b>not</b> in scope:\n` +
    `${fresh.slice(0, MAX_ALERT_NAMES).map((n) => `• <code>${escapeHtml(n)}</code>`).join('\n')}` +
    `${fresh.length > MAX_ALERT_NAMES ? `\n… and ${fresh.length - MAX_ALERT_NAMES} more` : ''}\n\nReview each with /drift ${e.id} before anyone touches them.`;
  for (const admin of normalizeIds(await kv.get(ADMIN_KEY))) {
    try {
      await send(admin, text);
    } catch (err) {
      console.warn('drift alert failed', err?.code); // flood control or a blocked bot: /drift still lists them
    }
  }
}
