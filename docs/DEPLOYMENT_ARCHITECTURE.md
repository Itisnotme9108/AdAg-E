# YourVideo — Deployment Architecture

Date: 2026-12-19

## Topology
```
[Browser / Mobile Clients]
   ├── HTTPS ──▶ Console UI (frontend/ static SPA on Caddy / CDN)
   ├── HTTPS ──▶ Playground UI (playground/ static SPA on Caddy / CDN)
   ├── HTTPS ──▶ Edge Reverse Proxy (Caddy TLS, blocks /internal/* & /metrics)
   │                └──▶ FastAPI Control Plane (:8000, non-root container)
   │                        ├── PostgreSQL 16 (managed, TLS, dedicated per env)
   │                        ├── Redis 7/8 (managed, TLS, prefix "yvid:")
   │                        └── LiveKit Cloud Server API (Twirp/HTTPS, backend-only creds)
   └── WSS/WebRTC ──▶ LiveKit Cloud (SFU, ICE/TURN, DTLS-SRTP)
```

## Environment Separation
| Environment | Env File Template | Database | Redis | LiveKit Cloud | Notes |
| --- | --- | --- | --- | --- | --- |
| Local dev | `.env.example` | Portable PG 16.6 (`yourvideo`) | Portable Redis 8.12.1 | `mock` or dev Cloud project | Windows PowerShell scripts |
| Staging | `.env.staging.example` | Managed/isolated `yourvideo_staging` | Isolated TLS Redis | Dedicated staging LiveKit project | `YOURVIDEO_ENV=staging` |
| Production | `.env.production.example` | Managed HA PG 16 (`sslmode=require`) | Managed HA TLS Redis | Dedicated prod LiveKit project | `YOURVIDEO_ENV=production`, strict startup validation |

## Key Container & Build Fixes (Phase 2)
- `control-plane/Dockerfile`: added missing `livekit-api>=2.0.0` and `opentelemetry-api>=1.28.0` (previously would crash on boot!), switched to unprivileged user `yourvideo`, added container `HEALTHCHECK` against `/health`, runs `alembic upgrade head && uvicorn app.main:app --host 0.0.0.0 --port 8000`.
- `playground/Dockerfile`: converted to multi-stage build (`node:22-bookworm-slim` builder → `caddy:2-alpine` static SPA server on `:5173`).
- `frontend/Dockerfile`: added multi-stage build (`node:22-bookworm-slim` → `caddy:2-alpine` static SPA server on `:5174`).
- `infra/caddy/Caddyfile`: enforces `request_body { max_size 2MB }`, security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Strict-Transport-Security`, strips `Server`), blocks `/internal/*` and `/metrics` with `403`, proxies `/health`, `/health/*`, `/ready`, `/v1/*`, `/docs*`, `/openapi.json`, `/redoc*`.

## Hosting Recommendations (No Paid Resources Created)
- **Control Plane:** Stateless container service (e.g., Render, Fly.io, AWS ECS Fargate, Cloud Run). Run 2+ replicas behind TLS; note `alembic upgrade head` should run as a pre-deploy job when scaling past 1 replica.
- **PostgreSQL 16 & Redis 7/8:** Managed services with automated daily backups and TLS, isolated per environment.
- **Frontend & Playground:** Static CDN/edge hosting (built via `npm run build` with public `VITE_API_BASE_URL` / `VITE_CONTROL_API_URL` only).
- **LiveKit Cloud:** Managed WebRTC SFU — separate staging and production projects; webhook URL pointing to `https://<api-domain>/v1/webhooks/livekit`.
