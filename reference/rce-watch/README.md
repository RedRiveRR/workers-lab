# rce-watch (Cloudflare Worker)

**Android, iOS, Windows, macOS** zafiyetlerini ve **çok kritik RCE (Remote Code Execution)** açıklarını gerçek zamanlı/periyodik olarak takip edip **Telegram**'dan detaylı bildirim atan Cloudflare Worker.

## Takip Edilen Kaynaklar

1. **CVEProject `cvelistV5`** (GitHub Commits + `/webhooks/github` anlık push)
2. **Trickest CVE (`trickest/cve`)** (PoC eşleşmeleri + webhook)
3. **Nomi-sec `PoC-in-GitHub`** (Yeni GitHub PoC repoları + webhook)
4. **CISA KEV** (Aktif olarak sömürülen zafiyetler JSON akışı)
5. **GitHub Advisory Database** (`/advisories` REST API)
6. **OSV.dev** (Android, npm, PyPI, Go, Maven son kayıtları)
7. **Packet Storm Security** (Exploit & RCE RSS akışları)
8. **Vulners.com API** (Lucene RCE & platform sorgusu)
9. **VulDB** (API veya `rss.recent` fallback)
10. **GreyNoise API** (Canlı istismar/tarama yapan IP sinyalleri — `GREYNOISE_API_KEY` ile)
11. **Intruder `cvemon`** (Trending / aktif RCE akışı)
12. **SOCRadar Labs** (RSS akışı)
13. **OpenCVE** (`OPENCVE_URL` polling + `/webhooks/opencve` webhook)

## Kurulum

Worker adı `rce-watch-reference`: deploy, hesabınızda aynı adlı bir Worker varsa onun üzerine yazar.

```bash
cd reference/rce-watch
npm install
```

1. **KV Namespace oluşturun:**
   ```bash
   npx wrangler kv namespace create STATE
   ```
   Çıkan `id` değerini `wrangler.jsonc` içindeki `REPLACE_WITH_KV_ID` alanına yazın.

2. **Gizli anahtarları (secrets) tanımlayın:**
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   # Opsiyonel ama önerilen (GitHub API limiti için):
   npx wrangler secret put GITHUB_TOKEN
   # Opsiyonel diğer kaynaklar / güvenlik:
   npx wrangler secret put VULDB_API_KEY
   npx wrangler secret put VULNERS_API_KEY
   npx wrangler secret put GREYNOISE_API_KEY
   npx wrangler secret put ADMIN_TOKEN
   # webhook uçları için zorunlu: tanımlı değilse tüm webhook istekleri 401 alır
   npx wrangler secret put WEBHOOK_SECRET
   ```

3. **Test ve Deploy:**
   ```bash
   npm run check
   npm run deploy
   ```

## Endpoint'ler

- `GET /` — Sağlık kontrolü
- `GET /status` — Son çalışma özeti (`ADMIN_TOKEN` varsa `Authorization: Bearer ...` gerekir)
- `POST /run` — Tüm kaynakları manuel tetikle
- `POST /test-telegram` — Telegram bağlantısını test et
- `POST /webhooks/github` — `cvelistV5`, `trickest/cve`, `PoC-in-GitHub` için sıfır gecikmeli GitHub webhook
- `POST /webhooks/opencve` — OpenCVE webhook alıcısı
