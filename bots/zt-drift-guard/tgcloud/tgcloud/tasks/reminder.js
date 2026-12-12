import { kv } from 'sdk';
import { ADMIN_KEY, normalizeIds } from '../lib/engine/admin.js';
import { send } from '../lib/engine/bot.js';
import { auditPosture, postureScore } from '../lib/policy.js';
import { loadPosture, now, RULESET_KEY } from '../lib/store.js';

export const STALE_AFTER_SEC = 7 * 86_400;

/**
 * Daily: this half cannot read Cloudflare itself (no secrets), so it reminds admins when their imported
 * ruleset is a week old — an audit of stale config is a false sense of safety — and re-states open traps.
 */
export default async function () {
  const meta = await kv.get(RULESET_KEY);
  if (!meta?.importedAt) return;
  const posture = await loadPosture();
  const issues = auditPosture(posture);
  const stale = now() - meta.importedAt > STALE_AFTER_SEC;
  if (!stale && !issues.some((i) => i.severity === 'critical' || i.severity === 'high')) return;

  const lines = [`🛡 <b>Zero Trust Drift Guard</b> — score ${postureScore(posture, issues)}/100`];
  if (stale) lines.push(`⏰ The imported ruleset is ${Math.floor((now() - meta.importedAt) / 86_400)} days old: re-import it with /import before your next change window.`);
  const serious = issues.filter((i) => i.severity === 'critical' || i.severity === 'high').length;
  if (serious) lines.push(`🟧 ${serious} critical/high finding(s) still open: /posture`);
  for (const admin of normalizeIds(await kv.get(ADMIN_KEY))) {
    try {
      await send(admin, lines.join('\n'));
    } catch (e) {
      console.warn('reminder failed', e?.code);
    }
  }
}
