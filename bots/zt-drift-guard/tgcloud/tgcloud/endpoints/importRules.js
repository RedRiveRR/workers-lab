import { isAdmin } from '../lib/engine/admin.js';
import { rateLimit } from '../lib/engine/ratelimit.js';
import { UserError } from '../lib/engine/validate.js';
import { importRuleset } from '../lib/config.js';

/** The Mini App's way to import a ruleset too long for one chat message. */
export default async function (input, ctx) {
  const userId = ctx.initData.user.id;
  if (!(await isAdmin(userId))) return { error: 'Admins only.' };
  if (!(await rateLimit(`import:${userId}`, 5, 3600))) return { error: 'Too many imports. Please wait.' };
  try {
    const r = await importRuleset(input?.ruleset, userId);
    return { count: r.count, score: r.score, issues: r.issues.length };
  } catch (e) {
    if (e instanceof UserError) return { error: e.message };
    throw e;
  }
}
