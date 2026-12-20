# YourVideo — End-to-End Test Report

Date: 2026-12-19

## Environment Used
- OS: Windows (PowerShell 5.1)
- Python: `3.15.2` (`control-plane\.venv\Scripts\python.exe`, `livekit-api==2.1.0`)
- Node.js / npm: `v24.15.0` / `11.12.1`
- Database: Portable PostgreSQL `16.6` (`yourvideo`, Alembic head `0006_yourvideo_livekit`, 19 tables)
- Cache/Coordination: Portable Redis `8.12.1` (`127.0.0.1:6379`)
- Browser Automation: Playwright + Chromium (`tests\e2e\yourvideo-e2e.spec.ts`, fake audio/video devices enabled)
- Media Provider Mode: `livekit` (**real LiveKit Cloud** verified; mock mode used only for unit tests & local control-plane load benchmark)

## Component Results
| Check | Command / Target | Result |
| --- | --- | --- |
| Backend health | `GET http://127.0.0.1:8000/health` | **PASS** — `{"status":"ok","service":"yourvideo-control-plane"}` |
| Backend readiness (LiveKit Cloud) | `GET http://127.0.0.1:8000/ready` | **PASS** — `status: "ready"`, `core_ready: true`, `postgres.ok: true`, `redis.ok: true`, `media_provider: { provider: "livekit", ok: true, simulated: false, latency_ms: 417 }` |
| Provider probe (LiveKit Cloud) | `GET http://127.0.0.1:8000/health/provider` | **PASS** — `status: "ok"`, `provider: "livekit"`, `simulated: false`, `latency_ms: 349` |
| Alembic migration cycle | `upgrade head` → `downgrade 0005_stage5_billing_plans` → `upgrade head` (PG 16.6) | **PASS** — head `0006_yourvideo_livekit` |
| Backup & restore round-trip | `infra\scripts\backup-restore-check.ps1` | **PASS** — `BACKUP_RESTORE_OK alembic=0006_yourvideo_livekit plans_restored=3 bytes=210` |
| Redis live checks | `PING`, `cache_revoked_jti` (`yvid:revoked_jti:*`), `_apply_rate_limit` (`429` on limit 2) | **PASS** — keys cleaned up |
| Control Plane pytest (PG 16.6, mock/unit/hardening) | `test_adapters`, `test_auth_and_projects`, `test_security_and_isolation`, `test_billing_and_quotas`, `test_yourvideo_control_plane`, `test_phase2_hardening`, `test_ai_agents` | **33 passed** (`28.84s`, 1 Starlette `httpx2` warning) |
| LiveKit Cloud API integration | `pytest tests/test_livekit_cloud_integration.py -v` | **PASS** — **1 passed (`5.48s`)** (`health_check`, `create_room`, `get_room`, `create_participant_token`, `close_room`) |
| AI runtime pytest | `ai-runtime`: `pytest -q` | **10 passed** (`8.04s`, 1 warning) |
| Playwright E2E (Full 4/4, LiveKit Cloud) | `npx.cmd playwright test yourvideo-e2e.spec.ts --reporter=list` | **PASS** — **4 passed (`28.9s`)**: #1 API lifecycle on real LiveKit Cloud (`7.6s`), #2 Playground UI (`3.4s`), #3 Console UI (`2.9s`), #4 Two-participant real LiveKit Cloud A/V (`13.4s`) |
| Browser A & B two-way A/V (virtual media) | Test #4 inside `yourvideo-e2e.spec.ts` | **PASS** — both connected, saw each other, received live remote `<video>` (`320×180`, `readyState: 4`, `tracks: ["live"]`) and live remote `<audio>` (`paused: false`, `tracks: ["live"]`), mute toggle propagated, Bob disconnect propagated, room closed |
| Screen-share E2E (synthetic canvas `getDisplayMedia`) | `tests/e2e/livekit-screen-and-recovery.spec.ts` #1 | **PASS (`14.7s`)** — Alice shared animated canvas track via real LiveKit Cloud; Bob rendered `Alice (screen_share)` at `320×180`, `readyState: 4`, `tracks: ["live"]`; stopping share removed tile (`count == 0`); abrupt `ctxBob.close()` removed Bob on Alice |
| Failure recovery — Invalid LiveKit token | `livekit-screen-and-recovery.spec.ts` #2 | **PASS (`5.2s`)** — Playground UI moved to `error` with visible error banner |
| Failure recovery — Invalid webhook signature | `livekit-screen-and-recovery.spec.ts` #3 | **PASS (`50 ms`)** — `POST /v1/webhooks/livekit` returned HTTP `401` |
| Failure recovery — Redis outage & recovery | Stop Redis → probe `/health`, `/ready`, `/v1/auth/login` → restart Redis | **PASS** — Redis down: `/health: 200`, `/ready: 503` (`redis_ok: False`), `/v1/auth/login: 401` (in-process fallback, no `500`); Redis restarted: `/ready: 200` (`provider: livekit`, `latency_ms: 355`) |
| Failure recovery — Backend restart persistence | Create room → kill/restart `uvicorn` → `GET` & close room | **PASS** — room persisted in PG 16.6 and deleted cleanly on LiveKit Cloud |
| Platform DSN normalizer | `postgres://` & `postgresql://` → `postgresql+psycopg://` | **PASS** |
| **Live Public Staging E2E (Render + Netlify + LiveKit Cloud)** | `CONTROL_API_URL=https://yourvideo-staging-api.onrender.com`, `FRONTEND_URL=https://yourvideo-staging-console.netlify.app`, `PLAYGROUND_URL=https://yourvideo-staging-playground.netlify.app` | **PASS — 7 passed (`1.2m`, exit `0`)** (includes screen-share `320×180` + cleanup, unexpected disconnect, invalid token, invalid webhook `401`, API lifecycle, Console UI, Playground UI, 2-peer A/V `320×180` + audio + mute + disconnect) |
| Staging backend security smoke | `/metrics`, `/internal/v1/reconcile`, invalid webhook, `HSTS`, CORS allow/deny | **PASS** (`401`/`401`/`401`, `HSTS` present, both Netlify origins allowed, untrusted origin blocked) |
| **Real inbound LiveKit Cloud webhooks (staging)** | Live Cloud callbacks → `POST https://yourvideo-staging-api.onrender.com/v1/webhooks/livekit` | **PASS** — `room_started` (`session_count: 1`), `participant_joined` (`joined_at: 2026-12-19T17:30:10Z`), `track_published` (`["microphone","camera"]`), `participant_left` without API `/leave` (`left_at: 2026-12-19T17:30:20Z`, `UsageRecord` `record_count: 1`, `duration: 10s`, `bytes: 0`) |
| SDK (`@yourvideo/client-sdk`) | `typecheck`, `build`, `vitest run` | **PASS** (**6/6 tests**, `1.31s`) |
| Frontend (`@yourvideo/frontend`) | `typecheck`, `vite build` | **PASS** (non-blocking >500 kB chunk warning) |
| Playground (`@yourvideo/playground`) | `typecheck`, `vite build` | **PASS** (`6.04s`, non-blocking >500 kB chunk warning) |
| PowerShell scripts AST | `setup-windows-infra.ps1`, `start-local.ps1`, `stop-local.ps1`, `backup-restore-check.ps1` | **PASS** (0 parse errors) |
| Python compile check | `compileall control-plane/app ai-runtime/app` | **PASS** (exit `0`) |

## Initial E2E Failure Found & Fixed
- **Run 1 (`yourvideo-e2e.spec.ts` test #2):** All Playground functional assertions passed, but Chromium logged `404 Not Found` on `/favicon.ico`.
  - **Fix:** Added an inline SVG `<link rel="icon">` to `playground/index.html`.
  - **Run 2:** **3 passed, 1 skipped** (`10.0s`), **0 console errors**.

## Cleanup Verified
- Truncated all E2E/test rows from the local `yourvideo` PostgreSQL database (retaining `alembic_version = 0006_yourvideo_livekit`).
- Deleted Redis self-test keys (`yvid:revoked_jti:*`, `yvid:ratelimit:selftest:*`).
- Stopped FastAPI (`:8000`), Playground (`:5173`), Frontend (`:5174`), Redis (`:6379`), and PostgreSQL (`:5432`).

## Remaining Blockers / Pending Manual Validation
1. **Physical microphone/camera hardware & OS screen-picker dialog:** automated Playwright used Chromium virtual devices and a synthetic canvas `getDisplayMedia` stream — physical device testing remains **pending manual validation** (see checklist below).
2. **Note on Render Free Tier:** `yourvideo-staging-api` spins down after 15 min idle (~30–60s cold start), `yourvideo-staging-db` (Postgres 16) expires after 30 days, and `yourvideo-staging-redis` is ephemeral (25 MB).

## Phase 2.6 Regression Run (2026-12-19, commit `78dca88`)
| Check | Target | Result |
| --- | --- | --- |
| Backend regression suite (PG 16.6) | `test_multi_participant_regression.py` + 7 suites (incl. both `*_pg` concurrency tests) | **PASS — 37 passed, 0 failed, 0 skipped (`30.42s`)** |
| SDK (`@yourvideo/client-sdk`) | `typecheck`, `build`, `vitest run` | **PASS — 6/6 tests (`1.07s`)** |
| Frontend (`@yourvideo/frontend`) | `tsc --noEmit`, `vite build` (staging API URL) | **PASS** (`index-ihPAgj0I.js`, deployed `6b26c7183e3830bac9ef810b`) |
| Playground (`@yourvideo/playground`) | `tsc --noEmit`, `vite build` (staging API URL) | **PASS** (`index-CS6_3z22.js`, deployed `6b26c720072e5f02a59ab120`) |
| Render API auto-deploy verification | `GET https://yourvideo-staging-api.onrender.com/openapi.json` | **PASS** (`reconnect` and `provider_participant_id` confirmed live) |
| Live staging 4-participant E2E | `tests/e2e/multi-participant-regression.spec.ts` (Console → `/demo` × 4 → `409` guard → leave → reconnect → Kick → Playground smoke) | **PASS (`33.4s`)** — all 4 peers saw `Participants (4)` and live remote video (`videoWidth > 0 && videoHeight > 0`); leaving A & kicking B spared all other peers |
| Live staging full regression E2E | `yourvideo-e2e.spec.ts` + `livekit-screen-and-recovery.spec.ts` | **PASS — 7 passed (`1.5m`)** — zero regressions (`320×180` A/V, `320×180` synthetic screen-share + cleanup, invalid token, invalid webhook `401`) |
| Secret scan | `control-plane/app`, `frontend/src`, `frontend/dist`, `playground/src`, `playground/dist`, new tests | **PASS (`SECRET_SCAN_OK`)** |

See [ROOM_MULTI_PARTICIPANT_REGRESSION.md](./ROOM_MULTI_PARTICIPANT_REGRESSION.md) and [FRONTEND_PARITY_AUDIT.md](./FRONTEND_PARITY_AUDIT.md) for root causes and details.

## Video Conferencing Auto-Camera & Grid Fix (2026-12-20, `staging-deploy` commit `4c94cd7`)
| Check | Target | Result |
| --- | --- | --- |
| SDK (`@yourvideo/client-sdk`) | `typecheck`, `build`, `vitest run` | **PASS — 6/6 tests (`733ms`)** |
| Frontend (`@yourvideo/frontend`) | `tsc -b && vite build` | **PASS** (`index-CFkxDJBF.js`, deployed `6b26d583a93fb1dae1f02d5c`) |
| Playground (`@yourvideo/playground`) | `tsc -b && vite build` | **PASS** (`index-B8JZxWem.js`, deployed `6b26d582e1be28b35c54c176`) |
| Backend unit/regression (SQLite) | `test_multi_participant_regression.py` + `test_adapters.py` | **PASS — 11 passed, 1 skipped (`2.15s`)** (unchanged backend) |
| Live staging Client Demo 10-step video E2E | `tests/e2e/video-conferencing-fix.spec.ts` #1 | **PASS (`1.9m`)** — auto-cam on join (`1280×720` local on A & B, no click), remote video A←B `320×180` & B←A `640×360`, A off→placeholder, A on→restored live video, B off/on→A, independent mic mute leaves cam ON, B leave→1 tile, Carol 3rd peer joins with auto-cam |
| Live staging Playground video E2E | `tests/e2e/video-conferencing-fix.spec.ts` #2 | **PASS (`29.9s`)** — auto-cam on join, bidirectional remote video, camera off/on toggle |
| Live staging full regression | `yourvideo-e2e.spec.ts` (4/4), `livekit-screen-and-recovery.spec.ts` (3/3), `multi-participant-regression.spec.ts` (1/1) | **PASS — 8/8 passed** (10/10 total across staging suites; initial `waitForLiveVideo()` race resolved before first decoded frame and transient network blips resolved on rerun) |
| Physical webcam/microphone | Real hardware verification | **Pending manual validation** (automated Playwright runs Chromium virtual video/audio devices) |

## Guided Physical-Device Manual Checklist (Pending)
1. Open Playground in two real browsers/devices (laptop + phone or two tabs with real mic/cam).
2. Join the same room → grant browser mic/camera prompts → enable mic & camera on both.
3. Confirm real voice audio (wear headphones to prevent echo) and live camera video on both peers.
4. Test **Mute/Unmute**, **Stop/Enable Camera**, **Microphone/Camera device dropdown switch**, **Share Screen** (pick a real window/tab → verify remote sees it → stop sharing → verify remote tile disappears), **Permission Denial** (block mic once → confirm clear error without crashing), and **Network toggle** (brief offline/online → verify reconnect banner).
