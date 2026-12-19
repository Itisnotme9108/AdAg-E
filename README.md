# YourVideo — Real-Time Audio/Video Infrastructure Platform

YourVideo is an independent, developer-facing real-time audio and video communication infrastructure platform powered by **LiveKit Cloud**.

Its architecture cleanly separates:
- **Control Plane (`control-plane/`)** — Python + FastAPI + PostgreSQL + Redis. Owns developer accounts, multi-tenant projects, API keys, room lifecycle, unified permissions, least-privilege LiveKit token minting, participant revocation, inbound LiveKit webhooks, outbound signed webhook delivery, usage metering, billing plans, audit logs, and provider reconciliation. **Never carries audio/video media streams.**
- **Media Transport (LiveKit Cloud)** — Managed global WebRTC SFU, ICE/STUN/TURN, adaptive streaming, simulcast, and DTLS-SRTP media encryption. Accessed exclusively via the official `livekit-api` Python Server SDK (backend) and `livekit-client` TypeScript SDK (clients).
- **Client SDK (`sdk/` → `@yourvideo/client-sdk`)** — Typed TypeScript SDK for joining rooms, audio/video/screen-share controls, device selection, remote subscriptions, connection quality, and reconnection.
- **Developer Console (`frontend/` → `@yourvideo/frontend`)** — React 19 + Vite console for managing projects, API keys, rooms, participants, bans, usage/billing, webhooks, diagnostics, and public `/demo`.
- **Developer Playground (`playground/` → `@yourvideo/playground`)** — Standalone React 19 + Vite testing environment for live audio/video/screen-share rooms.
- **AI Runtime (`ai-runtime/`, optional)** — Isolated conversational AI orchestration (does not block core A/V).

> **Note:** Legacy YourVoice `media-plane/` (mediasoup SFU) and `infra/coturn/` are **retired** and unused by YourVideo. See [`media-plane/DEPRECATED.md`](./media-plane/DEPRECATED.md).

## Quick Start

### 1. Configure Environment
```powershell
Copy-Item .env.example .env
```
For offline local development/tests, leave `MEDIA_PROVIDER=mock` (explicitly marks responses `simulated=true`).  
For real audio/video media, set:
```env
MEDIA_PROVIDER=livekit
LIVEKIT_URL=wss://<your-project>.livekit.cloud
LIVEKIT_API_KEY=<your-api-key>
LIVEKIT_API_SECRET=<your-api-secret>
```
**Never put LiveKit secrets in `VITE_*` variables or frontend code.**

### 2. Run with Windows Local Scripts (No Docker)
```powershell
powershell -ExecutionPolicy Bypass -File .\infra\scripts\setup-windows-infra.ps1
powershell -ExecutionPolicy Bypass -File .\infra\scripts\start-local.ps1
```
- Control Plane API & Swagger: `http://127.0.0.1:8000/docs`
- Developer Playground: `http://127.0.0.1:5173`
- Developer Console Frontend: `http://localhost:5174`

### 3. Run with Docker Compose
```bash
docker compose up --build
```
Optional AI runtime: `docker compose --profile ai up --build`.

## Documentation
- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [API_REFERENCE.md](./API_REFERENCE.md)
- [SDK_USAGE.md](./SDK_USAGE.md)
- [SECURITY.md](./SECURITY.md)
- [LOCAL_SETUP.md](./LOCAL_SETUP.md)
- [RUNBOOK.md](./RUNBOOK.md)
- [ROADMAP.md](./ROADMAP.md)
- [STATUS.md](./STATUS.md)
- [docs/YOURVIDEO_INITIAL_AUDIT.md](./docs/YOURVIDEO_INITIAL_AUDIT.md)
- [docs/YOURVIDEO_MIGRATION_PLAN.md](./docs/YOURVIDEO_MIGRATION_PLAN.md)
- [docs/YOURVIDEO_IMPLEMENTATION_REPORT.md](./docs/YOURVIDEO_IMPLEMENTATION_REPORT.md)
