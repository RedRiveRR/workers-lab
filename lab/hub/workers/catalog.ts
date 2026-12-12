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
  /** an open track: any number of students, one reservation file each */
  open?: boolean;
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
  name?: string;
  note?: string;
  date?: string;
}

/** A finished bot, as catalog.json (built by CI from bots/<slug>/bot.json) describes it. */
export interface Bot {
  id: string;
  slug: string;
  name: string;
  summary: string;
  author: { name?: string; github: string };
  platforms: string[];
  features: string[];
  commands: string[];
  videoUrl?: string;
}

export interface Person {
  github: string;
  name?: string;
  commits: number;
  maintainer: boolean;
  tasks: { id: string; status: string }[];
}

export interface Taker {
  github: string;
  status: string;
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
  open?: boolean;
  takers?: Taker[];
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

const OPEN = new Set(TASKS.filter((t) => t.open).map((t) => t.id));
// the version changes when the accepted file names do, so an older snapshot of the same commit is not reused
const KEY = 'hub:reservations:3';
const TTL_MS = 5 * 60_000;
const RETRY_MS = 60_000;
/** A Worker may make 50 subrequests per invocation on the free plan. */
const MAX_FILES_PER_REFRESH = 40;
const STATUSES = ['reserved', 'in-progress', 'pr-open', 'done', 'released'];

export function parseReservation(name: string, raw: unknown): Reservation | null {
  const r = raw as Partial<Reservation> | null;
  if (!r || typeof r.github !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(r.github)) return null;
  // an open track also takes <ID>-<github>.json
  if (name !== `${r.id}.json` && !(OPEN.has(r.id!) && name === `${r.id}-${r.github}.json`)) return null;
  if (typeof r.status !== 'string' || !STATUSES.includes(r.status)) return null;
  return {
    id: r.id!,
    github: r.github,
    status: r.status,
    ...(typeof r.slug === 'string' ? { slug: r.slug } : {}),
    ...(typeof r.name === 'string' ? { name: r.name.slice(0, 80) } : {}),
    ...(typeof r.note === 'string' ? { note: r.note.slice(0, 300) } : {}),
    ...(typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? { date: r.date } : {}),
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
    if (f.type !== 'file' || !/^(WRK|WPT)-[0-9]{2}(-[A-Za-z0-9-]{1,39})?\.json$/.test(f.name)) continue;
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
  const active = list.filter((r) => r.status !== 'released');
  const byId = new Map(active.map((r) => [r.id, r]));
  const items = TASKS.map((t): CatalogItem => {
    const base = { id: t.id, title: t.title, course: t.course };
    if (!t.reservable) return { ...base, status: 'example' };
    if (t.open) {
      const takers = active.filter((r) => r.id === t.id).map(({ github, status, slug, pr }) => ({ github, status, slug, pr }));
      return { ...base, status: live ? 'available' : 'unknown', open: true, takers };
    }
    const r = byId.get(t.id);
    if (!r) return { ...base, status: live ? 'available' : 'unknown' };
    return { ...base, status: r.status, github: r.github, slug: r.slug, pr: r.pr };
  });
  return { live, items };
}

/** A student's own entries; on an open track their status, not the track's. */
export function itemsOf(items: CatalogItem[], handle: string): CatalogItem[] {
  const mine = (github?: string) => github?.toLowerCase() === handle.toLowerCase();
  return items.flatMap((item) => {
    if (!item.open) return mine(item.github) ? [item] : [];
    return (item.takers ?? []).filter((t) => mine(t.github)).map((t) => ({ ...item, ...t }));
  });
}

const LOGIN = /^[A-Za-z0-9-]{1,39}$/;

/** A GitHub answer kept in D1: refreshed after `ttl`, and the last copy is served while GitHub cannot be read. */
async function cached<T>(env: CatalogEnv, key: string, ttl: number, url: string, pick: (body: unknown) => T): Promise<T | null> {
  let old: { at: number; value: T | null } | null = null;
  try {
    const row = await env.DB.prepare('SELECT value FROM hub_cache WHERE key = ?').bind(key).first<{ value: string }>();
    old = row ? JSON.parse(row.value) : null;
  } catch (e) {
    log('warn', 'cache read failed', { error: errorText(e) });
  }
  if (old && Date.now() - old.at < ttl) return old.value;
  let next: { at: number; value: T | null };
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': 'workers-lab-hub',
        ...(env.GITHUB_TOKEN && url.startsWith('https://api.github.com/') ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${key}`);
    next = { at: Date.now(), value: pick(await res.json()) };
  } catch (e) {
    log('warn', 'refresh failed', { error: errorText(e) });
    // ask again in a minute, not on every request
    next = { at: Date.now() - ttl + RETRY_MS, value: old?.value ?? null };
  }
  try {
    await env.DB.prepare('INSERT INTO hub_cache (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(key, JSON.stringify(next))
      .run();
  } catch (e) {
    log('warn', 'cache write failed', { error: errorText(e) });
  }
  return next.value;
}

const repoOf = (env: CatalogEnv) => env.GITHUB_REPO ?? 'keyvanarasteh/workers-lab';
const texts = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 30) : []);

/** `null`: not known right now. */
export function loadBots(env: CatalogEnv): Promise<Bot[] | null> {
  return cached(env, 'hub:bots', TTL_MS, `https://raw.githubusercontent.com/${repoOf(env)}/catalog/catalog.json`, (body) =>
    ((body as { bots?: Partial<Bot>[] }).bots ?? [])
      .filter((b) => typeof b.id === 'string' && typeof b.slug === 'string' && LOGIN.test(b.author?.github ?? ''))
      .map((b): Bot => ({
        id: b.id!,
        slug: b.slug!,
        name: String(b.name ?? b.slug),
        summary: String(b.summary ?? ''),
        author: { name: b.author!.name, github: b.author!.github },
        platforms: texts(b.platforms),
        features: texts(b.features),
        commands: texts(b.commands),
        ...(typeof b.videoUrl === 'string' && b.videoUrl.startsWith('https://') ? { videoUrl: b.videoUrl } : {}),
      })),
  );
}

/** Everyone with a commit on the default branch or a reservation, the maintainer first. */
export async function loadContributors(env: CatalogEnv): Promise<{ live: boolean; people: Person[] }> {
  const repo = repoOf(env);
  const owner = repo.split('/')[0]!.toLowerCase();
  const [commits, { live, list }] = await Promise.all([
    cached(env, 'hub:contributors', 60 * 60_000, `https://api.github.com/repos/${repo}/contributors?per_page=100`, (body) =>
      (body as { login?: string; type?: string; contributions?: number }[])
        .filter((c) => c.type === 'User' && LOGIN.test(c.login ?? ''))
        .map((c) => ({ github: c.login!, commits: Number(c.contributions) || 0 })),
    ),
    loadReservations(env),
  ]);
  const people = new Map<string, Person>();
  const person = (github: string) => {
    const key = github.toLowerCase();
    if (!people.has(key)) people.set(key, { github, commits: 0, maintainer: key === owner, tasks: [] });
    return people.get(key)!;
  };
  for (const c of commits ?? []) person(c.github).commits = c.commits;
  for (const r of list) {
    if (r.status === 'released') continue;
    const p = person(r.github);
    p.name ??= r.name;
    p.tasks.push({ id: r.id, status: r.status });
  }
  return {
    live: live && commits !== null,
    people: [...people.values()].sort(
      (a, b) => Number(b.maintainer) - Number(a.maintainer) || b.commits - a.commits || a.github.localeCompare(b.github),
    ),
  };
}

/** One task's page: its brief, who holds it and what has been built for it. */
export async function loadTask(env: CatalogEnv, id: string) {
  const task = TASKS.find((t) => t.id === id);
  if (!task) return null;
  const [{ live, list }, bots] = await Promise.all([loadReservations(env), loadBots(env)]);
  return {
    live,
    task,
    reservations: list.filter((r) => r.id === id && r.status !== 'released'),
    bots: (bots ?? []).filter((b) => b.id === id),
  };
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
