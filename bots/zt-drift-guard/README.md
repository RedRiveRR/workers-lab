# Zero Trust Drift Guard (`WRK-30`)

- **Course:** BGT207
- **Platforms:** Cloudflare Workers (`workers/`) + Telegram Serverless (`tgcloud/`)

## Problem

Describe the problem this bot solves and who uses it.

## Architecture

```mermaid
flowchart LR
  TG[Telegram] --> W[Workers / tgcloud]
  W --> DB[(D1 / schema.js)]
```

## Data Stored

List every table and KV key stored, and confirm `/forget` deletes user data.

## Threat Model

- Webhook secret verification and rate limiting via engine middleware.
- Input validation and `isPublicTarget` / allow-list checks.

## Run & Deploy

```bash
# Workers
cd bots/zt-drift-guard/workers
cp .dev.vars.example .dev.vars
npm run dev

# tgcloud
cd bots/zt-drift-guard/tgcloud
npx tgcloud login
npx tgcloud push
npx tgcloud migrate
npx tgcloud run tasks/setup '{ adminIds: [YOUR_TELEGRAM_ID] }'
```

## Limits

Document known limits, quotas, and scope boundaries.
