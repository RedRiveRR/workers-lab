import { db } from 'sdk';
import { eq } from 'sdk/db';
import { users } from '../schema.js';

// The platform verifies the Mini App's init data before this runs: ctx.initData.user is the caller.
export default async function (input, ctx) {
  const user = ctx.initData.user;
  const row = await db.select().from(users).where(eq(users.userId, user.id)).get();
  return { name: user.first_name, lastSeen: row?.seenAt ?? null };
}
