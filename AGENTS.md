# Working in workers-lab

workers-lab is the BGT207 (Güvenlik Duvarı Çözümleri) final-project lab. The plan and its decisions are in
[`PLAN.md`](PLAN.md); the architecture graph starts at [`lat.md/lat.md`](lat.md/lat.md). Read the relevant
`lat.md/` page before changing the engine, and update it when behaviour changes.

## Layout in one breath

- `workers-engine/` — the Telegram bot engine on Cloudflare Workers. Bot-agnostic. Students do not edit it.
- `workers-engine-tgcloud/` — the shared library and test fakes for Telegram Serverless (`tgcloud`). Students do not edit
  it. It is copied into each project's `tgcloud/lib/engine/` (`npm run sync-tgcloud`); never edit a copy. Telegram
  Serverless is not a Worker: only `sdk` and files inside `tgcloud/` can be imported, and there are no secrets.
- `bots/<slug>/workers/` and `bots/<slug>/tgcloud/` — one student idea, both platforms (20 + 20 points).
- `reference/` — the instructor's reference workers, sanitized. `bots/rce-watch/` is the example submission.
- `schema/`, `reservations/`, `tasks/`, `scripts/`, `knowledge/` — contracts, claims, the task catalog, checks, reading.

## Rules for any change (person or agent)

1. **The security rules in [`knowledge/06-security-rules.md`](knowledge/06-security-rules.md) are blocking.**
   A change that breaks one is not done.
2. **No secret in the tree.** Bot tokens, webhook secrets, tgcloud tokens, API keys and Cloudflare account ids
   never go in a tracked file. Locally they live in `.dev.vars` / `.tgcloud/` (both git-ignored).
   `npm run scan-secrets` must pass.
3. **No real identifiers.** Chat ids, thread ids, KV / D1 / Queue ids, bot usernames and domains in committed
   config are placeholders (`REPLACE_WITH_…`), except in a student's own `bots/<slug>/` folder and in `lab/`,
   the lab's own infrastructure (`workers.qrofessor.com`, the hub bot, the workers-lab group). Tokens: never.
4. **No student numbers** in any file. Students appear by name and GitHub username only.
5. **A student PR touches only `bots/<slug>/` and `reservations/<ID>.json`** (`WRK-xx` BGT207, `WPT-xx` MYO062; on the open tracks `WRK-30` and `WPT-20`, `<ID>-<github>.json`); `lab/` is instructor-owned. Engine fixes are separate PRs.
   `scripts/engine-guard.mjs` enforces this in CI.
6. **Run the checks** before committing: `npm run check` at the root (validate, secret scan, typecheck, tests,
   dry-run builds of the engine and every changed bot).
7. Commits follow [Conventional Commits](https://www.conventionalcommits.org/).
8. **Protect Cloudflare quotas (Serverless-first).** Never write per-request counters or rate limits to
   Cloudflare KV (1,000 writes/day limit); use D1 `counters` in Workers or `cache.incr()` + `schema.js` in
   `tgcloud/`. Catch refused KV writes, keep refreshed snapshots in D1, do not poll on short intervals, and keep CPU
   under 10 ms. Follow [`lat.md/limits.md`](lat.md/limits.md#quota--serverless-first-rules-mandatory).

## Standalone

workers-lab is a standalone repository. It does not depend on, link to or name any private repository, and
nothing in it may require access to one. Keep it that way in code, comments, docs and commit messages.
