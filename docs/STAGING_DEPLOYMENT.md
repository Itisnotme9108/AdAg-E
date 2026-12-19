# YourVideo — Free-Tier Staging Deployment Runbook

Date: 2026-12-19
Branch: `staging-deploy` (do NOT push directly to `main` without explicit approval)

## Provisioned / Prepared Free-Tier Staging Resources
| Component | Provider | Resource / Site | Plan | Public URL |
| --- | --- | --- | --- | --- |
| Developer Console (`frontend/`) | Netlify | `yourvideo-staging-console` (`baffcdab-90d3-44a9-9ba2-c669768736f1`) | `free` (`nf_team_dev`) | `https://yourvideo-staging-console.netlify.app` |
| Developer Playground (`playground/`) | Netlify | `yourvideo-staging-playground` (`9f0b82ec-b736-4aa0-99e2-55e9793b7f9d`) | `free` (`nf_team_dev`) | `https://yourvideo-staging-playground.netlify.app` |
| Control Plane API | Render (`render.yaml`) | `yourvideo-staging-api` (Docker, `control-plane/Dockerfile`) | `free` | Pending Render Blueprint apply |
| Staging PostgreSQL 16 | Render (`render.yaml`) | `yourvideo-staging-db` (`yourvideo_staging`) | `free` (**expires in 30 days**) | Internal private network |
| Staging Key Value (Redis-compatible) | Render (`render.yaml`) | `yourvideo-staging-redis` (`maxmemoryPolicy: allkeys-lru`) | `free` (25 MB, ephemeral) | Internal private network |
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

## Step-by-Step Activation
1. **Render Blueprint (`staging-deploy` branch):** Create a Blueprint pointing at `https://github.com/Itisnotme9108/AdAg-E`, branch `staging-deploy`, file `render.yaml`. Confirm **all 3 resources display `$0 / Free`**. Fill `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` when prompted (never commit secrets).
2. **Netlify Static Deploys:** Once Render gives the live HTTPS URL (`https://<api>.onrender.com`), set:
   - `yourvideo-staging-console`: `VITE_API_BASE_URL=https://<api>.onrender.com`
   - `yourvideo-staging-playground`: `VITE_CONTROL_API_URL=https://<api>.onrender.com`
   and deploy `frontend/dist` & `playground/dist` to their respective Netlify sites.
3. **LiveKit Cloud Webhook:** In LiveKit Cloud → **Settings → Webhooks** → Add webhook → `https://<api>.onrender.com/v1/webhooks/livekit` using the same project API key.
4. **Verify Staging Live:**
   - `GET https://<api>.onrender.com/health` → `200 ok`
   - `GET https://<api>.onrender.com/ready` → `200 {"status":"ready","core_ready":true,"postgres":{"ok":true},"redis":{"ok":true}}`
   - `GET https://<api>.onrender.com/health/provider` → `200 {"status":"ok","provider":"livekit","simulated":false}`
   - Trigger real room join/leave and confirm rows in `provider_webhook_events` + `usage_records`.
   - Open both Netlify HTTPS URLs and run Playwright E2E against staging.
