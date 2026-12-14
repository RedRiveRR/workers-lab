# Scope Sentinel (`WPT-20`)

- **Course:** MYO062 İleri Sızma Testi — Original Pentest Vision ([proposal #29](https://github.com/keyvanarasteh/workers-lab/issues/29))
- **Author:** Ada Mert Kızılırmak ([@RedRiveRR](https://github.com/RedRiveRR))
- **Platforms:** Cloudflare Workers (`workers/`) + Telegram Serverless (`tgcloud/`)

## Problem

A pentest is only legal inside its authorization. In practice the scope lives in a PDF signed at kickoff, and
the team works from memory: a new subdomain appears under the client's domain halfway through the test, a blind
SSRF payload calls back from a host nobody remembers authorizing, or a finding is written up against a machine
that was never in scope. Each of these is how a test turns into an incident.

Scope Sentinel makes the scope a live, enforced allow-list instead of a document. **Every** feature that
touches a target asks one gate first — `isInScope()` — and the gate fails closed: an empty scope matches
nothing. On top of the gate it gives a small team the tools an engagement needs:

| Feature | What it does |
|---|---|
| Engagements & RoE | Open an engagement under an internal label, write its rules of engagement, close it. |
| Scope allow-list | Exact domains, `*.wildcards`, and CIDRs (no wider than /8 or /16 for IPv6). |
| `/check` | "May I touch this?" — answered from the allow-list, and the question itself is audited. |
| OOB canaries (Workers) | Per-engagement random callback URLs for authorized blind SSRF/XSS lab testing; each hit is attributed to the host the payload was planted on and flagged if that host is out of scope. |
| os-lab bridge (Workers) | The tester's own lab VMs post HMAC-signed, passive run summaries and findings; reports about out-of-scope targets are refused. |
| **Scope drift** | Twice a day, public Certificate Transparency logs are read for the root domains in scope. The first sweep of each root is a baseline (stored in full, and marked done even when it finds nothing); any later name that is *not* in scope is raised as drift **before** anyone touches it, with Ack / Add-to-scope / Ignore buttons. |
| Findings & report | Findings can only be recorded against in-scope targets; `/report` produces a sanitized plain-text report. |
| Mini App | A dashboard of engagements, scope, finding counts by severity and open drift (admins only). |

**Users:** a pentest team lead (the bot's admin) and the testers they add as admins.

## Architecture

```mermaid
flowchart LR
  subgraph TG[Telegram]
    A[Admin / tester]
    MA[Mini App]
  end

  subgraph W[Cloudflare Workers — workers/]
    WH[/tg/webhook<br/>engine: secret check, dedupe, rate limit/]
    GATE{{isInScope<br/>fail closed}}
    OOB[/m/scope-sentinel/o/:token<br/>OOB canary/]
    ING[/m/scope-sentinel/ingest<br/>HMAC + 5 min window/]
    CRON[[cron 0 */12 * * *]]
    Q[(Queue TASKS<br/>ctSweep · alert)]
    D1[(D1<br/>ss_* tables + audit)]
  end

  subgraph S[Telegram Serverless — tgcloud/]
    H[handlers/ message, callback_query]
    SG{{isInScope<br/>fail closed}}
    T[[tasks/driftSweep<br/>30 */12 * * *]]
    EP[endpoints/overview]
    DB[(schema.js SQLite)]
  end

  VM[os-lab VM<br/>student's own lab] -- signed summary --> ING
  Victim[In-scope lab target] -. blind payload calls back .-> OOB
  CT[(crt.sh<br/>public CT logs)]

  A --> WH --> GATE --> D1
  OOB --> GATE
  ING --> GATE
  CRON --> Q --> CT
  Q --> D1
  Q -- alerts --> A

  A --> H --> SG --> DB
  T --> CT
  T --> DB
  MA --> EP --> DB
```

The two halves are two separate bots (Telegram allows one webhook per bot) built on the same idea. Features
that need a secret or an inbound HTTP endpoint — OOB callbacks and the HMAC-signed VM bridge — exist only on
Workers, because Telegram Serverless has neither secrets nor inbound webhooks.

## Rules of Engagement

This section is binding for anyone running the bot.

**In scope**

- Only the entries an admin adds with `/scope_add` to an **active** engagement, and only while it is active.
- Active testing (scanning, exploitation, brute force) only from the tester's **own os-lab VMs** against
  **lab targets they own** or that the client authorized in writing. The bot itself never does any of it.

**Never touched**

- Nothing outside the allow-list. An empty allow-list means *nothing* is in scope.
- The bot sends **no packet to any target**: no port scan, no brute force, no exploit, no flood, from Workers
  or from tgcloud. Its only outbound reads are public Certificate Transparency records (`crt.sh`) and the
  Telegram Bot API.
- CIDRs wider than /8 (IPv4) or /16 (IPv6) are refused as an authorization.
- Names found in CT logs are *candidates*, not targets: they are listed as drift until an admin adds them.

**Findings: storage, protection, reporting**

- Every command is admin-only (`ADMIN_CHAT_IDS` on Workers, `admin:ids` on tgcloud). Alerts go to admins in
  private chat, never to a group. The Mini App returns nothing to non-admins.
- OOB hits store the source IP only as a token-salted SHA-256 prefix.
- `/forget` deletes every engagement the user opened with everything under it, and their audit lines.
  Callback hits are kept 30 days, the audit log 90 days, and a closed engagement is deleted in full after 30.
- `/report` produces a plain-text report with the internal label only — no client legal name, no raw IPs.

## Commands

| Command | Example |
|---|---|
| `/engage <label>` | `/engage Acme web app Q4` |
| `/engagements` | list with scope / findings / drift counts |
| `/roe <id> [text]` | show or write the rules of engagement |
| `/scope <id>` · `/scope_add <id> <entry…>` · `/scope_rm <id> <entry>` | `/scope_add 1 www.example.com *.api.example.com 192.168.56.0/24` |
| `/check <id> <host\|ip\|url>` | `/check 1 https://dev.example.com/login` → ⛔ |
| `/oob <id> [label]` | Workers only: a canary URL; append `?from=<planted host>` |
| `/hits <id>` | Workers only: latest callbacks |
| `/drift <id>` | open drift, each with Ack / Add to scope / Ignore |
| `/finding <id> <severity> <target> \| <title>` | `/finding 1 high www.example.com \| Stored XSS in profile` |
| `/report <id>` | sanitized report |
| `/privacy` · `/forget` | built in (engine) |

## os-lab VM bridge (Workers)

`POST /m/scope-sentinel/ingest` with

```
X-SS-Timestamp: <unix seconds>
X-SS-Signature: hex(HMAC-SHA256(INGEST_SECRET, "<timestamp>.<raw body>"))

{"engagement": 1, "vm": "kali-01", "event": "finding", "target": "192.168.56.10",
 "summary": "OpenSSH 7.2 on 22/tcp", "severity": "medium"}
```

`event` is `started`, `finished`, `failed` or `finding`. Unsigned, stale (> 5 min) or wrongly signed requests
get 401, an unset `INGEST_SECRET` closes the endpoint (503), and a target outside the engagement's scope gets 403
and an audit line. A sender in bash:

```bash
body='{"engagement":1,"vm":"kali-01","event":"finished","target":"192.168.56.10","summary":"nmap -sV done"}'
ts=$(date +%s)
sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$INGEST_SECRET" -hex | awk '{print $NF}')
curl -sS -X POST "$PUBLIC_URL/m/scope-sentinel/ingest" \
  -H "X-SS-Timestamp: $ts" -H "X-SS-Signature: $sig" -H 'content-type: application/json' -d "$body"
```

## Data Stored

Everything is listed in [`bot.json`](bot.json) `dataStored`. In short: engagements, scope entries, OOB tokens
and minimized hits, drift names, findings and an audit log — all keyed by engagement, all deleted by `/forget`
or retention. No KV write happens per request, update or cron tick (the free plan allows 1,000 KV writes a day):
rate limits use D1 counters on Workers and `cache.incr` on tgcloud; the only tgcloud `kv` write is the CT sweep
cursor, once per run.

## Threat Model

| Threat | Mitigation |
|---|---|
| Testing a host that was never authorized | One `isInScope()` gate on `/check`, `/finding`, OOB attribution, VM ingest and the drift sweep; empty scope = nothing; tests prove each path. |
| Scope creep from newly issued certificates | CT drift sweep raises unauthorized names before they are touched; adding one to scope is an explicit, audited admin action. |
| Forged or replayed webhook / VM report | Engine verifies Telegram's secret token; ingest needs a fresh HMAC (constant-time compare, 5-minute window), and each accepted signature is remembered so a captured request cannot be replayed (409). |
| OOB endpoint used to enumerate tokens or flood alerts | 128-bit random tokens; every refusal is the same bare 404; per-source D1 rate limit (30/min); at most 5 Telegram alerts per token per 10 minutes — later hits are still recorded and listed by `/hits`. |
| Confidential findings leaking | Admin-only commands, callbacks and Mini App endpoint; alerts only to admins' private chats; hashed IPs. |
| Abuse / runaway actions | Per-user rate limit on target actions (20/min); per-VM limit on ingest (60/min); every target action is audited (who, what, target, when) — including rejections. |
| Malicious or huge CT data | Feed text is parsed as untrusted data, validated as hostnames, capped (500 names) and HTML-escaped. On Workers the answer is read in chunks and the download stops at 512 KB, so parsing stays within the free CPU budget. |
| Secrets in the repository | Only `.dev.vars.example` placeholders are committed; `npm run scan-secrets` runs in CI. |

## Run & Deploy

```bash
# Workers (needs a Cloudflare account with 2FA)
cd bots/scope-sentinel/workers
cp .dev.vars.example .dev.vars          # bot token, webhook secret, admin token, INGEST_SECRET — never committed
npx wrangler d1 create scope-sentinel   # then put the id/name in wrangler.jsonc
npx wrangler kv namespace create scope-sentinel-cache
npx wrangler queues create scope-sentinel-tasks
npm run db:migrate:remote
npx wrangler secret put TELEGRAM_BOT_TOKEN   # and TELEGRAM_WEBHOOK_SECRET, ADMIN_TOKEN, INGEST_SECRET
npm run deploy

# Telegram Serverless (a second bot from BotFather)
cd bots/scope-sentinel/tgcloud
npx tgcloud login
npx tgcloud push
npx tgcloud migrate
npx tgcloud run tasks/setup '{ adminIds: [YOUR_TELEGRAM_ID], appUrl: "https://app<id>.tgcloud.ai/" }'
npx tgcloud status
```

## Limits

- CT coverage is only as good as `crt.sh`; on Workers a root whose answer is over 512 KB is skipped and audited. Workers
  sweeps at most 20 roots per run, tgcloud 5 per run (rotating).
- The registrable-domain guess uses a short list of two-level suffixes (`com.tr`, `co.uk`, …), not the full
  Public Suffix List.
- OOB hits only see what reaches the Worker over HTTP(S); DNS-only callbacks are out of scope for this bot.
- The tgcloud half has no OOB endpoint and no VM bridge: Telegram Serverless has no secrets and no inbound
  webhooks.
- Two cron triggers on Workers (`0 3 * * *` engine cleanup, `0 */12 * * *` drift) count toward the account's five.
