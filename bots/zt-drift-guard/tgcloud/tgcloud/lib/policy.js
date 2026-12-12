import { canonical, evaluate, parse } from './expr.js';

/** The same trap audit and simulator as workers/policy.ts, over a ruleset an admin imported by hand. */

const TERMINAL = new Set(['allow', 'block', 'off', 'on', 'bypass', 'isolate', 'noisolate', 'egress', 'resolve']);
const ALLOWING = new Set(['allow', 'off', 'bypass', 'noisolate']);
const NEEDS_TLS = /^http\.(request\.(uri|path|method|headers|body|arguments)|upload|download|response)/;
const FILTERS = ['dns', 'http', 'l4', 'egress', 'resolver'];
export const MAX_RULES = 300;

const str = (v, max = 500) => (typeof v === 'string' ? v : '').slice(0, max);

export function normalizeRule(r) {
  return {
    id: str(r.id, 64),
    name: str(r.name, 120),
    action: str(r.action, 32).toLowerCase(),
    enabled: r.enabled !== false,
    precedence: Number.isFinite(Number(r.precedence)) ? Number(r.precedence) : 0,
    filters: Array.isArray(r.filters) ? r.filters.map((f) => String(f).toLowerCase()).slice(0, 5).sort() : [],
    traffic: str(r.traffic, 4000),
    identity: str(r.identity, 2000),
  };
}

/**
 * Accepts what an admin can paste: the Cloudflare API answer (`{ result: [...] }`), a bare array of rules,
 * or `{ rules: [...] }`. Returns the normalized, sorted rules or an error string.
 */
export function parseRuleset(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.result) ? raw.result : Array.isArray(raw?.rules) ? raw.rules : null;
  if (!list) return 'Paste the Gateway rules as a JSON array, or the API answer of GET …/gateway/rules.';
  if (list.length > MAX_RULES) return `At most ${MAX_RULES} rules.`;
  const rules = list.filter((r) => typeof r === 'object' && r !== null).map(normalizeRule);
  for (const [i, r] of rules.entries()) {
    if (!r.id) r.id = `r${i + 1}`;
    if (!r.name) r.name = r.id;
    if (!r.action) return `Rule "${r.name}" has no action.`;
  }
  const ids = new Set(rules.map((r) => r.id));
  if (ids.size !== rules.length) return 'Two rules share the same id.';
  return rules.sort((a, b) => a.precedence - b.precedence || a.id.localeCompare(b.id));
}

const catchAll = (r) => parse(r.traffic).ok && canonical(r.traffic) === '' && canonical(r.identity) === '';

/** posture: { rules, proxyTcp, tlsDecrypt } with settings true / false / null (unknown). */
export function auditPosture(p) {
  const issues = [];
  const enabled = p.rules.filter((r) => r.enabled);
  for (const r of enabled) {
    const parsed = parse(r.traffic);
    if (!parsed.ok) issues.push({ code: 'UNPARSABLE', severity: 'low', ruleId: r.id, message: `"${r.name}": expression not analysed (${parsed.reason}); check it by hand.` });
    if (p.proxyTcp === false && r.filters.some((f) => f === 'http' || f === 'l4')) {
      issues.push({ code: 'PROXY_OFF', severity: 'critical', ruleId: r.id, message: `"${r.name}" is an ${r.filters.join('/')} rule, but "Allow Secure Web Gateway to proxy traffic" is off: it never matches.` });
    }
    if (p.tlsDecrypt === false && r.filters.includes('http') && parsed.ok && parsed.fields.some((f) => NEEDS_TLS.test(f))) {
      issues.push({ code: 'TLS_OFF_PATH_RULE', severity: 'high', ruleId: r.id, message: `"${r.name}" inspects ${parsed.fields.filter((f) => NEEDS_TLS.test(f)).join(', ')}, but TLS decryption is off: Gateway sees only the host name.` });
    }
    if (ALLOWING.has(r.action) && catchAll(r)) {
      issues.push({ code: 'BROAD_ALLOW', severity: 'medium', ruleId: r.id, message: `"${r.name}" allows all ${r.filters.join('/')} traffic for everyone.` });
    }
  }
  for (const [i, r] of enabled.entries()) {
    for (const above of enabled.slice(0, i)) {
      if (!TERMINAL.has(above.action) || !above.filters.some((f) => r.filters.includes(f))) continue;
      if (catchAll(above)) {
        issues.push(!ALLOWING.has(above.action) && ALLOWING.has(r.action)
          ? { code: 'DENY_ALL_ABOVE_ALLOW', severity: 'high', ruleId: r.id, message: `"${r.name}" (${r.action}) sits below the catch-all "${above.name}" (${above.action}): your own allow rule is dead. Move the allow rule up.` }
          : { code: 'SHADOWED', severity: 'medium', ruleId: r.id, message: `"${r.name}" never matches: the catch-all "${above.name}" (${above.action}) above it decides first.` });
        break;
      }
      if (canonical(above.traffic) === canonical(r.traffic) && canonical(above.identity) === canonical(r.identity)) {
        issues.push({ code: 'DUPLICATE', severity: 'low', ruleId: r.id, message: `"${r.name}" has the same condition as "${above.name}" above it and never decides anything.` });
        break;
      }
    }
  }
  return issues;
}

const WEIGHT = { critical: 40, high: 20, medium: 10, low: 3 };

export function postureScore(p, issues) {
  const unknown = [p.proxyTcp, p.tlsDecrypt].filter((v) => v === null || v === undefined).length * 5;
  return Math.max(0, 100 - unknown - issues.reduce((s, i) => s + WEIGHT[i.severity], 0));
}

export function decide(rules, filter, facts) {
  for (const r of rules) {
    if (!r.enabled || !r.filters.includes(filter)) continue;
    const t = parse(r.traffic);
    const id = parse(r.identity);
    if (!t.ok || !id.ok) return { rule: null, action: 'unknown', undecidedAt: r.name };
    const a = evaluate(t.node, facts);
    const b = evaluate(id.node, facts);
    if (a === false || b === false) continue;
    if (a === undefined || b === undefined) return { rule: null, action: 'unknown', undecidedAt: r.name };
    if (TERMINAL.has(r.action)) return { rule: r.name, action: r.action };
  }
  return { rule: null, action: 'allow (default)' };
}

export function parseCandidate(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'Send a JSON object: {"name","action","filters","traffic",…}.';
  const rule = normalizeRule({ enabled: true, ...raw });
  rule.id = 'candidate';
  if (!rule.name) rule.name = 'candidate';
  if (!rule.action) return '"action" is required (allow, block, …).';
  if (!rule.filters.length || !rule.filters.every((f) => FILTERS.includes(f))) return '"filters" must be a list of dns, http, l4, egress or resolver.';
  const t = parse(rule.traffic);
  if (!t.ok) return `"traffic" cannot be analysed: ${t.reason}.`;
  const id = parse(rule.identity);
  if (!id.ok) return `"identity" cannot be analysed: ${id.reason}.`;
  if (raw.precedence === undefined) rule.precedence = Number.NaN;
  let sample;
  if (raw.sample !== undefined) {
    if (typeof raw.sample !== 'object' || raw.sample === null || Array.isArray(raw.sample)) return '"sample" must be an object of field → value.';
    sample = {};
    for (const [k, v] of Object.entries(raw.sample).slice(0, 30)) {
      if (['string', 'number', 'boolean'].includes(typeof v)) sample[k.slice(0, 80)] = typeof v === 'string' ? v.slice(0, 500) : v;
    }
  }
  return sample ? { rule, sample } : { rule };
}

export function simulate(p, input) {
  const max = p.rules.reduce((m, r) => Math.max(m, r.precedence), 0);
  const rule = { ...input.rule, precedence: Number.isFinite(input.rule.precedence) ? input.rule.precedence : max + 1000 };
  const merged = [...p.rules, rule].sort((a, b) => a.precedence - b.precedence || (a.id === 'candidate' ? 1 : -1));
  const all = auditPosture({ ...p, rules: merged });
  const warnings = all.filter((i) => i.ruleId === 'candidate');
  const wouldShadow = all
    .filter((i) => i.ruleId !== 'candidate' && ['SHADOWED', 'DENY_ALL_ABOVE_ALLOW'].includes(i.code) && i.message.includes(`"${rule.name}"`))
    .map((i) => p.rules.find((r) => r.id === i.ruleId)?.name ?? i.ruleId);
  const result = { placedAt: rule.precedence, warnings, wouldShadow };
  const filter = input.sample?.filter ?? rule.filters[0];
  if (input.sample && filter) {
    result.before = decide(p.rules, filter, input.sample);
    result.after = decide(merged, filter, input.sample);
  }
  return result;
}
