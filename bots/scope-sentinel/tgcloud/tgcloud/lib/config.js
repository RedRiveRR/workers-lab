import { db } from 'sdk';
import { asc, desc, eq } from 'sdk/db';
import { audit, ctBaselines, drift, engagements, findings, scope } from '../schema.js';
import { isAdmin, requireAdmin } from './engine/admin.js';
import { createBot } from './engine/bot.js';
import { escapeHtml } from './engine/format.js';
import { inlineKeyboard } from './engine/keyboard.js';
import { rateLimit } from './engine/ratelimit.js';
import { UserError } from './engine/validate.js';
import { isInScope, parseScopeEntry, targetHost } from './scope.js';

export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const ID_RE = /^[a-z0-9]{6}$/;

export const now = () => Math.floor(Date.now() / 1000);
export const newId = () => (Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(-6).padStart(6, '0');

// ── Store ──────────────────────────────────────────────────────────────────────────────────────────────────

export async function getEngagement(id) {
  if (!ID_RE.test(String(id ?? ''))) throw new UserError('Engagement id is 6 letters/digits (see /engagements).');
  return db.select().from(engagements).where(eq(engagements.id, id)).get();
}

export async function activeEngagement(id) {
  const e = await getEngagement(id);
  if (!e) throw new UserError(`No engagement ${id}.`);
  if (e.status !== 'active') throw new UserError(`Engagement ${id} is closed.`);
  return e;
}

export const loadScope = (engagementId) =>
  db.select().from(scope).where(eq(scope.engagementId, engagementId)).orderBy(asc(scope.value)).all();

export async function record(engagementId, actor, action, target, outcome) {
  await db.insert(audit).values({ id: newId() + newId(), engagementId, actor, action, target: String(target ?? '').slice(0, 253), outcome, at: now() }).run();
}

export async function deleteEngagement(id) {
  for (const t of [scope, drift, ctBaselines, findings, audit]) await db.delete(t).where(eq(t.engagementId, id)).run();
  await db.delete(engagements).where(eq(engagements.id, id)).run();
}

/** Pentest rule 5: target actions are rate limited per user, on the atomic cache counter. */
async function throttle(userId) {
  if (!(await rateLimit(`act:${userId}`, 20, 60))) throw new UserError('Too many target actions. Please wait a minute.');
}

const words = (args) => String(args ?? '').split(/\s+/).filter(Boolean);
const actor = (userId) => `tg:${userId}`;

export const driftKeyboard = (ref) => inlineKeyboard([[
  { text: '✔ Ack', data: `ssd:a:${ref}` },
  { text: '➕ Add to scope', data: `ssd:s:${ref}` },
  { text: '✖ Ignore', data: `ssd:i:${ref}` },
]]);

// ── Commands (all admin-only: an engagement is confidential) ───────────────────────────────────────────────

const admin = (description, run) => ({
  description,
  run: async (ctx) => {
    await requireAdmin(ctx.userId);
    return run(ctx);
  },
});

export const commands = {
  engage: admin('Open a new engagement (admin)', async ({ userId, args, reply }) => {
    const label = String(args ?? '').trim().slice(0, 80);
    if (!label) throw new UserError('Usage: /engage <label>');
    const id = newId();
    await db.insert(engagements).values({ id, ownerId: userId, label, roe: '', status: 'active', createdAt: now(), closedAt: null }).run();
    await record(id, actor(userId), 'engage', '', 'ok');
    await reply(`Engagement <b>${id}</b> opened: ${escapeHtml(label)}\nAdd its scope: <code>/scope_add ${id} example.com *.example.com</code>\nWhile the scope is empty no target action runs.`);
  }),

  engagements: admin('List engagements (admin)', async ({ reply }) => {
    const list = await db.select().from(engagements).orderBy(desc(engagements.createdAt)).limit(20).all();
    if (!list.length) return reply('No engagements yet. Open one with /engage &lt;label&gt;.');
    const lines = [];
    for (const e of list) {
      const n = (await loadScope(e.id)).length;
      lines.push(`<b>${e.id}</b> ${escapeHtml(e.label)} [${e.status}] — scope ${n}`);
    }
    await reply(`<b>Engagements</b>\n\n${lines.join('\n')}`);
  }),

  close: admin('Close an engagement (admin)', async ({ userId, args, reply }) => {
    const e = await activeEngagement(words(args)[0]);
    await db.insert(engagements).values(e).onConflictDoUpdate({ target: engagements.id, set: { status: 'closed', closedAt: now() } }).run();
    await record(e.id, actor(userId), 'close', '', 'ok');
    await reply(`${e.id} closed. Its data is deleted after 30 days.`);
  }),

  roe: admin('Show or set rules of engagement (admin)', async ({ userId, args, reply }) => {
    const [id, ...rest] = words(args);
    if (!id) throw new UserError('Usage: /roe <id> [rules of engagement text]');
    if (!rest.length) {
      const e = await getEngagement(id);
      if (!e) throw new UserError(`No engagement ${id}.`);
      return reply(`<b>Rules of engagement ${e.id}</b>\n${e.roe ? escapeHtml(e.roe) : '(not written yet)'}`);
    }
    const e = await activeEngagement(id);
    const roe = String(args).trim().slice(id.length).trim().slice(0, 3000);
    await db.insert(engagements).values(e).onConflictDoUpdate({ target: engagements.id, set: { roe } }).run();
    await record(e.id, actor(userId), 'roe', '', 'ok');
    await reply(`Rules of engagement saved for ${e.id}.`);
  }),

  scope: admin('Show the scope (admin)', async ({ args, reply }) => {
    const e = await getEngagement(words(args)[0]);
    if (!e) throw new UserError('No such engagement.');
    const list = await loadScope(e.id);
    if (!list.length) return reply(`Scope of ${e.id} is EMPTY: no target action runs (fail closed).`);
    await reply(`<b>Scope of ${e.id}</b> (${list.length})\n${list.map((s) => `• <code>${escapeHtml(s.value)}</code>`).join('\n')}`);
  }),

  scope_add: admin('Add scope entries (admin)', async ({ userId, args, reply }) => {
    const [id, ...raw] = words(args);
    if (!id || !raw.length) throw new UserError('Usage: /scope_add <id> <domain|*.domain|cidr> …');
    if (raw.length > 20) throw new UserError('At most 20 entries per command.');
    const e = await activeEngagement(id);
    const entries = raw.map(parseScopeEntry); // all or nothing
    for (const s of entries) {
      const row = { key: `${e.id}|${s.value}`, engagementId: e.id, kind: s.kind, value: s.value, addedBy: userId, createdAt: now() };
      await db.insert(scope).values(row).onConflictDoUpdate({ target: scope.key, set: { kind: s.kind } }).run();
    }
    await record(e.id, actor(userId), 'scope_add', entries.map((s) => s.value).join(' '), 'ok');
    await reply(`Added to the scope of ${e.id}: ${entries.map((s) => `<code>${escapeHtml(s.value)}</code>`).join(', ')}`);
  }),

  scope_rm: admin('Remove a scope entry (admin)', async ({ userId, args, reply }) => {
    const [id, raw] = words(args);
    if (!id || !raw) throw new UserError('Usage: /scope_rm <id> <entry>');
    const e = await activeEngagement(id);
    const s = parseScopeEntry(raw);
    await db.delete(scope).where(eq(scope.key, `${e.id}|${s.value}`)).run();
    await record(e.id, actor(userId), 'scope_rm', s.value, 'ok');
    await reply(`Removed from the scope of ${e.id}: <code>${escapeHtml(s.value)}</code>`);
  }),

  check: admin('Is a target in scope? (admin)', async ({ userId, args, reply }) => {
    const [id, target] = words(args);
    if (!id || !target) throw new UserError('Usage: /check <id> <host|ip|url>');
    await throttle(userId);
    const e = await activeEngagement(id);
    const ok = isInScope(target, await loadScope(e.id));
    const shown = targetHost(target) ?? target.slice(0, 80);
    await record(e.id, actor(userId), 'check', shown, ok ? 'ok' : 'rejected:out-of-scope');
    await reply(ok
      ? `✅ <b>${escapeHtml(shown)}</b> is in the scope of ${e.id}.`
      : `⛔ <b>${escapeHtml(shown)}</b> is NOT in the scope of ${e.id}. Do not touch it.`);
  }),

  finding: admin('Record a finding (admin)', async ({ userId, args, reply }) => {
    const m = /^(\S+)\s+(\S+)\s+(\S+)\s*\|\s*(.+)$/s.exec(String(args ?? '').trim());
    if (!m) throw new UserError('Usage: /finding <id> <info|low|medium|high|critical> <target> | <title>');
    const severity = m[2].toLowerCase();
    if (!SEVERITIES.includes(severity)) throw new UserError(`Severity must be one of ${SEVERITIES.join(', ')}.`);
    await throttle(userId);
    const e = await activeEngagement(m[1]);
    const host = targetHost(m[3]);
    if (!host || !isInScope(host, await loadScope(e.id))) {
      await record(e.id, actor(userId), 'finding', host ?? m[3].slice(0, 80), 'rejected:out-of-scope');
      throw new UserError(`⛔ ${host ?? m[3].slice(0, 80)} is NOT in the scope of ${e.id}. Finding refused.`);
    }
    const id = newId();
    await db.insert(findings).values({ id, engagementId: e.id, severity, target: host, title: m[4].trim().slice(0, 200), createdBy: userId, createdAt: now() }).run();
    await record(e.id, actor(userId), 'finding', host, 'ok');
    await reply(`Finding <b>${id}</b> recorded (${severity}) — ${escapeHtml(host)}`);
  }),

  drift: admin('Pending scope drift (admin)', async ({ args, reply }) => {
    const e = await getEngagement(words(args)[0]);
    if (!e) throw new UserError('No such engagement.');
    const open = (await db.select().from(drift).where(eq(drift.engagementId, e.id)).all()).filter((d) => d.state === 'new').slice(0, 10);
    if (!open.length) return reply(`No pending scope drift for ${e.id}.`);
    await reply(`<b>Scope drift of ${e.id}</b> — names in CT logs that are not authorized:`);
    for (const d of open) await reply(`<code>${escapeHtml(d.name)}</code>`, { reply_markup: driftKeyboard(d.ref) });
  }),

  report: admin('Sanitized report (admin)', async ({ userId, args, reply }) => {
    const e = await getEngagement(words(args)[0]);
    if (!e) throw new UserError('No such engagement.');
    await record(e.id, actor(userId), 'report', '', 'ok');
    await reply(escapeHtml(await buildReport(e)).slice(0, 4000));
  }),
};

export async function buildReport(e) {
  const s = await loadScope(e.id);
  const f = await db.select().from(findings).where(eq(findings.engagementId, e.id)).orderBy(asc(findings.createdAt)).all();
  const d = (await db.select().from(drift).where(eq(drift.engagementId, e.id)).all()).filter((x) => x.state !== 'known');
  const groups = [...SEVERITIES].reverse().map((sev) => ({ sev, items: f.filter((x) => x.severity === sev) })).filter((g) => g.items.length);
  return [
    `# Engagement ${e.id} — ${e.label}`,
    `Status: ${e.status}`,
    '',
    '## Rules of engagement',
    e.roe || '(not written)',
    '',
    `## Scope (${s.length})`,
    ...s.map((x) => `- ${x.value}`),
    '',
    `## Findings (${f.length})`,
    ...groups.flatMap((g) => [`### ${g.sev.toUpperCase()} (${g.items.length})`, ...g.items.map((x) => `- [${x.target}] ${x.title}`)]),
    '',
    '## Scope drift (Certificate Transparency)',
    `${d.length} unauthorized names seen, ${d.filter((x) => x.state === 'new').length} still unreviewed`,
  ].join('\n');
}

async function onDrift({ userId, rest, reply }) {
  if (!(await isAdmin(userId))) return reply('Admins only.');
  const [action, ref] = rest.split(':');
  const d = await db.select().from(drift).where(eq(drift.ref, ref ?? '')).get();
  if (!d) return reply('That record is gone.');
  const state = action === 's' ? 'added' : action === 'i' ? 'ignored' : 'ack';
  if (state === 'added') {
    const e = await getEngagement(d.engagementId);
    if (!e || e.status !== 'active') return reply('That engagement is closed.');
    await db.insert(scope).values({ key: `${e.id}|${d.name}`, engagementId: e.id, kind: 'domain', value: d.name, addedBy: userId, createdAt: now() })
      .onConflictDoUpdate({ target: scope.key, set: { kind: 'domain' } }).run();
  }
  await db.insert(drift).values(d).onConflictDoUpdate({ target: drift.key, set: { state } }).run();
  await record(d.engagementId, actor(userId), `drift_${state}`, d.name, 'ok');
  await reply(`<code>${escapeHtml(d.name)}</code> → <b>${state}</b>`);
}

/** /forget: every engagement the user opened, with everything under it, and their own audit lines. */
export async function forgetUser(userId) {
  const owned = (await db.select().from(engagements).where(eq(engagements.ownerId, userId)).all()).map((e) => e.id);
  for (const id of owned) await deleteEngagement(id);
  await db.delete(audit).where(eq(audit.actor, actor(userId))).run();
}

export const bot = createBot({
  title: 'Scope Sentinel',
  commands,
  privacyLines: [
    'Admin-opened engagements: internal label, rules of engagement, scope entries, findings and scope-drift names.',
    'An audit line per target action (who, what, target, when), kept 90 days.',
    'Closed engagements are deleted in full after 30 days.',
  ],
  forgetHooks: [forgetUser],
  callbacks: { 'ssd:': onDrift },
});
