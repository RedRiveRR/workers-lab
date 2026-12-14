import { db, kv } from 'sdk';
import { eq } from 'sdk/db';
import { simulations } from '../schema.js';
import { isAdmin, requireAdmin } from './engine/admin.js';
import { createBot } from './engine/bot.js';
import { escapeHtml } from './engine/format.js';
import { inlineKeyboard } from './engine/keyboard.js';
import { rateLimit } from './engine/ratelimit.js';
import { UserError } from './engine/validate.js';
import { auditPosture, parseCandidate, parseRuleset, postureScore, simulate } from './policy.js';
import { loadPosture, now, RULESET_KEY, saveRuleset, SETTINGS_KEY } from './store.js';

const ICON = { critical: '🟥', high: '🟧', medium: '🟨', low: '⬜', info: 'ℹ️' };

export const EXPLAIN = {
  PROXY_OFF: 'HTTP and L4 rules only work when Gateway proxies the traffic. With "Allow Secure Web Gateway to proxy traffic" off they silently never match. Fix: enable the proxy under Settings → Network → Firewall.',
  TLS_OFF_PATH_RULE: 'The rule looks at the path, method, headers or body; without TLS decryption Gateway sees only the host (SNI). Fix: enable TLS decryption and install the Cloudflare root certificate, or write the rule by host.',
  DENY_ALL_ABOVE_ALLOW: 'Rules are read top to bottom; the first match decides. An unconditional block above an allow makes the allow dead. Fix: move the allow above the catch-all.',
  SHADOWED: 'A catch-all rule above decides first; this rule is never reached. Fix: reorder or delete.',
  DUPLICATE: 'A rule above has the same condition; this one never decides anything. Fix: delete one.',
  BROAD_ALLOW: 'An unconditional allow opens everything to everyone. Fix: add an identity or traffic condition.',
  UNPARSABLE: 'The expression uses syntax outside the analysed subset (lists, any()). The bot does not guess: check it by hand.',
};

const TRI = { on: true, off: false, unknown: null };

export function simulationText(r, name) {
  const lines = [`<b>Simulation: ${escapeHtml(name)}</b> (placed at precedence ${r.placedAt})`];
  if (!r.warnings.length && !r.wouldShadow.length) lines.push('✅ No trap found for this rule.');
  for (const w of r.warnings) lines.push(`${ICON[w.severity]} ${escapeHtml(w.message)}`);
  if (r.wouldShadow.length) lines.push(`🟧 It would make these rules dead: ${r.wouldShadow.map(escapeHtml).join(', ')}`);
  if (r.before && r.after) {
    const d = (x) => (x.action === 'unknown' ? `cannot tell (stops at "${escapeHtml(x.undecidedAt ?? '?')}")` : `${escapeHtml(x.action)}${x.rule ? ` by "${escapeHtml(x.rule)}"` : ''}`);
    lines.push(`\n<b>Sample</b> before: ${d(r.before)}\n<b>Sample</b> after: ${d(r.after)}`);
  }
  return lines.join('\n');
}

/** Shared by the /simulate command and the Mini App endpoint. Throws UserError on bad input. */
export async function runSimulation(raw, userId) {
  const cand = parseCandidate(raw);
  if (typeof cand === 'string') throw new UserError(cand);
  const posture = await loadPosture();
  if (!posture.rules.length) throw new UserError('No ruleset imported yet: use /import first.');
  const result = simulate(posture, cand);
  const verdict = result.warnings.length || result.wouldShadow.length ? `${result.warnings.length} warning(s), ${result.wouldShadow.length} shadowed` : 'clean';
  await db.insert(simulations).values({ id: `${now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, userId, name: cand.rule.name, verdict, at: now() }).run();
  return { name: cand.rule.name, result };
}

export async function importRuleset(raw, userId) {
  const list = parseRuleset(raw);
  if (typeof list === 'string') throw new UserError(list);
  await saveRuleset(list, userId);
  const posture = await loadPosture();
  const issues = auditPosture(posture);
  return { count: list.length, issues, score: postureScore(posture, issues) };
}

function json(args) {
  try {
    return JSON.parse(String(args ?? ''));
  } catch {
    throw new UserError('That is not valid JSON.');
  }
}

const admin = (description, run) => ({
  description,
  run: async (ctx) => {
    await requireAdmin(ctx.userId);
    return run(ctx);
  },
});

export const commands = {
  import: admin('Import Gateway rules as JSON (admin)', async ({ userId, args, reply }) => {
    if (!String(args ?? '').trim()) return reply('Paste the JSON after the command: <code>/import [{"id":"…","name":"…","action":"block","filters":["dns"],"traffic":"…","precedence":10}]</code>\nLarger rulesets: use the Mini App.');
    if (!(await rateLimit(`import:${userId}`, 5, 3600))) throw new UserError('Too many imports. Please wait.');
    const r = await importRuleset(json(args), userId);
    await reply(`Imported ${r.count} rule(s). Score <b>${r.score}</b>/100, ${r.issues.length} finding(s). Send /posture.`);
  }),

  settings: admin('Declare proxy / TLS decryption state (admin)', async ({ userId, args, reply }) => {
    const m = /^(proxy|tls)\s+(on|off|unknown)$/i.exec(String(args ?? '').trim());
    const current = (await kv.get(SETTINGS_KEY)) ?? {};
    if (!m) {
      const show = (v) => (v === true ? 'on' : v === false ? 'off' : 'unknown');
      return reply(`Proxy (TCP): <b>${show(current.proxyTcp)}</b> · TLS decryption: <b>${show(current.tlsDecrypt)}</b>\nChange with <code>/settings proxy on|off|unknown</code> or <code>/settings tls on|off|unknown</code>.`);
    }
    const key = m[1].toLowerCase() === 'proxy' ? 'proxyTcp' : 'tlsDecrypt';
    await kv.set(SETTINGS_KEY, { ...current, [key]: TRI[m[2].toLowerCase()], updatedBy: userId, updatedAt: now() });
    await reply(`Saved: ${m[1].toLowerCase()} = ${m[2].toLowerCase()}. Send /posture.`);
  }),

  posture: admin('Audit the imported ruleset (admin)', async ({ reply }) => {
    const posture = await loadPosture();
    if (!posture.rules.length) return reply('No ruleset imported yet: use /import.');
    const issues = auditPosture(posture);
    const score = postureScore(posture, issues);
    if (!issues.length) return reply(`✅ None of the known traps found in ${posture.rules.length} rule(s). Score ${score}/100.`);
    const codes = [...new Set(issues.map((i) => i.code))];
    await reply(
      `<b>Posture ${score}/100</b> · ${posture.rules.length} rule(s)\n\n${issues.slice(0, 15).map((i) => `${ICON[i.severity]} <b>${i.code}</b> — ${escapeHtml(i.message)}`).join('\n')}`,
      { reply_markup: inlineKeyboard(codes.map((c) => [{ text: `❓ ${c}`, data: `zte:${c}` }])) },
    );
  }),

  rules: admin('List the imported rules in order (admin)', async ({ reply }) => {
    const { rules } = await loadPosture();
    if (!rules.length) return reply('No ruleset imported yet: use /import.');
    const meta = (await kv.get(RULESET_KEY)) ?? {};
    const lines = rules.slice(0, 40).map((r) => `${r.enabled ? '' : '⏸ '}${r.precedence} <b>${escapeHtml(r.name)}</b> ${escapeHtml(r.action)} [${r.filters.join(',')}]`);
    await reply(`<b>${rules.length} rule(s)</b>${meta.importedAt ? `, imported ${new Date(meta.importedAt * 1000).toISOString().slice(0, 10)}` : ''}\n${lines.join('\n')}`);
  }),

  simulate: admin('Try a rule before deploying it (admin)', async ({ userId, args, reply }) => {
    if (!String(args ?? '').trim()) return reply('Usage: <code>/simulate {"name":"Block SSH","action":"block","filters":["l4"],"traffic":"net.dst.port == 22","sample":{"filter":"l4","net.dst.port":22}}</code>');
    const { name, result } = await runSimulation(json(args), userId);
    await reply(simulationText(result, name));
  }),
};

/** /forget: the user's own simulations, and the ruleset if they were the one who imported it. */
export async function forgetUser(userId) {
  await db.delete(simulations).where(eq(simulations.userId, userId)).run();
  const meta = await kv.get(RULESET_KEY);
  if (meta?.importedBy === userId) {
    await saveRuleset([], userId);
    await kv.delete(RULESET_KEY);
  }
}

export const bot = createBot({
  title: 'Zero Trust Drift Guard',
  commands,
  privacyLines: [
    'The Gateway ruleset an admin imported (account configuration), replaced on every import.',
    'Your simulation summaries (rule name and verdict, not the expression), kept 30 days.',
    'No Cloudflare token: this half never connects to Cloudflare.',
  ],
  forgetHooks: [forgetUser],
  callbacks: {
    'zte:': async ({ userId, rest, reply }) => {
      if (!(await isAdmin(userId))) return reply('Admins only.');
      await reply(EXPLAIN[rest] ? `<b>${escapeHtml(rest)}</b>\n${escapeHtml(EXPLAIN[rest])}` : 'Unknown finding.');
    },
  },
});
