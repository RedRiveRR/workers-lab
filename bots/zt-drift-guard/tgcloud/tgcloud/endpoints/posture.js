import { kv } from 'sdk';
import { isAdmin } from '../lib/engine/admin.js';
import { auditPosture, postureScore } from '../lib/policy.js';
import { loadPosture, RULESET_KEY } from '../lib/store.js';

// Init data is verified by the platform. Rule names and expressions are internal configuration: admins only.
export default async function (input, ctx) {
  if (!(await isAdmin(ctx.initData.user.id))) return { admin: false };
  const posture = await loadPosture();
  const issues = auditPosture(posture);
  const meta = (await kv.get(RULESET_KEY)) ?? {};
  return {
    admin: true,
    importedAt: meta.importedAt ?? null,
    settings: { proxyTcp: posture.proxyTcp, tlsDecrypt: posture.tlsDecrypt },
    score: posture.rules.length ? postureScore(posture, issues) : null,
    rules: posture.rules.map((r) => ({ name: r.name, action: r.action, enabled: r.enabled, precedence: r.precedence, filters: r.filters })),
    issues: issues.map((i) => ({ code: i.code, severity: i.severity, message: i.message })),
  };
}
