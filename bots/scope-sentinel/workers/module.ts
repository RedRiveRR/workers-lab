import {
  contextFor, defineEndpoint, defineModule, envOf, escapeHtml, guarded, HttpError, isGlobalAdmin, json, list, log,
  nowSec, ownerOnly, rateLimit, readJson, sha256Hex, TelegramError, toResponse, UserError,
  type AppContext, type BotContext, type EndpointContext, type Env, type ParsedCommand, type TaskContext,
} from '@workers-lab/engine';
import { fetchCtNames } from './ct';
import { MAX_BODY, parseReport, verifySignature } from './ingest';
import { en, tr } from './locales';
import { ctRoots, isInScope, parseScopeEntry, targetHost, type ScopeEntry } from './scope';
import {
  activeEngagement, audit, deleteEngagementStatements, getEngagement, loadScope, newToken, parseId,
  SEVERITIES, TOKEN_RE, type Engagement, type Severity,
} from './store';

type SsEnv = { INGEST_SECRET?: string };

const NAME = 'scope-sentinel';
/** Per-user target actions per minute (pentest rule 5). */
const ACTION_LIMIT = 20;
/** Root domains swept per cron run, to stay inside one invocation's subrequest budget. */
const MAX_ROOTS_PER_RUN = 20;
/** Drift names shown in one alert; every one of them is stored and listed by /drift. */
const MAX_ALERT_NAMES = 15;
/** Rows per multi-row INSERT: 4 values each, within D1's 100 bound parameters per statement. */
const DRIFT_ROWS_PER_INSERT = 25;
/** Telegram alerts per OOB token in a window; further hits are still recorded and audited, just not alerted. */
const OOB_ALERTS_PER_TOKEN = 5;
const OOB_ALERT_WINDOW_SEC = 600;
/** Accepted report signatures are remembered a little longer than the 5-minute signature window. */
const INGEST_SEEN_RETENTION_SEC = 600;
const HIT_RETENTION_SEC = 30 * 86_400;
const AUDIT_RETENTION_SEC = 90 * 86_400;
const CLOSED_RETENTION_SEC = 30 * 86_400;

const actor = (c: AppContext) => `tg:${c.userId ?? 0}`;
const usage = (c: AppContext, text: string) => new UserError(c.t('ss_usage', { usage: text }));

/** Pentest rule 5: every target-touching action is rate limited per user. */
async function throttle(c: AppContext): Promise<void> {
  if (!(await rateLimit(c.env.DB, `ss:act:${c.userId ?? 0}`, ACTION_LIMIT, 60))) throw new UserError(c.t('ss_slow'));
}

function words(cmd: ParsedCommand): string[] {
  return cmd.args.split(/\s+/).filter(Boolean);
}

/** Sends one message to every global admin; findings never go to a group. */
async function toAdmins(c: BotContext, text: string, rows?: { text: string; callback_data: string }[][]): Promise<void> {
  for (const id of list(c.env.ADMIN_CHAT_IDS)) {
    try {
      await c.api.sendMessage({
        chat_id: Number(id),
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}),
      });
    } catch (err) {
      if (err instanceof TelegramError && err.retryAfter) throw err; // let the task re-queue itself
      log('warn', 'scope-sentinel alert failed', { error: String(err) });
    }
  }
}

// ── Commands ──────────────────────────────────────────────────────────────────────────────────────────────────

async function engage(c: AppContext, cmd: ParsedCommand) {
  const label = cmd.args.trim().slice(0, 80);
  if (!label) throw usage(c, '/engage <label>');
  const row = await c.env.DB.prepare(
    'INSERT INTO ss_engagements (owner_id, label, created_at) VALUES (?, ?, ?) RETURNING id',
  ).bind(c.userId, label, nowSec()).first<{ id: number }>();
  const id = row?.id ?? 0;
  await audit(c.env.DB, { engagementId: id, actor: actor(c), action: 'engage', outcome: 'ok' });
  return c.reply(c.t('ss_eng_created', { id, label: escapeHtml(label) }));
}

async function engagements(c: AppContext) {
  const { results } = await c.env.DB.prepare(
    `SELECT e.id, e.label, e.status,
       (SELECT COUNT(*) FROM ss_scope s WHERE s.engagement_id = e.id) AS scope,
       (SELECT COUNT(*) FROM ss_findings f WHERE f.engagement_id = e.id) AS findings,
       (SELECT COUNT(*) FROM ss_drift d WHERE d.engagement_id = e.id AND d.state = 'new') AS drift
     FROM ss_engagements e ORDER BY e.id DESC LIMIT 20`,
  ).all<{ id: number; label: string; status: string; scope: number; findings: number; drift: number }>();
  if (!results.length) return c.reply(c.t('ss_eng_none'));
  const lines = results.map((e) =>
    `#${e.id} <b>${escapeHtml(e.label)}</b> [${e.status}] — scope ${e.scope}, findings ${e.findings}` +
    (e.drift ? `, ⚠️ drift ${e.drift}` : ''),
  );
  return c.reply(`${c.t('ss_eng_list')}\n\n${lines.join('\n')}`);
}

async function close(c: AppContext, cmd: ParsedCommand) {
  const id = parseId(words(cmd)[0]);
  await activeEngagement(c.env.DB, id);
  await c.env.DB.prepare("UPDATE ss_engagements SET status = 'closed', closed_at = ? WHERE id = ?").bind(nowSec(), id).run();
  await audit(c.env.DB, { engagementId: id, actor: actor(c), action: 'close', outcome: 'ok' });
  return c.reply(c.t('ss_eng_closed', { id }));
}

async function roe(c: AppContext, cmd: ParsedCommand) {
  const [rawId, ...rest] = words(cmd);
  if (!rawId) throw usage(c, '/roe <id> [rules of engagement text]');
  const id = parseId(rawId);
  const text = cmd.args.slice(cmd.args.indexOf(rawId) + rawId.length).trim().slice(0, 3000);
  if (!rest.length) {
    const e = await getEngagement(c.env.DB, id);
    if (!e) throw new UserError(`No engagement #${id}.`);
    return c.reply(c.t('ss_roe_show', { id, roe: e.roe ? escapeHtml(e.roe) : c.t('ss_roe_empty') }));
  }
  await activeEngagement(c.env.DB, id);
  await c.env.DB.prepare('UPDATE ss_engagements SET roe = ? WHERE id = ?').bind(text, id).run();
  await audit(c.env.DB, { engagementId: id, actor: actor(c), action: 'roe', outcome: 'ok' });
  return c.reply(c.t('ss_roe_set', { id }));
}

export function scopeText(c: AppContext, id: number, scope: ScopeEntry[]): string {
  if (!scope.length) return c.t('ss_scope_empty', { id });
  return `${c.t('ss_scope_title', { id, count: scope.length })}\n${scope.map((e) => `• <code>${escapeHtml(e.value)}</code>`).join('\n')}`;
}

async function scope(c: AppContext, cmd: ParsedCommand) {
  const id = parseId(words(cmd)[0]);
  if (!(await getEngagement(c.env.DB, id))) throw new UserError(`No engagement #${id}.`);
  return c.reply(scopeText(c, id, await loadScope(c.env.DB, id)));
}

async function scopeAdd(c: AppContext, cmd: ParsedCommand) {
  const [rawId, ...raw] = words(cmd);
  if (!rawId || !raw.length) throw usage(c, '/scope_add <id> <domain|*.domain|cidr> …');
  const id = parseId(rawId);
  await activeEngagement(c.env.DB, id);
  if (raw.length > 20) throw new UserError('At most 20 entries per command.');
  const entries = raw.map(parseScopeEntry); // all or nothing: one bad entry refuses the whole command
  const now = nowSec();
  await c.env.DB.batch(entries.map((e) =>
    c.env.DB.prepare('INSERT OR IGNORE INTO ss_scope (engagement_id, kind, value, added_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, e.kind, e.value, c.userId, now),
  ));
  await audit(c.env.DB, { engagementId: id, actor: actor(c), action: 'scope_add', target: entries.map((e) => e.value).join(' '), outcome: 'ok' });
  return c.reply(c.t('ss_scope_added', { id, entries: entries.map((e) => `<code>${escapeHtml(e.value)}</code>`).join(', ') }));
}

async function scopeRm(c: AppContext, cmd: ParsedCommand) {
  const [rawId, raw] = words(cmd);
  if (!rawId || !raw) throw usage(c, '/scope_rm <id> <entry>');
  const id = parseId(rawId);
  await activeEngagement(c.env.DB, id);
  const entry = parseScopeEntry(raw);
  const res = await c.env.DB.prepare('DELETE FROM ss_scope WHERE engagement_id = ? AND value = ?').bind(id, entry.value).run();
  await audit(c.env.DB, { engagementId: id, actor: actor(c), action: 'scope_rm', target: entry.value, outcome: 'ok' });
  const key = res.meta.changes ? 'ss_scope_removed' : 'ss_scope_missing';
  return c.reply(c.t(key, { id, entry: `<code>${escapeHtml(entry.value)}</code>` }));
}

/** The question a tester asks before every action: may I touch this? Answering is itself audited. */
async function check(c: AppContext, cmd: ParsedCommand) {
  const [rawId, target] = words(cmd);
  if (!rawId || !target) throw usage(c, '/check <id> <host|ip|url>');
  const id = parseId(rawId);
  await throttle(c);
  await activeEngagement(c.env.DB, id);
  const ok = isInScope(target, await loadScope(c.env.DB, id));
  const shown = targetHost(target) ?? target.slice(0, 80);
  await audit(c.env.DB, { engagementId: id, actor: actor(c), action: 'check', target: shown, outcome: ok ? 'ok' : 'rejected:out-of-scope' });
  return c.reply(c.t(ok ? 'ss_in_scope' : 'ss_out_scope', { id, target: escapeHtml(shown) }));
}

async function oob(c: AppContext, cmd: ParsedCommand) {
  const [rawId, ...rest] = words(cmd);
  if (!rawId) throw usage(c, '/oob <id> [label]');
  const id = parseId(rawId);
  await throttle(c);
  await activeEngagement(c.env.DB, id);
  // fail closed: no canary for an engagement nobody has scoped yet
  if (!(await loadScope(c.env.DB, id)).length) throw new UserError(c.t('ss_scope_empty', { id }));
  if (!c.env.PUBLIC_URL || c.env.PUBLIC_URL.includes('REPLACE_WITH')) throw new UserError(c.t('ss_oob_unavailable'));
  const token = newToken();
  const label = rest.join(' ').slice(0, 60) || 'canary';
  await c.env.DB.prepare('INSERT INTO ss_tokens (token, engagement_id, label, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(token, id, label, c.userId, nowSec()).run();
  await audit(c.env.DB, { engagementId: id, actor: actor(c), action: 'oob_new', target: label, outcome: 'ok' });
  const url = `${c.env.PUBLIC_URL.replace(/\/$/, '')}/m/${NAME}/o/${token}`;
  return c.reply(c.t('ss_oob_created', { id, label: escapeHtml(label), url: escapeHtml(url) }));
}

async function hits(c: AppContext, cmd: ParsedCommand) {
  const id = parseId(words(cmd)[0]);
  const { results } = await c.env.DB.prepare(
    'SELECT h.at, h.method, h.planted_at, h.in_scope, t.label FROM ss_hits h LEFT JOIN ss_tokens t ON t.token = h.token ' +
    'WHERE h.engagement_id = ? ORDER BY h.at DESC LIMIT 15',
  ).bind(id).all<{ at: number; method: string; planted_at: string; in_scope: number; label: string | null }>();
  if (!results.length) return c.reply(c.t('ss_hits_none', { id }));
  const lines = results.map((h) =>
    `${h.in_scope ? '✅' : '⚠️'} ${new Date(h.at * 1000).toISOString().slice(0, 16)}Z ${escapeHtml(h.method)} ` +
    `<b>${escapeHtml(h.label ?? '?')}</b>${h.planted_at ? ` ← ${escapeHtml(h.planted_at)}` : ' (no ?from=)'}`,
  );
  return c.reply(`${c.t('ss_hits_title', { id })}\n${lines.join('\n')}`);
}

export const driftButtons = (driftId: number) => [[
  { text: '✔ Ack', callback_data: `ssd:a:${driftId}` },
  { text: '➕ Add to scope', callback_data: `ssd:s:${driftId}` },
  { text: '✖ Ignore', callback_data: `ssd:i:${driftId}` },
]];

async function drift(c: AppContext, cmd: ParsedCommand) {
  const id = parseId(words(cmd)[0]);
  const { results } = await c.env.DB.prepare(
    "SELECT id, name FROM ss_drift WHERE engagement_id = ? AND state = 'new' ORDER BY first_seen DESC, name LIMIT 10",
  ).bind(id).all<{ id: number; name: string }>();
  if (!results.length) return c.reply(c.t('ss_drift_none', { id }));
  await c.reply(c.t('ss_drift_title', { id }));
  for (const d of results) await c.replyWithKeyboard(`<code>${escapeHtml(d.name)}</code>`, driftButtons(d.id));
}

export function parseFindingArgs(args: string): { id: number; severity: Severity; target: string; title: string } {
  const m = /^(\S+)\s+(\S+)\s+(\S+)\s*\|\s*(.+)$/s.exec(args.trim());
  if (!m) throw new UserError('Usage: /finding <id> <info|low|medium|high|critical> <target> | <title>');
  const severity = m[2]!.toLowerCase() as Severity;
  if (!SEVERITIES.includes(severity)) throw new UserError(`Severity must be one of ${SEVERITIES.join(', ')}.`);
  const title = m[4]!.trim().slice(0, 200);
  if (!title) throw new UserError('A finding needs a title.');
  return { id: parseId(m[1]), severity, target: m[3]!, title };
}

async function finding(c: AppContext, cmd: ParsedCommand) {
  const f = parseFindingArgs(cmd.args);
  await throttle(c);
  await activeEngagement(c.env.DB, f.id);
  const host = targetHost(f.target);
  if (!host || !isInScope(host, await loadScope(c.env.DB, f.id))) {
    await audit(c.env.DB, { engagementId: f.id, actor: actor(c), action: 'finding', target: host ?? f.target.slice(0, 80), outcome: 'rejected:out-of-scope' });
    throw new UserError(c.t('ss_out_scope', { id: f.id, target: escapeHtml(host ?? f.target.slice(0, 80)) }));
  }
  const row = await c.env.DB.prepare(
    'INSERT INTO ss_findings (engagement_id, severity, target, title, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
  ).bind(f.id, f.severity, host, f.title, 'manual', actor(c), nowSec()).first<{ id: number }>();
  await audit(c.env.DB, { engagementId: f.id, actor: actor(c), action: 'finding', target: host, outcome: 'ok' });
  return c.reply(c.t('ss_finding_added', { fid: row?.id ?? 0, severity: f.severity, target: escapeHtml(host) }));
}

/** A plain-text report: no client identifiers beyond the internal label, no raw callback IPs. */
export async function buildReport(db: D1Database, e: Engagement): Promise<string> {
  const scope = await loadScope(db, e.id);
  const { results: findings } = await db.prepare(
    'SELECT severity, target, title, source, created_at FROM ss_findings WHERE engagement_id = ? ORDER BY created_at',
  ).bind(e.id).all<{ severity: Severity; target: string; title: string; source: string; created_at: number }>();
  const hitStats = await db.prepare(
    'SELECT COUNT(*) AS total, COALESCE(SUM(in_scope), 0) AS scoped FROM ss_hits WHERE engagement_id = ?',
  ).bind(e.id).first<{ total: number; scoped: number }>();
  const driftStats = await db.prepare(
    "SELECT COUNT(*) AS total, COALESCE(SUM(state = 'new'), 0) AS open FROM ss_drift WHERE engagement_id = ? AND state != 'known'",
  ).bind(e.id).first<{ total: number; open: number }>();

  const order = [...SEVERITIES].reverse();
  const bySeverity = order
    .map((s) => ({ s, items: findings.filter((f) => f.severity === s) }))
    .filter((g) => g.items.length);
  const lines = [
    `# Engagement #${e.id} — ${e.label}`,
    `Status: ${e.status} · opened ${new Date(e.created_at * 1000).toISOString().slice(0, 10)}`,
    '',
    '## Rules of engagement',
    e.roe || '(not written)',
    '',
    `## Scope (${scope.length})`,
    ...scope.map((s) => `- ${s.value}`),
    '',
    `## Findings (${findings.length})`,
    ...bySeverity.flatMap((g) => [`### ${g.s.toUpperCase()} (${g.items.length})`, ...g.items.map((f) => `- [${f.target}] ${f.title} (${f.source})`)]),
    '',
    '## Out-of-band callbacks',
    `${hitStats?.total ?? 0} total, ${hitStats?.scoped ?? 0} from in-scope planted hosts`,
    '',
    '## Scope drift (Certificate Transparency)',
    `${driftStats?.total ?? 0} unauthorized names seen, ${driftStats?.open ?? 0} still unreviewed`,
  ];
  return lines.join('\n');
}

async function report(c: AppContext, cmd: ParsedCommand) {
  const id = parseId(words(cmd)[0]);
  const e = await getEngagement(c.env.DB, id);
  if (!e) throw new UserError(`No engagement #${id}.`);
  await audit(c.env.DB, { engagementId: id, actor: actor(c), action: 'report', outcome: 'ok' });
  return c.replyChunked(escapeHtml(await buildReport(c.env.DB, e)));
}

// ── Scope drift: cron → one queued sweep per root ────────────────────────────────────────────────────────────

export async function scheduleDriftSweep(c: BotContext): Promise<void> {
  const { results } = await c.env.DB.prepare(
    "SELECT s.engagement_id, s.kind, s.value FROM ss_scope s JOIN ss_engagements e ON e.id = s.engagement_id WHERE e.status = 'active'",
  ).all<{ engagement_id: number; kind: ScopeEntry['kind']; value: string }>();
  const byEngagement = new Map<number, ScopeEntry[]>();
  for (const r of results) {
    const list = byEngagement.get(r.engagement_id) ?? [];
    list.push({ kind: r.kind, value: r.value });
    byEngagement.set(r.engagement_id, list);
  }
  let queued = 0;
  for (const [engagementId, entries] of byEngagement) {
    for (const root of ctRoots(entries)) {
      if (queued >= MAX_ROOTS_PER_RUN) return;
      await c.enqueue('ctSweep', { engagementId, root }, { delay: queued * 5 }); // spread the load on crt.sh
      queued++;
    }
  }
}

/** Stores drift names with multi-row INSERTs: 500 names are 20 statements, well inside one invocation's budget. */
export async function insertDrift(db: D1Database, engagementId: number, names: string[], state: 'known' | 'new', now: number): Promise<void> {
  for (let i = 0; i < names.length; i += DRIFT_ROWS_PER_INSERT) {
    const chunk = names.slice(i, i + DRIFT_ROWS_PER_INSERT);
    await db.prepare(
      `INSERT OR IGNORE INTO ss_drift (engagement_id, name, state, first_seen) VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}`,
    ).bind(...chunk.flatMap((name) => [engagementId, name, state, now])).run();
  }
}

export async function ctSweep(input: unknown, c: TaskContext, fetcher: typeof fetch = fetch): Promise<void> {
  const { engagementId, root } = (input ?? {}) as { engagementId?: number; root?: string };
  if (!engagementId || !root) return;
  const e = await getEngagement(c.env.DB, engagementId);
  if (!e || e.status !== 'active') return;
  const scope = await loadScope(c.env.DB, engagementId);
  if (!scope.length) return; // fail closed: scope removed since the cron ran

  const result = await fetchCtNames(root, fetcher);
  if (!result.ok) {
    await audit(c.env.DB, { engagementId, actor: 'cron', action: 'ct_sweep', target: root, outcome: `rejected:${result.reason}` });
    return;
  }
  // first sweep of a root is a baseline: what already existed at kickoff is recorded, not alerted. The marker is
  // its own row, so a baseline that found nothing out of scope still counts as done.
  const now = nowSec();
  const marked = await c.env.DB.prepare(
    'INSERT OR IGNORE INTO ss_ct_roots (engagement_id, root, baseline_at) VALUES (?, ?, ?)',
  ).bind(engagementId, root, now).run();
  const baseline = (marked.meta.changes ?? 0) > 0;
  const { results: seen } = await c.env.DB.prepare(
    "SELECT name FROM ss_drift WHERE engagement_id = ? AND (name = ? OR name LIKE ?)",
  ).bind(engagementId, root, `%.${root}`).all<{ name: string }>();
  const known = new Set(seen.map((r) => r.name));
  // every unseen name is stored (the parser already caps a root at MAX_NAMES); only the alert is shortened
  const fresh = result.names.filter((n) => !known.has(n) && !isInScope(n, scope));
  await audit(c.env.DB, { engagementId, actor: 'cron', action: 'ct_sweep', target: root, outcome: `ok:${result.names.length}/${fresh.length}${baseline ? ':baseline' : ''}` });
  if (!fresh.length) return;

  await insertDrift(c.env.DB, engagementId, fresh, baseline ? 'known' : 'new', now);
  if (baseline) return;
  const shown = fresh.slice(0, MAX_ALERT_NAMES).map((n) => `• <code>${escapeHtml(n)}</code>`).join('\n') +
    (fresh.length > MAX_ALERT_NAMES ? `\n… and ${fresh.length - MAX_ALERT_NAMES} more` : '');
  await c.enqueue('alert', {
    text: `⚠️ <b>Scope drift</b> — #${engagementId} ${escapeHtml(e.label)}\n` +
      `${fresh.length} new name(s) under <code>${escapeHtml(root)}</code> are <b>not</b> in scope:\n${shown}\n\n` +
      `Review each with /drift ${engagementId} before anyone touches them.`,
  });
}

export async function sendAlert(input: unknown, c: TaskContext): Promise<void> {
  const { text } = (input ?? {}) as { text?: string };
  if (!text) return;
  try {
    await toAdmins(c, text);
  } catch (err) {
    if (err instanceof TelegramError && err.retryAfter) await c.enqueue('alert', { text }, { delay: err.retryAfter });
  }
}

// ── HTTP: OOB canary callbacks and the os-lab VM bridge ─────────────────────────────────────────────────────

/** GET or POST /m/scope-sentinel/o/<token>[?from=<host>] — a blind SSRF/XSS payload phoning home. */
export async function oobHit(req: Request, env: Env, ctx: ExecutionContext, params: Record<string, string>): Promise<Response> {
  const token = (params.token ?? '').toLowerCase();
  // one answer for every refusal: the callback endpoint never tells a stranger which tokens exist
  const nothing = () => new Response(null, { status: 404 });
  if (!TOKEN_RE.test(token)) return nothing();

  const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
  const srcHash = (await sha256Hex(`${token}:${ip}`)).slice(0, 16);
  if (!(await rateLimit(env.DB, `ss:oob:${srcHash}`, 30, 60))) return new Response(null, { status: 429 });

  const t = await env.DB.prepare('SELECT engagement_id, label FROM ss_tokens WHERE token = ?').bind(token).first<{ engagement_id: number; label: string }>();
  if (!t) return nothing();
  const e = await getEngagement(env.DB, t.engagement_id);
  if (!e || e.status !== 'active') return nothing();
  const scope = await loadScope(env.DB, e.id);
  if (!scope.length) return nothing();

  const from = new URL(req.url).searchParams.get('from') ?? '';
  const planted = targetHost(from) ?? '';
  const inScope = planted !== '' && isInScope(planted, scope);
  const ua = (req.headers.get('user-agent') ?? '').slice(0, 120);
  await env.DB.prepare(
    'INSERT INTO ss_hits (token, engagement_id, src_hash, method, planted_at, in_scope, user_agent, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(token, e.id, srcHash, req.method, planted, inScope ? 1 : 0, ua, nowSec()).run();
  await audit(env.DB, { engagementId: e.id, actor: 'oob', action: 'oob_hit', target: planted, outcome: inScope ? 'ok' : 'rejected:out-of-scope-origin' });

  // whoever holds a canary URL could otherwise flood the admins: a few alerts per token and window, the rest only
  // recorded (and visible in /hits)
  if (!(await rateLimit(env.DB, `ss:oobalert:${token}`, OOB_ALERTS_PER_TOKEN, OOB_ALERT_WINDOW_SEC))) {
    return new Response(null, { status: 204 });
  }
  const c = contextFor(env, ctx);
  await c.enqueue('alert', {
    text: `${inScope ? '📡' : '⚠️'} <b>OOB callback</b> — #${e.id} ${escapeHtml(e.label)} / <b>${escapeHtml(t.label)}</b>\n` +
      `${escapeHtml(req.method)} from source <code>${srcHash}</code>` +
      (planted ? `\nPlanted on: <code>${escapeHtml(planted)}</code>${inScope ? '' : ' — <b>NOT in scope</b>'}` : '\nNo ?from= host: origin unknown, treat as out of scope.'),
  });
  return new Response(null, { status: 204 });
}

/** POST /m/scope-sentinel/ingest — a signed, passive summary from one of the tester's own os-lab VMs. */
export async function ingest(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  try {
    const body = await req.text();
    if (body.length > MAX_BODY) throw new HttpError(413, 'Body too large');
    const secret = envOf<SsEnv>({ env }).INGEST_SECRET;
    const signature = req.headers.get('x-ss-signature');
    await verifySignature(secret, req.headers.get('x-ss-timestamp'), signature, body, nowSec());
    // a valid signature is accepted once: a captured request replayed inside the 5-minute window is refused
    const fresh = await env.DB.prepare('INSERT OR IGNORE INTO ss_ingest_seen (signature, at) VALUES (?, ?)').bind(signature, nowSec()).run();
    if (!(fresh.meta.changes ?? 0)) throw new HttpError(409, 'Replayed report');
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      throw new HttpError(400, 'Body is not valid JSON');
    }
    const r = parseReport(data);
    const vmActor = `vm:${r.vm}`;
    if (!(await rateLimit(env.DB, `ss:vm:${r.vm}`, 60, 60))) throw new HttpError(429, 'Too many reports');

    const e = await getEngagement(env.DB, r.engagement);
    if (!e || e.status !== 'active') throw new HttpError(404, 'No active engagement');
    const host = targetHost(r.target);
    if (!host || !isInScope(host, await loadScope(env.DB, e.id))) {
      await audit(env.DB, { engagementId: e.id, actor: vmActor, action: `ingest_${r.event}`, target: host ?? r.target.slice(0, 80), outcome: 'rejected:out-of-scope' });
      throw new HttpError(403, 'Target is not in scope');
    }
    if (r.event === 'finding') {
      await env.DB.prepare(
        'INSERT INTO ss_findings (engagement_id, severity, target, title, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(e.id, r.severity, host, r.summary.slice(0, 200), vmActor, vmActor, nowSec()).run();
    }
    await audit(env.DB, { engagementId: e.id, actor: vmActor, action: `ingest_${r.event}`, target: host, outcome: 'ok' });
    const icon = { started: '▶️', finished: '✅', failed: '❌', finding: '🐞' }[r.event];
    await contextFor(env, ctx).enqueue('alert', {
      text: `${icon} <b>${escapeHtml(r.vm)}</b> ${r.event}${r.severity ? ` (${r.severity})` : ''} — #${e.id} <code>${escapeHtml(host)}</code>\n${escapeHtml(r.summary)}`,
    });
    return json({ ok: true }, { status: 202 });
  } catch (err) {
    return toResponse(err);
  }
}

// ── Mini App ─────────────────────────────────────────────────────────────────────────────────────────────────

const overview = defineEndpoint('overview', async (_input: Record<string, unknown>, c: EndpointContext) => {
  // findings are confidential: the Mini App shows them only to the bot's own admins
  if (!list(c.env.ADMIN_CHAT_IDS).includes(String(c.user.id))) throw new HttpError(403, 'Admins only');
  const { results } = await c.env.DB.prepare(
    `SELECT e.id, e.label, e.status,
       (SELECT COUNT(*) FROM ss_scope s WHERE s.engagement_id = e.id) AS scope,
       (SELECT COUNT(*) FROM ss_findings f WHERE f.engagement_id = e.id) AS findings,
       (SELECT COUNT(*) FROM ss_hits h WHERE h.engagement_id = e.id) AS hits,
       (SELECT COUNT(*) FROM ss_drift d WHERE d.engagement_id = e.id AND d.state = 'new') AS drift
     FROM ss_engagements e ORDER BY e.id DESC LIMIT 20`,
  ).all();
  return { engagements: results };
});

// ── Callbacks ────────────────────────────────────────────────────────────────────────────────────────────────

export async function onDriftButton(c: AppContext, rest: string) {
  if (!isGlobalAdmin(c)) return c.answer(c.t('admins_only'), { show_alert: true });
  const [action, rawId] = rest.split(':');
  const driftId = Number(rawId);
  const d = Number.isSafeInteger(driftId)
    ? await c.env.DB.prepare('SELECT id, engagement_id, name FROM ss_drift WHERE id = ?').bind(driftId).first<{ id: number; engagement_id: number; name: string }>()
    : null;
  if (!d) return c.answer(c.t('ss_cb_gone'), { show_alert: true });
  const state = action === 's' ? 'added' : action === 'i' ? 'ignored' : 'ack';
  if (state === 'added') {
    const e = await getEngagement(c.env.DB, d.engagement_id);
    if (!e || e.status !== 'active') return c.answer(c.t('ss_cb_gone'), { show_alert: true });
    await c.env.DB.prepare('INSERT OR IGNORE INTO ss_scope (engagement_id, kind, value, added_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(d.engagement_id, 'domain', d.name, c.userId, nowSec()).run();
  }
  await c.env.DB.prepare('UPDATE ss_drift SET state = ? WHERE id = ?').bind(state, d.id).run();
  await audit(c.env.DB, { engagementId: d.engagement_id, actor: actor(c), action: `drift_${state}`, target: d.name, outcome: 'ok' });
  await c.answer(c.t('ss_cb_done'));
  return c.edit(`<code>${escapeHtml(d.name)}</code> → <b>${state}</b>`);
}

// ── Module ───────────────────────────────────────────────────────────────────────────────────────────────────

const owner = ownerOnly();
const admin = (description: Record<string, string>, command: string) => ({ command, description, admin: true });

export default defineModule({
  name: NAME,
  commands: [
    admin({ tr: 'Yeni engagement aç', en: 'Open a new engagement' }, 'engage'),
    admin({ tr: 'Engagement listesi', en: 'List engagements' }, 'engagements'),
    admin({ tr: 'Engagement kapat', en: 'Close an engagement' }, 'close'),
    admin({ tr: 'Angajman kurallarını göster/yaz', en: 'Show or set rules of engagement' }, 'roe'),
    admin({ tr: 'Kapsamı göster', en: 'Show the scope' }, 'scope'),
    admin({ tr: 'Kapsama ekle', en: 'Add scope entries' }, 'scope_add'),
    admin({ tr: 'Kapsamdan çıkar', en: 'Remove a scope entry' }, 'scope_rm'),
    admin({ tr: 'Hedef kapsamda mı?', en: 'Is a target in scope?' }, 'check'),
    admin({ tr: 'OOB canary adresi üret', en: 'Create an OOB canary URL' }, 'oob'),
    admin({ tr: 'OOB callback\'leri', en: 'Latest OOB callbacks' }, 'hits'),
    admin({ tr: 'Bekleyen scope drift', en: 'Pending scope drift' }, 'drift'),
    admin({ tr: 'Bulgu kaydet', en: 'Record a finding' }, 'finding'),
    admin({ tr: 'Temizlenmiş rapor', en: 'Sanitized report' }, 'report'),
  ],
  locales: { tr, en },
  register(r) {
    r.onCommand('engage', guarded(owner, engage));
    r.onCommand('engagements', guarded(owner, engagements));
    r.onCommand('close', guarded(owner, close));
    r.onCommand('roe', guarded(owner, roe));
    r.onCommand('scope', guarded(owner, scope));
    r.onCommand('scope_add', guarded(owner, scopeAdd));
    r.onCommand('scope_rm', guarded(owner, scopeRm));
    r.onCommand('check', guarded(owner, check));
    r.onCommand('oob', guarded(owner, oob));
    r.onCommand('hits', guarded(owner, hits));
    r.onCommand('drift', guarded(owner, drift));
    r.onCommand('finding', guarded(owner, finding));
    r.onCommand('report', guarded(owner, report));
    r.onCallbackPrefix('ssd:', (c, { rest }) => onDriftButton(c, rest));
  },
  schedules: {
    '0 */12 * * *': scheduleDriftSweep,
  },
  tasks: {
    'ctSweep': (input, c) => ctSweep(input, c),
    alert: sendAlert,
  },
  endpoints: { overview },
  routes: [
    { method: 'GET', path: '/o/:token', handler: oobHit },
    { method: 'POST', path: '/o/:token', handler: oobHit },
    { method: 'POST', path: '/ingest', handler: ingest },
  ],
  privacy: {
    tr: 'scope-sentinel yalnızca adminlerin açtığı engagement\'ları, kapsam listesini, bulguları, OOB callback\'lerini (kaynak IP yalnızca token-tuzlu hash olarak) ve denetim kaydını saklar. Callback\'ler 30, denetim kaydı 90 gün tutulur; kapatılan engagement 30 gün sonra tamamen silinir.',
    en: 'scope-sentinel stores only admin-opened engagements, their scope, findings, OOB callbacks (source IP only as a token-salted hash) and an audit log. Callbacks are kept 30 days, the audit log 90; a closed engagement is deleted in full after 30 days.',
  },
  async forget(db, userId) {
    const { results } = await db.prepare('SELECT id FROM ss_engagements WHERE owner_id = ?').bind(userId).all<{ id: number }>();
    for (const e of results) await db.batch(deleteEngagementStatements(db, e.id));
    await db.prepare('DELETE FROM ss_audit WHERE actor = ?').bind(`tg:${userId}`).run();
  },
  async cleanup(c) {
    const now = nowSec();
    const h = await c.env.DB.prepare('DELETE FROM ss_hits WHERE at < ?').bind(now - HIT_RETENTION_SEC).run();
    const a = await c.env.DB.prepare('DELETE FROM ss_audit WHERE at < ?').bind(now - AUDIT_RETENTION_SEC).run();
    await c.env.DB.prepare('DELETE FROM ss_ingest_seen WHERE at < ?').bind(now - INGEST_SEEN_RETENTION_SEC).run();
    const { results } = await c.env.DB.prepare("SELECT id FROM ss_engagements WHERE status = 'closed' AND closed_at < ?")
      .bind(now - CLOSED_RETENTION_SEC).all<{ id: number }>();
    for (const e of results) await c.env.DB.batch(deleteEngagementStatements(c.env.DB, e.id));
    return { hits: h.meta.changes ?? 0, audit: a.meta.changes ?? 0, engagements: results.length };
  },
});
