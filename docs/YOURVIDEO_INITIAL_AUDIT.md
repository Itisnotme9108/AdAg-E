# YourVideo Initial Repository Audit & Baseline

Date: 2026-12-19
Workspace: `d:\Video API` (copied from YourVoice; no `.git` metadata present)
Target Product: **YourVideo** — independent real-time audio/video communication infrastructure platform powered by **LiveKit Cloud**.

---

## 1. Repository Structure Overview

The repository is a multi-package workspace originally built for **YourVoice** (audio-only WebRTC SFU using FastAPI + PostgreSQL + Redis + Node.js/mediasoup + custom WebSocket signaling):

| Directory / File | Original Role | Notes |
| --- | --- | --- |
| `control-plane/` | FastAPI Control Plane (`SQLAlchemy`, `Alembic`, `PostgreSQL`, `Redis`) | 18 tables across Alembic revisions `0001`–`0005`; 8 routers (`auth`, `projects`, `rooms`, `agents`, `billing`, `webhooks`, `observability`, `internal`); 2 adapters (`ai_participant`, `telephony`). |
| `media-plane/` | Node.js/TypeScript mediasoup SFU + custom WS v1 signaling server | Spawns C++ `mediasoup-worker` binaries, manages `WebRtcTransport`, `PipeTransport`, `AIMediaBridge` (`PlainTransport`), Redis node discovery & room routing. |
| `sdk/` | `@yourvoice/client-sdk` TypeScript SDK | Depends on `mediasoup-client` + custom `SignalingClient` (WebSocket). Audio-only. |
| `frontend/` | `@yourvoice/frontend` React 19 + Vite + Tailwind Developer Console | Full developer dashboard (15 feature modules) including `Rooms`, `API Keys`, `Webhooks`, `Usage`, `Diagnostics`, `EventLogs`, `ApiPlayground`, `VoicePlayground`, and standalone public `/demo` (`ClientDemoPage`). Imports `mediasoup-client` directly via `src/services/mediasoup/`. |
| `playground/` | `@yourvoice/playground` React 19 + Vite Developer Playground | Separate standalone developer testing app on port `5173`. Depends on `@yourvoice/client-sdk` (`file:../sdk`). Includes `VoiceRoom.tsx` and `AgentPanel.tsx`. |
| `ai-runtime/` | Standalone FastAPI conversational AI runtime | `pipeline.py`, `providers.py`, `multilingual.py`, `tools.py`, plus mediasoup-coupled `opus_rtp.py` & `rtp_audio.py`. |
| `infra/` | Infrastructure configs and Windows scripts | `caddy/Caddyfile`, `coturn/turnserver.conf`, `scripts/setup-windows-infra.ps1`, `start-local.ps1`, `stop-local.ps1`, `backup-restore-check.ps1`. |
| `tests/` | Playwright E2E and load tests | `tests/e2e/*.spec.ts`, `verify-connectivity.mjs`, `tests/load/load_test.mjs`. |
| `docs/` & root `*.md` | Prior YourVoice documentation | Root docs (`README.md`, `ARCHITECTURE.md`, `API_REFERENCE.md`, etc.) and `docs/*.md`. |
| `.env` & `dump.rdb` | Copied local artifacts (gitignored) | Present in root from copy; **not** to be exposed or committed. `.env` contains old `YOURVOICE_*`, `MEDIASOUP_*`, `TURN_*` keys and no `LIVEKIT_*` keys. |
| `.github/` | Absent | Not present in copied repository. |
| `.local-infra/` | Absent | Portable PostgreSQL/Redis binaries were not copied into this workspace. |

---

## 2. Available Runtimes & Tools

| Runtime / Tool | Status | Version / Location |
| --- | --- | --- |
| Python (system) | Available | `C:\Users\Admin\AppData\Local\Python\bin\python.exe` |
| Python (control-plane `.venv`) | Available (copied venv) | Python `3.15.2` (`pyvenv.cfg` still references old `command` path, works when invoked via `python.exe -m ...`) |
| Node.js | Available | `v24.15.0` (`C:\Program Files\nodejs\node.exe`) |
| npm | Available | `11.12.1` (`npm.cmd`) |
| Git | Available | `C:\Program Files\Git\cmd\git.exe` (`d:\Video API` is not initialized as a git repo) |
| Docker | **NOT FOUND** | Not installed on host |
| PostgreSQL (`psql`) | **NOT FOUND** | Not on PATH; port `5432` not listening |
| Redis (`redis-server`) | **NOT FOUND** | Not on PATH; port `6379` not listening |
| `uv` | **NOT FOUND** | Not installed |

External package registry check:
- npm `livekit-client`: latest `2.26.3`
- PyPI `livekit-api`: latest `2.1.0`

Key installed Python packages in `control-plane/.venv`:
`fastapi==0.165.2`, `starlette==1.10.0`, `sqlalchemy==2.1.10`, `alembic==1.20.1`, `psycopg==3.3.9`, `redis==8.2.0`, `PyJWT==2.15.1`, `bcrypt==5.1.0`, `cryptography==51.0.1`, `pydantic==2.14.4`, `pydantic-settings==2.16.4`, `httpx==0.29.0`, `opentelemetry-api==1.46.1`, `pytest==9.2.0`, `pytest-asyncio==1.5.0`.

---

## 3. Baseline Validation Results (Before Modifications)

| Component | Command | Result | Notes |
| --- | --- | --- | --- |
| `sdk/` | `npm.cmd run typecheck` | **PASS** | Clean |
| `sdk/` | `npm.cmd test` (Vitest) | **PASS (4/4)** | `1.60s` (`client.test.ts`) |
| `frontend/` | `npm.cmd run typecheck` | **PASS** | Clean |
| `frontend/` | `npm.cmd run build` | **PASS** | `4.88s`, 2184 modules (chunk size > 500 kB warning) |
| `playground/` | `npm.cmd run typecheck` | **FAIL (existing)** | `TS2307: Cannot find module '@yourvoice/client-sdk'` — `playground/node_modules/@yourvoice/client-sdk` is an empty non-symlinked directory after copy |
| `media-plane/` | `npm.cmd run typecheck && build && test` | **PASS (9/9)** | `2.24s` (spawns real `mediasoup-worker.exe`; logs Redis `ECONNREFUSED`) |
| `control-plane/` | `pytest tests/test_adapters.py -q` | **PASS (2/2)** | `0.02s` (no DB required) |
| `control-plane/` | Full `pytest` suite | **BLOCKED (env)** | Requires live PostgreSQL (`:5432`) and Redis (`:6379`); timed out waiting for local DB/Redis connection |
| `ai-runtime/` | `pytest -q` | **PASS (10/10)** | `8.60s` (deterministic mock providers, no DB required) |
| Alembic migrations | `alembic upgrade head` | **BLOCKED (env)** | No local PostgreSQL running |
| Playwright E2E / Load | `tests/e2e`, `tests/load` | **BLOCKED (env)** | Requires running backend, DB, Redis, and media services |

---

## 4. Component Classification & Dependency Map

### 4.1 REUSE (Preserve & Adapt Identity)
- `control-plane/app/routers/auth.py` — Registration, login, `/me`
- `control-plane/app/security.py` — `bcrypt` password hashing, `HMAC-SHA256` API key hashing/peppering, user JWTs, `AuthContext`, `resolve_authorized_project`, rate limiting (Redis + in-process fallback), `revoke_room_tokens`
- `control-plane/app/routers/projects.py` — Project CRUD, credential rotation, API key CRUD/revocation, project usage/rooms/sessions
- `control-plane/app/db.py`, `app/redis_client.py`, `app/audit.py` — Core DB/Redis/Audit helpers
- `control-plane/app/billing.py`, `app/routers/billing.py` — Billing plans, subscriptions, credit ledger, invoice JSON/CSV exports (adapted from `audio` to generic RTC `media` / `rtc_audio`/`rtc_video` naming where safe, preserving backward-compatible schema fields)
- `control-plane/app/webhooks.py`, `app/routers/webhooks.py` — Outbound durable transactional webhook outbox, HMAC signatures, retry backoff, redelivery
- `control-plane/app/models.py` & `alembic/versions/0001..0005` — Complete 18-table relational history (preserved intact; new migration `0006` adds YourVideo/LiveKit fields cleanly)
- `ai-runtime/app/{multilingual.py,pipeline.py,providers.py,tools.py,http_pool.py,main.py}` — Multilingual STT/LLM/TTS orchestration independent of mediasoup
- `frontend/src/{components/,layouts/,features/{account,api-keys,api-playground,authentication,projects,sessions,usage,webhooks}/}` — Reusable developer console UI shell and CRUD pages

### 4.2 ADAPT (Redesign for YourVideo + LiveKit Cloud)
- `control-plane/app/config.py` — Support `YOURVIDEO_*` (with clear deprecation-free separation from `YOURVOICE_*`), add `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `MEDIA_PROVIDER` (`livekit` | `mock`), remove required `MEDIA_HOST`, `PUBLIC_SIGNALING_URL`, `STUN_URLS`, `TURN_URLS`, `TURN_SHARED_SECRET`
- `control-plane/app/adapters/` — Add `media_provider.py` (provider abstraction ABC + dataclasses) and `livekit.py` (`LiveKitMediaProvider` + `MockMediaProvider` explicitly flagged `simulated=True`)
- `control-plane/app/models.py` + `alembic/versions/0006_yourvideo_livekit.py` — Add `provider_name`, `provider_room_name`, `media_config` JSON to `rooms`; `provider_participant_id`, `published_media_types` JSON to `participants`/`media_sessions`/`usage_records`; `video_enabled`/`screen_share_enabled` support; `webhook_events_received` table (or idempotent event tracking) for incoming LiveKit webhook deduplication
- `control-plane/app/schemas.py` — Replace `audio_only=true` hard validator with flexible `media_config` (`audio`, `video`, `screen_share`, backward-compatible optional `audio_only=False` default); unified permission model (`can_join`, `can_publish`, `can_publish_audio`, `can_publish_video`, `can_share_screen`, `can_subscribe`, `can_mute_self`, `can_disconnect_participants`, `can_manage_room`) with explicit LiveKit grant mapping; update `RoomJoinResponse` to return `provider_url` (`livekit_url` alias), `token`, `expires_at`, `room_id`, `provider_room_name` (internal/opaque), `permissions`
- `control-plane/app/routers/rooms.py` — Create/ensure room via `MediaProvider`, update room, close room via `MediaProvider`, issue short-lived LiveKit access tokens with least-privilege grants, enforce anonymous opaque identity (no PII in LiveKit identity/metadata/attributes), revoke tokens AND disconnect active participant via `MediaProvider.remove_participant()`, remove `_select_signaling_url_for_room`, `_notify_media_plane_*`, and Redis `yv:node:*` / `yv:room:*:owner` routing
- `control-plane/app/routers/webhooks.py` (plus new `livekit_webhooks.py`) — Add `POST /v1/webhooks/livekit` verified via official `livekit.api.WebhookReceiver`, deduplicate out-of-order/retried events, translate to canonical YourVideo events (`room.started`, `room.closed`, `participant.joined`, `participant.left`, `participant.kicked`, `track.published`, `track.unpublished`, `usage.recorded`)
- `control-plane/app/reconciliation.py` — LiveKit-aware reconciliation comparing DB rooms/participants/sessions with `MediaProvider.list_participants()` / room lookup without destructive deletion on uncertain provider errors
- `control-plane/app/routers/observability.py` — Replace mediasoup `/metrics` fetch with `MediaProvider` status/health probe + YourVideo Prometheus metrics (`yourvideo_*`)
- `control-plane/app/routers/agents.py` & `control-plane/app/adapters/ai_participant.py` — Decouple from `media-plane` `/ai-bridge/detach`; issue LiveKit-compatible participant credentials; keep AI runtime isolated so it does not block core A/V
- `control-plane/app/routers/internal.py` — Retain internal AI telemetry endpoint and reconciliation trigger; remove obsolete mediasoup token-verify assumptions or mark deprecated/internal-only
- `sdk/` — Migrate to `@yourvideo/client-sdk` powered by `livekit-client` (`YourVideoClient`), supporting audio, video, screen share, remote subscriptions, device selection, connection state, reconnection, network quality, typed events, typed errors
- `frontend/` — Replace `src/services/mediasoup/` with LiveKit-backed `src/services/media/` using `livekit-client` (or `@yourvideo/client-sdk`); update all pages (`Rooms`, `RoomDetail`, `Dashboard`, `Diagnostics`, `EventLogs`, `ClientDemo`, `VoicePlayground` -> Video/Media Playground, `ConsoleLayout`, `env.ts`) to remove `mediasoup-client` and support audio+video+screen share
- `playground/` — Migrate to `@yourvideo/client-sdk` (audio, video, screen share, local/remote video tiles, device selectors, kick participant, network quality, connection state, error states, reconnection)
- `infra/` & Docker Compose — Remove `coturn` and `media-plane` from active Compose stacks & startup scripts; rebrand DB/Redis/containers/env vars to `yourvideo`; keep Windows local dev scripts without Docker
- `.env.example`, `.gitignore`, `.dockerignore` — Clean YourVideo env template, ensure no secrets or runtime artifacts are tracked

### 4.3 REPLACE / DEPRECATE (Mediasoup & Legacy Signaling)
All active references to the following were mapped across the repository:
- `media-plane/` (`mediasoup`, `wsServer.ts`, `workerManager.ts`, `roomManager.ts`, `redisCoord.ts`, `aiBridge.ts`) — **Obsolete.** Kept out of all active startup scripts, Docker Compose, and runtime dependencies. (We will remove the dependency from all active code and clearly mark/retire `media-plane/`.)
- `infra/coturn/turnserver.conf` — **Obsolete** for LiveKit Cloud (LiveKit Cloud manages STUN/TURN/ICE globally).
- `control-plane/app/security.py:build_ice_servers()` — **Obsolete** TURN HMAC-SHA1 credential generation.
- `control-plane/app/routers/rooms.py:_select_signaling_url_for_room()` — **Obsolete** Redis mediasoup node routing (`yv:node:*`, `yv:nodes:active`, `yv:room:*:owner`).
- `frontend/src/services/mediasoup/` & `frontend/src/services/websocket/signaling.ts` — **Replaced** by `livekit-client` / `@yourvideo/client-sdk`.
- `sdk/src/signaling.ts` & `mediasoup-client` dependency in `sdk/package.json` and `frontend/package.json` — **Replaced** by `livekit-client`.
- `ai-runtime/app/{opus_rtp.py,rtp_audio.py}` — **Legacy PlainTransport RTP bridge**; retained only inside `ai-runtime` for existing unit tests with clear deprecation notice pending LiveKit Agents/Python RTC adapter milestone.

---

## 5. Key Security & Privacy Gaps Identified in Inherited Code

1. **Client-supplied permissions accepted verbatim:** In `rooms.py:join_room()`, `effective_permissions = payload.permissions or ...` allowed any caller to pass elevated permissions without validating against room/project policy.
2. **Legacy `audio_only=true` hard lock:** `schemas.py:RoomCreateRequest.enforce_audio_only` rejected video rooms with HTTP 422.
3. **PII / raw ID leakage risk:** `create_room_access_token()` embedded `external_user_id` and `display_name` directly; YourVideo must enforce opaque participant identities and forbid PII in LiveKit identity/metadata/attributes/tokens.
4. **Revocation only updated DB/Redis:** In YourVoice, revoking a token relied on the custom signaling server disconnecting or blocking WS reconnect; with LiveKit Cloud, active participants remain connected until `remove_participant()` is explicitly called on LiveKit.
5. **No incoming provider webhook endpoint:** Only outbound project webhooks existed; incoming LiveKit webhooks (`room_started`, `room_finished`, `participant_joined`, `participant_left`, `track_published`, `track_unpublished`) with official signature verification and idempotency must be added.
6. **Hardcoded `YourVoice` identity & prefix coupling:** Env vars (`YOURVOICE_ENV`), DB URL (`yourvoice`), Redis prefixes (`yv:`), headers (`X-YourVoice-*`), cookie/storage keys, API key prefixes (`yv_live_` can remain neutral or become `yv_vid_` / `yvid_live_`), and package names (`@yourvoice/*`) must be cleanly separated so YourVideo never collides with YourVoice.
7. **Broken `playground` workspace link:** `playground/node_modules/@yourvoice/client-sdk` is an empty folder after copy.
8. **Secrets in local `.env`:** Copied `.env` contains old YourVoice configuration; we will update `.env.example` cleanly and avoid printing or committing `.env` values.
