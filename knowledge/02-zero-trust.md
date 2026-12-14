# Zero Trust

> "Trust no one, verify every request by identity — not by network location."

## Why Location-Based Firewalls Fail

Classic firewalls trust traffic based on IP address or port ("inside the LAN = trusted"). Once an attacker enters via a forgotten port forward, leaked VPN credential, or DNS tunneling, lateral movement inside the network often goes unmonitored.

## Three Inspection Points + "Erase the Door"

Modern edge security inspects traffic at three layers before it ever reaches an application:

1. **Network (L3/L4):** ports and protocols bound to user identity, not static office IPs.
2. **DNS (before connection):** blocks malicious domains, categories, and DNS tunneling anomalies.
3. **HTTP (L7):** inspects request paths, headers, and payloads.

With **Cloudflare Tunnel (`cloudflared`)**, an origin service makes an outbound connection to the edge. There are **no open inbound ports** and no public origin IP to attack ("erase the door").

## Identity in `workers-lab`

- **Cloudflare Access (`accessEmail`):** verifies the signed `Cf-Access-Jwt-Assertion` JWT against `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. Returns `404` when Access is not configured. Every Access application has its own audience tag, so a second application needs its own setting: the hub's `/admin` checks `ACCESS_ADMIN_AUD`, not `ACCESS_AUD`.
- **Admin routes (`requireAdmin`):** require `Authorization: Bearer <ADMIN_TOKEN>` checked with `safeEqual` and rate-limited (10 attempts/min/IP → `429`).
- **Never trust unverified identity headers:** a Worker exposed directly to the internet must never trust `x-*-identity` headers unless a verified gateway strips and re-signs them.
