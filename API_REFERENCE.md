# YourVoice API & Signaling Reference

Base URL (local): `http://127.0.0.1:8000`
Interactive OpenAPI Docs: `http://127.0.0.1:8000/docs`
Signaling WebSocket URL (local): `ws://127.0.0.1:3001/ws`

---

## 1. Authentication

Control Plane endpoints accept either:
- **Developer User JWT:** `Authorization: Bearer <jwt>` (obtained from `/v1/auth/register` or `/v1/auth/login`)
- **Project API Key:** `X-API-Key: yv_live_<secret>` (scoped and strictly isolated to that single project)

Internal Media Plane endpoints (`/internal/v1/*` and Media Plane `/metrics`) require `X-Internal-Secret: <INTERNAL_API_SECRET>`.

---

## 2. Auth Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/v1/auth/register` | Register a developer account (`email`, `name`, `password`) and return JWT |
| `POST` | `/v1/auth/login` | Authenticate developer account and return JWT |
| `GET` | `/v1/auth/me` | Return current authenticated developer profile |

---

## 3. Project & Credential Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/v1/projects` | User JWT | Create an isolated project (`name`) |
| `GET` | `/v1/projects` | User JWT / API Key | List authorized projects |
| `GET` | `/v1/projects/{project_id}` | User JWT / API Key | Get project details |
| `POST` | `/v1/projects/{project_id}/credentials/rotate` | User JWT | Rotate project `app_secret` |
| `POST` | `/v1/projects/{project_id}/api-keys` | User JWT | Create scoped API key (plaintext shown once) |
| `GET` | `/v1/projects/{project_id}/api-keys` | User JWT / API Key | List API keys (prefixes & status only) |
| `DELETE` | `/v1/projects/{project_id}/api-keys/{key_id}` | User JWT | Revoke an API key immediately |
| `GET` | `/v1/projects/{project_id}/usage` | User JWT / API Key | Aggregate duration & audio byte usage |
| `GET` | `/v1/projects/{project_id}/rooms` | User JWT / API Key | List rooms belonging to project |
| `GET` | `/v1/projects/{project_id}/sessions` | User JWT / API Key | List room sessions for project |

---

## 4. Room Management Endpoints

### `POST /v1/rooms`
Creates an audio-only room.

Request:
```json
{
  "project_id": "optional-uuid-if-using-api-key",
  "external_name": "standup-daily",
  "max_participants": 16,
  "audio_only": true,
  "ttl_seconds": 7200,
  "default_permissions": {
    "join": true,
    "publish_audio": true,
    "subscribe_audio": true,
    "mute_self": true,
    "disconnect_participant": false
  }
}
```

### `GET /v1/rooms`
Lists rooms visible to the authenticated project/user.

### `GET /v1/rooms/{room_id}`
Retrieves room details, status (`active`, `closed`, `expired`), timestamps, and active participant count.

### `POST /v1/rooms/{room_id}/join`
Creates/registers a participant and mints a short-lived signed access token.

Request:
```json
{
  "participant_id": "user_42",
  "display_name": "Alice",
  "participant_type": "human",
  "token_ttl_seconds": 3600
}
```

Response:
```json
{
  "room_id": "...",
  "project_id": "...",
  "participant_uuid": "...",
  "external_user_id": "user_42",
  "display_name": "Alice",
  "token": "<signed_hs256_jwt>",
  "expires_at": "2026-12-06T19:30:00Z",
  "signaling_url": "ws://127.0.0.1:3001/ws",
  "ice_servers": [{ "urls": ["stun:127.0.0.1:3478"] }],
  "permissions": {
    "join": true,
    "publish_audio": true,
    "subscribe_audio": true,
    "mute_self": true,
    "disconnect_participant": false
  }
}
```

### `POST /v1/rooms/{room_id}/leave`
Marks a participant (`participant_id` or `external_user_id`) as left.

### `POST /v1/rooms/{room_id}/close`
Closes the room, revokes all active room access tokens in PostgreSQL + Redis, stops active AI agents, and notifies the Media Plane via Redis pub/sub (`yv:room_events`) to tear down connected WebRTC peers.

### `PATCH /v1/rooms/{room_id}`
Updates `max_participants`, `external_name`, `ttl_seconds`, or `default_permissions` on an active room.

### `GET /v1/rooms/{room_id}/participants`
Lists room participants and active media session states.

### `POST /v1/rooms/{room_id}/participants/{participant_id}/kick`
Disconnects a participant from the Media Plane, revokes tokens, finalizes usage records, and emits `participant.left`.

### `POST / GET / DELETE /v1/rooms/{room_id}/bans`
Manages expiring per-room participant ban rules enforced on join.

---

## 5. Webhooks, Conversational AI & Billing Endpoints

### Webhooks (`/v1/projects/{project_id}/webhooks`)
- `POST / GET /v1/projects/{project_id}/webhooks`, `DELETE /v1/projects/{project_id}/webhooks/{webhook_id}`
- `GET /v1/projects/{project_id}/webhooks/deliveries`, `POST .../deliveries/{delivery_id}/redeliver`
- Events: `room.started`, `room.closed`, `participant.joined`, `participant.left`, `usage.recorded`, `agent.started`, `agent.stopped` (signed with `X-YourVoice-Signature: t=<ts>,v1=<hmac>`).

### Conversational AI Agents (`/v1/agents`)
- `POST /v1/agents/start` — Launches an AI participant (`room_id`, multilingual `config`, `tools`, `idle_timeout_seconds`)
- `POST /v1/agents/stop` — Stops agent session and detaches Media Plane `PlainTransport`
- `GET /v1/agents`, `PATCH /v1/agents/{agent_id}`, `GET /v1/agents/{agent_id}/transcripts`, `POST /v1/agents/{agent_id}/turn`

### Billing, Quotas & Invoice Exports (`/v1/billing`)
- `GET /v1/billing/plans` — Lists `free`, `pro`, and `enterprise` tier limits and per-minute rates
- `GET /v1/projects/{project_id}/billing` — Subscription limits, credit balance, period usage, and credit ledger
- `POST /v1/projects/{project_id}/billing/plan`, `POST /v1/projects/{project_id}/billing/credits`
- `GET /v1/projects/{project_id}/usage/export?format=json|csv` — Invoice-ready audio & AI billing breakdown

---

## 6. Observability Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Basic liveness check |
| `GET` | `/ready` | Public | Readiness check verifying PostgreSQL and Redis connectivity (HTTP 503 when degraded) |
| `GET` | `/v1/health` | User JWT / API Key | Detailed PostgreSQL, Redis, and live mediasoup SFU metrics |
| `GET` | `/metrics` | `X-Internal-Secret` | Prometheus text exposition metrics |

---

## 7. WebSocket Signaling Protocol (`protocolVersion: "1.0"`)

All messages follow the envelope:
```json
{
  "protocolVersion": "1.0",
  "type": "<event_type>",
  "requestId": "optional-correlation-id",
  "payload": {}
}
```

### Client → Server Events
- `room.join`: `{ roomId, token }`
- `room.leave`: `{ reason? }`
- `transport.create`: `{ direction: "send" | "recv" }`
- `transport.connect`: `{ transportId, dtlsParameters }`
- `transport.restartIce`: `{ transportId }`
- `producer.create`: `{ transportId, kind: "audio", rtpParameters, appData? }`
- `consumer.create`: `{ transportId, producerId, rtpCapabilities }`
- `consumer.resume`: `{ consumerId }`
- `token.refresh`: `{ token }`
- `participant.muted`: `{ producerId? }`
- `participant.unmuted`: `{ producerId? }`
- `participant.disconnect`: `{ targetParticipantId, reason? }` (requires `disconnectParticipant` permission)
- `ping`: `{}`

### Server → Client Events
- `room.joined`, `participant.joined`, `participant.left`
- `transport.created`, `transport.connected`, `transport.iceRestarted`
- `producer.created`, `consumer.created`, `consumer.resumed`, `token.refreshed`
- `activeSpeaker`, `volumeIndicator`
- `participant.muted`, `participant.unmuted`, `participant.disconnected`
- `room.closed`, `room.left`, `pong`, `error` (`{ code, message, details? }`)
