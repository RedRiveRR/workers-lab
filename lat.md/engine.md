# Engine

`workers-engine` is a bot-agnostic Cloudflare Workers runtime exported from
[[workers-engine/src/index.ts]]. A student bot wires its module into
[[workers-engine/src/engine/worker.ts#createWorker]].

## Request lifecycle

[[workers-engine/src/engine/worker.ts#createWorker]] exposes `fetch`, `queue`
and `scheduled` handlers for Cloudflare Workers:

- `POST /tg/webhook` — handled by [[workers-engine/src/bot/webhook.ts]], which
  verifies the secret token, enforces a 1 MB body cap, de-duplicates `update_id`
  in D1 (`seen_updates`, swept nightly), and dispatches inside `waitUntil`.
- `POST /tg/api/:name` — Mini App endpoint dispatch via [[workers-engine/src/endpoints/index.ts#handleEndpoint]].
- `GET /tg/app/*` and `/tg/auth/*` — Mini App shell and browser sign-in
  ([[workers-engine/src/web/app.ts]], [[workers-engine/src/web/auth.ts]]).
- `POST /admin/tg/setup` and `GET /admin/tg/webhook` — webhook and command-menu
  registration guarded by [[workers-engine/src/engine/admin.ts#requireAdmin]].
- `/m/<module><path>` — custom HTTP routes declared by a module.

## Core middleware and context

[[workers-engine/src/engine/bot.ts#createBot]] prepends the `basics` module,
validates module and command names, and registers the core middleware chain:
logging, user tracking, block check, i18n and rate limiting (20 requests / 60 s).

Handlers receive [[workers-engine/src/lib/context.ts#BotContext]], which
exposes the active `Bot`, D1, KV, queue helpers and `t()` translation lookup.

## Background tasks and schedules

Asynchronous queue jobs and cron triggers fan out to built-in and module handlers.

- **Queues:** [[workers-engine/src/tasks/index.ts]] dispatches generic
  `TaskMessage` payloads at most once (always acking) to built-in `broadcast` /
  `cleanup` or module tasks.
- **Cron:** [[workers-engine/src/schedules/index.ts#runSchedule]] runs built-in
  daily cleanup (`0 3 * * *`) plus every module job registered for the matching
  cron expression via `Promise.allSettled`.

## Database schema

Core tables live in [[workers-engine/migrations/0001_engine.sql]] (`users`,
`profiles`, `events`, `sessions`, `counters`, `locks`, `web_sessions`,
`web_identities`, `link_codes`) and [[workers-engine/migrations/0002_seen_updates.sql]]
(`seen_updates`). Modules add their own prefixed migrations starting from `0100_`.

[[workers-engine/src/core/ratelimit.ts#rateLimit]] keeps one `counters` row per `<key>/<window length>` and
window; `win` is the window's start in Unix seconds. Windows are at most one day (`MAX_WINDOW_SEC`), and the
daily cleanup deletes counters whose window started more than 2 days ago. Rows from before this format hold a
window index, a far smaller number, and are deleted by the first cleanup.
