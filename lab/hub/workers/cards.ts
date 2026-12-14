/**
 * Card images for group posts. A Worker cannot render a PNG in 10 ms of CPU, so the hub queues each post with a delay,
 * the `cards.yml` workflow renders its card and hands it back here, and the delayed task sends plain text if none came.
 * A card that comes after the text (a late or held workflow) replaces it.
 */
import { json, type Env } from '@workers-lab/engine';
import { cut, redactStudentNumbers, stripMentions, tagged, type PullRequestPayload, type ShowcaseMedia } from './showcase';

export interface GroupPost {
  chatId: number;
  threadId?: number;
  text: string;
  /** used under an image, where Telegram allows 1,024 characters; `text` when absent */
  caption?: string;
  fallbackText?: string;
  /** hashtags put under the text or caption when it is sent */
  tags?: string;
  media?: ShowcaseMedia[];
  linkPreview?: boolean;
  silent?: boolean;
}

export type CardTemplate = 'pr' | 'reservation' | 'showcase' | 'digest' | 'alert';
export type CardProps = Record<string, string | boolean>;

export interface Card {
  key: string;
  template: CardTemplate;
  props: CardProps;
  post: GroupPost;
}

export interface CardEnv extends Env {
  GITHUB_REPO?: string;
}

/**
 * Pull request actions the group hears about. Pushes and description edits are left out: they repeat for every commit,
 * and review bots edit descriptions. Keep in step with `.github/workflows/cards-trigger.yml`.
 */
export const CARD_ACTIONS = new Set([
  'opened', 'reopened', 'closed', 'ready_for_review', 'converted_to_draft',
]);

const AUDIENCE = 'workers-lab-hub';
const ISSUER = 'https://token.actions.githubusercontent.com';
const MAX_PNG = 1024 * 1024;

// ---- card values: everything here is untrusted text from outside ----

const clean = (value: string) =>
  stripMentions(redactStudentNumbers(value)).replace(/`|\*\*/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Two card lines of `width` characters, broken at a space when there is one; the second ends with `…` if cut. */
export function titleLines(title: string, width = 50): CardProps {
  const chars = Array.from(clean(title) || '(untitled)');
  if (chars.length <= width) return { title_line1: chars.join('') };
  const space = chars.slice(0, width + 1).lastIndexOf(' ');
  const at = space > 0 ? space : width;
  return { title_line1: chars.slice(0, at).join(''), title_line2: cut(chars.slice(at).join('').trim(), width) };
}

export function cardDate(date: Date): string {
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getUTCMonth()];
  return `${String(date.getUTCDate()).padStart(2, '0')} ${month} ${date.getUTCFullYear()}`;
}

/** Drops empty values: the renderer leaves out the part of the template they would fill. */
function compact(props: Record<string, string | boolean | undefined>): CardProps {
  return Object.fromEntries(Object.entries(props).filter(([, v]) => v !== undefined && v !== '' && v !== false)) as CardProps;
}

export function prCard(pr: PullRequestPayload, action: string, now: Date): { template: CardTemplate; props: CardProps } {
  const title = pr.title ?? '';
  const reservation = !pr.merged && /^reserve:/i.test(title);
  const label = pr.merged ? 'MERGED'
    : action === 'closed' ? 'CLOSED'
    : action === 'opened' || action === 'reopened' ? (reservation ? 'RESERVED' : 'OPENED')
    : 'UPDATED';
  const count = (n?: number) => (typeof n === 'number' && n >= 0 && n < 1_000_000 ? String(n) : undefined);
  const branch = (ref?: string) => (ref ? cut(clean(ref), 40) : undefined);
  const bot = pr.head?.ref?.match(/^(?:bot|submission)\/([a-z0-9][a-z0-9-]{1,39})$/i)?.[1];
  const labels = (pr.labels ?? []).slice(0, 3).map((l) => cut(clean(l.name ?? ''), 20)).filter(Boolean).join(' · ');
  return {
    template: pr.merged ? 'showcase' : reservation ? 'reservation' : 'pr',
    props: compact({
      kind_label: label,
      number: count(pr.number),
      is_draft: pr.draft === true,
      ...titleLines(title),
      author: cut(clean(pr.user?.login ?? 'unknown'), 39),
      task_id: title.match(/\b(W(?:RK|PT)-\d{2})\b/i)?.[1]?.toUpperCase(),
      bot_slug: bot?.toLowerCase(),
      files_changed: count(pr.changed_files),
      additions: count(pr.additions),
      deletions: count(pr.deletions),
      commits: count(pr.commits),
      head_branch: branch(pr.head?.ref),
      base_branch: branch(pr.base?.ref),
      labels,
      date: cardDate(now),
    }),
  };
}

/** No CVSS: the KEV feed carries no score. */
export function alertProps(item: { id: string; title?: string; publishedAt?: string }, now: Date): CardProps {
  const published = new Date(item.publishedAt || now);
  return compact({
    cve_id: cut(item.id.replace(/[^A-Za-z0-9-]/g, ''), 20),
    source: 'CISA KEV',
    ...titleLines(item.title ?? item.id, 38), // the alert template's title is larger
    published: cardDate(Number.isNaN(published.getTime()) ? now : published),
  });
}

// ---- queue ----

/**
 * Queues a group post that may get a card within `delay` seconds. If the card cannot be recorded, the post goes out
 * at once as text.
 */
export async function queuePost(env: CardEnv, card: Card, delay: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  let input: GroupPost & { cardKey?: string } = card.post;
  let delaySeconds = 0;
  try {
    await env.DB.prepare('DELETE FROM hub_cards WHERE created_at < ?').bind(now - 2 * 86400).run();
    await env.DB.prepare('INSERT OR IGNORE INTO hub_cards (key, template, props, post, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(card.key, card.template, JSON.stringify(card.props), JSON.stringify(card.post), now)
      .run();
    input = { ...card.post, cardKey: card.key };
    delaySeconds = delay;
  } catch (error) {
    console.error('card not recorded', error instanceof Error ? error.message : 'unknown');
  }
  await env.TASKS.send({ name: 'sendTopicAlert', input, enqueuedAt: now }, { delaySeconds });
}

export async function claimCard(db: D1Database, key: string): Promise<boolean> {
  const result = await db.prepare('UPDATE hub_cards SET claimed = 1 WHERE key = ? AND claimed = 0').bind(key).run();
  return result.meta.changes === 1;
}

export async function releaseCard(db: D1Database, key: string): Promise<void> {
  await db.prepare('UPDATE hub_cards SET claimed = 0 WHERE key = ?').bind(key).run();
}

/** Records the messages a post went out as without its card. */
export async function recordText(db: D1Database, key: string, ids: number[]): Promise<void> {
  if (ids.length) await db.prepare('UPDATE hub_cards SET text_ids = ? WHERE key = ?').bind(JSON.stringify(ids), key).run();
}

/** Takes over a post that went out as text: true for one caller only. */
async function claimText(db: D1Database, key: string): Promise<boolean> {
  const result = await db.prepare('UPDATE hub_cards SET text_ids = NULL WHERE key = ? AND text_ids IS NOT NULL').bind(key).run();
  return result.meta.changes === 1;
}

// ---- who may hand in a card ----

interface Jwk extends JsonWebKey {
  kid?: string;
}

const fromBase64Url = (value: string) =>
  Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

let keys: { at: number; keys: Jwk[] } | null = null;

/** True only for a GitHub identity token issued to this repository's `cards.yml` on master. No secret is stored. */
export async function isCardWorkflow(header: string | null, repo: string): Promise<boolean> {
  const [head, body, signature] = (header?.replace(/^Bearer /, '') ?? '').split('.');
  if (!head || !body || !signature) return false;
  try {
    const decode = (part: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(part))) as Record<string, unknown>;
    const { alg, kid } = decode(head);
    const claims = decode(body);
    const now = Date.now() / 1000;
    if (alg !== 'RS256' || claims.iss !== ISSUER || claims.aud !== AUDIENCE) return false;
    if (typeof claims.exp !== 'number' || claims.exp < now) return false;
    if (claims.repository !== repo || claims.workflow_ref !== `${repo}/.github/workflows/cards.yml@refs/heads/master`) {
      return false;
    }
    if (!keys || now - keys.at > 600 || !keys.keys.some((k) => k.kid === kid)) {
      const res = await fetch(`${ISSUER}/.well-known/jwks`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) return false;
      keys = { at: now, keys: ((await res.json()) as { keys: Jwk[] }).keys };
    }
    const jwk = keys.keys.find((k) => k.kid === kid);
    if (!jwk) return false;
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify']);
    return await crypto.subtle.verify(algorithm, key, fromBase64Url(signature), new TextEncoder().encode(`${head}.${body}`));
  } catch {
    return false;
  }
}

// ---- routes ----

const allowed = (req: Request, env: CardEnv) =>
  isCardWorkflow(req.headers.get('authorization'), env.GITHUB_REPO ?? 'keyvanarasteh/workers-lab');

/** A bot may delete its message for 48 hours, so only younger text posts are replaced. */
const REPLACEABLE = 36 * 3600;

/** The posts without a card: still waiting, or already out as text. */
export async function listCards(req: Request, env: CardEnv): Promise<Response> {
  if (!(await allowed(req, env))) return json({ error: 'Unauthorized' }, { status: 401 });
  const { results } = await env.DB.prepare(
    'SELECT key, template, props FROM hub_cards WHERE (claimed = 0 OR text_ids IS NOT NULL) AND created_at > ? ORDER BY created_at LIMIT 10',
  ).bind(Math.floor(Date.now() / 1000) - REPLACEABLE).all<{ key: string; template: string; props: string }>();
  return json({ cards: results.map((r) => ({ key: r.key, template: r.template, props: JSON.parse(r.props) as CardProps })) });
}

async function upload(env: CardEnv, method: string, form: FormData): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(15_000),
  });
  // the URL holds the token: report the status only
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
}

async function sendWithCard(env: CardEnv, post: GroupPost, png: ArrayBuffer): Promise<void> {
  const caption = tagged(post.caption ?? post.text, post.tags, 1024);
  const form = () => {
    const f = new FormData();
    f.append('chat_id', String(post.chatId));
    if (post.threadId) f.append('message_thread_id', String(post.threadId));
    if (post.silent) f.append('disable_notification', 'true');
    return f;
  };
  const image = new Blob([png], { type: 'image/png' });
  if (post.media?.length) {
    const album = form();
    album.append('card', image, 'card.png');
    album.append('media', JSON.stringify([
      { type: 'photo', media: 'attach://card', caption, parse_mode: 'HTML' },
      ...post.media.slice(0, 9).map((m) => ({ type: m.type, media: m.url })),
    ]));
    try {
      return await upload(env, 'sendMediaGroup', album);
    } catch {
      // Telegram refused one of the pull request's files: send the card alone
    }
  }
  const single = form();
  single.append('photo', image, 'card.png');
  single.append('caption', caption);
  single.append('parse_mode', 'HTML');
  await upload(env, 'sendPhoto', single);
}

/** Takes the rendered PNG of one waiting post and sends both. */
export async function receiveCard(req: Request, env: CardEnv): Promise<Response> {
  if (!(await allowed(req, env))) return json({ error: 'Unauthorized' }, { status: 401 });
  const key = new URL(req.url).searchParams.get('key') ?? '';
  const png = await req.arrayBuffer();
  const magic = new Uint8Array(png.slice(0, 4)).join(',');
  if (png.byteLength > MAX_PNG || magic !== '137,80,78,71') return json({ error: 'Expected a PNG' }, { status: 400 });
  const row = await env.DB.prepare('SELECT post, text_ids FROM hub_cards WHERE key = ?')
    .bind(key)
    .first<{ post: string; text_ids: string | null }>();
  if (!row) return json({ ok: true, sent: false });
  const replaced = row.text_ids ? (JSON.parse(row.text_ids) as number[]) : null;
  const mine = replaced ? await claimText(env.DB, key) : await claimCard(env.DB, key);
  if (!mine) return json({ ok: true, sent: false });
  const post = JSON.parse(row.post) as GroupPost;
  try {
    // the text already notified the group, so its replacement is silent
    await sendWithCard(env, replaced ? { ...post, silent: true } : post, png);
  } catch (error) {
    // the delayed text post still goes out, or the one that is out stays
    if (replaced) await recordText(env.DB, key, replaced);
    else await releaseCard(env.DB, key);
    console.error('card not sent', error instanceof Error ? error.message : 'unknown');
    return json({ error: 'Not sent' }, { status: 502 });
  }
  for (const id of replaced ?? []) {
    const form = new FormData();
    form.append('chat_id', String(post.chatId));
    form.append('message_id', String(id));
    await upload(env, 'deleteMessage', form).catch((error: Error) => console.warn('text post not deleted', error.message));
  }
  return json({ ok: true, sent: true });
}
