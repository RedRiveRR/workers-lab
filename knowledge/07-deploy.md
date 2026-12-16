# Deploy and Setup

## 1. Local Development (Cloudflare Workers)

```sh
cd bots/<slug>/workers
cp .dev.vars.example .dev.vars
# Fill TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, ADMIN_TOKEN in .dev.vars (never commit!)
npx wrangler d1 migrations apply DB --local
npx wrangler dev
```

## 2. Create Cloudflare Resources & Deploy

```sh
cd bots/<slug>/workers
npx wrangler d1 create <slug>-db
npx wrangler kv namespace create CACHE
npx wrangler queues create <slug>-tasks
# Put the returned resource IDs into your local deployment config or dashboard
# (keep REPLACE_WITH_... placeholders in PRs if you use student-only placeholders, or deploy from your own branch/account)
```

> **Note:** Never commit real 32-hex Cloudflare resource IDs into `bots/<slug>/workers/wrangler.jsonc` in your PR — `npm run validate` checks for `REPLACE_WITH_...` placeholders.

Set production secrets and deploy:

```sh
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

Register the webhook and command menus, **from the repository root** (`npm run setup` is a root script, and the
vars-file path is relative to the root). First set `PUBLIC_URL` in the config you deploy with to the Worker URL
and deploy: the Worker registers `PUBLIC_URL` + `/tg/webhook` with Telegram, whatever URL you call setup on.

```sh
cd ../../..   # back to the repository root
ADMIN_TOKEN=<your-admin-token> npm run setup -- https://<your-worker>.workers.dev
# or read ADMIN_TOKEN from a vars file:
npm run setup -- https://<your-worker>.workers.dev bots/<slug>/workers/.dev.vars
```

The Worker URL is the first argument (or `PUBLIC_URL` in the environment); it only chooses which Worker receives
the setup call. `ADMIN_TOKEN` comes from the environment or from the vars file given as the second argument.

## 3. Deploy Telegram Serverless (`tgcloud`)

Use a **second bot** for `tgcloud`, turn on **Serverless** for it in `@BotFather`, and take its CLI access token
(Serverless → CLI Access). Run `npm install` at the repository root first.

```sh
cd bots/<slug>/tgcloud
npx tgcloud login
npx tgcloud push
npx tgcloud migrate
npx tgcloud run tasks/setup '{ adminIds: [YOUR_TELEGRAM_ID], appUrl: "https://app<app_id>.tgcloud.ai/" }'
npx tgcloud status
```

`push` prints the Mini App address and manages the webhook. Details: [06](06-tgcloud.md).

## 4. Proof Video Checklist (3–5 minutes, unlisted YouTube or Drive)

1. Both bots answering commands live in Telegram.
2. One refused/abuse case on each bot (e.g. non-admin blocked, private URL rejected, rate limit triggered).
3. Cloudflare dashboard logs or analytics + `tgcloud status`.
4. **Zero tokens or secrets visible anywhere on screen.**
