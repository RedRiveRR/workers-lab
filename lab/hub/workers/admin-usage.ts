import { escapeHtml, HttpError, json, verifyAccess, type AccessIdentity, type Env } from '@workers-lab/engine';
import { collectUsage, worst, type UsageReport } from '../../../scripts/lib/cf-usage.mjs';

export interface AdminUsageEnv extends Env {
  /** The Access application on /admin. Not ACCESS_AUD, which is the PIN sign-in application. */
  ACCESS_ADMIN_AUD?: string;
  CF_ACCOUNT_ID?: string;
  CF_API_TOKEN?: string;
}

export interface AdminUsageDeps {
  verify?: (req: Request, cfg: { teamDomain: string; aud: string }) => Promise<AccessIdentity>;
  fetcher?: typeof fetch;
  now?: Date;
}

/** Verifies Cloudflare Access JWT for `/admin` routes; fails closed when Access is unconfigured. */
export async function requireAccessUser(req: Request, env: AdminUsageEnv, deps: AdminUsageDeps = {}): Promise<AccessIdentity> {
  // no fallback to ACCESS_AUD: its application lets students in
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_ADMIN_AUD) {
    throw new HttpError(404, 'Cloudflare Access is not configured');
  }
  const verify = deps.verify ?? verifyAccess;
  const id = await verify(req, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_ADMIN_AUD });
  if (!id.email) throw new HttpError(401, 'Identity required');
  return id;
}

export function renderAdminUsageHtml(email: string, report: UsageReport | null, note?: string): string {
  const overall = report ? worst(report) : 'unknown';
  const rows = (report?.metrics ?? [])
    .map((m) => {
      const used = m.used == null ? 'unknown' : `${m.used.toLocaleString('en-US')} / ${m.limit.toLocaleString('en-US')} ${escapeHtml(m.unit)}`;
      const extra = m.note ? ` <small>(${escapeHtml(m.note)})</small>` : '';
      return `<tr><td>${escapeHtml(m.label)}</td><td><span class="badge ${m.level}">${m.level}</span></td><td>${used}${extra}</td></tr>`;
    })
    .join('\n');

  const workerRows = (report?.workers ?? [])
    .map(
      (w) =>
        `<tr><td>${escapeHtml(w.name)}</td><td><span class="badge ${w.level}">${w.level}</span></td><td>${w.requests.toLocaleString('en-US')} req · ${w.cpuP99Ms.toFixed(2)} ms p99 · ${w.exceeded ?? 'unknown'} exceeded</td></tr>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>workers-lab Admin — Cloudflare Usage</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 880px; margin: 2.5rem auto; padding: 0 1.25rem; color: #0f172a; line-height: 1.5; }
    .meta { color: #475569; font-size: 0.9rem; margin-bottom: 1.5rem; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 2rem; }
    th, td { text-align: left; padding: 0.55rem 0.75rem; border-bottom: 1px solid #e2e8f0; }
    th { font-size: 0.8rem; text-transform: uppercase; color: #64748b; }
    .badge { display: inline-block; padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; }
    .ok { background: #dcfce7; color: #166534; }
    .warn { background: #fef9c3; color: #854d0e; }
    .critical { background: #fee2e2; color: #991b1b; }
    .unknown { background: #e2e8f0; color: #334155; }
  </style>
</head>
<body>
  <h1>Cloudflare Usage Report <span class="badge ${overall}">${overall}</span></h1>
  <div class="meta">Signed in as <code>${escapeHtml(email)}</code>${report ? ` · UTC day <code>${escapeHtml(report.day)}</code>` : ''}</div>
  ${note ? `<p><strong>Status:</strong> ${escapeHtml(note)}</p>` : ''}
  <h2>Account Quotas</h2>
  <table><thead><tr><th>Metric</th><th>Level</th><th>Usage</th></tr></thead><tbody>${rows || '<tr><td colspan="3">No metrics available.</td></tr>'}</tbody></table>
  <h2>Workers CPU &amp; Invocations</h2>
  <table><thead><tr><th>Worker</th><th>Level</th><th>Stats</th></tr></thead><tbody>${workerRows || '<tr><td colspan="3">No worker invocations reported.</td></tr>'}</tbody></table>
</body>
</html>`;
}

export async function handleAdminUsage(req: Request, env: AdminUsageEnv, deps: AdminUsageDeps = {}): Promise<Response> {
  const url = new URL(req.url);
  try {
    const id = await requireAccessUser(req, env, deps);
    const configured = Boolean(env.CF_ACCOUNT_ID && env.CF_API_TOKEN);
    const report = configured
      ? await collectUsage({
          accountId: env.CF_ACCOUNT_ID!,
          token: env.CF_API_TOKEN!,
          fetch: deps.fetcher ?? fetch,
          now: deps.now,
        })
      : null;
    const note = configured ? undefined : 'CF_ACCOUNT_ID or CF_API_TOKEN is not configured on the Worker.';

    if (url.pathname === '/admin/usage') {
      return json({
        configured,
        email: id.email,
        level: report ? worst(report) : 'unknown',
        report,
        ...(note ? { note } : {}),
      });
    }

    return new Response(renderAdminUsageHtml(id.email!, report, note), {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  } catch (err) {
    if (err instanceof HttpError) {
      return json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
