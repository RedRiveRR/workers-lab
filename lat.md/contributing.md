# Contributing

Students claim one task id, scaffold both runtimes, and submit a single pull
request with automated checks and a proof video.

## Workflow

Every student submission follows four steps from task reservation to proof video.

1. **Reserve:** open a `reserve: <ID>` PR adding `reservations/<ID>.json` (`WRK-xx` for BGT207, `WPT-xx` for MYO062). The own-idea tracks `WRK-30` and `WPT-20` are open to any number of students, one `<ID>-<github>.json` each. No student numbers are ever committed (KVKK: name and GitHub username only).
2. **Scaffold:** run `npm run new-bot -- <slug>` to create `bots/<slug>/workers/` and `bots/<slug>/tgcloud/`.
3. **Implement:** write the module, Turkish + English locales, `bot.json`, `README.md` (with Mermaid diagram and threat model) and unit tests.
4. **Verify:** run `npm run check` locally, deploy both bots with separate BotFather tokens, and record a 3–5 minute unlisted proof video showing both bots working, one refused/abuse case on each, Cloudflare logs and `tgcloud status`.

## PR boundaries

A student PR may touch only `bots/<slug>/` and `reservations/<ID>.json`.
Modifications to `workers-engine/`, `workers-engine-tgcloud/`, `lab/` or root
config are rejected by `engine-guard` in CI; engine improvements go in
separate PRs.
