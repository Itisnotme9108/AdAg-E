# YourVideo Control Plane API Reference

Base URL: `http://127.0.0.1:8000` (interactive OpenAPI at `/docs`).

Authentication:
- **Developer User JWT:** `Authorization: Bearer <jwt>`
- **Project API Key (server-side):** `X-API-Key: yvid_live_...`
- **Internal Service Secret:** `X-Internal-Secret: <INTERNAL_API_SECRET>`

---

## Auth (`/v1/auth`)
- `POST /v1/auth/register` — Register developer account (`201`).
- `POST /v1/auth/login` — Authenticate and receive JWT (`200`).
- `GET /v1/auth/me` — Current developer profile (`200`).

## Projects & API Keys (`/v1/projects`)
- `POST /v1/projects` — Create isolated project (`yvid_app_*`, `201`).
- `GET /v1/projects` — List owned projects (or API key's project).
- `GET /v1/projects/{project_id}` — Retrieve project details.
- `POST /v1/projects/{project_id}/credentials/rotate` — Rotate `app_secret` (`yvid_sec_*`, JWT required).
- `POST /v1/projects/{project_id}/api-keys` — Create hashed API key (`yvid_live_*`, JWT required, `201`).
- `GET /v1/projects/{project_id}/api-keys` — List API key metadata (never returns plaintext).
- `DELETE /v1/projects/{project_id}/api-keys/{key_id}` — Revoke API key.
- `GET /v1/projects/{project_id}/rooms` — List project rooms.
- `GET /v1/projects/{project_id}/sessions` — List project room sessions.
- `GET /v1/projects/{project_id}/usage` — Aggregate project usage.

## Rooms, Participants & Tokens (`/v1/rooms`)
- `POST /v1/rooms` (`201`):
  ```json
  {
    "external_name": "standup-1",
    "max_participants": 16,
    "media_config": { "audio": true, "video": true, "screen_share": true },
    "ttl_seconds": 7200,
    "default_permissions": {
      "can_join": true,
      "can_publish": true,
      "can_publish_audio": true,
      "can_publish_video": true,
      "can_share_screen": false,
      "can_subscribe": true,
      "can_mute_self": true,
      "can_disconnect_participants": false,
      "can_manage_room": false
    }
  }
  ```
- `GET /v1/rooms` — List rooms (`?project_id=&limit=100&offset=0`, `limit` max `500`).
- `GET /v1/rooms/{room_id}` — Retrieve room.
- `PATCH /v1/rooms/{room_id}` — Update `external_name`, `max_participants`, `media_config`, `ttl_seconds`, `default_permissions`.
- `POST /v1/rooms/{room_id}/close` — Close room, revoke tokens, finalize sessions, delete LiveKit room.
- `POST /v1/rooms/{room_id}/join` & `POST /v1/rooms/{room_id}/tokens` — Mint short-lived LiveKit token (default `900s`, max `3600s`):
  - Rejects obvious email/phone PII inside `display_name` (`422`).
  - Uses opaque `p_<uuid_hex>` identity inside LiveKit.
  - Returns `{ room_id, project_id, participant_uuid, external_user_id, display_name, token, token_id, expires_at, provider_url, provider, simulated, media_config, permissions }`.
  - Adds `Cache-Control: no-store`.
- `POST /v1/rooms/{room_id}/tokens/{token_id}/revoke?disconnect=true` — Revoke token and disconnect participant from LiveKit.
- `POST /v1/rooms/{room_id}/leave` — Mark participant left, revoke tokens, disconnect from LiveKit.
- `GET /v1/rooms/{room_id}/participants?status=&limit=100&offset=0` — List room participants (`limit` max `500`).
- `PATCH /v1/rooms/{room_id}/participants/{participant_ref}/permissions` — Update participant permissions in DB and on LiveKit.
- `POST /v1/rooms/{room_id}/participants/{participant_ref}/kick` — Revoke access, finalize session, disconnect from LiveKit, emit `participant.kicked`.
- `POST /v1/rooms/{room_id}/bans` (`201`), `GET /v1/rooms/{room_id}/bans`, `DELETE /v1/rooms/{room_id}/bans/{ban_id}`.

## Webhooks
- **Inbound Provider:** `POST /v1/webhooks/livekit` — Verifies official LiveKit JWT + raw body SHA-256 hash (`Authorization` header), deduplicates via `provider_webhook_events`, translates into canonical events:
  `room.started`, `room.closed`, `participant.joined`, `participant.left`, `participant.kicked`, `track.published`, `track.unpublished`, `usage.recorded`, `agent.started`, `agent.stopped`.
- **Outbound Project Endpoints (`/v1/projects/{project_id}/webhooks`):**
  `POST`, `GET`, `PATCH /{webhook_id}`, `DELETE /{webhook_id}`, `GET /deliveries`, `POST /deliveries/{delivery_id}/redeliver`.
  Signed with `X-YourVideo-Signature: t=<unix>,v1=<hmac_sha256>`, `X-YourVideo-Event`, `X-YourVideo-Delivery-Id`.

## Billing & Usage Exports
- `GET /v1/billing/plans`
- `GET /v1/projects/{project_id}/billing`
- `POST /v1/projects/{project_id}/billing/plan`
- `POST /v1/projects/{project_id}/billing/credits`
- `GET /v1/projects/{project_id}/usage/export?format=json|csv`

## AI Agents (`/v1/agents`, optional isolated runtime)
- `GET /v1/agents/providers`
- `POST /v1/agents/start`, `POST /v1/agents/stop`, `GET /v1/agents`, `GET /v1/agents/{agent_id}/status`, `PATCH /v1/agents/{agent_id}`, `POST /v1/agents/{agent_id}/interrupt`, `GET /v1/agents/{agent_id}/transcripts`, `POST /v1/agents/{agent_id}/turn`.

## Observability, Security Headers & Errors
- `GET /health` — Process **liveness** probe (always `200 {"status":"ok","service":"yourvideo-control-plane"}` when alive).
- `GET /ready` — Core **readiness** probe (`503` only if PostgreSQL or Redis fails; reports `status: "degraded"` when only the external media provider is down).
- `GET /health/provider` — Dedicated external **LiveKit Cloud** reachability/auth probe (`503` when unreachable or HTTP `401`).
- `GET /v1/health` — Authenticated health + DB counts + Media Provider status.
- `GET /metrics` — Prometheus text metrics (`yourvideo_*` incl. latency, errors, DB/Redis gauges; requires `X-Internal-Secret`).
- `POST /internal/v1/reconcile` — Trigger LiveKit-aware reconciliation (requires `X-Internal-Secret`).
- `POST /internal/v1/agents/{agent_id}/telemetry` — AI runtime telemetry ingestion (requires `X-Internal-Secret`).

Standard response headers: `X-Trace-Id`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, production `Strict-Transport-Security`, and `Cache-Control: no-store` on `/v1/auth`, `/join`, `/tokens`, and `/api-keys`.

Common protection status codes: `401` (invalid credentials/webhook signature), `403` (cross-project isolation / banned), `413` (request body > `1 MiB`), `422` (validation / PII inside `display_name`), `429` (rate limit / brute-force auth failure protection), `500` (`{"detail":"Internal server error","trace_id":"..."}`, no stack traces).
