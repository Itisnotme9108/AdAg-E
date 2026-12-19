# YourVideo Operations Runbook

## 1. Health & Readiness
- **Liveness:** `GET /health` → `{"status": "ok", "service": "yourvideo-control-plane"}`
- **Readiness:** `GET /ready` → verifies PostgreSQL (`SELECT 1`), Redis (`PING`), and Media Provider (`health_check()`). Returns `503` if any check fails.
- **Authenticated Status:** `GET /v1/health` → includes DB room/participant counts and provider latency/room count.
- **Prometheus Metrics:** `GET /metrics` (requires `X-Internal-Secret`; blocked on public ingress by Caddy):
  - `yourvideo_http_requests_total`
  - `yourvideo_active_rooms`
  - `yourvideo_joined_participants`
  - `yourvideo_webhook_deliveries_pending`
  - `yourvideo_webhook_deliveries_failed`

## 2. LiveKit Cloud Configuration & Webhook Setup
1. Provision a LiveKit Cloud project and generate an API key/secret pair.
2. Configure backend env vars (never client `VITE_*` vars):
   - `MEDIA_PROVIDER=livekit`
   - `LIVEKIT_URL=wss://<project>.livekit.cloud`
   - `LIVEKIT_API_KEY=<key>`
   - `LIVEKIT_API_SECRET=<secret>`
3. In LiveKit Cloud dashboard → Settings → Webhooks, register:
   `https://<your-api-domain>/v1/webhooks/livekit`
4. Verify with `GET /ready` (`media_provider.simulated == false`, `ok == true`).
5. Run the real integration probe:
   ```powershell
   cd control-plane
   $env:LIVEKIT_URL="wss://<project>.livekit.cloud"
   $env:LIVEKIT_API_KEY="<key>"
   $env:LIVEKIT_API_SECRET="<secret>"
   .\.venv\Scripts\python.exe -m pytest tests/test_livekit_cloud_integration.py -v
   ```

## 3. Reconciliation & Drift Recovery
Background reconciliation runs every 60 seconds and can be triggered manually:
```bash
curl -X POST http://127.0.0.1:8000/internal/v1/reconcile \
  -H "X-Internal-Secret: $INTERNAL_API_SECRET"
```
Safety guarantees:
- Expired rooms are marked `expired`, tokens revoked, and `close_room()` called on LiveKit.
- If LiveKit returns a transient API error, reconciliation **skips** that room and does **not** destructively close active sessions.
- Participants confirmed absent from LiveKit past `RECONCILE_STALE_SECONDS` have their sessions marked `reconcile_status="reconciled_drift"`, finalized idempotently, and usage recorded once.

## 4. Webhook Outbox Failures
- Failed outbound webhook deliveries retry with exponential backoff up to `MAX_DELIVERY_ATTEMPTS = 5`, then enter status `dead`.
- Inspect via `GET /v1/projects/{project_id}/webhooks/deliveries`.
- Redeliver manually via `POST /v1/projects/{project_id}/webhooks/deliveries/{delivery_id}/redeliver`.

## 5. Database Migrations & Backup
```powershell
cd control-plane
.\.venv\Scripts\python.exe -m alembic upgrade head
```
Backup/restore smoke test:
```powershell
powershell -ExecutionPolicy Bypass -File .\infra\scripts\backup-restore-check.ps1
```

## 6. Rotating Secrets & Revoking Access
- Rotate project `app_secret`: `POST /v1/projects/{project_id}/credentials/rotate`.
- Revoke leaked API key: `DELETE /v1/projects/{project_id}/api-keys/{key_id}`.
- Revoke participant token & disconnect active peer: `POST /v1/rooms/{room_id}/tokens/{token_id}/revoke?disconnect=true`.
- Immediately close compromised room: `POST /v1/rooms/{room_id}/close`.
