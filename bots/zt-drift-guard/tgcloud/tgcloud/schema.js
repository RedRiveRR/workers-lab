import { table, integer, real, text } from 'sdk/db';

// The imported Gateway ruleset: account configuration, not personal data. Replaced in full on every import.
export const rules = table('zt_rules', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  action: text('action').notNull(),
  enabled: integer('enabled').notNull(), // 0 | 1
  precedence: real('precedence').notNull(),
  filters: text('filters').notNull(), // JSON array
  traffic: text('traffic').notNull(),
  identity: text('identity').notNull(),
  devicePosture: text('device_posture'), // a condition like traffic and identity
});

// What an admin simulated: the verdict summary only, never the candidate expression.
export const simulations = table('zt_simulations', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull(),
  name: text('name').notNull(),
  verdict: text('verdict').notNull(),
  at: integer('at').notNull(),
});
