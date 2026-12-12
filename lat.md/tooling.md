# Tooling

Repository quality gates keep student PRs isolated, secrets out of git, and
both engines type-checked and tested before merge.

## Current checks

TypeScript strict checking and knowledge-graph validation run at the repository root.

- **TypeScript:** `npm run typecheck` runs strict `tsc -p tsconfig.json --noEmit`
  across `workers-engine/src`, `workers-engine/tests`, `bots/*/workers` and
  `reference/*/src` (config in [[tsconfig.json]] and [[tsconfig.base.json]]).
- **Knowledge graph:** `lat check` validates every `lat.md/` link, section
  structure and `[[file#symbol]]` reference.

## Scripts and CI

Root scripts bundle tests, validate manifests, scan for secrets, generate `catalog.json`, scaffold bots, and enforce PR boundaries.

- `scripts/test.mjs` — bundles each workspace's `tests/*.test.ts` with esbuild
  and runs `node --test` on `*.test.{ts,mjs}`.
- `scripts/setup.mjs` — posts to `/admin/tg/setup` with `ADMIN_TOKEN`.
- `scripts/validate.mjs` — validates `bots/*/bot.json` and `reservations/*.json` against `schema/`.
- `scripts/check-workspaces.mjs` — a bot package may depend only on `@workers-lab/engine` and may not run anything during install; CI runs it before the install, `validate` includes it.
- `scripts/scan-secrets.mjs` — scans for bot tokens, API keys, `.env`/`.dev.vars`, and student numbers.
- `scripts/engine-guard.mjs` — blocks student PRs from modifying `workers-engine*`, `lab/`, or root config.
- `scripts/changed-bots.mjs` — lists changed bot slugs for matrix CI `wrangler deploy --dry-run`.
- `scripts/catalog.mjs` — generates `catalog.json`; CI publishes it to the `catalog` branch because `master` is protected.
- `scripts/engine-guard.mjs` also lets Dependabot change workflow and package files, nothing else.
- `scripts/sync-tgcloud.mjs` and `scripts/lib/tgcloud.mjs` — copy the shared library into each tgcloud project; `validate` checks them, see [[tgcloud#Telegram Serverless (tgcloud)#Checks and tests]].
- `scripts/new-bot.mjs` — scaffolds a new bot under `bots/<slug>/` with both `workers/` and `tgcloud/`.
