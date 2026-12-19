# YourVoice Frontend & Full-Stack Integration Plan

**Workspace:** `D:\Audio Agent\Audio API - Frontend`  
**Frontend Directory:** `frontend/` (independent Vite + React + TypeScript application on port `5174`)

---

## 1. Phase Breakdown

### Phase 0 — Workspace Inspection (Current)
- Inspect Control Plane, Media Plane, SDK, Playground, AI Runtime, `.env`, and `.local-infra`.
- Verify isolation from `D:\Audio Agent\Audio API`.
- Produce `docs/BACKEND_DISCOVERY.md` and `docs/DEVELOPMENT_PLAN.md`.

### Phase 1 — Backend Isolation & Validation
1. Resolve port & DB isolation with `D:\Audio Agent\Audio API` (remove stale copied `.pids/*.pid` and `.local-infra/pgdata/postmaster.pid` in `Audio API - Frontend`, apply approved `CORS_ORIGINS` update in `.env` for `:5174`, start isolated PostgreSQL, Redis, Control Plane, and Media Plane).
2. Verify `/ready` (`postgres.ok` and `redis.ok`), Media Plane `/health`, Alembic head (`0005_stage5_billing_plans`), and existing test suites (`pytest`, `vitest`).
3. Revalidate end-to-end API flows against isolated services:
   - Register user A & user B (`POST /v1/auth/register`)
   - Protected `GET /v1/auth/me`
   - Create project (`POST /v1/projects`)
   - Generate API key (`POST /v1/projects/{id}/api-keys`)
   - Authenticate via `X-API-Key` without bearer token
   - Confirm cross-user `403` isolation on `GET /v1/projects/{id}`

### Phase 2 — Frontend Foundation (`frontend/`)
- Initialize `frontend/` with Vite, React 19, TypeScript (strict), Tailwind CSS, `lucide-react`, `react-router-dom`, `@tanstack/react-query`, `recharts` (lightweight charting for real usage data), and `mediasoup-client@^3.26.0`.
- Configure `frontend/vite.config.ts` strictly on port `5174` (`strictPort: true`), `frontend/.env.example` (`VITE_API_BASE_URL=http://127.0.0.1:8000`, `VITE_MEDIA_WS_URL=ws://127.0.0.1:3001/ws`).
- Build Linear/Vercel/Stripe-inspired dark developer infrastructure design system (deep charcoal surfaces `#09090b`/`#111114`/`#18181b`, crisp `1px` borders, restrained violet/blue accents, semantic emerald/amber/red states, tabular monospace metrics).
- Build persistent sidebar application shell (`Overview`, `Workspace`, `Developer Tools`, `Demonstrations`, `Account`) with responsive mobile drawer, breadcrumbs, and live Control/Media status indicators.
- Implement Authentication (`/login`, `/register`, protected route wrapper, `sessionStorage` token persistence, JWT expiry decode/guard, 401 auto-signout, `/account/profile`, `/account/settings`).

### Phase 3 — Developer Console
- **Dashboard (`/`)**: Control & Media health summary, active rooms/participants/projects counts, recent rooms & sessions, real usage summary & chart from `/v1/projects/{id}/usage/export` (with explicit empty/unavailable states when no records exist).
- **Projects (`/projects`, `/projects/:projectId`)**: List, create, inspect (`id`, `app_id`, `status`, `created_at`), rotate `app_secret` (shown once), project rooms & sessions tabs.
- **API Keys (`/api-keys`)**: Project selector, generate key modal (plaintext shown once + copy button, never logged), prefix/status/last-used/created table, revoke action.
- **Rooms (`/rooms`, `/rooms/:roomId`)**: Create room (`external_name`, `max_participants`, `ttl_seconds`, `default_permissions`), list/filter, edit (`PATCH`), join token minter + Client Demo invite link generator, leave, close, participant list, kick, bans (create/list/revoke).
- **Sessions (`/sessions`)**: Project-scoped `RoomSession` table (`status`, `peak_participants`, `started_at`, `ended_at`, duration).
- **Participants (`/participants`)**: Project + Room selector showing participants, permissions, status, join/leave times, kick & ban actions.
- **Usage & Analytics (`/usage`)**: Real usage totals, billing plan & credits overview, plan switch / credit adjustment, invoice line-item chart + JSON/CSV export download.
- **Webhooks (`/webhooks`)**: Endpoint CRUD, one-time `signing_secret` reveal, delivery log inspection, manual redeliver.
- **API Playground (`/tools/api-playground`)**: Fetches live `/openapi.json`, builds operation catalog (excluding or marking `/internal/*` clearly), method/path/param/header/JSON body editor, optional current JWT or pasted API key attachment (never persisted/logged), real fetch execution with status, latency ms, response headers/JSON, and session request history.

### Phase 4 — Live Voice Playground & Media Engine (`frontend/src/services/websocket`, `frontend/src/services/mediasoup`)
- Implement strict `protocolVersion: "1.0"` `SignalingClient` (request/response correlation via `requestId`, event emitter, raw event capture for Event Logs).
- Implement `VoiceMediaService` on `mediasoup-client`:
  - `room.join` -> load `Device` with `routerRtpCapabilities`
  - Create & connect `sendTransport` and `recvTransport` (`transport.create`, `transport.connect`, `transport.restartIce`)
  - Capture mic (`getUserMedia`), produce Opus audio (`producer.create`)
  - Consume existing `peers[].producers` and dynamic `producer.created` (`consumer.create` + `consumer.resume`)
  - Manage HTML `<audio>` playback + `setSinkId` audio output device switching (where browser supports it) + autoplay unlock handling
  - Mute/unmute (`participant.muted`/`unmuted` + local track/producer pause/resume)
  - Mic enable/disable + device hot-swap (`replaceTrack`)
  - Clean leave (`room.leave` + closing consumers/producers/transports/tracks)
  - `RTCPeerConnection.getStats()` polling (ICE state, DTLS state, RTT, packet loss, sent/received bitrate & bytes)
- Build **Live Voice Playground (`/tools/voice-playground`)**, **Connection Diagnostics (`/tools/diagnostics`)**, and **Event Logs (`/tools/events`)**.

### Phase 5 — Two-Participant Bidirectional Audio Verification
- Dedicated two-participant test workflow (and Playwright automated verification in Chrome with real fake-device audio streams + manual two-tab flow) proving:
  - Independent Participant A & Participant B sessions join the same room
  - Both create & connect send/recv transports
  - Both publish Opus audio & consume each other's remote track
  - Real RTP `bytesSent > 0` and `bytesReceived > 0` in both directions
  - Mute/unmute sync across peers
  - Independent leave & clean resource teardown

### Phase 6 — Client Demo (`/demo`)
- Separate minimal customer-facing layout (no developer sidebar, no API keys, no developer credentials, no internal logs, no admin controls).
- Landing screen: YourVoice branding, concise intro, Room ID + Invite Token / Code (or `?roomId=...&token=...` link), Display Name input, live Microphone permission check, Join button.
- In-call screen: Live participants with active speaking indicators (`AudioLevelObserver` + `AnalyserNode`), connection status, mic mute/unmute, audio device selection, leave call.

### Phase 7 — Final Audit & Documentation
- TypeScript `tsc --noEmit` check, production `vite build`, console error check, security review (no hardcoded secrets, no token logging, cross-user isolation verified), media reliability audit, and `docs/IMPLEMENTATION_REPORT.md`.

---

## 2. Proposed Frontend Architecture

```text
frontend/
  src/
    app/            # App providers (QueryClient, AuthProvider, MediaSessionProvider, Router)
    components/     # Reusable UI primitives (Button, Card, Badge, Modal, Table, EmptyState, CodeBlock)
    layouts/        # ConsoleLayout (sidebar + topbar), AuthLayout, DemoLayout
    pages/          # Route-level page components
    features/
      authentication/
      dashboard/
      projects/
      api-keys/
      rooms/
      sessions/
      participants/
      usage/
      webhooks/
      api-playground/
      voice-playground/
      diagnostics/
      events/
      client-demo/
      account/
    services/
      api/          # Typed HTTP client & endpoint modules
      websocket/    # Protocol v1.0 SignalingClient & event types
      mediasoup/    # VoiceMediaService (Device, Transports, Producers, Consumers, WebRTC stats)
    hooks/          # useMediaDevices, useAudioLevels, useRtcDiagnostics
    types/          # Shared TS interfaces matching backend Pydantic schemas
    utils/          # Formatting, JWT exp decode (non-secret claims), safe error parser
    config/         # Env config (VITE_API_BASE_URL, VITE_MEDIA_WS_URL)
    styles/         # Tailwind v4 / design tokens
  public/
  package.json
  vite.config.ts
  tsconfig.json
  .env.example
```
