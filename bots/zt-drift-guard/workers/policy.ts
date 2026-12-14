import { canonical, evaluate, parse, type Facts } from './expr';

/** One Gateway rule, reduced to what decides traffic. */
export interface GwRule {
  id: string;
  name: string;
  action: string;
  enabled: boolean;
  precedence: number;
  filters: string[];
  traffic: string;
  identity: string;
  /** device posture expression: a condition like traffic and identity */
  devicePosture?: string;
  /** digest of rule_settings (overrides, block page, egress, …): compared, not shown */
  settings?: string;
  /** digest of the rule's schedule */
  schedule?: string;
}

export interface AccessApp {
  id: string;
  name: string;
  domain: string;
  type: string;
  policies: number;
  /** digest of the policies' contents: rewriting a policy to "allow everyone" changes it */
  policiesHash?: string;
}

/** A Zero Trust posture snapshot. `null` settings mean "could not be read" — never assumed on. */
export interface Posture {
  rules: GwRule[];
  apps: AccessApp[];
  proxyTcp: boolean | null;
  proxyUdp: boolean | null;
  tlsDecrypt: boolean | null;
}

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export interface Issue {
  code: 'PROXY_OFF' | 'TLS_OFF_PATH_RULE' | 'DENY_ALL_ABOVE_ALLOW' | 'SHADOWED' | 'DUPLICATE' | 'BROAD_ALLOW' | 'UNPARSABLE';
  severity: Severity;
  ruleId: string;
  message: string;
}

export interface Change {
  kind: 'rule' | 'app' | 'setting';
  op: 'added' | 'removed' | 'changed';
  id: string;
  name: string;
  fields: string[];
}

const TERMINAL = new Set(['allow', 'block', 'off', 'on', 'bypass', 'isolate', 'noisolate', 'egress', 'resolve']);
/** Actions that let traffic through, as opposed to stopping it. */
const ALLOWING = new Set(['allow', 'off', 'bypass', 'noisolate']);
/** HTTP fields that need TLS decryption: without it Gateway sees only the SNI host. */
const NEEDS_TLS = /^http\.(request\.(uri|path|method|headers|body|arguments)|upload|download|response)/;

const str = (v: unknown, max = 500) => (typeof v === 'string' ? v : '').slice(0, max);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

/** Timestamps change on every save without changing behaviour: they are left out of digests. */
const VOLATILE = new Set(['created_at', 'updated_at', 'deleted_at', 'version']);

/** JSON with sorted keys and no volatile fields, so equal settings always spell the same. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const keys = Object.keys(v as object).filter((k) => !VOLATILE.has(k)).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Two 32-bit FNV-1a passes over the stable JSON: a cheap, synchronous change detector (not a security hash). */
export function digest(v: unknown): string {
  if (v === undefined || v === null) return '';
  const s = stableJson(v);
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

export function normalizeRule(r: Record<string, unknown>): GwRule {
  return {
    id: str(r.id, 64),
    name: str(r.name, 120),
    action: str(r.action, 32).toLowerCase(),
    enabled: r.enabled !== false,
    precedence: Number.isFinite(Number(r.precedence)) ? Number(r.precedence) : 0,
    filters: Array.isArray(r.filters) ? r.filters.map((f) => String(f).toLowerCase()).slice(0, 5).sort() : [],
    traffic: str(r.traffic, 4000),
    identity: str(r.identity, 2000),
    devicePosture: str(r.device_posture, 2000),
    settings: digest(r.rule_settings),
    schedule: digest(r.schedule),
  };
}

/** Raw Cloudflare API `result`s → one canonical, sorted posture. Unknown shapes become empty, never a crash. */
export function normalizePosture(raw: {
  rules?: unknown; apps?: unknown; devices?: unknown; gateway?: unknown;
}): Posture {
  const rules = (Array.isArray(raw.rules) ? raw.rules : [])
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .map(normalizeRule)
    .sort((a, b) => a.precedence - b.precedence || a.id.localeCompare(b.id));
  const apps = (Array.isArray(raw.apps) ? raw.apps : [])
    .filter((a): a is Record<string, unknown> => typeof a === 'object' && a !== null)
    .map((a) => ({
      id: str(a.id, 64),
      name: str(a.name, 120),
      domain: str(a.domain, 253),
      type: str(a.type, 32),
      policies: Array.isArray(a.policies) ? a.policies.length : 0,
      policiesHash: digest(Array.isArray(a.policies) ? a.policies : []),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const d = (raw.devices ?? {}) as Record<string, unknown>;
  const g = ((raw.gateway ?? {}) as { settings?: { tls_decrypt?: { enabled?: unknown } } }).settings;
  return {
    rules,
    apps,
    proxyTcp: bool(d.gateway_proxy_enabled),
    proxyUdp: bool(d.gateway_udp_proxy_enabled),
    tlsDecrypt: bool(g?.tls_decrypt?.enabled),
  };
}

/**
 * Fields that differ. A field missing on one side is a snapshot from before the bot tracked it, not a change in
 * Cloudflare, so only fields both snapshots carry are compared.
 */
function diffFields<T extends object>(a: T, b: T): string[] {
  return (Object.keys(a) as (keyof T)[])
    .filter((k) => a[k] !== undefined && b[k] !== undefined && JSON.stringify(a[k]) !== JSON.stringify(b[k]))
    .map(String);
}

/** What changed between two snapshots, in a stable order. */
export function diffPosture(prev: Posture, next: Posture): Change[] {
  const out: Change[] = [];
  const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));
  for (const [kind, a, b] of [['rule', prev.rules, next.rules], ['app', prev.apps, next.apps]] as const) {
    const before = byId<GwRule | AccessApp>(a);
    const after = byId<GwRule | AccessApp>(b);
    for (const [id, x] of after) {
      const old = before.get(id);
      if (!old) out.push({ kind, op: 'added', id, name: x.name, fields: [] });
      else {
        const fields = diffFields(old, x);
        if (fields.length) out.push({ kind, op: 'changed', id, name: x.name, fields });
      }
    }
    for (const [id, x] of before) if (!after.has(id)) out.push({ kind, op: 'removed', id, name: x.name, fields: [] });
  }
  for (const k of ['proxyTcp', 'proxyUdp', 'tlsDecrypt'] as const) {
    if (prev[k] !== next[k]) out.push({ kind: 'setting', op: 'changed', id: k, name: k, fields: [`${prev[k]} → ${next[k]}`] });
  }
  return out;
}

/** No condition at all: traffic, identity and device posture are all empty. A string check, no parsing. */
const catchAll = (r: GwRule) => !r.traffic.trim() && !r.identity.trim() && !(r.devicePosture ?? '').trim();

/**
 * Gateway's HTTP order of enforcement: Do Not Inspect (and Do Inspect) first, then Isolate, then Allow / Block,
 * each by precedence. DNS and network rules go by precedence alone.
 * https://developers.cloudflare.com/cloudflare-one/traffic-controls/order-of-enforcement/
 */
export function phase(r: GwRule, filter: string): number {
  if (filter !== 'http') return 0;
  if (r.action === 'off' || r.action === 'on') return 0;
  if (r.action === 'isolate' || r.action === 'noisolate') return 1;
  return 2;
}

/** Enabled rules of one filter in the order Gateway evaluates them. */
export function evaluationOrder(rules: readonly GwRule[], filter: string): GwRule[] {
  return rules
    .filter((r) => r.enabled && r.filters.includes(filter))
    .sort((a, b) => phase(a, filter) - phase(b, filter) || a.precedence - b.precedence || a.id.localeCompare(b.id));
}

/** The course's traps, found in a snapshot. Every rule is judged against the rules Gateway evaluates before it. */
export function auditPosture(p: Posture): Issue[] {
  const issues: Issue[] = [];
  const enabled = p.rules.filter((r) => r.enabled);

  for (const r of enabled) {
    const parsed = parse(r.traffic);
    if (!parsed.ok) {
      // a limit of this bot, not of the account: reported, but it does not lower the score
      issues.push({ code: 'UNPARSABLE', severity: 'info', ruleId: r.id, message: `"${r.name}": expression not analysed (${parsed.reason}); checked by hand only.` });
    }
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

  // conditions are canonicalised once per rule: the pairwise loop below only compares strings
  const key = new Map(enabled.map((r) => [r, `${canonical(r.traffic)}\u0000${canonical(r.identity)}\u0000${canonical(r.devicePosture)}`]));
  const judged = new Set<string>();
  for (const filter of [...new Set(enabled.flatMap((r) => r.filters))].sort()) {
    const ordered = evaluationOrder(enabled, filter);
    for (const [i, r] of ordered.entries()) {
      if (judged.has(r.id)) continue; // a rule on several filters is reported once
      for (const before of ordered.slice(0, i)) {
        if (!TERMINAL.has(before.action)) continue;
        if (catchAll(before)) {
          const killsAllow = !ALLOWING.has(before.action) && ALLOWING.has(r.action);
          issues.push(killsAllow
            ? { code: 'DENY_ALL_ABOVE_ALLOW', severity: 'high', ruleId: r.id, message: `"${r.name}" (${r.action}) is evaluated after the catch-all "${before.name}" (${before.action}): your own allow rule is dead. Move the allow rule up.` }
            : { code: 'SHADOWED', severity: 'medium', ruleId: r.id, message: `"${r.name}" never matches: the catch-all "${before.name}" (${before.action}) is evaluated first.` });
          judged.add(r.id);
          break;
        }
        if (key.get(before) === key.get(r)) {
          issues.push({ code: 'DUPLICATE', severity: 'low', ruleId: r.id, message: `"${r.name}" has the same condition as "${before.name}", which is evaluated first, and never decides anything.` });
          judged.add(r.id);
          break;
        }
      }
    }
  }
  return issues;
}

const WEIGHT: Record<Severity, number> = { critical: 40, high: 20, medium: 10, low: 3, info: 0 };

/** 100 = nothing found. Unreadable settings cost points too: unknown is not "fine". */
export function postureScore(p: Posture, issues: Issue[]): number {
  const unknown = [p.proxyTcp, p.tlsDecrypt].filter((v) => v === null).length * 5;
  return Math.max(0, 100 - unknown - issues.reduce((s, i) => s + WEIGHT[i.severity], 0));
}

export const fingerprint = (i: Issue) => `${i.code}:${i.ruleId}`;

// ── Simulator ────────────────────────────────────────────────────────────────────────────────────────────────

export interface Decision {
  rule: string | null;
  action: string;
  /** set when evaluation had to stop at a rule it could not evaluate */
  undecidedAt?: string;
}

/**
 * The first rule, in Gateway's order of enforcement, whose traffic, identity and device posture are all true
 * decides; Gateway's default is allow. A condition it cannot evaluate stops it: "cannot tell", never a guess.
 */
export function decide(rules: GwRule[], filter: string, facts: Facts): Decision {
  for (const r of evaluationOrder(rules, filter)) {
    const parts = [parse(r.traffic), parse(r.identity), parse(r.devicePosture)];
    if (parts.some((p) => !p.ok)) return { rule: null, action: 'unknown', undecidedAt: r.name };
    const values = parts.map((p) => (p.ok ? evaluate(p.node, facts) : undefined));
    if (values.some((v) => v === false)) continue;
    if (values.some((v) => v === undefined)) return { rule: null, action: 'unknown', undecidedAt: r.name };
    if (TERMINAL.has(r.action)) return { rule: r.name, action: r.action };
  }
  return { rule: null, action: 'allow (default)' };
}

export interface SimulationInput {
  rule: GwRule;
  sample?: Facts & { filter?: string };
}

export interface SimulationResult {
  placedAt: number;
  warnings: Issue[];
  /** rules the candidate would make dead */
  wouldShadow: string[];
  before?: Decision;
  after?: Decision;
}

/** Validates a candidate rule typed by an admin. Returns an error string, or the normalized rule. */
export function parseCandidate(raw: unknown): { rule: GwRule; sample?: Facts & { filter?: string } } | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'Send a JSON object: {"name","action","filters","traffic",…}.';
  const o = raw as Record<string, unknown>;
  const rule = normalizeRule({ id: 'candidate', enabled: true, ...o });
  rule.id = 'candidate';
  if (!rule.name) rule.name = 'candidate';
  if (!rule.action) return '"action" is required (allow, block, …).';
  if (!rule.filters.length || !rule.filters.every((f) => ['dns', 'http', 'l4', 'egress', 'resolver'].includes(f))) return '"filters" must be a list of dns, http, l4, egress or resolver.';
  const t = parse(rule.traffic);
  if (!t.ok) return `"traffic" cannot be analysed: ${t.reason}.`;
  const id = parse(rule.identity);
  if (!id.ok) return `"identity" cannot be analysed: ${id.reason}.`;
  const dp = parse(rule.devicePosture);
  if (!dp.ok) return `"device_posture" cannot be analysed: ${dp.reason}.`;
  if (o.precedence === undefined) rule.precedence = Number.NaN; // place it last
  let sample: (Facts & { filter?: string }) | undefined;
  if (o.sample !== undefined) {
    if (typeof o.sample !== 'object' || o.sample === null || Array.isArray(o.sample)) return '"sample" must be an object of field → value.';
    sample = {};
    for (const [k, v] of Object.entries(o.sample as Record<string, unknown>).slice(0, 30)) {
      if (['string', 'number', 'boolean'].includes(typeof v)) sample[k.slice(0, 80)] = typeof v === 'string' ? v.slice(0, 500) : (v as number | boolean);
    }
  }
  return sample ? { rule, sample } : { rule };
}

/** What adding `candidate` to `p` would do, before anyone deploys it. */
export function simulate(p: Posture, input: SimulationInput): SimulationResult {
  const max = p.rules.reduce((m, r) => Math.max(m, r.precedence), 0);
  const rule = { ...input.rule, precedence: Number.isFinite(input.rule.precedence) ? input.rule.precedence : max + 1000 };
  const merged = [...p.rules, rule].sort((a, b) => a.precedence - b.precedence || (a.id === 'candidate' ? 1 : -1));
  const withCandidate = { ...p, rules: merged };

  const DEAD = new Set(['SHADOWED', 'DENY_ALL_ABOVE_ALLOW', 'DUPLICATE']);
  const deadBefore = new Set(auditPosture(p).filter((i) => DEAD.has(i.code)).map((i) => i.ruleId));
  const after = auditPosture(withCandidate);
  const warnings = after.filter((i) => i.ruleId === 'candidate');
  // rules that only became dead because of the candidate
  const wouldShadow = after
    .filter((i) => i.ruleId !== 'candidate' && DEAD.has(i.code) && !deadBefore.has(i.ruleId))
    .map((i) => p.rules.find((r) => r.id === i.ruleId)?.name ?? i.ruleId);

  const result: SimulationResult = { placedAt: rule.precedence, warnings, wouldShadow };
  const filter = input.sample?.filter ?? rule.filters[0];
  if (input.sample && filter) {
    result.before = decide(p.rules, filter, input.sample);
    result.after = decide(merged, filter, input.sample);
  }
  return result;
}
