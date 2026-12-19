# YourVideo — Observability Guide

Date: 2026-12-19

## Structured JSON Logging (`control-plane/app/logging_utils.py`)
Enabled by default (`STRUCTURED_LOGS=true`). Every log line emits compact JSON:
```json
{"timestamp":"2026-12-19T16:25:15.824312+00:00","level":"INFO","service":"yourvideo-control-plane","env":"development","logger":"yourvideo.main","message":"http_request","request_id":"...","operation":"POST /v1/rooms/.../close","result":"ok","duration_ms":19.72,"status_code":200}
```
- **Automatic secret redaction (`SecretRedactingFilter`):** masks `yvid_live_*`, `yvid_sec_*`, `Bearer <token>`, JWTs (`eyJ...`), and key/value patterns (`api_secret`, `password`, `signing_secret`, `pepper`, `token`).
- **Query params, auth headers, and request bodies are never logged.**
- **`X-Trace-Id`** is accepted/generated per request, attached to OpenTelemetry spans, echoed in response headers, and included in unhandled `500` error JSON.

## Health & Readiness Endpoints
| Endpoint | Auth | HTTP Status | Purpose |
| --- | --- | --- | --- |
| `GET /health` | Public | Always `200` if process alive | Container/orchestrator **liveness** probe |
| `GET /ready` | Public | `200` (`ready` or `degraded`), `503` (`not_ready` if PG/Redis down) | **Readiness** probe — separates core DB/Redis outage from external LiveKit Cloud outage |
| `GET /health/provider` | Public | `200` ok, `503` unavailable | Dedicated **LiveKit Cloud** reachability & auth probe (detects HTTP `401` explicitly) |
| `GET /v1/health` | JWT / API Key | `200` (`ok` or `degraded`) | Authenticated operational snapshot with DB room/participant counts |

## Prometheus Metrics (`GET /metrics`, requires `X-Internal-Secret`)
Blocked from public internet by Caddy (`403`). Exposes:
- `yourvideo_http_requests_total` (counter)
- `yourvideo_http_errors_total` (counter, HTTP >= 400)
- `yourvideo_http_request_duration_ms_sum` & `_count` (latency totals for average calculation)
- `yourvideo_room_create_failures_total` (counter)
- `yourvideo_token_issue_failures_total` (counter)
- `yourvideo_provider_errors_total` (counter)
- `yourvideo_webhook_failures_total` (counter)
- `yourvideo_db_up` (`1`/`0` gauge)
- `yourvideo_redis_up` (`1`/`0` gauge)
- `yourvideo_active_rooms` (gauge)
- `yourvideo_joined_participants` (gauge)
- `yourvideo_webhook_deliveries_pending` (gauge)
- `yourvideo_webhook_deliveries_failed` (gauge)

## Recommended Alerts (Staging / Production)
1. `yourvideo_db_up == 0` or `yourvideo_redis_up == 0` (critical — immediate page).
2. `/health/provider` returning `503` for >2 min (high — check LiveKit Cloud status & credentials).
3. `rate(yourvideo_http_errors_total[5m]) / rate(yourvideo_http_requests_total[5m]) > 0.05` (high).
4. `yourvideo_webhook_failures_total` spiking (warn — inspect signature/secret mismatch).
5. `yourvideo_webhook_deliveries_failed > 10` (warn — inspect dead-letter queue).
