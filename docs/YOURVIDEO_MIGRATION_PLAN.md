# YourVideo Migration Plan (YourVoice → YourVideo + LiveKit Cloud)

Date: 2026-12-19

---

## 1. Architecture Comparison

### Existing Architecture (YourVoice)
```
Client (mediasoup-client) ──WS v1──▶ Node.js media-plane (mediasoup SFU + coturn)
                                          ▲  X-Internal-Secret / Redis node routing
Developer / App ───────────────────▶ FastAPI control-plane ──▶ PostgreSQL (yourvoice) + Redis
```

### Target Architecture (YourVideo)
```
Developer Backend ──(X-API-Key / JWT)──▶ YourVideo Control Plane (FastAPI)
                                           ├── MediaProvider Abstraction
                                           │     └── LiveKitMediaProvider (livekit-api) / MockMediaProvider
                                           ├── PostgreSQL (yourvideo, Alembic 0001..0006)
                                           ├── Redis (rate limits, revocations, idempotency, coordination)
                                           ├── Outbound Webhook Dispatcher (HMAC-SHA256 outbox)
                                           └── Inbound LiveKit Webhook Receiver (/v1/webhooks/livekit)
                                                     ▲
                                                     │ LiveKit Cloud signed webhooks
                                                     ▼
Browser / App ──(@yourvideo/client-sdk)──WSS/WebRTC──▶ LiveKit Cloud (Media Transport, ICE/TURN, SFU)
```

Key architectural invariants:
- Control Plane **never** carries audio/video media streams.
- LiveKit API key/secret **never** leave the Control Plane backend.
- Zero custom WebRTC signaling protocol; zero mediasoup runtime dependencies in active code.
- Opaque internal participant identity sent to LiveKit; approved alias only in `name`; zero PII in tokens/metadata/attributes.
- Internal YourVideo room UUID (`rooms.id`) is canonical; `provider_room_name` is stored separately (e.g., `yv_<project_short>_<room_uuid_hex>`).

---

## 2. Database Schema Changes (Migration `0006_yourvideo_livekit`)

Preserves migrations `0001`–`0005` intact (no destructive resets or table drops). Adds additive, indexed columns and one new table:

1. **`rooms`**
   - `provider_name` (`VARCHAR(32)`, default `'livekit'`, not null)
   - `provider_room_name` (`VARCHAR(160)`, unique, nullable backfilled from `'yv_' || replace(id::text, '-', '')`, indexed)
   - `media_config` (`JSON`, default `{"audio": true, "video": true, "screen_share": true}`)
   - Keep `audio_only` column (default `false` going forward for backward compatibility with existing migration history and legacy reads).
2. **`participants`**
   - `provider_participant_id` (`VARCHAR(128)`, nullable, indexed) — opaque LiveKit participant identity
   - `provider_sid` (`VARCHAR(128)`, nullable) — LiveKit participant SID when reported
   - `published_media_types` (`JSON`, default `[]`) — e.g. `["microphone", "camera", "screen_share"]`
3. **`media_sessions`**
   - `provider_name` (`VARCHAR(32)`, default `'livekit'`, not null)
   - `provider_room_name` (`VARCHAR(160)`, nullable)
   - `provider_participant_sid` (`VARCHAR(128)`, nullable)
   - `published_media_types` (`JSON`, default `[]`)
   - `reconcile_status` (`VARCHAR(32)`, default `'synced'`)
4. **`usage_records`**
   - `provider_name` (`VARCHAR(32)`, default `'livekit'`, not null)
   - `provider_room_name` (`VARCHAR(160)`, nullable)
   - `provider_participant_id` (`VARCHAR(128)`, nullable)
   - `published_media_types` (`JSON`, default `[]`)
   - `billing_unit` remains `'participant_seconds'`. Existing `audio_bytes_sent`/`audio_bytes_received` remain `0` when LiveKit Cloud does not expose byte metrics (no fabricated metrics).
5. **`provider_webhook_events`** (new table — idempotency & audit for inbound provider webhooks)
   - `id` (UUID PK)
   - `provider_name` (`VARCHAR(32)`, not null)
   - `provider_event_id` (`VARCHAR(128)`, not null, unique per provider via `uq_provider_webhook_event`)
   - `event_type` (`VARCHAR(64)`, not null, indexed)
   - `provider_room_name` (`VARCHAR(160)`, nullable, indexed)
   - `room_id` (UUID FK -> `rooms.id` ON DELETE SET NULL, nullable)
   - `status` (`VARCHAR(32)`, default `'processed'`, check in `('processed', 'ignored', 'failed')`)
   - `error_message` (`VARCHAR(512)`, nullable)
   - `received_at` (`TIMESTAMPTZ`, not null)
   - `processed_at` (`TIMESTAMPTZ`, nullable)
6. **`access_tokens`**
   - `provider_name` (`VARCHAR(32)`, default `'livekit'`, not null)
   - `provider_identity` (`VARCHAR(128)`, nullable, indexed)

---

## 3. Unified Permission Model & LiveKit Grant Mapping

Canonical YourVideo permission object (snake_case in Python/REST API; camelCase option in TS SDK):

| YourVideo Permission | Type | Default | LiveKit Mapping |
| --- | --- | --- | --- |
| `can_join` | bool | `true` | `VideoGrants.room_join` (also required to mint token) |
| `can_publish` | bool | `true` | `VideoGrants.can_publish` (master gate; also forced `false` if no publish sub-permission is true) |
| `can_publish_audio` | bool | `true` | `VideoGrants.can_publish_sources` includes `"microphone"` |
| `can_publish_video` | bool | `true` | `VideoGrants.can_publish_sources` includes `"camera"` |
| `can_share_screen` | bool | `false` | `VideoGrants.can_publish_sources` includes `"screen_share"`, `"screen_share_audio"` |
| `can_subscribe` | bool | `true` | `VideoGrants.can_subscribe` |
| `can_mute_self` | bool | `true` | Application-enforced client/UI capability (no independent LiveKit JWT grant) |
| `can_disconnect_participants` | bool | `false` | Application-enforced backend authorization (never grants raw `room_admin` JWT to untrusted clients!) |
| `can_manage_room` | bool | `false` | Application-enforced backend authorization (`VideoGrants.room_admin` is **not** issued to client tokens) |

Authority & Anti-Elevation Rules:
- Clients cannot supply arbitrary elevated permissions.
- When `join` is called with explicit `permissions`, each boolean is intersected with `room.default_permissions` (for restricted flags) unless the caller is an authenticated project backend API key / project owner JWT explicitly authorized to manage room policy; even then, `can_publish_audio`/`can_publish_video`/`can_share_screen` are further constrained by `room.media_config` (`audio`, `video`, `screen_share`).
- If `room.media_config.video == false`, `can_publish_video` is forced `false` in the minted grant.
- If `room.media_config.screen_share == false`, `can_share_screen` is forced `false` in the minted grant.
- `can_publish_sources` is computed explicitly; if empty, `can_publish` is set `false`.
- `can_update_own_metadata` is set `false` by default to prevent client metadata tampering / PII injection.

---

## 4. Provider Abstraction (`control-plane/app/adapters/`)

### `media_provider.py`
Abstract interface `MediaProvider` with typed dataclasses (`ProviderRoom`, `ProviderParticipant`, `ProviderTokenResult`, `ProviderWebhookEvent`, `ProviderError`, `MediaProviderUnavailableError`):
- `create_or_ensure_room(room_name, max_participants, empty_timeout_seconds, metadata)`
- `get_room(room_name)`
- `close_room(room_name)`
- `list_participants(room_name)`
- `remove_participant(room_name, identity)`
- `update_participant_permissions(room_name, identity, permissions)`
- `create_participant_token(room_name, identity, display_name, permissions, ttl_seconds)`
- `verify_webhook(raw_body, auth_header)`
- `health_check()`

### `livekit.py`
- `LiveKitMediaProvider(MediaProvider)`:
  - Uses official `livekit.api` (`LiveKitAPI`, `AccessToken`, `VideoGrants`, `ParticipantPermission`, `TrackSource`, `WebhookReceiver`, `TokenVerifier`, `CreateRoomRequest`, `ListRoomsRequest`, `DeleteRoomRequest`, `ListParticipantsRequest`, `RoomParticipantIdentity`, `UpdateParticipantRequest`).
  - Short timeouts, safe `aclose()` lifecycle per request/client, structured logging with zero secrets/tokens.
  - Translates exceptions into `MediaProviderError` / `MediaProviderUnavailableError` without leaking secrets or fabricating success.
- `MockMediaProvider(MediaProvider)`:
  - Explicit development/test provider (`provider_name = "mock"`, `simulated = True`).
  - Never pretends to connect to LiveKit Cloud; returns `mock://localhost` URL, deterministic HS256-signed mock token (clearly typed `simulated`), in-memory room/participant tracking, and strict signature check helper for tests.
  - Refused in `staging` / `production` environments at config validation time.

---

## 5. API Surface Changes

Preserves existing `/v1/auth/*`, `/v1/projects/*`, `/v1/billing/*`, `/v1/agents/*`, `/v1/projects/{project_id}/webhooks/*`, and adds/adapts:

- `POST /v1/rooms`: Accepts `media_config: { audio, video, screen_share }`, `max_participants`, `ttl_seconds`, `default_permissions` (unified model). Rejects `audio_only: true` conflicts cleanly or treats legacy `audio_only: true` as `{ audio: true, video: false, screen_share: false }`.
- `GET /v1/rooms`, `GET /v1/rooms/{id}`, `PATCH /v1/rooms/{id}`, `POST /v1/rooms/{id}/close` (calls `MediaProvider.close_room`).
- `POST /v1/rooms/{id}/join`: Issues short-lived LiveKit token (default TTL `900s`, configurable up to `room.expires_at` and max `3600s` for security), opaque `provider_identity` (`p_<participant_uuid_hex>`), returns `provider_url`, `token`, `expires_at`, `room_id`, `participant_uuid`, `external_user_id`, `display_name`, `permissions`, `media_config`, `provider` (`"livekit"` | `"mock"`), `simulated` (`bool`).
- `POST /v1/rooms/{id}/tokens`: Alias / dedicated endpoint for minting or refreshing participant tokens with least-privilege permissions.
- `POST /v1/rooms/{id}/leave`: Revokes tokens, disconnects active LiveKit participant, finalizes session idempotently.
- `GET /v1/rooms/{id}/participants`: Returns control-plane participants (optional `?sync=true` to compare with provider state).
- `POST /v1/rooms/{id}/participants/{ref}/kick`: Revokes token, updates state, calls `MediaProvider.remove_participant`, emits `participant.kicked` + `participant.left` + audit log.
- `PATCH /v1/rooms/{id}/participants/{ref}/permissions`: Updates participant permissions in DB and applies via `MediaProvider.update_participant_permissions`.
- `POST /v1/rooms/{id}/tokens/{token_id}/revoke`: Explicit token revocation + optional provider disconnect.
- `POST /v1/rooms/{id}/bans`, `GET /v1/rooms/{id}/bans`, `DELETE /v1/rooms/{id}/bans/{ban_id}`: Retained & calls `remove_participant` immediately on ban.
- `POST /v1/webhooks/livekit`: Official LiveKit webhook ingestion endpoint (raw body + `Authorization` header verified via `WebhookReceiver`).
- `GET /health`, `GET /ready`, `GET /v1/health`, `GET /metrics`: Updated to YourVideo naming and LiveKit provider health check.

---

## 6. Webhook Event Mapping

| LiveKit Event | Canonical YourVideo Event | Side Effects |
| --- | --- | --- |
| `room_started` | `room.started` | Ensure active `RoomSession`, record `provider_webhook_events` |
| `room_finished` | `room.closed` | Finalize open `MediaSession`s, close `RoomSession`, record usage |
| `participant_joined` | `participant.joined` | Mark participant `joined`, open `MediaSession` (idempotent on SID), update peak concurrency |
| `participant_left` | `participant.left` | Finalize `MediaSession`, insert idempotent `UsageRecord`, enqueue `usage.recorded`, debit credits |
| `participant_connection_aborted` | `participant.left` | Finalize with `disconnect_reason="connection_aborted"` |
| `track_published` | `track.published` | Append track source to `published_media_types` on `Participant` & `MediaSession` |
| `track_unpublished` | `track.unpublished` | Record event; update active published state safely |

Out-of-order and duplicate safety:
- Unique constraint `uq_provider_webhook_event(provider_name, provider_event_id)` prevents reprocessing duplicate webhook deliveries.
- `UsageRecord.media_session_id` unique constraint prevents double billing.
- `CreditLedgerEntry.reference_id` unique constraint prevents double credit debit.

---

## 7. Security & Privacy Plan

- Separate env prefix (`YOURVIDEO_ENV`, `YOURVIDEO_*`), separate DB (`yourvideo`), separate Redis key prefix (`yvid:`), separate webhook headers (`X-YourVideo-*`), separate API key prefix (`yvid_live_`, `yvid_app_`, `yvid_sec_`).
- Production validator fails fast if: `JWT_SECRET_KEY`, `TOKEN_SIGNING_SECRET`, `API_KEY_PEPPER`, `INTERNAL_API_SECRET` are weak/default; DB/Redis/CORS point to localhost or use wildcards; `MEDIA_PROVIDER != "livekit"`; `LIVEKIT_URL` is missing/not `wss://`; `LIVEKIT_API_KEY` or `LIVEKIT_API_SECRET` are missing/dev placeholders.
- LiveKit credentials are NEVER placed in `VITE_*` variables or SDK bundles.
- Anonymous identity enforcement: `provider_identity` is always opaque (`p_<uuid_hex>`). Validation rejects obvious PII (email patterns, phone numbers) in `participant_id`? Wait — external apps may send opaque IDs; we ensure `provider_identity` sent to LiveKit NEVER uses raw `external_user_id`, email, or phone; only `p_<participant_uuid_hex>` goes into LiveKit `identity`, and `display_name` (sanitized alias) goes into LiveKit `name`. Zero metadata/attributes carrying PII.
- Structured logs never log secrets, API keys, JWTs, LiveKit tokens, or webhook signing secrets.

---

## 8. SDK, Frontend & Playground Migration

1. **SDK (`sdk/` → `@yourvideo/client-sdk`):**
   - Replace `mediasoup-client` and `signaling.ts` with `livekit-client`.
   - Export `YourVideoClient`, `YourVideoRoom` (or integrated room controller), `YourVideoError`, typed events (`connectionStateChanged`, `participantJoined`, `participantLeft`, `trackSubscribed`, `trackUnsubscribed`, `trackMuted`, `trackUnmuted`, `activeSpeakersChanged`, `connectionQualityChanged`, `reconnecting`, `reconnected`, `disconnected`, `localTrackPublished`, `localTrackUnpublished`, `error`).
   - Support two clean patterns:
     1. Backend-issued token connect: `client.connect({ url, token })` (recommended browser pattern — zero API key in browser!).
     2. Server/trusted convenience: `client.joinRoom({ roomId, participant, token? })` fetching from YourVideo backend when configured with `apiUrl` + `authToken`/`apiKey` (with clear security doc warning against browser master API keys).
   - Controls: `enableMicrophone`, `disableMicrophone`, `setMicrophoneEnabled`, `enableCamera`, `disableCamera`, `setCameraEnabled`, `enableScreenShare`, `disableScreenShare`, `setScreenShareEnabled`, `switchDevice`, `leave`, `getParticipants`, `getConnectionQuality`, `getConnectionStats`.
   - Include `sdk/examples/basic-video-room.ts`, updated Vitest suite with mocked `livekit-client` `Room`.
2. **Frontend (`frontend/` → `@yourvideo/frontend`):**
   - Remove `mediasoup-client` from `package.json`; install `livekit-client` (and/or link `@yourvideo/client-sdk`).
   - Create `src/services/media/videoEngine.ts` + `audioMonitor.ts` backed by `livekit-client`.
   - Update `MediaSessionContext.tsx`, `env.ts`, `endpoints.ts`, `types/api.ts`, `ConsoleLayout.tsx`, `DashboardPage.tsx`, `RoomsPage.tsx`, `RoomDetailPage.tsx`, `DiagnosticsPage.tsx`, `EventLogsPage.tsx`, `ClientDemoPage.tsx`, `VoicePlaygroundPage.tsx` (upgraded to support camera/mic/screen share + local/remote video tiles), `AuthPages.tsx`, `AccountPages.tsx`, `ProjectsPage.tsx`, `ApiKeysPage.tsx`, `WebhooksPage.tsx`, `UsagePage.tsx`.
3. **Playground (`playground/` → `@yourvideo/playground`):**
   - Fix workspace dependency on `@yourvideo/client-sdk` (`file:../sdk` + Vite alias + proper `npm install` / symlink or package install).
   - Build `MediaRoom.tsx` (replacing `VoiceRoom.tsx`) with auth, project selection, room creation, join/leave, mic toggle, camera toggle, screen share toggle, local video preview, remote participant video/audio grid, device selection, participant list + kick action, connection state, network quality, reconnection banner, error states.

---

## 9. AI Runtime & Infrastructure Migration

- `ai-runtime/`: Preserve all existing STT/LLM/TTS orchestration, multilingual pipeline, and tool calling. Update default branding/env vars (`YOURVIDEO_ENV` with clean defaults), document LiveKit participant adapter architecture (`control-plane/app/adapters/ai_participant.py`), deprecate legacy `opus_rtp.py`/`rtp_audio.py` PlainTransport bridge without breaking existing `ai-runtime` pytest (10/10).
- `docker-compose.yml` & `docker-compose.staging.yml`: Remove `media-plane` and `coturn` services and `40000-40100` port ranges. Retain `postgres`, `redis`, `control-plane`, `frontend`, `playground`, optional `ai-runtime` (under `profiles: ["ai"]`).
- `infra/scripts/setup-windows-infra.ps1`, `start-local.ps1`, `stop-local.ps1`, `backup-restore-check.ps1`: Update to YourVideo (`yourvideo` DB, no `media-plane`, no `mediasoup-worker`).
- `.env.example`, `.gitignore`, `.dockerignore`: Full YourVideo hygiene.

---

## 10. Milestones & Verification Strategy

| Phase | Milestone | Verification |
| --- | --- | --- |
| 0–1 | Audit & migration plan | Docs created (`YOURVIDEO_INITIAL_AUDIT.md`, `YOURVIDEO_MIGRATION_PLAN.md`) |
| 2 | Identity, config, `.env.example`, `.gitignore` | Config validation unit tests |
| 3 | `livekit-api` install + `media_provider.py` + `livekit.py` | Mocked LiveKit adapter unit tests + grant tests |
| 4–5 | Migration `0006`, room lifecycle, unified permissions, token security, revocation | Control-plane tests (mocked/SQLite-or-PG where available; explicit note if PG unavailable) |
| 6 | Inbound LiveKit webhooks, reconciliation, usage metering | Signature verification, replay/idempotency, out-of-order, reconciliation unit tests |
| 7 | `@yourvideo/client-sdk` (`livekit-client`) | `typecheck`, `build`, `vitest` |
| 8 | `frontend/` migration | `typecheck`, `build`, grep check for zero `mediasoup` imports |
| 9 | `playground/` migration | `typecheck`, `build`, grep check for zero `mediasoup` imports |
| 10 | `ai-runtime/` compatibility & adapter isolation | `pytest` (10/10) |
| 11 | Windows scripts & Docker Compose | PowerShell syntax check, YAML validation |
| 12 | Security validation, real LiveKit Cloud integration test harness (gated by env vars) | Full test matrix vs baseline |
| 13 | All docs + `docs/YOURVIDEO_IMPLEMENTATION_REPORT.md` | Accuracy review against actual code & tests |

---

## 11. Risks & External Dependencies

1. **No local PostgreSQL / Redis / Docker on this host:** Alembic migration execution and live PG integration tests cannot run directly on this machine unless portable binaries are downloaded or Docker/PG is provided. Unit tests should verify schema/model integrity, FastAPI route behavior, adapter behavior, webhook verification, and reconciliation using cleanly isolated SQLite/in-memory or mocked sessions *while clearly flagging PostgreSQL-specific migration execution as unverified locally* (and we can check whether PostgreSQL-only types/indexes require keeping PG compatibility tests separate).
2. **No LiveKit Cloud credentials configured:** Real LiveKit Cloud WebRTC audio/video/screen-share and server API round-trips require `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`. We will implement a gated integration test (`tests/integration/test_livekit_cloud.py` skipped unless env vars are set) and clearly mark live LiveKit Cloud verification as *blocked by external credentials*.
3. **Python 3.15.2 wheel compatibility for `livekit-api`:** Verify `pip install livekit-api` compatibility immediately in Phase 3; report any issue immediately if binary dependencies fail on cp315.
4. **Copied `.venv`:** Works via `control-plane\.venv\Scripts\python.exe -m ...` despite stale `command` string in `pyvenv.cfg`.
5. **No `.git` directory:** `d:\Video API` is not currently a git repo; changes should be clean and verified carefully without relying on `git diff`.
