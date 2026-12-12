import { isAdmin } from '../lib/engine/admin.js';
import { UserError } from '../lib/engine/validate.js';
import { runSimulation } from '../lib/config.js';

export default async function (input, ctx) {
  const userId = ctx.initData.user.id;
  if (!(await isAdmin(userId))) return { error: 'Admins only.' };
  try {
    const { name, result } = await runSimulation(input?.candidate, userId);
    return { name, result };
  } catch (e) {
    if (e instanceof UserError) return { error: e.message };
    throw e;
  }
}
