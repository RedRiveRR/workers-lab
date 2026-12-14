import { table, integer, text } from 'sdk/db';

// No foreign keys on Serverless: every child row carries engagementId, and composite keys are spelled out
// as text primary keys so an upsert can target them.

export const engagements = table('ss_engagements', {
  id: text('id').primaryKey(), // short random id, shown in commands
  ownerId: integer('owner_id').notNull(),
  label: text('label').notNull(), // internal label, never the client's legal name
  roe: text('roe').notNull(),
  status: text('status').notNull(), // active | closed
  createdAt: integer('created_at').notNull(),
  closedAt: integer('closed_at'),
});

export const scope = table('ss_scope', {
  key: text('key').primaryKey(), // `${engagementId}|${value}`
  engagementId: text('engagement_id').notNull(),
  kind: text('kind').notNull(), // domain | wildcard | cidr
  value: text('value').notNull(),
  addedBy: integer('added_by').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const drift = table('ss_drift', {
  key: text('key').primaryKey(), // `${engagementId}|${name}`
  ref: text('ref').notNull(), // short id for buttons: callback_data is capped at 64 bytes
  engagementId: text('engagement_id').notNull(),
  name: text('name').notNull(),
  state: text('state').notNull(), // known | new | ack | added | ignored
  firstSeen: integer('first_seen').notNull(),
});

export const findings = table('ss_findings', {
  id: text('id').primaryKey(),
  engagementId: text('engagement_id').notNull(),
  severity: text('severity').notNull(),
  target: text('target').notNull(),
  title: text('title').notNull(),
  createdBy: integer('created_by').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const audit = table('ss_audit', {
  id: text('id').primaryKey(),
  engagementId: text('engagement_id').notNull(),
  actor: text('actor').notNull(), // tg:<user id> | cron
  action: text('action').notNull(),
  target: text('target').notNull(),
  outcome: text('outcome').notNull(), // ok | rejected:<reason>
  at: integer('at').notNull(),
});

// One row per engagement and CT root once its baseline sweep ran, even if it found nothing out of scope.
export const ctBaselines = table('ss_ct_roots', {
  key: text('key').primaryKey(), // `${engagementId}|${root}`
  engagementId: text('engagement_id').notNull(),
  baselineAt: integer('baseline_at').notNull(),
});
