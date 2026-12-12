# Task Reservations

One file per claimed task: `reservations/<TASK-ID>.json` (for example `WRK-03.json` or `WPT-07.json`).

- `WRK-30` and `WPT-20` (your own idea) are open to everyone: add your GitHub username, `reservations/<TASK-ID>-<github>.json` (for example `WRK-30-octocat.json`). Every other task has one holder.
- `WRK-00` is reserved for the instructor's `rce-watch` example and cannot be claimed.
- Never include student numbers in reservation files (display name + GitHub username only).
- Open a `reserve: <TASK-ID>` PR that touches **only** `reservations/<TASK-ID>.json`.
- Files starting with `_` (like `_schema.json`) are ignored by validation and catalog scripts.
