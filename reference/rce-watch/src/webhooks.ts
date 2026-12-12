import { processAdvisories } from './runner';
import { safeEqualStr } from './safe-equal';
import { extractCveIds, extractCweIds, fetchJson, fetchText } from './sources/common';
import { parseCveV5Json } from './sources/githubRepos';
import type { AdvisoryItem, Env, Severity } from './types';

async function verifyGithubSignature(
  secret: string,
  payload: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  const expected =
    'sha256=' +
    Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  return safeEqualStr(expected, signatureHeader);
}

interface GitHubPushPayload {
  repository?: { full_name?: string; default_branch?: string };
  commits?: Array<{
    added?: string[];
    modified?: string[];
  }>;
}

export async function handleGitHubWebhook(req: Request, env: Env): Promise<Response> {
  // no secret configured means no sender can be verified: refuse
  if (!env.WEBHOOK_SECRET) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const rawBody = await req.text();
  const valid = await verifyGithubSignature(env.WEBHOOK_SECRET, rawBody, req.headers.get('x-hub-signature-256'));
  if (!valid) return Response.json({ error: 'Invalid GitHub signature' }, { status: 401 });

  let payload: GitHubPushPayload;
  try {
    payload = JSON.parse(rawBody) as GitHubPushPayload;
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const repo = payload.repository?.full_name;
  const branch = payload.repository?.default_branch ?? 'main';
  if (!repo) return Response.json({ ok: true, processed: 0 });

  const changedFiles = Array.from(
    new Set(
      (payload.commits ?? []).flatMap((c) => [...(c.added ?? []), ...(c.modified ?? [])]),
    ),
  ).slice(0, 15);

  const items: AdvisoryItem[] = [];
  for (const file of changedFiles) {
    if (!/CVE-\d{4}-\d+\.(json|md)$/i.test(file)) continue;
    const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/${file}`;
    try {
      if (repo.toLowerCase().includes('cvelistv5') && file.endsWith('.json')) {
        const json = await fetchJson<Parameters<typeof parseCveV5Json>[0]>(rawUrl);
        const parsed = parseCveV5Json(json);
        if (parsed) items.push(parsed);
      } else {
        const text = await fetchText(rawUrl);
        const cveId = extractCveIds(file)[0] ?? extractCveIds(text)[0];
        if (!cveId) continue;
        const urls = Array.from(new Set(text.match(/https?:\/\/[^\s)>\]]+/g) ?? []));
        items.push({
          id: cveId,
          cveId,
          source: repo.toLowerCase().includes('trickest') ? 'trickest' : 'poc-in-github',
          title: `${cveId} — Webhook Anlık Güncelleme (${repo})`,
          description: text.slice(0, 1000),
          cwes: extractCweIds(text),
          affectedProducts: [],
          references: urls.slice(0, 5),
          pocUrls: urls.filter((u) => /github\.com|exploit|poc/i.test(u)).slice(0, 5),
        });
      }
    } catch {
      // Skip individual file fetch failure
    }
  }

  const stats = await processAdvisories(env, items);
  return Response.json({ ok: true, repo, files: changedFiles.length, ...stats });
}

interface OpenCveWebhookPayload {
  cve?: {
    cve_id?: string;
    id?: string;
    summary?: string;
    description?: string;
    cvss?: { v3?: number; v4?: number };
    vendors?: string[];
  };
  cve_id?: string;
  summary?: string;
  description?: string;
}

export async function handleOpenCveWebhook(req: Request, env: Env): Promise<Response> {
  const token = req.headers.get('x-webhook-secret') ?? new URL(req.url).searchParams.get('secret');
  if (!env.WEBHOOK_SECRET || token === null || !safeEqualStr(token, env.WEBHOOK_SECRET)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: OpenCveWebhookPayload;
  try {
    body = (await req.json()) as OpenCveWebhookPayload;
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const cveObj = body.cve ?? body;
  const cveId = (cveObj.cve_id ?? (body.cve?.id ?? '')).toUpperCase();
  const score = body.cve?.cvss?.v4 ?? body.cve?.cvss?.v3;
  const severity: Severity =
    typeof score === 'number' && score >= 9
      ? 'CRITICAL'
      : typeof score === 'number' && score >= 7
        ? 'HIGH'
        : 'UNKNOWN';

  const item: AdvisoryItem = {
    id: cveId || `OPENCVE-${Date.now()}`,
    cveId: /^CVE-\d{4}-\d+$/.test(cveId) ? cveId : undefined,
    source: 'opencve',
    title: cveId || 'OpenCVE Webhook Alert',
    description: cveObj.summary ?? cveObj.description ?? '',
    cvssScore: score,
    severity,
    cwes: extractCweIds(cveObj.summary ?? cveObj.description ?? ''),
    affectedProducts: body.cve?.vendors ?? [],
    references: cveId ? [`https://app.opencve.io/cve/${cveId}`] : [],
    pocUrls: [],
  };

  const stats = await processAdvisories(env, [item]);
  return Response.json({ ok: true, ...stats });
}
