# 10 — Cloudflare Free Plan Limits

> **Türkçe özet:** Botlarınız ücretsiz Cloudflare planında çalışır. En sık takılacağınız sınırlar: istek
> başına **10 ms CPU**, günde **1.000 KV yazma**, istek başına **50 dış çağrı (subrequest)**, hesap başına
> **5 cron tetikleyici**. Günlük kotalar 00:00 UTC'de (TSİ 03:00) sıfırlanır; kota dolunca işlem **hata verir**.

Checked against Cloudflare's documentation on **12.12.2026**. Limits change: follow the source links before
relying on a number. "Daily" resets at 00:00 UTC. Quotas are **per account**, shared by every Worker in it.

## Workers
[limits](https://developers.cloudflare.com/workers/platform/limits/) · [pricing](https://developers.cloudflare.com/workers/platform/pricing/)

| What | Free |
|:--|:--|
| Requests | 100,000 / day, then error 1027 |
| CPU time per HTTP request and per cron run | **10 ms** (waiting on the network does not count) |
| Memory | 128 MB |
| Subrequests per invocation | 50 external; 1,000 to Cloudflare services |
| Simultaneous connections waiting for headers | 6 |
| Workers per account | 100 |
| **Cron Triggers per account** | **5** |
| Variables and secrets per Worker | 64, 5 KB each |
| Worker size / startup time | 64 MiB / 1 s |
| Request body (set by the zone's Free plan) | 100 MB |
| URL / request headers | 16 KB / 128 KB |
| `waitUntil()` after the response | 30 s |
| Cron and queue consumer wall time | 15 min |

## Static Assets
[billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)

- Asset requests are free and unlimited, **unless** `run_worker_first` sends them through the Worker.
- 20,000 files per version, 25 MiB per file.
- With [Workers Cache](https://developers.cloudflare.com/workers/cache/) enabled, static files and service-binding calls
  are billed as requests too.

## KV
[limits](https://developers.cloudflare.com/kv/platform/limits/) · [pricing](https://developers.cloudflare.com/kv/platform/pricing/)

| What | Free |
|:--|:--|
| Reads | 100,000 / day (a miss counts) |
| **Writes** | **1,000 / day** |
| Deletes, list requests | 1,000 / day each |
| Writes to one key | 1 / second |
| Storage | 1 GB |
| Namespaces | 1,000 |
| Key / value size | 512 B / 25 MiB |

## D1
[limits](https://developers.cloudflare.com/d1/platform/limits/) · [pricing](https://developers.cloudflare.com/d1/platform/pricing/)

| What | Free |
|:--|:--|
| Rows read / written | 5,000,000 / day · 100,000 / day (index writes count) |
| Databases | 10, at most 500 MB each, 5 GB in total |
| **Queries per invocation** | **50** (one `db.batch()` counts as one) |
| Row or value size / bound parameters / statement | 2 MB / 100 / 100 KB |
| Time Travel (restore) | 7 days |

## Queues
[pricing](https://developers.cloudflare.com/queues/platform/pricing/) · [limits](https://developers.cloudflare.com/queues/platform/limits/)

| What | Free |
|:--|:--|
| **Operations** | **10,000 / day** (one message ≈ 3: write, read, delete) |
| Message retention | 24 hours |
| Message size / consumer batch | 128 KB / 100 messages |
| Queues per account | 10,000 |

## Logs (Workers Logs, `observability`)
[pricing](https://developers.cloudflare.com/observability/pricing/), in force since 1 December 2026

- 0.5 GB ingested per day, kept 7 days. After the daily limit, new logs are dropped.
- Nothing is stored unless `observability.enabled` is set.

## Zero Trust / Access
[plans](https://www.cloudflare.com/plans/sase-zero-trust/) · [account limits](https://developers.cloudflare.com/cloudflare-one/account-limits/) · [seats](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/)

| What | Free |
|:--|:--|
| **Users (seats)** | **50**. Each person who signs in uses a seat until removed or expired; service tokens do not |
| Access logs | 24 hours |
| Access applications / service tokens | 500 / 50 |

## DNS, domains, certificates
[records](https://developers.cloudflare.com/dns/manage-dns-records/) · [custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) · [Universal SSL](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/)

- 200 DNS records per zone (1,000 for zones created before 1 September 2024).
- A custom domain creates its DNS record and certificate. It cannot sit on an existing CNAME.
- Universal SSL covers the apex and one level of subdomain.

## Only if your idea uses them

| Product | Free | Source |
|:--|:--|:--|
| Durable Objects (SQLite only) | 100,000 requests and 13,000 GB-s / day; 5 M rows read, 100,000 written / day; 5 GB | [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| Workers AI | 10,000 Neurons / day | [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| R2 (Standard) | 10 GB-month; 1 M class A and 10 M class B operations / month; no egress fee | [pricing](https://developers.cloudflare.com/r2/pricing/) |

## Other services
None of these are used by the engine or the hub. Check the source before building on one, and note that
`npm run usage` does not report them.

| Product | Free | Source |
|:--|:--|:--|
| Workflows | instances share the 100,000 Workers requests / day; 100 running at once; 100 created / s; 100 MB state per instance, kept 3 days | [limits](https://developers.cloudflare.com/workflows/reference/limits/) |
| Pages | 500 builds / month, 1 at a time, 20 min each; 20,000 files per site; 100 custom domains per project; Functions count as Workers requests | [limits](https://developers.cloudflare.com/pages/platform/limits/) |
| Workers Builds | 3,000 build minutes / month, 1 at a time, 20 min each | [limits](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/) |
| Hyperdrive | 100,000 database queries / day; 10 databases; about 20 origin connections each | [pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/) |
| Vectorize | 30 M queried vector dimensions / month; 5 M stored; 100 indexes; 1,536 dimensions per vector | [pricing](https://developers.cloudflare.com/vectorize/platform/pricing/) |
| AI Search | 100 instances; 100,000 files per instance | [limits](https://developers.cloudflare.com/ai-search/platform/limits-pricing/) |
| AI Gateway | 10 gateways; logs follow Workers Logs, or 100,000 stored for gateways from before 24 September 2026 | [limits](https://developers.cloudflare.com/ai-gateway/reference/limits/) |
| Browser Run | 10 browser minutes / day; 3 browsers at once; 1 new every 20 s; 1 quick action every 10 s; 5 crawl jobs / day of 100 pages | [limits](https://developers.cloudflare.com/browser-run/limits/) |
| Analytics Engine | 100,000 data points and 10,000 read queries / day; 250 points per invocation | [pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/) |
| Images | 5,000 unique transformations / month; no image storage | [pricing](https://developers.cloudflare.com/images/pricing/) |
| Email Routing | 200 rules per domain; 200 destination addresses; 25 MiB per message | [limits](https://developers.cloudflare.com/email-service/platform/limits/) |
| Turnstile | 20 widgets | [plans](https://developers.cloudflare.com/turnstile/plans/) |
| Tunnel | 1,000 tunnels | [pricing](https://developers.cloudflare.com/tunnel/features/tunnels-for-platforms/) |

Workers AI also limits request rates (text generation: 300 a minute), and some models need the paid plan
([limits](https://developers.cloudflare.com/workers-ai/platform/limits/)).

## Where this repository meets these limits

| Limit | Where | What happens | What to do |
|:--|:--|:--|:--|
| KV 1,000 writes/day | `rce-watch` cache and seen marks; the engine keeps update de-duplication and rate limits in D1 | A refused write throws unless it is caught | Guard every `put`; keep anything written per request, update or refresh in D1 |
| 5 cron triggers/account | Each bot's `triggers.crons` | Deploy is rejected with error 10072 | Use one expression and dispatch by hour, as the hub does |
| 10 ms CPU | `rce-watch` parses CISA's KEV feed (about 1.9 MB) | About 3 ms on a laptop; **not yet measured on Cloudflare** | After a cron run, check the logs for "exceeded CPU" |
| 50 subrequests | `rce-watch` `sendAlert` sends to every subscriber in one run | Fails beyond roughly 45 chats | Send in batches that re-enqueue, as `broadcast` does (25) |
| 100,000 requests/day | `run_worker_first: true` in the bot templates | Every Mini App file counts as a request | `/tg/app/*` runs the Worker either way, to add headers; free files need a matching asset path and no `run_worker_first` |
| Logs | `observability` is on for the hub and the templates | 0.5 GB a day, kept 7 days | Never log tokens or whole updates |
| 50 Access users | PIN sign-in for the school domain | Student 51 cannot sign in; BGT207 and MYO062 together may pass 50 | Turn on seat expiration, or keep students on Telegram sign-in |

## Rules that keep a bot inside the limits

1. **KV:** no write per request, update or tick. Catch a refused write. State that changes often belongs in D1.
2. **Requests:** static files are free only when no Worker code runs for them. Service-binding calls are not billed.
3. **Polling:** long intervals, batched calls, nothing while the page is hidden. A `* * * * *` cron is 1,440 runs a day.
4. **CPU:** after deploying, check the p99 of new cron, queue and parsing paths against 10 ms.
5. **Telegram Serverless:** use it when the bot keeps every feature: no secrets, no inbound webhooks, tasks run at most
   once, and one bot cannot receive updates on both platforms. See [11](11-telegram-serverless-limits.md).

## Checking your usage

`npm run usage` prints today's usage against these limits, with a warning from 70 % and critical from 90 %. It
needs `CF_ACCOUNT_ID` and `CF_ANALYTICS_TOKEN` (an API token with **Account Analytics: Read**) in the environment.
The Workers request figure also counts service-binding calls, which are not billed. Nothing runs it on a schedule. It does not cover cron triggers, logs, R2 or DNS records, and seats need a token
that may also read Access users.
