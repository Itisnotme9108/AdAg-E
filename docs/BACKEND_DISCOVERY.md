# YourVoice Backend Discovery & Integration Report

**Discovery Date:** 2026-12-08  
**Inspected Workspace:** `D:\Audio Agent\Audio API - Frontend` (development copy of protected `D:\Audio Agent\Audio API`)  
**Source of Truth:** Direct inspection of source files under `control-plane/`, `media-plane/`, `sdk/`, `playground/`, `ai-runtime/`, `infra/`, `.env`, and FastAPI `app.openapi()`.

---

## 1. Existing Architecture

YourVoice separates control and real-time media into independent planes backed by PostgreSQL 16.6, Redis 8.12.1, and mediasoup 3.34.0:

```
Browser / Frontend (:5174)
  ├── REST + JSON (JWT / X-API-Key) ──▶ Control Plane (FastAPI on 127.0.0.1:8000)
  │                                         ├── PostgreSQL 16.6 (18 Alembic-managed tables)
  │                                         └── Redis 8.12.1 (rate limits, token revocation, pub/sub, routing)
  │                                               ▲
  │                                               │ Internal REST (X-Internal-Secret)
  │                                               │ /internal/v1/tokens/verify, /sessions/events, /rooms/active-check
  │                                               ▼
  └── WebSocket v1.0 + WebRTC Opus ─────▶ Media Plane (Node.js + ws + mediasoup on 127.0.0.1:3001/ws)
                                            ├── WorkerManager (mediasoup-worker C++ SFU, UDP/TCP 40000–40100)
                                            ├── Audio-Only Router (audio/opus 48kHz stereo, FEC+DTX)
                                            └── AudioLevelObserver + WebRtcTransport (ICE + DTLS-SRTP)
```

### Existing Workspace Components
| Directory | Stack / Runtime | Purpose |
|---|---|---|
| `control-plane/` | Python 3.15.2, FastAPI 0.165.2, SQLAlchemy 2.1.10, Alembic 1.20.1, psycopg 3.3.9, redis 8.2.0, pyjwt 2.15.1, bcrypt 5.1.0 | Auth, projects, API keys, rooms, participants, room access tokens, bans, webhooks, AI agent orchestration, billing/quotas, observability |
| `media-plane/` | Node.js 24.15.0, TypeScript 5.7.2, `mediasoup@3.34.0`, `ws@8.18.0`, `ioredis@5.4.2`, `zod@3.24.1` | WebSocket signaling (`protocolVersion: "1.0"`), SFU rooms, `WebRtcTransport`, `Producer`/`Consumer`, `AudioLevelObserver`, `AIMediaBridge` (`PlainTransport`), Redis coordination |
| `sdk/` | TypeScript, `mediasoup-client@3.26.0` | Reference `@yourvoice/client-sdk` (`YourVoiceClient`, `SignalingClient`) |
| `playground/` | React 19, Vite 6, Tailwind v4, `@yourvoice/client-sdk` | Existing minimal test console on `:5173` |
| `ai-runtime/` | FastAPI + asyncio | Conversational AI pipeline (`VAD -> STT -> LLM -> TTS`) on `:8010` |
| `.local-infra/` | Portable Windows PostgreSQL 16.6 + Redis 8.12.1 | Native zero-Docker local backing services |
| `infra/scripts/` | PowerShell (`setup-windows-infra.ps1`, `start-local.ps1`, `stop-local.ps1`, `backup-restore-check.ps1`) | Local lifecycle & verification scripts |

### Database Tables (`control-plane/app/models.py`, Alembic `0001`–`0005`)
1. `users`
2. `projects`
3. `project_api_keys`
4. `rooms`
5. `participants`
6. `room_sessions`
7. `access_tokens`
8. `usage_records`
9. `media_sessions`
10. `audit_logs`
11. `room_bans`
12. `webhook_endpoints`
13. `webhook_deliveries`
14. `agent_sessions`
15. `agent_transcripts`
16. `billing_plans`
17. `project_subscriptions`
18. `credit_ledger_entries`

---

## 2. Existing API Endpoints

FastAPI exposes **44 endpoints** across 8 routers. Error responses use FastAPI standard `{"detail": "..."}` (or `422` `HTTPValidationError` with `detail: [...]`). Rate limits return `429` (`"Rate limit exceeded"`).

### 2.1 Observability & Health (`app/routers/observability.py`)
| Method | Path | Auth | Request | Response | Notes / Errors |
|---|---|---|---|---|---|
| `GET` | `/health` | Public | — | `{ status: "ok", service: "yourvoice-control-plane" }` | Basic liveness |
| `GET` | `/ready` | Public | — | `{ status: "ready"\|"not_ready", postgres: { ok }, redis: { ok } }` | Returns `503` if PostgreSQL or Redis fails |
| `GET` | `/v1/health` | Bearer JWT or `X-API-Key` | — | `{ status: "ok"\|"degraded", postgres: { ok }, redis: { ok }, database_counts: { active_rooms, joined_participants }, media_plane: { reachable, nodeId?, draining?, activeRooms?, activeParticipants?, connectionFailures?, mediaServerErrors?, audioProducerCount?, audioConsumerCount?, packetLossRatio?, avgRttMs?, cpuPercent?, memoryRssMb?, iceStates?, transportStates?, workerPids?, error? } }` | `401` if unauthenticated; queries Media Plane `/metrics` internally |
| `GET` | `/metrics` | `X-Internal-Secret` | — | Prometheus text (`text/plain`) | **Internal only — never expose to browser** |

### 2.2 Media Plane HTTP Endpoints (`media-plane/src/index.ts`, port `3001`)
| Method | Path | Auth | CORS Header? | Response |
|---|---|---|---|---|
| `GET` | `/health` | Public | Yes (if `Origin` in `CORS_ORIGINS`) | `{ status: "ok"\|"degraded", service: "yourvoice-media-plane", workers: number, redis: { ok } }` |
| `GET` | `/ready` | Public | **No** | `200` / `503` `{ status, draining, workers, redis: { ok } }` |
| `GET` | `/metrics` | `X-Internal-Secret` | No | `MediaMetricsSnapshot` JSON |
| `GET` | `/metrics/prometheus` | `X-Internal-Secret` | No | Prometheus text |
| `POST` | `/internal/drain` | `X-Internal-Secret` | No | Drains node |
| `POST` | `/internal/rooms/:id/close` | `X-Internal-Secret` | No | Forces room teardown |
| `POST` | `/internal/rooms/:id/participants/:pid/kick` | `X-Internal-Secret` | No | Disconnects participant WS |
| `POST` | `/internal/rooms/:id/ai-bridge/attach\|detach` | `X-Internal-Secret` | No | PlainTransport bridge control |

### 2.3 Authentication (`app/routers/auth.py`, rate limit `AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE=60`)
| Method | Path | Auth | Request Schema | Response Schema | Error Responses |
|---|---|---|---|---|---|
| `POST` | `/v1/auth/register` | Public | `UserRegisterRequest` (`email`, `name`, `password` min 8) | `201` `TokenAuthResponse` (`access_token`, `token_type`, `expires_in`, `user`) | `409` email exists, `422` invalid input |
| `POST` | `/v1/auth/login` | Public | `UserLoginRequest` (`email`, `password`) | `200` `TokenAuthResponse` | `401` bad credentials, `403` account disabled |
| `GET` | `/v1/auth/me` | User Bearer JWT | — | `200` `UserResponse` (`id`, `email`, `name`, `status`, `created_at`) | `401` invalid/missing token, `403` if API key used |

### 2.4 Projects & API Keys (`app/routers/projects.py`)
| Method | Path | Auth | Authz Rule | Request Schema | Response Schema | Errors |
|---|---|---|---|---|---|---|
| `POST` | `/v1/projects` | User JWT only | Creates project owned by user + Free subscription | `ProjectCreateRequest` (`name`) | `201` `ProjectResponse` (`id`, `name`, `app_id`, `status`, `created_at`) | `403` if API key |
| `GET` | `/v1/projects` | User JWT / API Key | User: owned projects; API Key: `[ctx.project]` | — | `list[ProjectResponse]` | `401` |
| `GET` | `/v1/projects/{project_id}` | User JWT / API Key | Must own project or match API key project | — | `ProjectResponse` | `403`, `404` |
| `POST` | `/v1/projects/{project_id}/credentials/rotate` | User JWT only | Owner only; `AUTH` rate limit | — | `ProjectCredentialsResponse` (`project_id`, `app_id`, `app_secret`, `note`) | `403`, `404` |
| `POST` | `/v1/projects/{project_id}/api-keys` | User JWT only | Owner only; `AUTH` rate limit | `ApiKeyCreateRequest` (`name`) | `201` `ApiKeyCreatedResponse` (includes plaintext `api_key` once) | `403`, `404` |
| `GET` | `/v1/projects/{project_id}/api-keys` | User JWT / API Key | Project-isolated | — | `list[ApiKeyResponse]` (`id`, `project_id`, `name`, `key_prefix`, `status`, `last_used_at`, `revoked_at`, `created_at`) | `403`, `404` |
| `DELETE` | `/v1/projects/{project_id}/api-keys/{key_id}` | User JWT only | Owner only | — | `ApiKeyResponse` (revoked) | `403`, `404` |
| `GET` | `/v1/projects/{project_id}/usage` | User JWT / API Key | Project-isolated | — | `ProjectUsageResponse` (`project_id`, `total_duration_seconds`, `total_audio_bytes_sent`, `total_audio_bytes_received`, `record_count`) | `403`, `404` |
| `GET` | `/v1/projects/{project_id}/rooms` | User JWT / API Key | Project-isolated | — | `list[RoomResponse]` | `403`, `404` |
| `GET` | `/v1/projects/{project_id}/sessions` | User JWT / API Key | Project-isolated | — | `list[RoomSessionResponse]` | `403`, `404` |

### 2.5 Rooms, Participants & Bans (`app/routers/rooms.py`)
| Method | Path | Auth | Request Schema | Response Schema | Errors |
|---|---|---|---|---|---|
| `POST` | `/v1/rooms` | User JWT / API Key | `RoomCreateRequest` (`project_id?`, `external_name?`, `max_participants` 2..200, `audio_only=true`, `ttl_seconds` 60..86400, `default_permissions?`) | `201` `RoomResponse` | `400` missing `project_id` if user owns != 1 project, `402` quota/credits, `403`, `409` duplicate `external_name`, `422` `audio_only=false` |
| `GET` | `/v1/rooms` | User JWT / API Key | Query: `project_id?` | `list[RoomResponse]` | `403`, `404` |
| `GET` | `/v1/rooms/{room_id}` | User JWT / API Key | — | `RoomResponse` | `403`, `404` |
| `PATCH` | `/v1/rooms/{room_id}` | User JWT / API Key | `RoomUpdateRequest` (`external_name?`, `max_participants?`, `ttl_seconds?`, `default_permissions?`) | `RoomResponse` | `402` plan limit, `403`, `404`, `409` inactive room / dup name / below joined count |
| `POST` | `/v1/rooms/{room_id}/join` | User JWT / API Key | `RoomJoinRequest` (`participant_id`, `display_name`, `participant_type` `human\|ai_agent\|sip`, `permissions?`, `token_ttl_seconds`) | `RoomJoinResponse` (`room_id`, `project_id`, `participant_uuid`, `external_user_id`, `display_name`, `token`, `expires_at`, `signaling_url`, `ice_servers`, `permissions`) | `402` quota, `403` banned or no join perm, `404`, `409` inactive/full |
| `POST` | `/v1/rooms/{room_id}/leave` | User JWT / API Key | `RoomLeaveRequest` (`participant_id?` UUID, `external_user_id?`) | `RoomResponse` | `400` if neither ID given, `403`, `404` |
| `POST` | `/v1/rooms/{room_id}/close` | User JWT / API Key | — | `RoomResponse` | `403`, `404` |
| `GET` | `/v1/rooms/{room_id}/participants` | User JWT / API Key | Query: `status?` (`invited\|joined\|left`) | `list[ParticipantResponse]` | `403`, `404` |
| `POST` | `/v1/rooms/{room_id}/participants/{participant_ref}/kick` | User JWT / API Key | Optional `ParticipantKickRequest` (`reason?`) | `RoomResponse` | `403`, `404` participant/room not found |
| `POST` | `/v1/rooms/{room_id}/bans` | User JWT / API Key | `RoomBanCreateRequest` (`external_user_id`, `reason?`, `ttl_seconds?`) | `201` `RoomBanResponse` | `403`, `404` |
| `GET` | `/v1/rooms/{room_id}/bans` | User JWT / API Key | — | `list[RoomBanResponse]` | `403`, `404` |
| `DELETE` | `/v1/rooms/{room_id}/bans/{ban_id}` | User JWT / API Key | — | `RoomBanResponse` (`revoked_at` set) | `403`, `404` |

### 2.6 Webhooks (`app/routers/webhooks.py`)
Allowed `events`: `room.started`, `participant.joined`, `participant.left`, `room.closed`, `usage.recorded`, `agent.started`, `agent.stopped` (empty list subscribes to all).
| Method | Path | Auth | Request | Response |
|---|---|---|---|---|
| `POST` | `/v1/projects/{project_id}/webhooks` | User JWT / API Key | `WebhookCreateRequest` (`url`, `events`) | `201` `WebhookCreatedResponse` (includes `signing_secret` once) |
| `GET` | `/v1/projects/{project_id}/webhooks` | User JWT / API Key | — | `list[WebhookResponse]` |
| `PATCH` | `/v1/projects/{project_id}/webhooks/{webhook_id}` | User JWT / API Key | `WebhookUpdateRequest` (`url?`, `events?`, `status?`) | `WebhookResponse` |
| `DELETE` | `/v1/projects/{project_id}/webhooks/{webhook_id}` | User JWT / API Key | — | `204 No Content` |
| `GET` | `/v1/projects/{project_id}/webhooks/deliveries` | User JWT / API Key | Query: `endpoint_id?`, `status?`, `limit` (1..200) | `list[WebhookDeliveryResponse]` |
| `POST` | `/v1/projects/{project_id}/webhooks/deliveries/{delivery_id}/redeliver` | User JWT / API Key | — | `WebhookDeliveryResponse` |

### 2.7 Billing & Usage Export (`app/routers/billing.py`)
| Method | Path | Auth | Request / Query | Response |
|---|---|---|---|---|
| `GET` | `/v1/billing/plans` | User JWT / API Key | — | `list[BillingPlanResponse]` (`free`, `pro`, `enterprise`) |
| `GET` | `/v1/projects/{project_id}/billing` | User JWT / API Key | — | `BillingOverviewResponse` (`subscription`, `period_usage`, `recent_ledger`) |
| `POST` | `/v1/projects/{project_id}/billing/plan` | User JWT / API Key | `ChangePlanRequest` (`plan_slug`, `enforce_hard_limits?`) | `ProjectSubscriptionResponse` |
| `POST` | `/v1/projects/{project_id}/billing/credits` | User JWT / API Key | `CreditTopUpRequest` (`amount_cents` != 0, `description`, `reference_id?`) | `CreditLedgerEntryResponse` |
| `GET` | `/v1/projects/{project_id}/usage/export` | User JWT / API Key | Query: `format=json\|csv` | JSON invoice summary + `line_items` (`rtc_audio` and `ai_agent`), or downloadable CSV |

### 2.8 Conversational AI Agents (`app/routers/agents.py`)
Out of current priority per product vision, implemented in backend:
- `POST /v1/agents/start`, `POST /v1/agents/stop`, `GET /v1/agents`, `PATCH /v1/agents/{agent_id}`, `GET /v1/agents/{agent_id}/transcripts`, `POST /v1/agents/{agent_id}/turn`.

### 2.9 Internal Control↔Media Endpoints (`app/routers/internal.py`, `X-Internal-Secret`)
**Never call from browser or expose in Developer API Playground execution without internal warning:**
- `POST /internal/v1/tokens/verify`
- `POST /internal/v1/sessions/events`
- `POST /internal/v1/rooms/active-check`
- `POST /internal/v1/reconcile`
- `POST /internal/v1/agents/{agent_id}/telemetry`

---

## 3. Authentication Flow

1. **Developer Auth (`User JWT`)**:
   - `POST /v1/auth/register` or `POST /v1/auth/login` validates credentials via `bcrypt` and returns `TokenAuthResponse`:
     - `access_token`: `HS256` JWT signed with `JWT_SECRET_KEY`, claims `{ sub: user.id, email, type: "user_auth", iat, exp }`, default TTL `1440` minutes (`86400s`).
   - Sent as `Authorization: Bearer <access_token>`.
   - Required exclusively for: `GET /v1/auth/me`, `POST /v1/projects`, `POST /v1/projects/{id}/credentials/rotate`, `POST /v1/projects/{id}/api-keys`, `DELETE /v1/projects/{id}/api-keys/{key_id}`.
   - Auth endpoints return `Cache-Control: no-store`.
2. **Project API Key (`X-API-Key`)**:
   - Format: `yv_live_<urlsafe_32B>`; prefix `plaintext[:16]`; hashed via `HMAC-SHA256(key, API_KEY_PEPPER)`.
   - Scoped strictly to a single `project_id`; cross-project requests return HTTP `403`.
   - `last_used_at` updates at most once every 60 seconds.
3. **Room Access Token (`room_access` JWT)**:
   - Minted only via `POST /v1/rooms/{room_id}/join` (which requires Developer JWT or `X-API-Key`).
   - Signed with `TOKEN_SIGNING_SECRET` (`HS256`), claims `{ jti, type: "room_access", project_id, room_id, participant_id (UUID), external_user_id, display_name, permissions, iat, exp }`.
   - Persisted in `access_tokens` (hashed); closing room or kicking/re-joining revokes previous `jti` in DB + Redis (`yv:revoked_jti:<jti>`).
4. **Browser Token Storage Consideration**:
   - Control Plane does not set `HttpOnly` cookies; it strictly expects `Authorization: Bearer` headers.
   - To avoid persistent `localStorage` exposure while keeping page reloads usable during development, `sessionStorage` (tab-scoped, cleared on tab close and explicit sign-out) or memory-only storage should be used, never logging tokens or storing API secrets in `.env`/code.

---

## 4. Room Lifecycle

1. **Creation (`POST /v1/rooms`)**: Creates `Room(status="active", audio_only=true, expires_at=now + ttl_seconds)` after checking billing subscription quotas (`max_concurrent_rooms`, `max_participants_per_room`, `credit_balance_cents > 0`).
2. **Join Token Issuance (`POST /v1/rooms/{room_id}/join`)**:
   - Checks room is `active` and not expired, checks `join` permission and `room_bans`.
   - Creates `Participant(status="invited")` (or updates existing `invited`/`joined` record for same `external_user_id` and revokes its prior tokens).
   - Mints `room_access` JWT and returns `{ room_id, project_id, participant_uuid, external_user_id, display_name, token, expires_at, signaling_url, ice_servers, permissions }`.
3. **Media Session Activation**:
   - When participant connects via WebSocket and sends `room.join`, Media Plane verifies token via `/internal/v1/tokens/verify` (which lazily creates `RoomSession(status="active")`).
   - Media Plane allocates mediasoup `Router` + `AudioLevelObserver`, creates `PeerState`, and posts `participant_joined` to `/internal/v1/sessions/events`, transitioning `Participant.status -> "joined"` and creating `MediaSession(status="active")`.
4. **Updates / Moderation**:
   - `PATCH /v1/rooms/{id}` updates `external_name`, `max_participants`, `ttl_seconds`, `default_permissions`.
   - `POST /v1/rooms/{id}/participants/{ref}/kick` & `POST /v1/rooms/{id}/bans` revoke tokens, finalize `MediaSession` + `UsageRecord`, and push `kick:<roomId>:<participantId>:<reason>` via Redis pub/sub + HTTP `/internal/.../kick` to disconnect the WebSocket (`4003`).
5. **Departure & Closure**:
   - Client `room.leave` or WS disconnect closes consumers/producers/transports, emits `participant.left`, and posts `participant_left` with `duration_seconds`, `audio_bytes_sent`, `audio_bytes_received` -> inserts `UsageRecord` + debits `CreditLedgerEntry`.
   - `POST /v1/rooms/{id}/close` marks room `closed`, revokes all tokens, closes active `RoomSession`/`AgentSession`, emits `room.closed`, and notifies Media Plane via Redis (`yv:room_events` + `yv:room_closed:<id>`) and HTTP `/internal/rooms/{id}/close` (WS close `4000`).
   - Periodic background reconciliation (`reconcile_incomplete_sessions`) expires rooms and closes orphaned `MediaSession`s after `RECONCILE_STALE_SECONDS` (`120s`).

---

## 5. Media Signaling Protocol (`ws://127.0.0.1:3001/ws`)

All messages use JSON envelopes validated by `zod` (`media-plane/src/types/protocol.ts`), max payload 64 KiB, rate limit `50 msg/sec`:

```json
{
  "protocolVersion": "1.0",
  "type": "<event_type>",
  "requestId": "optional-correlation-id",
  "payload": {}
}
```

### WebSocket Lifecycle & Timeouts
- Upon WS `open`, client MUST send `room.join` within `15000ms` (`JOIN_TIMEOUT` / close `4002`).
- Server sends WebSocket protocol `ping` frames every `15000ms`; unresponsive sockets are terminated after `45000ms` (`ws` native ping/pong).
- Client can also send application-level `{ type: "ping", payload: {} }` -> receives `{ type: "pong", payload: { ts } }`.

### Client → Server Messages (Exact Schemas)
| `type` | `payload` | Server Response (`type` + `payload`) | Broadcast to Room |
|---|---|---|---|
| `room.join` | `{ roomId: string, token: string }` | `room.joined`: `{ roomId, participantId, externalUserId, displayName, permissions, routerRtpCapabilities, peers: [{ participantId, externalUserId, displayName, muted, producers: [{ producerId, kind }] }] }` | `participant.joined`: `{ participantId, externalUserId, displayName, muted }` |
| `transport.create` | `{ direction: "send" \| "recv" }` | `transport.created`: `{ direction, transportId, iceParameters, iceCandidates, dtlsParameters }` | — |
| `transport.connect` | `{ transportId: string, dtlsParameters: object }` | `transport.connected`: `{ transportId }` | — |
| `transport.restartIce` | `{ transportId: string }` | `transport.iceRestarted`: `{ transportId, iceParameters }` | — |
| `producer.create` | `{ transportId: string, kind: "audio", rtpParameters: object, appData?: object }` | `producer.created`: `{ producerId, participantId, kind: "audio" }` | `producer.created`: `{ producerId, participantId, externalUserId, displayName, kind: "audio" }` |
| `consumer.create` | `{ transportId: string, producerId: string, rtpCapabilities: object }` | `consumer.created`: `{ consumerId, producerId, producerPeerId, kind: "audio", rtpParameters, producerPaused }` | — |
| `consumer.resume` | `{ consumerId: string }` | `consumer.resumed`: `{ consumerId }` | — |
| `participant.muted` | `{ producerId?: string }` | `participant.muted`: `{ participantId, muted: true }` | `participant.muted`: `{ participantId, muted: true }` |
| `participant.unmuted` | `{ producerId?: string }` | `participant.unmuted`: `{ participantId, muted: false }` | `participant.unmuted`: `{ participantId, muted: false }` |
| `participant.disconnect` | `{ targetParticipantId: string, reason?: string }` | `participant.disconnected`: `{ targetParticipantId }` | Target receives error `DISCONNECTED_BY_HOST` + close `4003`; room gets `participant.left` |
| `token.refresh` | `{ token: string }` | `token.refreshed`: `{ roomId, expiresAt }` | — |
| `room.leave` | `{ reason?: string }` | `room.left`: `{ reason }` | `participant.left`: `{ participantId, externalUserId, reason }` |
| `ping` | `{}` | `pong`: `{ ts }` | — |

### Asynchronous Server → Client Events
- `activeSpeaker` & `volumeIndicator` (every `400ms` via `AudioLevelObserver`): `{ speakers: [{ participantId, externalUserId?, volume }] }` (`volume` in dBov).
- `room.closed`: `{ roomId, reason }` followed by WS close (`4000` or `4500`).
- `error`: `{ code, message, details? }` (codes include `CONNECTION_LIMIT`, `JOIN_TIMEOUT`, `RATE_LIMITED`, `INVALID_JSON`, `VALIDATION_ERROR`, `MEDIA_ERROR`, `NODE_DRAINING`, `UNAUTHORIZED`, `FORBIDDEN`, `PROJECT_LIMIT_EXCEEDED`, `DISCONNECTED_BY_HOST`).

---

## 6. WebRTC Implementation Status

- **Server SFU (`mediasoup@3.34.0`)**: Audio-only router (`audio/opus`, 48kHz, 2 channels, `minptime: 10`, `useinbandfec: 1`, `usedtx: 1`), `WebRtcTransport` with UDP + TCP fallback on `127.0.0.1` ports `40000–40100`.
- **Client Compatibility**: `sdk/package.json` uses `mediasoup-client@^3.26.0` (verified installed `3.26.0`).
- **Consumer Lifecycle**: Server creates consumers with `paused: true`; client MUST call `recvTransport.consume(...)` then send `consumer.resume` `{ consumerId }` before RTP flows.
- **Reconnection / Replace**: Re-joining with the same `participantId` cleanly replaces the previous WS (`4001`) and closes old peer media resources without closing the room.
- **Prior Verification Status**: `STATUS.md` documents passing tests in the original environment, but they have **not yet been re-executed** against an isolated instance in `D:\Audio Agent\Audio API - Frontend`.

---

## 7. Existing Limitations & Host Environment Findings

1. **Host Isolation Conflict (CRITICAL)**:
   - Processes belonging to the protected original repository (`D:\Audio Agent\Audio API`) are currently running and bound to all default ports:
     - PostgreSQL (`PID 20288`) on `5432`
     - Redis (`PID 8744`) on `6379`
     - Control Plane (`PID 26000`) on `8000`
     - Media Plane (`PID 8976`) on `3001`
     - Original Playground (`PID 11704` & `PID 25288`) on `5173` and **`5174`**
   - Copied workspace `.local-infra/pgdata/postmaster.pid` holds `PID 20288` pointing to `D:/Audio Agent/Audio API/.local-infra/pgdata`, and `.pids/*.pid` hold copied PIDs.
   - **Risk:** Calling `127.0.0.1:8000` right now hits the original repo's backend/DB, and port `5174` is currently occupied by `PID 25288`.
2. **CORS Blocking Port 5174**:
   - `.env` and `control-plane/app/config.py` set `CORS_ORIGINS=http://127.0.0.1:5173,http://localhost:5173`.
   - Requests from `http://localhost:5174` / `http://127.0.0.1:5174` to Control Plane (`:8000`) and Media Plane `/health` (`:3001`) will be rejected by browser CORS unless `5174` origins are added to `CORS_ORIGINS` in the copied workspace `.env`.
3. **Media Plane `/ready` Lacks CORS Headers**:
   - `media-plane/src/index.ts` adds `Access-Control-Allow-Origin` on `/health`, but not `/ready`. Browser diagnostics should call Media Plane `/health` (and Control Plane `/ready` + `/v1/health`), not Media Plane `/ready` directly from browser JS.
4. **No `producer.closed` Signaling Event**:
   - Disabling a microphone without leaving works cleanly via `participant.muted` (pausing producer + stopping/disabling track and later `replaceTrack` + `unmute`) rather than closing/recreating the producer, because `wsServer.ts` does not broadcast `producer.closed` independently of `participant.left`.
5. **No TURN Daemon on Windows**:
   - `coturn` is POSIX-only; `TURN_URLS` is empty in `.env`, so local WebRTC uses host/STUN candidates (`127.0.0.1`).

---

## 8. Missing Backend Functionality (vs. Full Product Navigation)

1. **No Public / Anonymous Client Demo Join Endpoint**:
   - `POST /v1/rooms/{room_id}/join` requires Developer JWT or `X-API-Key`.
   - Therefore, an unauthenticated Client Demo page (`/demo`) **cannot** exchange `(room_id, display_name)` for a `room_access` JWT without either:
     - **(A) Zero-backend-change mode:** Developer mints an invite token/link in the Console (`/demo?roomId=...&token=...` or copyable invite code containing `{ roomId, token }`, containing **no** API key or developer JWT), OR
     - **(B) Backend extension:** Adding a public invite-code creation + redemption endpoint (`POST /v1/rooms/{id}/invites` + `POST /v1/public/invites/{code}/redeem`).
   - Also note `wsServer.ts` binds `displayName` from the signed JWT (`verified.display_name`), not from WebSocket `room.join` payload.
2. **No Auth Logout / Token Refresh / Profile Update Endpoints**:
   - Missing `POST /v1/auth/logout`, `POST /v1/auth/refresh`, `PATCH /v1/auth/me`, and `HttpOnly` cookie session support. Sign-out is client-side token disposal.
3. **No Project Update or Delete Endpoints**:
   - Missing `PATCH /v1/projects/{project_id}` and `DELETE /v1/projects/{project_id}`.
4. **No Global `/v1/sessions` or `/v1/participants` Endpoints**:
   - Sessions (`GET /v1/projects/{id}/sessions`) and rooms (`GET /v1/projects/{id}/rooms`) are project-scoped; participants (`GET /v1/rooms/{id}/participants`) are room-scoped.
5. **No Public `MediaSession` Detail Endpoint**:
   - `MediaSession` DB table stores `ice_state`, `dtls_state`, `producer_count`, `consumer_count`, `worker_pid`, `disconnect_reason`, but `ParticipantResponse` omits them and no REST endpoint exposes `MediaSession` rows. Real-time WebRTC ICE/DTLS/RTT/bitrate diagnostics must therefore come from `RTCPeerConnection.getStats()` / `mediasoup-client` transports in the active browser session + `/v1/health` aggregates.
6. **No Control Plane Audit Log Query Endpoint**:
   - `AuditLog` is persisted in PostgreSQL (`app/audit.py`), but no `GET /v1/projects/{id}/audit-logs` endpoint exists. The Event Logs page can display live WebSocket signaling/media events from active sessions and persisted `WebhookDelivery` records (`GET /v1/projects/{id}/webhooks/deliveries`).

---

## 9. Required Integration Changes (Approval Needed Before Applying)

1. **Workspace Process & DB Isolation**:
   - Either stop the currently running original `D:\Audio Agent\Audio API` processes (so our copied `Audio API - Frontend` services run isolated on `:5432/:6379/:8000/:3001` and `:5174` is freed) **OR** reconfigure `Audio API - Frontend`'s `.env` and scripts to use distinct isolated ports (e.g., `5433/6380/8001/3002`), while freeing `:5174` from `PID 25288`.
   - Clean copied stale lock/PID files in `Audio API - Frontend` (`.local-infra/pgdata/postmaster.pid`, `.pids/*.pid`).
2. **CORS Update in Copied Workspace `.env`**:
   - Update `CORS_ORIGINS` in `D:\Audio Agent\Audio API - Frontend\.env` (and `.env.example`) from:
     `http://127.0.0.1:5173,http://localhost:5173`
     to:
     `http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:5174,http://localhost:5174`
   - No Python/Node backend code change is needed for CORS because both `control-plane` and `media-plane` read `CORS_ORIGINS` from root `.env`.
3. **Client Demo Join Strategy Decision**:
   - Confirm whether `/demo` should operate strictly with **zero backend changes** via shareable invite links / room access tokens generated in the Console (without exposing API keys or developer JWTs), or if a small backend public invite-code endpoint should be added and documented.

---

## 10. Recommended Implementation Order

1. **Resolve Environment Isolation & CORS Approval** -> Clean stale copied `.pids`/`postmaster.pid` in `Audio API - Frontend`, start isolated backend services, and re-run Phase 1 backend validation (`pytest`, `vitest`, `/ready`, auth, project isolation, API key auth).
2. **Phase 2 — Frontend Foundation (`frontend/`)**: Vite + React + TypeScript + Tailwind + Lucide + React Router + TanStack Query, dark developer infrastructure design system, sidebar layout, auth views & session guard.
3. **Phase 3 — Developer Console**: Dashboard (real health + project/room/session aggregates + `usage/export` charts where data exists), Projects, API Keys, Rooms (with participants, kick, bans, invite link generator), Sessions, Participants, Usage & Analytics (+ Billing), Webhooks, OpenAPI-driven API Playground.
4. **Phase 4 & 5 — Media Integration & Two-Participant Audio Test**: Native `SignalingClient` + `mediasoup-client` `VoiceEngine` (`Device`, send/recv transports, Opus mic producer, remote consumers + `consumer.resume`, `setSinkId` output selection where supported, mute/unmute, `AudioLevelObserver` + Web Audio `AnalyserNode` meters, `RTCPeerConnection.getStats()` diagnostics, live Event Logs), verified end-to-end with two independent browser tabs/contexts transmitting real bidirectional audio.
5. **Phase 6 — Client Demo (`/demo`)**: Clean customer-facing voice call UI reusing the verified real media engine with zero developer secrets exposed.
6. **Phase 7 — Final Audit**: Full TypeScript check, production build (`vite build`), security & cross-user isolation audit, Playwright two-participant audio verification, and `docs/IMPLEMENTATION_REPORT.md`.
