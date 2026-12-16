import {
  defineEndpoint, defineModule, envOf, escapeHtml, guarded, HttpError, isGlobalAdmin, list, log, nowSec, ownerOnly,
  rateLimit, sha256Hex, TelegramError, UserError,
  type AppContext, type BotContext, type EndpointContext, type ParsedCommand, type TaskContext,
} from '@workers-lab/engine';
import { configured, takeSnapshot } from './cf';
import { en, tr } from './locales';
import {
  auditPosture, diffPosture, fingerprint, parseCandidate, postureScore, simulate,
  type Change, type Issue, type Posture, type SimulationResult,
} from './policy';

type ZtEnv = { CF_API_TOKEN?: string; CF_ACCOUNT_ID?: string };

const NAME = 'zt-drift-guard';
const SNAPSHOT_RETENTION_SEC = 30 * 86_400;
const MANUAL_SNAPSHOTS_PER_HOUR = 3;
const REMIND_AFTER_SEC = 3600;

interface SnapshotRow { id: number; taken_at: number; hash: string; body: string; score: number; changes: number; partial: string }
interface AlertRow { id: number; fingerprint: string; kind: 'issue' | 'change'; code: string; severity: string; message: string; state: string }

const ICON: Record<string, string> = { critical: '🟥', high: '🟧', medium: '🟨', low: '⬜', info: 'ℹ️', change: '🔁' };
const masked = (id: string | undefined) => (id ? `${id.slice(0, 4)}…${id.slice(-4)}` : '—');

export async function latestSnapshot(db: D1Database): Promise<(SnapshotRow & { posture: Posture }) | null> {
  const row = await db.prepare('SELECT * FROM zt_snapshots ORDER BY id DESC LIMIT 1').first<SnapshotRow>();
  if (!row) return null;
  try {
    return { ...row, posture: JSON.parse(row.body) as Posture };
  } catch {
    return null;
  }
}

/** A failed API path must not look like "everything was deleted": carry that part over from the last snapshot. */
export function mergePartial(prev: Posture | null, next: Posture, partial: string[]): Posture {
  if (!prev || !partial.length) return next;
  const out = { ...next };
  if (partial.includes('gateway/rules')) out.rules = prev.rules;
  if (partial.includes('access/apps')) out.apps = prev.apps;
  if (partial.includes('devices/settings')) { out.proxyTcp = prev.proxyTcp; out.proxyUdp = prev.proxyUdp; }
  if (partial.includes('gateway/configuration')) out.tlsDecrypt = prev.tlsDecrypt;
  return out;
}

const changeText = (c: Change) =>
  `${c.kind} ${c.op}: ${c.name || c.id}${c.fields.length ? ` (${c.fields.join(', ')})` : ''}`;

export interface RunResult { ok: boolean; reason?: string; changed: boolean; changes: number; score: number; open: number }

/**
 * Snapshot → diff → audit → alerts. Unchanged posture adds no snapshot row; findings are de-duplicated by
 * fingerprint, and a finding that disappears is marked resolved (and announced) instead of silently dropped.
 */
export async function runSnapshot(c: BotContext, fetcher: typeof fetch = fetch): Promise<RunResult> {
  const env = envOf<ZtEnv>(c);
  const prevRow = await latestSnapshot(c.env.DB);
  const snap = await takeSnapshot(env.CF_API_TOKEN, env.CF_ACCOUNT_ID, fetcher);
  if (!snap.ok) return { ok: false, reason: snap.reason, changed: false, changes: 0, score: prevRow?.score ?? 0, open: 0 };

  const posture = mergePartial(prevRow?.posture ?? null, snap.posture, snap.partial);
  const body = JSON.stringify(posture);
  const hash = await sha256Hex(body);
  const issues = auditPosture(posture);
  const score = postureScore(posture, issues);
  const now = nowSec();

  const changes = prevRow ? diffPosture(prevRow.posture, posture) : [];
  const changed = !prevRow || prevRow.hash !== hash;
  let snapshotId = prevRow?.id ?? 0;
  if (changed) {
    const row = await c.env.DB.prepare(
      'INSERT INTO zt_snapshots (taken_at, hash, body, score, changes, partial) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
    ).bind(now, hash, body, score, changes.length, snap.partial.join(',')).first<{ id: number }>();
    snapshotId = row?.id ?? snapshotId;
  }

  const fresh: string[] = [];
  const stmts: D1PreparedStatement[] = [];
  const { results: open } = await c.env.DB.prepare("SELECT fingerprint FROM zt_alerts WHERE kind = 'issue' AND state != 'resolved'").all<{ fingerprint: string }>();
  const openSet = new Set(open.map((o) => o.fingerprint));
  const current = new Set(issues.map(fingerprint));

  for (const i of issues) {
    const fp = fingerprint(i);
    if (!openSet.has(fp)) fresh.push(`${ICON[i.severity]} ${i.message}`);
    stmts.push(c.env.DB.prepare(
      'INSERT INTO zt_alerts (fingerprint, kind, code, severity, message, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
      "ON CONFLICT(fingerprint) DO UPDATE SET last_seen = excluded.last_seen, message = excluded.message, severity = excluded.severity, state = CASE WHEN state = 'resolved' THEN 'open' ELSE state END, resolved_at = NULL",
    ).bind(fp, 'issue', i.code, i.severity, i.message, now, now));
  }
  const resolved = [...openSet].filter((fp) => !current.has(fp));
  for (const fp of resolved) {
    stmts.push(c.env.DB.prepare("UPDATE zt_alerts SET state = 'resolved', resolved_at = ? WHERE fingerprint = ?").bind(now, fp));
  }
  for (const ch of changes.slice(0, 50)) {
    stmts.push(c.env.DB.prepare(
      'INSERT OR IGNORE INTO zt_alerts (fingerprint, kind, code, severity, message, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(`change:${snapshotId}:${ch.kind}:${ch.id}`, 'change', `${ch.kind}_${ch.op}`, 'change', changeText(ch), now, now));
  }
  for (let i = 0; i < stmts.length; i += 40) await c.env.DB.batch(stmts.slice(i, i + 40));

  if (fresh.length || changes.length || resolved.length) {
    const parts = [`🛡 <b>Zero Trust drift</b> — score <b>${score}</b>/100`];
    if (changes.length) parts.push(`\n<b>${changes.length} change(s)</b>\n${changes.slice(0, 10).map((ch) => `🔁 ${escapeHtml(changeText(ch))}`).join('\n')}`);
    if (fresh.length) parts.push(`\n<b>${fresh.length} new finding(s)</b>\n${fresh.slice(0, 10).map(escapeHtml).join('\n')}`);
    if (resolved.length) parts.push(`\n✅ ${resolved.length} finding(s) resolved`);
    if (snap.partial.length) parts.push(`\n⚠️ Not readable this time, carried over: ${snap.partial.join(', ')}`);
    parts.push('\nReview with /alerts.');
    await c.enqueue('alert', { text: parts.join('\n') });
  }
  return { ok: true, changed, changes: changes.length, score, open: issues.length };
}

async function toAdmins(c: BotContext, text: string, rows?: { text: string; callback_data: string }[][]): Promise<void> {
  for (const id of list(c.env.ADMIN_CHAT_IDS)) {
    try {
      await c.api.sendMessage({ chat_id: Number(id), text, parse_mode: 'HTML', ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}) });
    } catch (err) {
      if (err instanceof TelegramError && err.retryAfter) throw err;
      log('warn', 'zt-drift-guard alert failed', { error: String(err) });
    }
  }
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

export const alertButtons = (id: number) => [[
  { text: '✔ Ack', callback_data: `ztd:a:${id}` },
  { text: '❓ Explain', callback_data: `ztd:e:${id}` },
  { text: '⏰ Remind in 1h', callback_data: `ztd:r:${id}` },
]];

/** The reminder task: re-alerts only if the finding is still open when the hour is up. */
export async function remind(input: unknown, c: TaskContext): Promise<void> {
  const { id } = (input ?? {}) as { id?: number };
  if (!id) return;
  const a = await c.env.DB.prepare('SELECT * FROM zt_alerts WHERE id = ?').bind(id).first<AlertRow>();
  if (!a || a.state !== 'open') return;
  await toAdmins(c, `⏰ Still open: ${ICON[a.severity] ?? ''} ${escapeHtml(a.message)}`, alertButtons(a.id));
}

// ── Commands ──────────────────────────────────────────────────────────────────────────────────────────────────

function notConnected(c: AppContext): string | null {
  const env = envOf<ZtEnv>(c);
  return configured(env.CF_API_TOKEN, env.CF_ACCOUNT_ID);
}

async function connect(c: AppContext, cmd: ParsedCommand) {
  // a token is never accepted in chat: whatever follows /connect is ignored, never stored or logged
  if (cmd.args.trim()) return c.reply(c.t('zt_no_token_in_chat'));
  const missing = notConnected(c);
  if (missing) return c.reply(c.t('zt_not_configured', { reason: escapeHtml(missing) }));
  const last = await latestSnapshot(c.env.DB);
  const open = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM zt_alerts WHERE kind = 'issue' AND state = 'open'").first<{ n: number }>();
  return c.reply(c.t('zt_status', {
    account: masked(envOf<ZtEnv>(c).CF_ACCOUNT_ID),
    last: last ? new Date(last.taken_at * 1000).toISOString().slice(0, 16) + 'Z' : c.t('zt_never'),
    score: last?.score ?? '—',
    open: open?.n ?? 0,
  }));
}

async function snapshot(c: AppContext) {
  const missing = notConnected(c);
  if (missing) return c.reply(c.t('zt_not_configured', { reason: escapeHtml(missing) }));
  // one snapshot is four Cloudflare API calls: keep manual runs rare
  if (!(await rateLimit(c.env.DB, `zt:snap:${c.userId ?? 0}`, MANUAL_SNAPSHOTS_PER_HOUR, 3600))) throw new UserError(c.t('zt_slow'));
  const r = await runSnapshot(c.core);
  if (!r.ok) return c.reply(c.t('zt_snapshot_failed', { reason: escapeHtml(r.reason ?? '') }));
  return c.reply(r.changed ? c.t('zt_snapshot_done', { changes: r.changes, score: r.score, open: r.open }) : c.t('zt_snapshot_same', { score: r.score }));
}

async function posture(c: AppContext) {
  const last = await latestSnapshot(c.env.DB);
  if (!last) return c.reply(c.t('zt_no_snapshot'));
  const issues = auditPosture(last.posture);
  if (!issues.length) return c.reply(c.t('zt_clean', { score: last.score }));
  const p = last.posture;
  const settings = `Proxy TCP: ${p.proxyTcp ?? '?'} · UDP: ${p.proxyUdp ?? '?'} · TLS decrypt: ${p.tlsDecrypt ?? '?'}`;
  const lines = issues.slice(0, 15).map((i) => `${ICON[i.severity]} <b>${i.code}</b> — ${escapeHtml(i.message)}`);
  return c.replyChunked(`<b>Posture ${last.score}/100</b> · ${p.rules.length} Gateway rules, ${p.apps.length} Access apps\n${settings}\n\n${lines.join('\n')}`);
}

async function alerts(c: AppContext) {
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM zt_alerts WHERE state = 'open' ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'change' THEN 3 ELSE 4 END, last_seen DESC LIMIT 8",
  ).all<AlertRow>();
  if (!results.length) return c.reply(c.t('zt_alerts_none'));
  for (const a of results) await c.replyWithKeyboard(`${ICON[a.severity] ?? ''} ${escapeHtml(a.message)}`, alertButtons(a.id));
}

async function history(c: AppContext) {
  const { results } = await c.env.DB.prepare('SELECT taken_at, score, changes, partial FROM zt_snapshots ORDER BY id DESC LIMIT 10').all<SnapshotRow>();
  if (!results.length) return c.reply(c.t('zt_no_snapshot'));
  const lines = results.map((s) => `${new Date(s.taken_at * 1000).toISOString().slice(0, 16)}Z — score <b>${s.score}</b>, ${s.changes} change(s)${s.partial ? ' (partial)' : ''}`);
  return c.reply(`<b>Posture history</b>\n${lines.join('\n')}`);
}

export function simulationText(r: SimulationResult, name: string): string {
  const lines = [`<b>Simulation: ${escapeHtml(name)}</b> (placed at precedence ${r.placedAt})`];
  if (!r.warnings.length && !r.wouldShadow.length) lines.push('✅ No trap found for this rule.');
  for (const w of r.warnings) lines.push(`${ICON[w.severity]} ${escapeHtml(w.message)}`);
  if (r.wouldShadow.length) lines.push(`🟧 It would make these rules dead: ${r.wouldShadow.map(escapeHtml).join(', ')}`);
  if (r.before && r.after) {
    const d = (x: NonNullable<SimulationResult['before']>) =>
      x.action === 'unknown' ? `cannot tell (stops at "${escapeHtml(x.undecidedAt ?? '?')}")` : `${escapeHtml(x.action)}${x.rule ? ` by "${escapeHtml(x.rule)}"` : ''}`;
    lines.push(`\n<b>Sample</b> before: ${d(r.before)}\n<b>Sample</b> after: ${d(r.after)}`);
  }
  return lines.join('\n');
}

async function simulateCmd(c: AppContext, cmd: ParsedCommand) {
  if (!cmd.args.trim()) return c.reply(c.t('zt_sim_usage'));
  let raw: unknown;
  try {
    raw = JSON.parse(cmd.args);
  } catch {
    throw new UserError('That is not valid JSON.');
  }
  const cand = parseCandidate(raw);
  if (typeof cand === 'string') throw new UserError(cand);
  const last = await latestSnapshot(c.env.DB);
  if (!last) return c.reply(c.t('zt_no_snapshot'));
  const result = simulate(last.posture, cand);
  const verdict = result.warnings.length || result.wouldShadow.length ? `${result.warnings.length} warning(s), ${result.wouldShadow.length} shadowed` : 'clean';
  await c.env.DB.prepare('INSERT INTO zt_simulations (user_id, name, verdict, at) VALUES (?, ?, ?, ?)').bind(c.userId, cand.rule.name, verdict, nowSec()).run();
  return c.reply(simulationText(result, cand.rule.name));
}

export async function onAlertButton(c: AppContext, rest: string) {
  if (!isGlobalAdmin(c)) return c.answer(c.t('admins_only'), { show_alert: true });
  const [action, rawId] = rest.split(':');
  const id = Number(rawId);
  const a = Number.isSafeInteger(id) ? await c.env.DB.prepare('SELECT * FROM zt_alerts WHERE id = ?').bind(id).first<AlertRow>() : null;
  if (!a) return c.answer('That alert is gone.', { show_alert: true });
  if (action === 'e') {
    await c.answer();
    return c.reply(c.t(a.kind === 'change' ? 'zt_explain_change' : `zt_explain_${a.code}`));
  }
  if (action === 'r') {
    await c.core.enqueue('remind', { id: a.id }, { delay: REMIND_AFTER_SEC });
    return c.answer('I will remind you in an hour if it is still open.');
  }
  await c.env.DB.prepare("UPDATE zt_alerts SET state = 'ack', acked_by = ? WHERE id = ? AND state = 'open'").bind(c.userId, a.id).run();
  await c.answer('Acknowledged.');
  return c.edit(`✔ ${escapeHtml(a.message)}`);
}

// ── Mini App ─────────────────────────────────────────────────────────────────────────────────────────────────

const overview = defineEndpoint('posture', async (_input: Record<string, unknown>, c: EndpointContext) => {
  // rule names and expressions are internal configuration: admins only
  if (!list(c.env.ADMIN_CHAT_IDS).includes(String(c.user.id))) throw new HttpError(403, 'Admins only');
  const { results: history } = await c.env.DB.prepare('SELECT taken_at, score FROM zt_snapshots ORDER BY id DESC LIMIT 30').all<{ taken_at: number; score: number }>();
  const { results: open } = await c.env.DB.prepare("SELECT id, code, severity, message FROM zt_alerts WHERE state = 'open' ORDER BY last_seen DESC LIMIT 30").all();
  return { history: history.reverse(), open };
});

// ── Module ───────────────────────────────────────────────────────────────────────────────────────────────────

const owner = ownerOnly();
const admin = (command: string, description: Record<string, string>) => ({ command, description, admin: true });

export default defineModule({
  name: NAME,
  commands: [
    admin('connect', { tr: 'Bağlantı durumu ve skor', en: 'Connection status and score' }),
    admin('snapshot', { tr: 'Şimdi snapshot al', en: 'Take a snapshot now' }),
    admin('posture', { tr: 'Güncel bulgular', en: 'Current findings' }),
    admin('alerts', { tr: 'Açık uyarılar', en: 'Open alerts' }),
    admin('history', { tr: 'Skor geçmişi', en: 'Score history' }),
    admin('simulate', { tr: 'Kuralı deploy etmeden dene', en: 'Try a rule before deploying it' }),
  ],
  locales: { tr, en },
  register(r) {
    r.onCommand('connect', guarded(owner, connect));
    r.onCommand('snapshot', guarded(owner, snapshot));
    r.onCommand('posture', guarded(owner, posture));
    r.onCommand('alerts', guarded(owner, alerts));
    r.onCommand('history', guarded(owner, history));
    r.onCommand('simulate', guarded(owner, simulateCmd));
    r.onCallbackPrefix('ztd:', (c, { rest }) => onAlertButton(c, rest));
  },
  schedules: {
    '0 */6 * * *': async (c) => {
      const r = await runSnapshot(c);
      if (!r.ok) log('warn', 'zt-drift-guard scheduled snapshot skipped', { reason: r.reason });
    },
  },
  tasks: { alert: sendAlert, remind },
  endpoints: { posture: overview },
  privacy: {
    tr: 'zt-drift-guard hesabın Zero Trust yapılandırma snapshot\'larını (30 gün), bulgu/değişiklik uyarılarını ve sizin simülasyon özetlerinizi (30 gün) saklar. Cloudflare token\'ı yalnızca Worker secret\'ıdır; hiçbir zaman saklanmaz, loglanmaz.',
    en: 'zt-drift-guard stores Zero Trust configuration snapshots of the account (30 days), finding/change alerts and your simulation summaries (30 days). The Cloudflare token is only a Worker secret; it is never stored in the database or logged.',
  },
  async forget(db, userId) {
    await db.prepare('DELETE FROM zt_simulations WHERE user_id = ?').bind(userId).run();
    await db.prepare('UPDATE zt_alerts SET acked_by = NULL WHERE acked_by = ?').bind(userId).run();
  },
  async cleanup(c) {
    const cutoff = nowSec() - SNAPSHOT_RETENTION_SEC;
    const s = await c.env.DB.prepare('DELETE FROM zt_snapshots WHERE taken_at < ? AND id != (SELECT MAX(id) FROM zt_snapshots)').bind(cutoff).run();
    const a = await c.env.DB.prepare("DELETE FROM zt_alerts WHERE (state = 'resolved' AND resolved_at < ?) OR (kind = 'change' AND state != 'open' AND last_seen < ?)").bind(cutoff, cutoff).run();
    const m = await c.env.DB.prepare('DELETE FROM zt_simulations WHERE at < ?').bind(cutoff).run();
    return { snapshots: s.meta.changes ?? 0, alerts: a.meta.changes ?? 0, simulations: m.meta.changes ?? 0 };
  },
});
