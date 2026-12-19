# YourVoice Architecture

## 1. Architectural Principles

YourVoice is an **audio-only, real-time voice communication infrastructure** modeled on the clean control/media separation of modern CPaaS platforms (inspired by Agora).

The core architectural boundary separates the platform into two independent planes:

1. **Control Plane (Python / FastAPI / PostgreSQL / Redis)** — Owns identity, developer projects, API keys, room lifecycle, access token issuance & revocation, server-authoritative participant permissions, usage metering, audit logging, and future AI/telephony orchestration contracts. **Never carries continuous RTP/WebRTC media streams.**
2. **Media Plane (Node.js / TypeScript / mediasoup / WebSocket)** — Owns WebRTC signaling, ICE/DTLS-SRTP transport negotiation, Opus audio routing via mediasoup SFU workers/routers, participant media state, and media telemetry. **Never stores persistent billing or developer credentials.**

```
DEVELOPER BACKEND ──(X-API-Key / JWT)──▶ YOURVOICE CONTROL PLANE (FastAPI)
                                            ├── PostgreSQL (10 core tables)
                                            └── Redis (ephemeral state, rate limits, revocations)
                                                  ▲
                                                  │ Internal Auth (X-Internal-Secret)
                                                  │ Token Verify + Lifecycle/Usage Events
                                                  ▼
BROWSER / CLIENT ───(Signed Room Token)──▶ YOURVOICE SIGNALING SERVER (WS v1)
   (@yourvoice/client-sdk)                        │
                                                  ▼
                                           MEDIASOUP SFU MEDIA SERVER
                                            ├── Worker Pool (C++ subprocesses)
                                            ├── Audio-Only Router (Opus 48kHz)
                                            ├── WebRtcTransport (ICE + DTLS-SRTP)
                                            └── Audio Producer ──▶ Audio Consumers
                                                  ▲
                                                  │ STUN / TURN (coturn UDP/TCP)
                                                  ▼
                                           WEBRTC AUDIO CLIENTS
```

---

## 2. Repository Inspection & Dependency Compatibility Analysis

### Environment Findings (Windows Host + WSL2)
- **Workspace State:** Greenfield repository (`d:\Audio Agent\Audio API`).
- **Python Runtime:** Python `3.15.2` (64-bit Windows).
  - *Compatibility finding:* `passlib` is unmaintained and incompatible with modern `bcrypt` / Python 3.15 wheels. We use `bcrypt` directly for user passwords and `HMAC-SHA256` with server-side pepper for API keys and token hashes.
  - *Verified cp315 binary wheels:* `fastapi`, `uvicorn`, `sqlalchemy`, `alembic`, `psycopg[binary]`, `redis`, `pyjwt`, `pydantic`, `bcrypt`, `cryptography`, `pytest`, `httpx`, `websockets`, `playwright`.
- **Node.js Runtime:** Node `v24.15.0`, npm `11.12.1`.
  - *Compatibility finding:* `mediasoup@3.34.0` requires `node >= 22` and ships a prebuilt `mediasoup-worker-3.34.0-win32-x64.tgz` binary on GitHub releases, avoiding the need for local MSVC/meson compilation on Windows.
- **Container & Infrastructure Findings:**
  - Docker Desktop is not installed on the local Windows host, while WSL2 (Ubuntu) is present.
  - `coturn` is POSIX-only (no native Windows binary); it runs inside Docker Compose or WSL2 for NAT traversal / TURN relay, while localhost WebRTC testing works directly via host ICE candidates (`127.0.0.1`).
  - For full zero-Docker Windows local verification, real **PostgreSQL 16** and **Redis 8** portable binaries are bootstrapped locally under `.local-infra/` via `infra/scripts/setup-windows-infra.ps1`, alongside full Docker Compose definitions in `docker-compose.yml`.

---

## 3. Control Plane Design

### Responsibilities
- Developer account registration & JWT authentication (`/v1/auth/*`)
- Project isolation & credential management (`/v1/projects/*`)
- Scoped API key generation (`yv_live_<prefix>_<secret>`), HMAC-SHA256 hashing, and revocation
- Room lifecycle (`POST /v1/rooms`, `GET /v1/rooms`, `GET /v1/rooms/{id}`, `join`, `leave`, `close`)
- Signed, expiring Room Access Token generation (`HS256` JWT with `jti` persisted as a hash in `access_tokens`)
- Server-authoritative permission model (`join`, `publish_audio`, `subscribe_audio`, `mute_self`, `disconnect_participant`)
- Usage metering (`usage_records`), media session telemetry (`media_sessions`), and structured `audit_logs`
- Internal verification & event ingestion endpoints (`/internal/v1/*`) protected by `X-Internal-Secret`
- Authenticated observability endpoint (`GET /v1/health`)

### Database Schema (PostgreSQL + Alembic, UUID PKs)
1. `users` — Developer accounts
2. `projects` — Isolated tenant applications with rotatable project signing secrets
3. `project_api_keys` — Prefix + hashed secrets, status (`active`/`revoked`), `last_used_at`
4. `rooms` — Room configuration (`max_participants`, `audio_only=true`, `expires_at`, `default_permissions`, `status`)
5. `participants` — Participant identity, role, server-enforced permissions, join/leave timestamps
6. `room_sessions` — Active session instances per room with start/end timestamps & peak concurrency
7. `access_tokens` — Token metadata (`token_hash`, `jti`, expiration, revocation timestamp)
8. `usage_records` — Participant-level audio duration & byte counters for metering/billing
9. `media_sessions` — WebRTC transport/ICE/DTLS/producer/consumer stats and disconnect reasons
10. `audit_logs` — Immutable security & lifecycle audit trail
11. `room_bans` — Temporary or permanent participant bans per room
12. `webhook_endpoints` — Per-project HTTPS webhook URLs, subscribed event types, and signing secrets
13. `webhook_deliveries` — Durable transactional webhook outbox with exponential-backoff retries
14. `agent_sessions` — Conversational AI agent lifecycle, configuration, latency, and usage counters
15. `agent_transcripts` — Language-tagged human and AI agent conversation transcripts
16. `billing_plans` — Tiered quotas (`free`, `pro`, `enterprise`) and per-minute pricing
17. `project_subscriptions` — Active plan assignment and prepaid credit balance per project
18. `credit_ledger_entries` — Append-only idempotent grant, top-up, and usage debit ledger

---

## 4. Media Plane & Signaling Design

### Audio-Only SFU Configuration
- **Codec:** Exclusively `audio/opus` (`clockRate: 48000`, `channels: 2`, `useinbandfec: true`, `usedtx: true`). Video/screen-sharing codecs are intentionally omitted.
- **Transport:** `WebRtcTransport` with `enableUdp: true`, `enableTcp: true` (configurable fallback), `preferUdp: true`, DTLS-SRTP media encryption.
- **ICE Protection:** ICE/TURN credentials are minted dynamically by the Control Plane per join response using time-limited coturn HMAC-SHA1 REST credentials; internal media worker ports/secrets are never sent to clients.

### Versioned WebSocket Signaling Protocol (`protocolVersion: "1.0"`)
Every message is validated against strict Zod schemas (`type`, `protocolVersion`, `requestId`, `payload`):
- Client → Server: `room.join`, `room.leave`, `transport.create`, `transport.connect`, `producer.create`, `consumer.create`, `consumer.resume`, `participant.muted`, `participant.unmuted`, `participant.disconnect` (admin permission required), `ping`
- Server → Client: `room.joined`, `participant.joined`, `participant.left`, `producer.created`, `consumer.created`, `participant.muted`, `participant.unmuted`, `room.closed`, `pong`, `error`

### Resource Cleanup & Fault Tolerance
- Heartbeat timeout or WebSocket disconnect triggers deterministic cleanup: close consumers → close producers → close WebRtcTransports → remove peer → emit `participant.left` → send usage/media session telemetry to Control Plane → close empty Router if room closed/expired.

---

## 5. AI-Ready Media Architecture (Extension Boundary)

AI agents are treated as first-class virtual participants **outside** the mediasoup process:

```
[Browser Participants] ◀──WebRTC/DTLS-SRTP──▶ [mediasoup Router]
                                                      ▲
                                        PlainTransport (RTP / Opus)
                                                      ▼
                                          [AI Media Bridge Service]
                                            ├── Incoming Audio Tap ──▶ STT
                                            ├── Transcript ──────────▶ LLM
                                            └── TTS Audio Frames ───▶ RTP Producer
```

- **AI Runtime (`ai-runtime/`):** Standalone FastAPI + `asyncio` service managing RTP audio endpoints attached to `AIMediaBridge`, running VAD → streaming STT → streaming LLM (with allowlisted tool calling) → streaming TTS, supporting mid-conversation language switches and low-latency barge-in cancellation.
- **Media Plane (`src/media/aiBridge.ts` & `src/signaling/redisCoord.ts`):** Attaches mediasoup `PlainTransport` egress/ingest bridges via `/internal/rooms/:id/ai-bridge/attach|detach`, tracks multi-node worker load and room ownership in Redis, supports `PipeTransport` across workers, and exports `/metrics/prometheus` + `/internal/drain`.

---

## 6. Future Telephony & SIP Compatibility (Extension Boundary)

- **Control Plane (`app/adapters/telephony.py`):** Defines `TelephonyAdapter` (abstract interface for `originate_call`, `terminate_call`, `attach_to_room`, `get_call_status`) and `MockTelephonyAdapter` for local development.
- **Integration Model:** An authorized Asterisk / SIP trunk gateway terminates PSTN/SIP signaling externally and bridges G.711/Opus RTP into a mediasoup `PlainTransport`, allowing both browser users and AI participants to converse with authorized telephony endpoints without SIM-box or unauthorized caller ID workarounds.

---

## 7. Staging & Production Ingress Topology

- **Local Development:** `docker-compose.yml` runs `postgres`, `redis`, `coturn`, `control-plane`, `media-plane`, and `playground`.
- **Staging TLS Overlay:** `docker-compose.staging.yml` + `infra/caddy/Caddyfile` terminate HTTPS and `wss://` TLS on port `443`, route `/ws*` to Media Plane (`3001`), route `/v1/*`, `/health`, `/ready`, `/docs*` to Control Plane (`8000`), and explicitly block `/internal/*` with HTTP `403`.
- **Public Media & NAT Traversal:** `MEDIASOUP_ANNOUNCED_IP` and `TURN_EXTERNAL_IP` advertise the host's public IPv4 while exposing UDP/TCP `40000-40100` (`mediasoup`), `3478`/`5349` (`coturn`), and `49152-49252/udp` (TURN relay).
