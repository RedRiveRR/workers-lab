# tgcloud Projects on Workers (waitlist fallback)

While `@BotFather` has not opened Serverless for your second bot, the tgcloud half cannot be deployed. The Workers
adapter runs the **same, unchanged** `bots/<slug>/tgcloud/` project as a Cloudflare Worker behind that second bot,
so it can be used and shown live.

> It is **not** Telegram Serverless. Say so wherever you show it ("tgcloud project on the Workers adapter"), and
> keep the waitlist proof the course asks for. Whether it counts for the tgcloud half is the instructor's call.

## How it works

`npm run tgcloud-worker` reads the project and writes an entry module and a `wrangler.jsonc` to
`.wrangler/tgcloud-worker/<slug>/` (git-ignored). Wrangler's `alias` points the project's `import ... from 'sdk'`
and `'sdk/db'` at `workers-engine-tgcloud/workers/src/`, so no project file changes.

| tgcloud | on the adapter |
|---|---|
| `handlers/<update type>.js` | `POST /tg/webhook`, secret header checked, `update_id` deduplicated |
| `endpoints/<name>.js` + `ctx.initData` | `POST /tgc/api/<name>`, init data HMAC checked by the engine's `verifyInitData` |
| `Telegram.WebApp.Serverless.call()` in the Mini App | `/tgcloud-serverless.js`, added to the app's HTML pages |
| `tasks/` + `tasks.enqueue` | Cloudflare Queues, at most once (every message acked) |
| `"schedules"` in `tgcloud.jsonc` | cron triggers |
| `schema.js` + `db` | D1; tables created with `CREATE TABLE IF NOT EXISTS` |
| `kv`, `cache` (`ttl`, atomic `incr`) | D1 tables `tgc_kv`, `tgc_cache` — never Cloudflare KV (1,000 writes a day) |
| `npx tgcloud run tasks/setup '…'` | `POST /admin/setup` (also sets the webhook), `POST /admin/run/<task>` |
| `"static"` (`app/`, headers) | Workers Static Assets, with the same headers |

Admin routes are closed until `ADMIN_TOKEN` is set, rate-limited per IP and compared in constant time.

## Deploy

From the repository root, with the **second** bot's token (Telegram allows one webhook per bot):

```sh
npx wrangler d1 create <slug>-tgcloud-db
npx wrangler queues create <slug>-tgcloud-tasks
npm run tgcloud-worker -- bots/<slug>/tgcloud --d1-id <database_id> --url https://<slug>-tgcloud.<you>.workers.dev
npx wrangler secret put TELEGRAM_BOT_TOKEN -c .wrangler/tgcloud-worker/<slug>/wrangler.jsonc
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET -c .wrangler/tgcloud-worker/<slug>/wrangler.jsonc
npx wrangler secret put ADMIN_TOKEN -c .wrangler/tgcloud-worker/<slug>/wrangler.jsonc
npx wrangler deploy -c .wrangler/tgcloud-worker/<slug>/wrangler.jsonc
curl -X POST -H "authorization: Bearer <admin token>" \
  -d '{"adminIds":[<your id>],"appUrl":"https://<slug>-tgcloud.<you>.workers.dev/"}' \
  https://<slug>-tgcloud.<you>.workers.dev/admin/setup
```

The generated config is local: it holds your real ids and is never committed. Regenerate it after adding a
handler, endpoint, task or schedule.

## Differences from the platform

- `tgcloud migrate` alters tables; the adapter only creates missing ones. Change a column: drop the table in D1.
- The Bot API, `fetch` and timing limits are Cloudflare's, not those of [11](11-telegram-serverless-limits.md).
- Every request counts against the Workers free plan ([10](10-cloudflare-free-limits.md)), next to your Workers half.
