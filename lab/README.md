# workers-lab Hub (`lab/`)

Instructor-owned infrastructure for `workers-lab` (`@qworkersbot`, `https://workers.qrofessor.com`).
Student PRs must not modify `lab/` (enforced by `scripts/engine-guard.mjs` and `.github/CODEOWNERS`).

## Layout

- `hub/workers/` — Cloudflare Worker (`@workers-lab/engine` module + `/privacy` + `/m/hub/github` webhook)
- `hub/tgcloud/` — Telegram Serverless (`tgcloud`) twin on a **second** BotFather token
- `hub/app/` — Telegram Mini App front-end served at `/tg/app/`
- `hub/site/` — static landing & privacy reference pages

## Deploy (Instructor Only)

```sh
npx wrangler d1 migrations apply DB --remote --config lab/hub/workers/wrangler.jsonc
# once, and whenever a value changes: TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET ADMIN_TOKEN
# GITHUB_WEBHOOK_SECRET ADMIN_CHAT_IDS HUB_GROUP_ID HUB_TOPIC_ANNOUNCEMENTS HUB_TOPIC_PRS
# HUB_TOPIC_SHOWCASE HUB_TOPIC_SECURITY (optional: GITHUB_TOKEN, read-only)
npx wrangler secret put <NAME> --config lab/hub/workers/wrangler.jsonc
npx wrangler deploy --config lab/hub/workers/wrangler.jsonc
ADMIN_TOKEN=... npm run setup -- https://workers.qrofessor.com
```

Run the setup before Cloudflare Access protects `/admin*`; afterwards it needs an Access service token.
The hub uses one cron trigger (the free plan allows five per account).
