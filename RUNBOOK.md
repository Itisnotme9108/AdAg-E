# YourVoice Operations Runbook

## 1. Service Architecture & Health Endpoints

| Service | Port | Liveness | Readiness | Metrics |
| --- | --- | --- | --- | --- |
| Control Plane (FastAPI) | `8000` | `GET /health` | `GET /ready` (PG + Redis) | `GET /metrics` (`X-Internal-Secret`) |
| Media Plane (mediasoup + WS) | `3001` | `GET /health` | `GET /ready` (Workers + Redis) | `GET /metrics/prometheus` (`X-Internal-Secret`) |
| AI Runtime (Python asyncio) | `8010` | `GET /health` | `GET /ready` | Reported to Control Plane `/internal/v1/agents/{id}/telemetry` |
| coturn TURN/STUN | `3478` / `5349` | UDP/TCP STUN binding | Relay allocation | coturn logs |

All internal endpoints (`/internal/*`, `/metrics*`) require `X-Internal-Secret` and must be blocked at the public reverse proxy (`infra/caddy/Caddyfile`).

---

## 2. Routine Operations

### Database Migrations (Alembic)
Always run migrations before rolling out new Control Plane replicas:
```bash
cd control-plane
alembic upgrade head
```
Rollback one revision if needed:
```bash
alembic downgrade -1
```

### Graceful Media Node Drain & Rolling Restart
1. Trigger drain on the retiring Media Plane node:
   ```bash
   curl -X POST http://127.0.0.1:3001/internal/drain -H "X-Internal-Secret: $INTERNAL_API_SECRET"
   ```
2. Node stops advertising itself for new rooms in Redis (`draining=1`), closes active peers cleanly, and flushes final usage telemetry.
3. Verify `activeRooms == 0` via `GET /metrics`, then stop the container (`stop_grace_period: 30s`).

---

## 3. Incident Playbooks

### A. Control Plane `/ready` Returns 503
1. Inspect `GET /v1/health` (with developer JWT/API key) to isolate `postgres` vs `redis` vs `media_plane`.
2. **PostgreSQL down:** Check DB container/disk/connections. Control Plane refuses traffic safely (`503`) rather than issuing unverified tokens.
3. **Redis down:** Check `redis` service. Note fail-safe behaviors:
   - Control Plane rate limiting automatically degrades to an in-process per-limiter fallback (no open bypass).
   - Room access token verification `/internal/v1/tokens/verify` fails closed (`valid: false`).
   - Presence/room-close events retry and run Control Plane reconciliation (`POST /internal/v1/reconcile`).

### B. mediasoup Worker Crash / Worker Loss
- `workerManager.ts` automatically logs an error, marks affected rooms `failed` (not stuck `active`), notifies Control Plane `/internal/v1/sessions/events`, and respawns replacement workers.
- SDK clients receive close/error events and trigger automatic exponential-backoff reconnect (`autoReconnect: true`).
- Run `POST /internal/v1/reconcile` if stale sessions remain open after an unclean node crash.

### C. TURN Connectivity Failures (WebRTC ICE Stuck)
1. Confirm UDP/TCP `3478` and relay range `49152-49252/udp` are open in security groups/firewall.
2. Verify `TURN_URLS`, `TURN_SHARED_SECRET` (must match coturn `static-auth-secret`), and `TURN_EXTERNAL_IP` / `MEDIASOUP_ANNOUNCED_IP` match the public IPv4.
3. Test forced relay connectivity using the Playground `Force TURN Relay` toggle or `node tests/e2e/verify-connectivity.mjs`.

### D. Webhook Delivery Failures / Backlog
- Outbox rows live in `webhook_deliveries` (`pending` → `delivered` / `failed` / `dead`).
- Inspect failures via `GET /v1/projects/{id}/webhooks/deliveries`.
- Replay any failed event via `POST /v1/projects/{id}/webhooks/deliveries/{delivery_id}/redeliver`.

### E. AI Agent Stuck / Provider Outage
- Active agents are auto-stopped on `idle_timeout_seconds`, room closure, or session reconciliation.
- Manual stop: `POST /v1/agents/stop` (`{"agent_id": "..."}` or `{"room_id": "..."}`).
- When upstream STT/LLM/TTS keys are absent or rate-limited, inspect `error_message` in `GET /v1/agents?room_id=...` and logs on `ai-runtime:8010`.

---

## 4. PostgreSQL Backup & Restore Verification

### Production Docker Backup (`pg_dump` custom format)
```bash
docker compose exec -T postgres pg_dump -U yourvoice -Fc yourvoice > "yourvoice-$(date +%Y%m%d-%H%M%S).dump"
```

### Restore Verification into Scratch Database
```bash
createdb -U yourvoice yourvoice_restore_test
pg_restore -U yourvoice -d yourvoice_restore_test --clean --if-exists yourvoice-YYYYMMDD.dump
psql -U yourvoice -d yourvoice_restore_test -c "SELECT version_num FROM alembic_version; SELECT count(*) FROM projects;"
dropdb -U yourvoice yourvoice_restore_test
```

### Automated Local Verification Script
Run:
```powershell
powershell -ExecutionPolicy Bypass -File infra/scripts/backup-restore-check.ps1
```
Uses native `pg_dump`/`pg_restore` when present, or a `psycopg` logical snapshot & isolated schema restore round-trip check when running against the portable local PostgreSQL runtime.
