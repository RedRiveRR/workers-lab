# Security

Security controls are enforced by [[engine]] by default and extended by each
student module. Breaking any rule blocks acceptance.

## Webhook and admin authentication

Every inbound request is verified cryptographically; unconfigured secrets fail closed.

- **Webhook secret:** [[workers-engine/src/bot/webhook.ts]] verifies
  `X-Telegram-Bot-Api-Secret-Token` with constant-time `safeEqual`; an empty
  configured secret fails closed.
- **Admin routes:** [[workers-engine/src/engine/admin.ts#requireAdmin]] requires
  a Bearer `ADMIN_TOKEN` (empty = 401) and rate-limits failed attempts to
  10 tries per minute per IP (429).
- **Browser identity:** [[workers-engine/src/web/access.ts#accessEmail]] verifies
  Cloudflare Access JWTs (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`); unconfigured
  instances return 404 rather than trusting spoofable headers.
- **Owner-only vs per-chat admin:** `adminOnly()` (`getChatMember`) trusts admins of any group the bot is added to; bot-wide commands (`/broadcast`, `/announce`) MUST use `ownerOnly()` (`ADMIN_CHAT_IDS`). Also follow [[limits#Free Plan Limits#Quota & Serverless-first rules (mandatory)]].

## Edge guards and SSRF protection

[[workers-engine/src/edge/index.ts]] provides CIDR matching, fail-closed
firewall rule evaluation (`implicit-deny`), HMAC-SHA256 helpers and redacting
logging.

Modules that fetch external URLs must call
[[workers-engine/src/edge/url.ts#isPublicTarget]] and restrict requests to an
explicit allow-list. It refuses private, loopback, link-local and CGNAT addresses, also when an IPv6
literal carries one (IPv4-mapped, IPv4-compatible, NAT64, 6to4 and Teredo forms are unwrapped first), and
allows the same forms when the IPv4 address inside is public.

## Privacy and secret hygiene

Built-in commands and git rules keep user data minimal and credentials out of the repository.

- `/privacy` reports stored data from `basics` plus every module's `privacy` hook.
- `/forget` deletes user data across module `forget` hooks and core D1 tables.
- Tokens, `.dev.vars`, `.tgcloud/credentials` and Cloudflare `account_id` values
  never enter git; `BotApi` and loggers redact secrets automatically.
