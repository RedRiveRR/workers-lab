# Lab Hub

The lab hub is the instructor-owned `lab/hub/` deployment on
`workers.qrofessor.com`, built on [[engine]] and its [[tgcloud]] twin.

## Components

The hub combines a Workers bot, a Mini App and a Telegram Serverless twin on one shared task catalog.

- **Workers bot (`workers.qrofessor.com`):** `/tasks`, `/task <ID>`, `/github <username>`, `/status`, an HMAC-verified GitHub webhook posting pull requests to group topics, a daily digest and a live `rce-watch`.
- **Mini App (`/tg/app/`):** task catalog with "Reserve via PR" links and "My progress". Sign-in is Telegram `initData` inside Telegram; in a browser, the Telegram Login Widget or an email PIN behind Cloudflare Access.
- **tgcloud twin:** `/tasks`, `/task`, `/github`, `/status` and a catalog Mini App on Telegram Serverless; every six hours it copies `tasks.json` from `master` and `catalog.json` from the `catalog` branch into its database. It runs as its own bot, so it mirrors the hub rather than taking load off it.

## Group post cards

Pull request, showcase, digest and security posts carry an image card rendered by GitHub Actions, sent by the hub itself.

A Worker cannot render a PNG within the free CPU limit, so `lab/hub/workers/cards.ts` records the post in D1 and queues the text with a delay. `.github/workflows/cards.yml` renders the card with `lab/hub/cards/render/` and hands it back, authenticated by a GitHub identity token; whoever claims the row first sends, so nothing is posted twice and nothing is lost. A card arriving after the text replaces it; an hourly run catches late or held workflows. Pull requests run an empty trigger workflow and `cards.yml` follows it with `workflow_run`, from master, because GitHub blocks `pull_request_target` on public repositories.

A pull request is posted when it is opened, reopened, marked ready or draft, closed or merged; pushes and description edits post nothing.

Every group post ends with hashtags (kind, PR number, task, author, bot) so the group can be searched; the text is cut to fit, never the tags.

## Catalog and reservations

Tasks are bundled from `tasks/tasks.json`; their status comes from `reservations/` on `master`. Tasks marked `open` (the own-idea tracks) stay available and list everyone who joined.

Reservations are read from GitHub at one commit and cached in D1 (`hub_cache`, not KV, whose daily write quota is small) for five minutes; a push webhook expires the cache. When they cannot be read, no task is shown as free.

The Mini App (`lab/hub/app/`) has three tabs. Workers lists tasks as cards under *In progress*, *Open* and *Built*, each opening the task's page (`#/task/<ID>`: brief, holders, finished bot). Contributors is `#/contributors`. Cloudflare (`#/cloudflare`) shows a person the free-plan usage of their own account, with a read-only token stored encrypted in `hub_cf_accounts`; nothing is shared with the lab. An Admin tab appears when the server finds the signed-in user in `ADMIN_CHAT_IDS`; it links to the Access-protected `/admin` report (its own Access application, audience `ACCESS_ADMIN_AUD`) and lists the owner commands, and grants nothing by itself. Finished bots come from `catalog.json` on the `catalog` branch, contributors from GitHub; both are cached in `hub_cache`. Its content policy allows no outside images, so people show as initials.

## One cron

The free plan allows five cron triggers per account, so the hub registers one, at 00, 03, 09 and 12 UTC: `rce-watch` at 00 and 12, the engine cleanup at 03, the digest at 09.

## Boundaries

`lab/` is the only folder permitted to hold the hub's public identifiers
(`workers.qrofessor.com`, hub bot username, group invite link, hub KV/D1/Queue
ids). Tokens and secrets are never committed.
