# Group message cards

The hub posts to the `workers-lab` group as the main bot. These posts carry an image card:

| Post | Topic | Sound | Template | Plain text instead after |
|:--|:--|:--|:--|:--|
| pull request opened, reopened, ready, draft, closed | PRs & CI | silent | `pr`, or `reservation` for `reserve:` titles | 4 minutes |
| pull request merged, with the author's screenshots | Showcase | silent | `showcase` | 4 minutes |
| daily digest | Announcements | yes | `digest` | 1 hour |
| new actively exploited RCE (CISA KEV) | Security | yes | `alert` | 1 hour |

Other pull request actions (new commits, description edits, labels, assignees, reviews) post nothing. `/announce` stays
text only. CI results are not posted.

Every post ends with hashtags, under its text or its caption:

| Post | Tags |
|:--|:--|
| pull request | `#pr`, what happened (`#opened`, `#reopened`, `#ready`, `#draft`, `#closed`, `#merged`), `#reservation` or `#showcase`, then `#pr_55`, `#WRK_04`, `#by_<login>`, `#bot_<slug>` when known |
| daily digest | `#digest` |
| advisory | `#security #rce #CVE_2026_1234` |
| `/announce` | `#announce` |

## How a card is sent

A Worker has 10 ms of CPU on the free plan, too little to render a PNG. So:

1. The hub records the post in D1 (`hub_cards`) and queues the text version with a delay.
2. A pull request runs the empty [`cards-trigger.yml`](../../../.github/workflows/cards-trigger.yml); then
   [`cards.yml`](../../../.github/workflows/cards.yml) runs `send.mjs`, which asks `GET /m/hub/card` what waits, renders
   each card and `POST`s the PNG back.
3. The hub sends the card with its caption. The delayed text task then finds the post already sent.

The job authenticates with GitHub's identity token. The hub accepts only this repository's `cards.yml` on `master`, so
there is no secret to store and the bot token stays in Cloudflare.

A card is never lost to timing. GitHub starts scheduled workflows late at times, and holds a first-time contributor's
workflow until it is approved. The text goes out meanwhile; the next run sends the card silently and deletes the text.
An hourly catch-up run collects what is left, for up to 36 hours.

## Changing a card

`templates/*.svg` are the source; `{{prop}}` marks a value and `<g data-if="prop">` a part that disappears without one.
The renderer draws the shared background itself and supports only `rect`, `path` (M L H V Z), `g` transforms and
single-line `text` in JetBrains Mono.

```bash
pip install fonttools && python3 lab/hub/cards/build.py   # templates and font -> render/
node lab/hub/cards/sample.mjs .cache/cards               # preview with the values in cards.json
```

The font is JetBrains Mono, under the SIL Open Font License ([`fonts/`](fonts/)).

## Deploying

Apply the D1 migrations `0104_hub_cards.sql` and `0105_hub_cards_text.sql`, then deploy the hub. The workflow takes effect once it is on `master`.
