import { runAllSources } from './runner';
import { safeEqualStr } from './safe-equal';
import { getLastRun } from './store';
import { sendTelegramMessage } from './telegram';
import type { Env } from './types';
import { handleGitHubWebhook, handleOpenCveWebhook } from './webhooks';

function checkAdminAuth(req: Request, env: Env): boolean {
  if (!env.ADMIN_TOKEN) return false;
  const auth = req.headers.get('authorization');
  const bearer = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  const headerToken = req.headers.get('x-admin-token');
  return (bearer !== null && safeEqualStr(bearer, env.ADMIN_TOKEN))
    || (headerToken !== null && safeEqualStr(headerToken, env.ADMIN_TOKEN));
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runAllSources(env).then((summary) => {
        console.log(
          JSON.stringify({
            event: 'scheduled_run',
            matched: summary.matched,
            notified: summary.notified,
            upgraded: summary.upgraded,
            deduped: summary.deduped,
            durationMs: summary.durationMs,
          }),
        );
      }),
    );
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;

    if (req.method === 'GET' && pathname === '/') {
      return Response.json({
        service: 'rce-watch',
        status: 'ok',
        endpoints: [
          'GET /status',
          'POST /run',
          'POST /test-telegram',
          'POST /webhooks/github',
          'POST /webhooks/opencve',
        ],
      });
    }

    if (req.method === 'GET' && pathname === '/status') {
      if (!checkAdminAuth(req, env)) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      const lastRunRaw = await getLastRun(env.STATE);
      return Response.json({
        ok: true,
        lastRun: lastRunRaw ? JSON.parse(lastRunRaw) : null,
      });
    }

    if (req.method === 'POST' && pathname === '/run') {
      if (!checkAdminAuth(req, env)) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      const summary = await runAllSources(env);
      return Response.json(summary);
    }

    if (req.method === 'POST' && pathname === '/test-telegram') {
      if (!checkAdminAuth(req, env)) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      const res = await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        env.TELEGRAM_CHAT_ID,
        '✅ <b>rce-watch</b> bağlantısı aktif!\nAndroid, iOS, Windows, macOS ve çok kritik RCE bildirimleri bu kanala/topice düşecek.',
        env.TELEGRAM_THREAD_ID,
      );
      return Response.json(res, { status: res.ok ? 200 : 502 });
    }

    if (req.method === 'POST' && pathname === '/webhooks/github') {
      return handleGitHubWebhook(req, env);
    }

    if (req.method === 'POST' && pathname === '/webhooks/opencve') {
      return handleOpenCveWebhook(req, env);
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
