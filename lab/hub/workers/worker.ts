import { createWorker, type Env } from '@workers-lab/engine';
import { handleAdminUsage, type AdminUsageEnv } from './admin-usage';
import { hubModule } from './module';
import { hubRceWatch } from './rce';

const PRIVACY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Privacy Policy — workers-lab</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 720px; margin: 3rem auto; padding: 0 1.25rem; line-height: 1.6; color: #0f172a; }
    h1 { font-size: 1.75rem; }
    code { background: #f1f5f9; padding: 0.15rem 0.4rem; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>Privacy Policy — Qrofessor Workers (<code>@qworkersbot</code>)</h1>
  <p><strong>workers-lab</strong> is an open-source serverless bot laboratory. We practice minimal data collection.</p>
  <h2>What is stored</h2>
  <ul>
    <li>Your Telegram user ID and preferred locale (<code>tr</code>/<code>en</code>) when you interact with the bot.</li>
    <li>Optional GitHub username link if you connect it for progress tracking.</li>
    <li>If you connect your Cloudflare account in the Mini App: its account ID and your API token, encrypted, used only to show you your own usage.</li>
    <li>If you sign in from a browser: a session (stored as a hash), and for email PIN sign-in the confirmed email address.</li>
    <li>For chats subscribed to security alerts: the chat ID and the chosen CVSS threshold.</li>
  </ul>
  <h2>What is never stored</h2>
  <ul>
    <li>Bot tokens (from BotFather), passwords, student numbers, or private message histories.</li>
  </ul>
  <h2>Deleting your data</h2>
  <p>Send <code>/forget</code> to <code>@qworkersbot</code> at any time to permanently erase your stored profile and preferences.</p>
</body>
</html>`;

const LANDING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>workers-lab — Serverless Security Bots</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 3rem auto; padding: 0 1.25rem; line-height: 1.6; color: #0f172a; }
    a { color: #0284c7; }
    .links { display: flex; gap: 1rem; flex-wrap: wrap; margin-top: 1.5rem; }
    .btn { display: inline-block; padding: 0.6rem 1rem; border-radius: 8px; background: #0f172a; color: #fff; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <h1>workers-lab</h1>
  <p>Open-source serverless bot laboratory built on Cloudflare Workers and Telegram Serverless (<code>tgcloud</code>).</p>
  <div class="links">
    <a class="btn" href="/tg/app/">Open Mini App Catalog</a>
    <a href="https://github.com/keyvanarasteh/workers-lab">GitHub Repository</a>
    <a href="https://t.me/qworkersbot">@qworkersbot</a>
    <a href="/privacy">Privacy Policy</a>
  </div>
</body>
</html>`;

const engineWorker = createWorker([hubModule, hubRceWatch]);

export default {
  bot: engineWorker.bot,
  queue: engineWorker.queue,
  scheduled: engineWorker.scheduled,
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/privacy') {
      return new Response(PRIVACY_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' },
      });
    }
    if (req.method === 'GET' && url.pathname === '/' && (req.headers.get('accept') ?? '').includes('text/html')) {
      return new Response(LANDING_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin/usage')) {
      return handleAdminUsage(req, env as AdminUsageEnv);
    }
    return engineWorker.fetch!(req as Parameters<NonNullable<typeof engineWorker.fetch>>[0], env, ctx);
  },
};
