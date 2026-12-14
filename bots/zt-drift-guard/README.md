# Zero Trust Drift Guard (`WRK-30`)

- **Course:** BGT207 Firewall Solutions — Original Vision ([proposal #30](https://github.com/keyvanarasteh/workers-lab/issues/30))
- **Author:** Ada Mert Kızılırmak ([@RedRiveRR](https://github.com/RedRiveRR))
- **Platforms:** Cloudflare Workers (`workers/`) + Telegram Serverless (`tgcloud/`)

## Problem

A Zero Trust firewall is a list of rules read top to bottom, plus a few account switches that decide whether the
rules run at all. The failures that hurt are not exotic; they are the ones the course calls *tuzak*:

| Trap | What happens |
|---|---|
| "Allow Secure Web Gateway to proxy traffic" is off | Every HTTP and L4 rule looks fine in the dashboard and never matches. |
| TLS decryption is off (no root certificate) | A rule on the URL path, method or body only ever sees the host name. |
| A catch-all block above an allow | The allow rule is dead, and you cut off your own traffic. |
| A rule below a catch-all, or a duplicate | It never decides anything. |
| Someone edits a rule or an Access app | Nobody notices until something breaks. |

Zero Trust Drift Guard is the bodyguard for these. It snapshots the account **read-only**, diffs every snapshot
against the last one, audits it for the traps above, and alerts the admin in Telegram with **Ack / Explain /
Remind in 1h** buttons. Its second half is a **rule simulator**: paste a candidate rule and see — before it is
deployed — whether it would be dead, whether it would kill rules below it, and which rule decides a sample
request before and after.

**Users:** the admin of a small Cloudflare Zero Trust account (the course's free plan, up to 50 users).

## Architecture

```mermaid
flowchart LR
  subgraph TG[Telegram]
    A[Admin]
    MA[Mini App]
  end

  subgraph W[Cloudflare Workers — workers/]
    WH[/tg/webhook<br/>engine: secret check, dedupe, rate limit/]
    CRON[[cron 0 */6 * * *]]
    SNAP[runSnapshot<br/>diff · audit · alerts]
    SIMW[simulate]
    Q[(Queue TASKS<br/>alert · remind +1h)]
    D1[(D1<br/>zt_snapshots · zt_alerts · zt_simulations)]
  end

  CF[(Cloudflare API<br/>read-only token)]

  subgraph S[Telegram Serverless — tgcloud/]
    H[handlers/<br/>/import /settings /posture /simulate]
    T[[tasks/reminder<br/>0 9 * * *]]
    EP[endpoints/<br/>posture · simulate · importRules]
    DB[(schema.js SQLite<br/>zt_rules · zt_simulations)]
  end

  CRON --> SNAP
  A -- /snapshot --> WH --> SNAP
  SNAP -- 4 GETs --> CF
  SNAP --> D1
  SNAP --> Q -- alerts with buttons --> A
  A -- /simulate --> WH --> SIMW --> D1

  A -- paste ruleset --> H --> DB
  MA --> EP --> DB
  T -- stale / open traps --> A
```

The two halves are two separate bots (Telegram allows one webhook per bot). Telegram Serverless has **no secrets**,
so it cannot hold a Cloudflare token: its half works on a ruleset the admin imports by hand (the API answer or a
JSON array) and on proxy / TLS settings the admin declares. Both halves share the same audit and simulator logic
(`workers/policy.ts` and its port `tgcloud/tgcloud/lib/policy.js`), and the tests check that they agree.

### What a snapshot reads

| API call (GET, `accounts/{id}/…`) | Used for |
|---|---|
| `gateway/rules` | name, action, enabled, precedence, filters, traffic / identity / device-posture expressions, and digests of `rule_settings` and `schedule` (a changed DNS override IP or schedule is drift) |
| `access/apps` | Access applications (name, domain, type) and a digest of each app's policy contents — rewriting a policy to allow everyone is drift even when the count stays the same |
| `devices/settings` | `gateway_proxy_enabled`, `gateway_udp_proxy_enabled` |
| `gateway/configuration` | `settings.tls_decrypt.enabled` |

Digests use sorted keys and ignore `created_at` / `updated_at`, so a save that changes nothing raises nothing. A path that fails is **carried over** from the previous snapshot instead of being read as "everything was
deleted", and the alert says which part was not readable. An unchanged posture adds no row.

## Commands

| Command | Half | What it does |
|---|---|---|
| `/connect` | Workers | Connection status (account id masked), last snapshot, score, open findings |
| `/snapshot` | Workers | Take a snapshot now (3 per hour: each is four API calls) |
| `/posture` | both | Current findings and score |
| `/alerts` | Workers | Open findings and changes, each with Ack / Explain / Remind in 1h |
| `/history` | Workers | Score history |
| `/simulate {json}` | both | Try a rule before deploying it |
| `/import [json]` | tgcloud | Import a ruleset (or use the Mini App for long ones) |
| `/settings proxy\|tls on\|off\|unknown` | tgcloud | Declare the two switches the audit depends on |
| `/rules` | tgcloud | The imported rules in evaluation order |
| `/privacy` · `/forget` | both | built in |

A simulation input:

```json
{"name": "Block all DNS", "action": "block", "filters": ["dns"], "precedence": 5,
 "sample": {"filter": "dns", "dns.fqdn": "intranet.example"}}
```

→ *It would make these rules dead: Allow office · Sample before: allow by "Allow office" · after: block by "Block all DNS"*.

### The expression subset

Rules are written in Cloudflare's wirefilter language. The bot parses and evaluates a subset: `and` `or` `not`
(and `&&` `||` `!`), parentheses, `==` `!=` `<` `<=` `>` `>=` (and `eq` `ne` …), `in {…}` with strings, numbers,
IPs and CIDRs, `matches` / `~`, `contains`, and bare boolean fields. Functions such as `any(...)` — common in
dashboard-built rules — and lists (`$uuid`) are **not** evaluated: the rule is reported as `UNPARSABLE` with
severity *info* (a limit of this bot, so it does **not** lower the score; check the rule by hand), and a
simulation that reaches such a rule says *cannot tell* instead of guessing. Gateway's default when no rule
matches is *allow*.

Rules are judged in Gateway's [order of enforcement](https://developers.cloudflare.com/cloudflare-one/traffic-controls/order-of-enforcement/):
for HTTP, Do Not Inspect first, then Isolate, then Allow / Block, each by precedence; DNS and network rules by
precedence. A rule counts as a catch-all only when its traffic, identity **and** device posture are all empty.

## Data Stored

Listed in [`bot.json`](bot.json) `dataStored`. Snapshots and the imported ruleset are **account configuration**
(rule names and expressions, app domains), not personal data; they are kept 30 days (the newest snapshot always
survives so the next diff has a base). Personal data is limited to who acknowledged an alert and who ran which
simulation (name and verdict only); `/forget` removes both, and on tgcloud also the ruleset the user imported.

No KV write happens per request, update or cron tick: de-duplication of alerts and the rate limits live in D1 on
Workers; on tgcloud the only `kv` writes are an import or a settings change by an admin.

## Threat Model

| Threat | Mitigation |
|---|---|
| The Cloudflare token leaks | Read-only token (Zero Trust: Read) as a Worker secret only. **It is never accepted in chat** (a chat would keep it in history), never logged — failed calls log only the path and error type — and never echoed: `/connect` masks the account id. `npm run scan-secrets` runs in CI. |
| The bot changes the firewall | It cannot: every API call is a GET, and the token has no write permission. |
| Alert spam / missed alerts | Findings are de-duplicated by fingerprint; a finding is announced once, marked resolved (and announced) when it disappears, and reopened if it comes back. |
| False "everything deleted" alarms | A failed API path is carried over from the last snapshot and flagged as partial. |
| Forged Telegram updates | Engine's constant-time webhook secret check; all commands, callbacks and the Mini App endpoint are admin-only (`ADMIN_CHAT_IDS` / tgcloud `admin:ids`). |
| Malicious rule text (from the API or pasted) | Treated as data: parsed by a bounded parser (4,000 chars), regexes validated, every value HTML-escaped; the Mini App uses `textContent`, never `innerHTML`. |
| CPU limit | Conditions are parsed and canonicalised once per rule; the pairwise check compares strings only (200 rules audit in about 2 ms locally). |
| Quota exhaustion | One cron every 6 hours (4 API calls each); manual snapshots limited to 3/hour per admin; imports 5/hour; alerts go through the queue in one message per run. |
| Wrong conclusions | The simulator refuses what it cannot evaluate; unreadable settings lower the score instead of being assumed on. |

## Run & Deploy

```bash
# Workers (Cloudflare account with 2FA). Create the token: My Profile → API Tokens → Custom →
# Account · Zero Trust · Read (nothing else).
cd bots/zt-drift-guard/workers
cp .dev.vars.example .dev.vars              # bot token, webhook secret, admin token, CF_API_TOKEN — never committed
npx wrangler d1 create zt-drift-guard       # put the id/name in wrangler.jsonc
npx wrangler kv namespace create zt-drift-guard-cache
npx wrangler queues create zt-drift-guard-tasks
npm run db:migrate:remote
npx wrangler secret put TELEGRAM_BOT_TOKEN  # and TELEGRAM_WEBHOOK_SECRET, ADMIN_TOKEN, CF_API_TOKEN
# set CF_ACCOUNT_ID and ADMIN_CHAT_IDS in wrangler.jsonc vars
npm run deploy

# Telegram Serverless (a second bot from BotFather)
cd bots/zt-drift-guard/tgcloud
npx tgcloud login
npx tgcloud push
npx tgcloud migrate
npx tgcloud run tasks/setup '{ adminIds: [YOUR_TELEGRAM_ID], appUrl: "https://app<id>.tgcloud.ai/" }'
npx tgcloud status
```

## Limits

- The audit knows the traps listed above; it is not a full wirefilter implementation. Shadowing is detected for
  catch-all rules and identical conditions, not for every logical subset.
- `rule_settings`, `schedule` and Access policy contents are compared as digests: the alert says *that* they changed, not how.
- Gateway lists (`$uuid`) are not resolved, so rules that use them are reported as not analysed.
- The tgcloud half audits what the admin imported and declared; it reminds daily when the import is a week old.
- Two cron triggers on Workers (`0 3 * * *` engine cleanup, `0 */6 * * *` snapshot) count toward the account's five.
