# YourVoice — Real-Time Voice Infrastructure

YourVoice is an audio-only, Agora-inspired real-time voice communication platform with a strict separation between its **Control Plane** (FastAPI + PostgreSQL + Redis) and **Media Plane** (Node.js + TypeScript + mediasoup SFU + WebSocket signaling).

## Key Features (v1 — Audio Only)

- **Multi-Tenant Project & API Key Management:** Isolated developer projects, rotatable app credentials, prefix + HMAC-hashed API keys (`yv_live_...`), and revocation.
- **Room Lifecycle & Access Tokens:** Programmatic room creation (`POST /v1/rooms`), server-authoritative permissions, room expiration, participant caps, and signed `HS256` room tokens persisted by hash/JTI.
- **Self-Hosted mediasoup SFU:** Audio-only Opus (`48kHz`) router, DTLS-SRTP media encryption, UDP + TCP fallback `WebRtcTransport`, and versioned (`1.0`) Zod-validated WebSocket signaling.
- **TypeScript Client SDK (`@yourvoice/client-sdk`):** Clean developer API (`connect`, `enableMicrophone`, `publishAudio`, `mute`, `unmute`, `leave`, `getConnectionStats`, typed events).
- **React Developer Playground:** Minimal UI for testing multi-browser audio rooms, mic device selection, mute/unmute, speaking indicators, and live RTP stats.
- **Future-Ready Extension Boundaries:** Decoupled `AbstractAIParticipant` + `AIMediaBridge` (`PlainTransport`) and `TelephonyAdapter` (`MockTelephonyAdapter` for dev, Asterisk/SIP trunk integration path).

## Quick Start (Windows Local Dev)

```powershell
# 1. Bootstrap local PostgreSQL 16.6, Redis 8.12.1, and Python venv
powershell -ExecutionPolicy Bypass -File .\infra\scripts\setup-windows-infra.ps1

# 2. Build Media Plane, SDK, and Playground
cd media-plane; npm install; npm run build; cd ..
cd sdk; npm install; npm run build; cd ..
cd playground; npm install; npm run build; cd ..

# 3. Start all local services
powershell -ExecutionPolicy Bypass -File .\infra\scripts\start-local.ps1
```

Open `http://127.0.0.1:5173` in two browser tabs, click **Create Room & Mint Token** in Tab 1, copy the Room ID and mint a second token (or join via API) in Tab 2, and speak.

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — System design, Control/Media separation, AI & SIP extension boundaries
- [API_REFERENCE.md](./API_REFERENCE.md) — Control Plane REST API & WebSocket Signaling v1.0 specification
- [SDK_USAGE.md](./SDK_USAGE.md) — `@yourvoice/client-sdk` installation, API, and examples
- [LOCAL_SETUP.md](./LOCAL_SETUP.md) — Windows native, WSL2 (`coturn`), and Docker Compose setup
- [SECURITY.md](./SECURITY.md) — Threat model, token trust, API key hashing, DTLS-SRTP, rate limiting
- [TEST_REPORT.md](./TEST_REPORT.md) — Verified unit, integration, and multi-browser WebRTC audio test results
- [ROADMAP.md](./ROADMAP.md) — Next milestones (AI agents, SIP/Asterisk, recording/transcription, scaling)
