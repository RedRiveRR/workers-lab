/**
 * The hub's task catalog: every task in tasks/tasks.json (bundled at deploy time), with its live status from the
 * reservations/ files on master. Reservations are read from GitHub and cached in D1; a push webhook expires
 * the cache. Files are pinned to one commit, so a cached entry can never hold another commit's content.
 */
import { errorText, log } from '@workers-lab/engine';
import data from '../../../tasks/tasks.json';

export interface Task {
  id: string;
  course: string;
  reservable: boolean;
  title: string;
  goal: string;
  features: string[];
  commands: string[];
  securityFocus: string;
  doneWhen: string[];
}

export const TASKS = data.tasks as Task[];

export interface Reservation {
  id: string;
  github: string;
  status: 'reserved' | 'in-progress' | 'pr-open' | 'done' | 'released';
  slug?: string;
  pr?: string;
}

export interface CatalogItem {
  id: string;
  title: string;
  course: string;
  status: string;
  github?: string;
  slug?: string;
  pr?: string;
}

export interface CatalogEnv {
  DB: D1Database;
  GITHUB_REPO?: string;
  /** optional read-only token: raises GitHub's rate limit */
  GITHUB_TOKEN?: string;
}

interface Snapshot {
  at: number;
  commit: string;
  complete: boolean;
  files: Record<string, { sha: string; r: Reservation | null }>;
}

const KEY = 'hub:reservations';
const TTL_MS = 5 * 60_000;
const RETRY_MS = 60_000;
/** A Worker may make 50 subrequests per invocation on the free plan. */
const MAX_FILES_PER_REFRESH = 40;
const STATUSES = ['reserved', 'in-progress', 'pr-open', 'done', 'released'];

export function parseReservation(name: string, raw: unknown): Reservation | null {
  const r = raw as Partial<Reservation> | null;
  if (!r || `${r.id}.json` !== name) return null;
  if (typeof r.github !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(r.github)) return null;
  if (typeof r.status !== 'string' || !STATUSES.includes(r.status)) return null;
  return {
    id: r.id!,
    github: r.github,
    status: r.status,
    ...(typeof r.slug === 'string' ? { slug: r.slug } : {}),
    ...(typeof r.pr === 'string' && r.pr.startsWith('https://github.com/') ? { pr: r.pr } : {}),
  };
}

async function refresh(env: CatalogEnv, old: Snapshot | null): Promise<Snapshot> {
  const repo = env.GITHUB_REPO ?? 'keyvanarasteh/workers-lab';
  const api = async (path: string, accept: string) => {
    const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      headers: {
        accept,
        'user-agent': 'workers-lab-hub',
        ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}`);
    return res;
  };

  const commit = (await (await api('commits/master', 'application/vnd.github.sha')).text()).trim();
  if (old?.complete && old.commit === commit) return { ...old, at: Date.now() };

  const listing = (await (await api(`contents/reservations?ref=${commit}`, 'application/vnd.github+json')).json()) as
    { name: string; sha: string; type: string }[];
  const files: Snapshot['files'] = {};
  let fetched = 0;
  let complete = true;
  for (const f of listing) {
    if (f.type !== 'file' || !/^(WRK|WPT)-[0-9]{2}\.json$/.test(f.name)) continue;
    const known = old?.files[f.name];
    if (known?.sha === f.sha) {
      files[f.name] = known;
      continue;
    }
    if (fetched >= MAX_FILES_PER_REFRESH) {
      complete = false;
      continue;
    }
    fetched++;
    const res = await fetch(`https://raw.githubusercontent.com/${repo}/${commit}/reservations/${f.name}`);
    if (!res.ok) throw new Error(`GitHub ${res.status} for reservations/${f.name}`);
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // an unreadable file reserves nothing
    }
    files[f.name] = { sha: f.sha, r: parseReservation(f.name, parsed) };
  }
  return { at: complete ? Date.now() : 0, commit, complete, files };
}

/** Not KV: the free plan stops at 1,000 KV writes a day, and this is rewritten on every refresh. */
async function read(env: CatalogEnv): Promise<Snapshot | null> {
  try {
    const row = await env.DB.prepare('SELECT value FROM hub_cache WHERE key = ?').bind(KEY).first<{ value: string }>();
    return row ? (JSON.parse(row.value) as Snapshot) : null;
  } catch (e) {
    log('warn', 'reservations cache read failed', { error: errorText(e) });
    return null;
  }
}

/** A failed write must not fail the command. */
async function store(env: CatalogEnv, snap: Snapshot): Promise<void> {
  try {
    await env.DB.prepare('INSERT INTO hub_cache (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(KEY, JSON.stringify(snap))
      .run();
  } catch (e) {
    log('warn', 'reservations cache write failed', { error: errorText(e) });
  }
}

/** `live: false` means the reservations are not (fully) known: do not present a task as free. */
export async function loadReservations(env: CatalogEnv): Promise<{ live: boolean; list: Reservation[] }> {
  let snap = await read(env);
  if (!snap || Date.now() - snap.at >= TTL_MS) {
    try {
      snap = await refresh(env, snap);
      await store(env, snap);
    } catch (e) {
      log('warn', 'reservations refresh failed', { error: errorText(e) });
      // keep serving the last copy, and do not ask GitHub again for a minute
      if (snap) await store(env, { ...snap, at: Date.now() - TTL_MS + RETRY_MS });
    }
  }
  if (!snap) return { live: false, list: [] };
  return { live: snap.complete, list: Object.values(snap.files).flatMap((f) => (f.r ? [f.r] : [])) };
}

export async function expireReservations(env: CatalogEnv): Promise<void> {
  const snap = await read(env);
  if (snap) await store(env, { ...snap, at: 0 });
}

export async function loadCatalog(env: CatalogEnv): Promise<{ live: boolean; items: CatalogItem[] }> {
  const { live, list } = await loadReservations(env);
  const byId = new Map(list.filter((r) => r.status !== 'released').map((r) => [r.id, r]));
  const items = TASKS.map((t): CatalogItem => {
    const base = { id: t.id, title: t.title, course: t.course };
    if (!t.reservable) return { ...base, status: 'example' };
    const r = byId.get(t.id);
    if (!r) return { ...base, status: live ? 'available' : 'unknown' };
    return { ...base, status: r.status, github: r.github, slug: r.slug, pr: r.pr };
  });
  return { live, items };
}

export type PrCiState = 'passing' | 'failing' | 'pending';

/** Fetches combined GitHub check-run status for a PR URL (`.../pull/123`); returns null if unavailable. */
export async function fetchPrCiStatus(repo: string, prUrl: string, token?: string): Promise<PrCiState | null> {
  const m = prUrl.match(/\/pull\/(\d+)/);
  if (!m || !repo) return null;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'workers-lab-hub',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const prRes = await fetch(`https://api.github.com/repos/${repo}/pulls/${m[1]}`, { headers });
    if (!prRes.ok) return null;
    const prData = (await prRes.json()) as { head?: { sha?: string } };
    const sha = prData.head?.sha;
    if (!sha) return null;
    const runsRes = await fetch(`https://api.github.com/repos/${repo}/commits/${sha}/check-runs`, { headers });
    if (!runsRes.ok) return null;
    const runsData = (await runsRes.json()) as {
      check_runs?: Array<{ status?: string; conclusion?: string | null }>;
    };
    const runs = runsData.check_runs ?? [];
    if (runs.length === 0) return 'pending';
    if (runs.some((r) => r.status !== 'completed')) return 'pending';
    const okConclusions = new Set(['success', 'neutral', 'skipped']);
    return runs.every((r) => r.conclusion != null && okConclusions.has(r.conclusion)) ? 'passing' : 'failing';
  } catch {
    return null;
  }
}
