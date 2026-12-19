# YourVideo — Free-Tier Staging Deployment Runbook

Date: 2026-12-19
Branch: `staging-deploy` (do NOT push directly to `main` without explicit approval)

## Provisioned / Prepared Free-Tier Staging Resources
| Component | Provider | Resource / Site | Plan | Public URL |
| --- | --- | --- | --- | --- |
| Developer Console (`frontend/`) | Netlify | `yourvideo-staging-console` (`baffcdab-90d3-44a9-9ba2-c669768736f1`) | `free` (`nf_team_dev`) | `https://yourvideo-staging-console.netlify.app` |
| Developer Playground (`playground/`) | Netlify | `yourvideo-staging-playground` (`9f0b82ec-b736-4aa0-99e2-55e9793b7f9d`) | `free` (`nf_team_dev`) | `https://yourvideo-staging-playground.netlify.app` |
| Control Plane API | Render (`render.yaml`) | `yourvideo-staging-api` (Docker, `control-plane/Dockerfile`) | `free` | `https://yourvideo-staging-api.onrender.com` (**LIVE**) |
| Staging PostgreSQL 16 | Render (`render.yaml`) | `yourvideo-staging-db` (`yourvideo_staging`) | `free` (**expires in 30 days**) | Internal private network (**Connected**) |
| Staging Key Value (Redis-compatible) | Render (`render.yaml`) | `yourvideo-staging-redis` (`maxmemoryPolicy: allkeys-lru`) | `free` (25 MB, ephemeral) | Internal private network (**Connected**) |
| Media SFU | LiveKit Cloud | Existing dev/staging project | Existing plan | `wss://<project>.livekit.cloud` |

No paid resources were created or upgraded.

## Render Free Key Value Compatibility (Verified)
- Render free Key Value provides **25 MB RAM, 50 max connections, and ephemeral (non-persistent) storage**.
- Audited all `get_redis()` usages in `control-plane/app/`:
  - `yvid:ratelimit:<scope>:<ip>:<bucket>` (`TTL 65s`) — ephemeral rate-limit counter with in-process fallback.
  - `yvid:authfail:<ip>:<bucket>` (`TTL 65s`) — ephemeral brute-force protection counter with in-process fallback.
  - `yvid:revoked_jti:<jti>` (`TTL <= 86400s`) — fast-path cache hint; authoritative token revocation lives in PostgreSQL (`access_tokens.revoked_at`) and active LiveKit `remove_participant()`.
- `render.yaml` caps `REDIS_MAX_CONNECTIONS=10` and `DB_POOL_SIZE=5` / `DB_MAX_OVERFLOW=5` and sets `maxmemoryPolicy: allkeys-lru` so free-tier connection/memory limits are respected even during overlapping deploys.

## Render Free PostgreSQL 30-Day Expiration & Export Procedure
> **Important:** Render deletes free PostgreSQL instances **30 days after creation**. Treat `yourvideo-staging-db` strictly as temporary staging storage with zero real customer data.

### Export Before Expiry
1. Using native `pg_dump` (from Render Dashboard → `yourvideo-staging-db` → **External Database URL**):
   ```bash
   pg_dump "$EXTERNAL_DATABASE_URL" -Fc -f "yourvideo_staging_$(date +%Y%m%d).dump"
   ```
2. Restore into a fresh database:
   ```bash
   pg_restore --no-owner --no-privileges -d "$NEW_DATABASE_URL" "yourvideo_staging_YYYYMMDD.dump"
   ```
3. Logical JSON verification without `pg_dump`: run `infra/scripts/backup-restore-check.ps1` with `$env:DATABASE_URL` set.

## Live Verification Status (2026-12-19)
- `GET https://yourvideo-staging-api.onrender.com/health` → **`200 ok`**
- `GET https://yourvideo-staging-api.onrender.com/ready` → **`200 ready`** (`postgres.ok: true`, `redis.ok: true`, `media_provider: livekit`, `simulated: false`, `latency_ms: 93`)
- `GET https://yourvideo-staging-api.onrender.com/health/provider` → **`200 ok`** (`livekit`, `latency_ms: 89`)
- Security smoke: `/metrics` → `401`, `/internal/v1/reconcile` → `401`, invalid webhook → `401`, `HSTS` present, CORS allows both Netlify HTTPS origins and rejects untrusted origins.
- Netlify HTTPS checks: Console (`/`, `/login`) → `200`, Playground (`/`) → `200`.
- Full Playwright E2E against live public staging (`yourvideo-e2e.spec.ts` + `livekit-screen-and-recovery.spec.ts`): **7 passed in `1.2m` (exit `0`)**.
- **Real inbound LiveKit Cloud webhooks (`POST /v1/webhooks/livekit`) — VERIFIED:**
  - `room_started` → created `RoomSession` (`session_count: 1`) immediately on `POST /v1/rooms`.
  - `participant_joined` → transitioned `invited` → `joined` (`joined_at: 2026-12-19T17:30:10Z`).
  - `track_published` → recorded `published_media_types: ["microphone", "camera"]`.
  - `participant_left` (no API `/leave` call!) → transitioned `joined` → `left` (`left_at: 2026-12-19T17:30:20Z`), created `UsageRecord` (`record_count: 1`, `total_duration_seconds: 10`, zero fabricated byte metrics).
  - Temporary room closed and temporary API key revoked afterward.
- **Pending manual validation:** physical microphone/camera hardware & OS desktop screen-picker dialog (see checklist in [END_TO_END_TEST_REPORT.md](./END_TO_END_TEST_REPORT.md)).
