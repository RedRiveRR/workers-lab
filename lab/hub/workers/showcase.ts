import { escapeHtml } from '@workers-lab/engine';

export interface PullRequestPayload {
  number?: number;
  title?: string;
  body?: string | null;
  merged?: boolean;
  html_url?: string;
  changed_files?: number;
  additions?: number;
  deletions?: number;
  commits?: number;
  draft?: boolean;
  updated_at?: string;
  labels?: { name?: string }[];
  head?: { ref?: string };
  base?: { ref?: string };
  user?: { login?: string; type?: string };
}

export interface ShowcaseMedia {
  type: 'photo' | 'video';
  url: string;
}

export interface ShowcasePost {
  text: string;
  /** fits under an image (1,024 characters), with or without pull request media */
  caption: string;
  fallbackText: string;
  /** added under the text when it is sent; room for them is left in `text`, `caption` and `fallbackText` */
  tags: string;
  media: ShowcaseMedia[];
  hasProofPreview: boolean;
}

const MAX_CAPTION = 1024;
const MAX_MESSAGE = 4096;
const MAX_ALBUM = 10;

const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v)(?:[?#]|$)/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)(?:[?#]|$)/i;
const PROOF_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'drive.google.com',
  'docs.google.com',
]);

export function isDependencyBot(user?: { login?: string; type?: string }): boolean {
  const login = (user?.login ?? '').toLowerCase();
  if (!login) return user?.type === 'Bot';
  return (
    user?.type === 'Bot' ||
    login.endsWith('[bot]') ||
    login === 'dependabot' ||
    login === 'renovate'
  );
}

export function isGitHubMediaUrl(raw: string, requireAssetPathForGithubCom = false): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'googleusercontent.com' || host.endsWith('.googleusercontent.com')) return false;
  if (host === 'githubusercontent.com' || host.endsWith('.githubusercontent.com')) return true;
  if (host === 'github.com') {
    const p = u.pathname;
    if (p.startsWith('/user-attachments/assets/') || /^\/[^/]+\/[^/]+\/assets\//.test(p)) {
      return true;
    }
    if (!requireAssetPathForGithubCom && /^\/[^/]+\/[^/]+\/raw\//.test(p)) {
      return true;
    }
    return false;
  }
  return false;
}

export function isProofVideoUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  return PROOF_HOSTS.has(u.hostname.toLowerCase());
}

function safeGithubUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'github.com' && !u.username && !u.password) {
      return u.toString();
    }
  } catch {
    // ignore invalid URL
  }
  return null;
}

function mediaTypeForUrl(url: string, hint: 'photo' | 'video' | 'bare'): 'photo' | 'video' | null {
  if (VIDEO_EXT_RE.test(url)) return 'video';
  if (IMAGE_EXT_RE.test(url)) return 'photo';
  if (hint === 'video') return 'video';
  if (hint === 'photo') return 'photo';
  if (url.includes('/user-attachments/assets/') || /\/assets\//.test(url)) return 'video';
  return null;
}

export function extractMediaAndProofs(body: string): { media: ShowcaseMedia[]; proofUrls: string[] } {
  const cleaned = body.replace(/<!--[\s\S]*?-->/g, ' ');
  const media: ShowcaseMedia[] = [];
  const seenMedia = new Set<string>();
  const proofUrls: string[] = [];
  const seenProofs = new Set<string>();

  const pushMedia = (url: string, hint: 'photo' | 'video' | 'bare', requireAssetPath: boolean) => {
    if (media.length >= MAX_ALBUM) return;
    if (!isGitHubMediaUrl(url, requireAssetPath)) return;
    if (seenMedia.has(url)) return;
    const type = mediaTypeForUrl(url, hint);
    if (!type) return;
    seenMedia.add(url);
    media.push({ type, url });
  };

  for (const m of cleaned.matchAll(/<(video|source)\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    if (m[2]) pushMedia(m[2], 'video', false);
  }
  for (const m of cleaned.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    if (m[1]) pushMedia(m[1], 'photo', false);
  }
  for (const m of cleaned.matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)"']+)(?:\s+"[^"]*")?\)/gi)) {
    if (m[1]) pushMedia(m[1], 'photo', false);
  }
  for (const m of cleaned.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
    const url = m[0].replace(/[.,;:!?]+$/, '');
    if (isProofVideoUrl(url)) {
      if (!seenProofs.has(url)) {
        seenProofs.add(url);
        proofUrls.push(url);
      }
      continue;
    }
    pushMedia(url, 'bare', true);
  }

  return { media, proofUrls };
}

export function redactStudentNumbers(text: string): string {
  return text.replace(/\b\d{8,12}\b/g, '[redacted]');
}

export function stripMentions(text: string): string {
  return text.replace(/(^|[\s(>])@([a-zA-Z0-9_-]{1,39})\b/g, '$1$2');
}

/** Cuts to `max` characters, ending with `…` when something was cut. */
export function cut(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

const CODE_SPAN = /(`+)([^`\n]+?)\1/g;

/**
 * The Markdown of one line or a few, as Telegram HTML: `code` and **bold**. Everything is escaped and every tag is
 * closed, so text that was cut in the middle of a mark stays valid and shows the mark as written.
 */
export function renderMarkdown(text: string): string {
  const code: string[] = [];
  const held = text.replace(/\u0000/g, '').replace(CODE_SPAN, (_, __, inner: string) => `\u0000${code.push(inner) - 1}\u0000`);
  return escapeHtml(held)
    .replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>')
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${escapeHtml(code[Number(i)]!)}</code>`);
}

/** What Telegram counts against its limits: the text without tags, each entity as one character. */
export const visibleLength = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&(?:lt|gt|amp|quot|#39);/g, '_').length;

/** A last guard before sending: HTML that is still too long goes out as plain text, cut with `…`. */
export function fitHtml(html: string, limit: number): string {
  if (visibleLength(html) <= limit) return html;
  const plain = html.replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  // by UTF-16 units, as Telegram counts, without splitting a surrogate pair
  return escapeHtml(plain.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…');
}

/**
 * A line of hashtags to search and filter the group by. Telegram ends a tag at anything but letters, digits and `_`
 * and does not link a number alone, so the rest becomes `_` and such values are left out.
 */
export function hashtags(...values: (string | undefined)[]): string {
  return values
    // a student number is not tagged, also where `_` or letters touch it
    .map((v) => v ?? '')
    .filter((v) => !/(?<!\d)\d{8,12}(?!\d)/.test(v))
    .map((v) => v.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, ''))
    .filter((v) => /[A-Za-z]/.test(v))
    .map((v) => `#${v}`)
    .join(' ');
}

/** `html` cut to `limit` with `tags` under it: the text gives way, never the tags. */
export function tagged(html: string, tags: string | undefined, limit: number): string {
  return tags ? `${fitHtml(html, limit - tags.length - 2)}\n\n${tags}` : fitHtml(html, limit);
}

/** `#pr`, what happened, what kind, then the number, task, author and bot, for the ones that are known. */
export function prTags(pr: PullRequestPayload, action: string): string {
  const state = pr.merged ? 'merged'
    : action === 'ready_for_review' ? 'ready'
    : action === 'converted_to_draft' ? 'draft'
    : action;
  const kind = /^reserve:/i.test(pr.title ?? '') ? 'reservation' : pr.merged ? 'showcase' : undefined;
  const { taskId, botName } = extractTaskAndBot(pr, pr.body ?? '');
  return hashtags(
    'pr',
    state,
    kind,
    pr.number ? `pr_${pr.number}` : undefined,
    taskId,
    pr.user?.login ? `by_${pr.user.login}` : undefined,
    botName ? `bot_${botName}` : undefined,
  );
}

export function extractSummary(body: string): string {
  const code: string[] = [];
  const withoutComments = body
    .replace(/<!--[\s\S]*?-->/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, '\n')
    // inline code is set aside so that the HTML and link removal below leaves it alone
    .replace(CODE_SPAN, (span: string) => `\u0000${code.push(span) - 1}\u0000`);
  const withoutMedia = withoutComments
    .replace(/<video\b[^>]*>[\s\S]*?<\/video>/gi, '\n')
    .replace(/<(img|video|source)\b[^>]*>/gi, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '\n')
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/gi, '');

  const lines: string[] = [];
  for (const rawLine of withoutMedia.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    if (line.startsWith('|')) continue; // tables do not fit a message
    if (/^[-*]\s*\[\s\]/.test(line)) continue;
    if (/^#{1,6}\s*/.test(line)) {
      const heading = line.replace(/^#{1,6}\s*/, '').trim();
      if (/^(summary|how it works|changelog|changes|checklist|testing|proof|screenshots?|demo|özet|değişiklikler)$/i.test(heading)) {
        continue;
      }
      line = heading;
    } else if (/^[-*]\s*\[x\]\s*/i.test(line)) {
      line = '• ' + line.replace(/^[-*]\s*\[x\]\s*/i, '').trim();
    } else if (/^[-*]\s+/.test(line)) {
      line = '• ' + line.replace(/^[-*]\s+/, '').trim();
    }
    line = line.replace(/^>\s*/, '').replace(/\u0000(\d+)\u0000/g, (_, i: string) => code[Number(i)]!);
    line = stripMentions(redactStudentNumbers(line)).replace(/\s+/g, ' ').trim();
    if (!line || line === '•') continue;
    lines.push(line);
    if (lines.length >= 6) break;
  }
  return lines.join('\n');
}

function extractTaskAndBot(pr: PullRequestPayload, body: string): { taskId?: string; botName?: string } {
  const combined = `${pr.title ?? ''}\n${body}`;
  const taskMatch = combined.match(/\b(W(?:RK|PT)-\d{2})\b/i);
  const taskId = taskMatch?.[1] ? taskMatch[1].toUpperCase() : undefined;

  let botName: string | undefined;
  for (const m of body.matchAll(/\bbots\/([a-z0-9][a-z0-9-]{0,39})\b/gi)) {
    const slug = (m[1] ?? '').toLowerCase();
    if (slug && slug !== '_template') {
      botName = slug;
      break;
    }
  }
  if (!botName && pr.head?.ref) {
    // only branches that name a bot: a `fix/…` or `feat/…` branch usually does not
    const refMatch = pr.head.ref.match(/^(?:bot|submission)\/([a-z0-9][a-z0-9-]{1,39})$/i);
    if (refMatch?.[1]) {
      const slug = refMatch[1].toLowerCase();
      if (slug !== '_template' && slug !== 'showcase') botName = slug;
    }
  }
  return { taskId, botName };
}

function renderPost(
  pr: PullRequestPayload,
  summaryPlain: string,
  proofUrl: string | undefined,
  taskId: string | undefined,
  botName: string | undefined,
  limit: number
): string {
  const prUrl = safeGithubUrl(pr.html_url);
  const prNum = typeof pr.number === 'number' && Number.isInteger(pr.number) ? pr.number : undefined;
  const author = stripMentions(redactStudentNumbers(pr.user?.login ?? 'unknown'));

  const build = (titleText: string, summaryText: string) => {
    const lines: string[] = [];
    const numPart = prNum
      ? prUrl
        ? ` <a href="${escapeHtml(prUrl)}">#${prNum}</a>`
        : ` #${prNum}`
      : '';
    lines.push(`🎬 <b>PR merged</b>${numPart}: ${renderMarkdown(titleText)}`);
    lines.push(`by <code>${escapeHtml(author)}</code>`);

    const tags: string[] = [];
    if (taskId) tags.push(`<code>${escapeHtml(taskId)}</code>`);
    if (botName) tags.push(`<code>bots/${escapeHtml(botName)}</code>`);
    if (tags.length > 0) lines.push(`🧩 ${tags.join(' · ')}`);

    if (typeof pr.changed_files === 'number') {
      const files = pr.changed_files;
      const add = typeof pr.additions === 'number' ? pr.additions : 0;
      const del = typeof pr.deletions === 'number' ? pr.deletions : 0;
      lines.push(`📊 ${files} file${files === 1 ? '' : 's'} (+${add} / -${del})`);
    }

    if (summaryText) lines.push('', renderMarkdown(summaryText));
    if (proofUrl) lines.push('', `🎥 <a href="${escapeHtml(proofUrl)}">Proof video</a>`);
    return lines.join('\n');
  };

  let titlePlain = stripMentions(redactStudentNumbers(pr.title ?? '(untitled)')).trim() || '(untitled)';
  let rendered = build(titlePlain, summaryPlain);
  if (rendered.length <= limit) return rendered;

  // First shrink the summary until it fits within limit.
  let lo = 0;
  let hi = summaryPlain.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = mid === 0 ? '' : `${summaryPlain.slice(0, mid).trimEnd()}…`;
    if (build(titlePlain, candidate).length <= limit) lo = mid;
    else hi = mid - 1;
  }
  const fittedSummary = lo === 0 ? '' : lo === summaryPlain.length ? summaryPlain : `${summaryPlain.slice(0, lo).trimEnd()}…`;
  rendered = build(titlePlain, fittedSummary);
  if (rendered.length <= limit) return rendered;

  // Fallback if even the title alone overflows.
  let tLo = 1;
  let tHi = titlePlain.length;
  while (tLo < tHi) {
    const mid = Math.ceil((tLo + tHi) / 2);
    const candidate = `${titlePlain.slice(0, mid).trimEnd()}…`;
    if (build(candidate, '').length <= limit) tLo = mid;
    else tHi = mid - 1;
  }
  titlePlain = `${titlePlain.slice(0, tLo).trimEnd()}…`;
  return build(titlePlain, '');
}

export function buildShowcasePost(pr: PullRequestPayload): ShowcasePost {
  const body = pr.body ?? '';
  const { media, proofUrls } = extractMediaAndProofs(body);
  const summary = extractSummary(body);
  const { taskId, botName } = extractTaskAndBot(pr, body);
  const proofUrl = proofUrls[0];

  const tags = prTags(pr, 'closed');
  const room = tags.length + 2;
  const fallbackText = renderPost(pr, summary, proofUrl, taskId, botName, MAX_MESSAGE - room);
  const caption = renderPost(pr, summary, proofUrl, taskId, botName, MAX_CAPTION - room);
  const text = media.length > 0 ? caption : fallbackText;

  return {
    text,
    caption,
    fallbackText,
    tags,
    media,
    hasProofPreview: Boolean(proofUrl),
  };
}
