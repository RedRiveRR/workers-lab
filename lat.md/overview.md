# Overview

`workers-lab` ships a tested Cloudflare Workers bot engine and a matching
Telegram Serverless layout so students focus on security logic instead of
webhook plumbing.

## Dual-platform model

Every submission (`bots/<slug>/`) implements one idea on two runtimes:

- **Cloudflare Workers** (`bots/<slug>/workers/`) — a module plugged into
  [[engine]] via [[workers-engine/src/engine/worker.ts#createWorker]].
- **Telegram Serverless** (`bots/<slug>/tgcloud/`) — the same commands and
  background work on [[tgcloud]].

Using two separate BotFather tokens keeps the two webhooks independent.

## Repository layout

Top-level directories separate the immutable engines from student bots, references, schemas and lab infrastructure.

- `workers-engine/` — bot-agnostic Cloudflare Workers engine (students do not edit).
- `workers-engine-tgcloud/` — shared Telegram Serverless library and test fakes.
- `bots/<slug>/` — student submissions (`workers/` + `tgcloud/` + `bot.json` + `README.md`).
- `reference/` — sanitized reference Workers such as `rce-watch` and `gateway`. The `rce-watch` copy deploys as
  `rce-watch-reference`, so it cannot replace another Worker named `rce-watch`.
- `lab/` — instructor-owned lab hub (`workers.qrofessor.com`).
- `reservations/`, `tasks/`, `schema/`, `scripts/`, `knowledge/` — task claims, catalog, schemas, checks and guides.

## Standalone rule

`workers-lab` is a standalone Apache-2.0 repository. It never references or
depends on any private repository, and all configuration uses placeholders
outside `bots/<slug>/` and `lab/`.
