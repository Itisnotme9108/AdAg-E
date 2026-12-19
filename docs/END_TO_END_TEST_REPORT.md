# YourVideo — End-to-End Test Report

Date: 2026-12-19

## Environment Used
- OS: Windows (PowerShell 5.1)
- Python: `3.15.2` (`control-plane\.venv\Scripts\python.exe`, `livekit-api==2.1.0`)
- Node.js / npm: `v24.15.0` / `11.12.1`
- Database: Portable PostgreSQL `16.6` (`yourvideo`, Alembic head `0006_yourvideo_livekit`, 19 tables)
- Cache/Coordination: Portable Redis `8.12.1` (`127.0.0.1:6379`)
- Browser Automation: Playwright + Chromium (`tests\e2e\yourvideo-e2e.spec.ts`, fake audio/video devices enabled)
- Media Provider Mode: `mock` (LiveKit Cloud credentials unavailable)

## Component Results
| Check | Command / Target | Result |
| --- | --- | --- |
| Backend health | `GET http://127.0.0.1:8000/health` | **PASS** — `{"status":"ok","service":"yourvideo-control-plane"}` |
| Backend readiness | `GET http://127.0.0.1:8000/ready` | **PASS** — `status: "ready"`, `postgres.ok: true`, `redis.ok: true`, `media_provider: { provider: "mock", ok: true, simulated: true }` |
| Alembic migration cycle | `upgrade head` → `downgrade 0005_stage5_billing_plans` → `upgrade head` (PG 16.6) | **PASS** — head `0006_yourvideo_livekit` |
| Redis live checks | `PING`, `cache_revoked_jti` (`yvid:revoked_jti:*`), `_apply_rate_limit` (`429` on limit 2) | **PASS** — keys cleaned up |
| Control Plane pytest (PG 16.6) | `test_adapters`, `test_auth_and_projects`, `test_security_and_isolation`, `test_billing_and_quotas`, `test_yourvideo_control_plane` (+ `test_concurrent_joins_respect_room_capacity_pg`), `test_ai_agents`, `test_livekit_cloud_integration` | **25 passed, 1 skipped** (initial 24/1 + new PG concurrency test `7/7 passed` in `4.34s`, 1 Starlette `httpx2` warning) |
| Legacy `test_rooms_and_tokens.py` (SQLite diagnostic) | `pytest tests/test_rooms_and_tokens.py --tb=short -q` | **7 failed** (all legacy YourVoice contract assertions: expected `audio_only=False`→`422`, retired `/internal/v1/tokens/verify` `404`/`KeyError: 'session_id'`/`'valid'`, `yourvoice_http_requests_total` metric rename, plus SQLite ignoring `SELECT ... FOR UPDATE` on concurrent joins — proven fixed on PG 16.6 via `test_concurrent_joins_respect_room_capacity_pg`) |
| AI runtime pytest | `ai-runtime`: `pytest -q` | **10 passed** (`8.04s`, 1 warning) |
| LiveKit Cloud authentication | Credential discovery + `https://cloud.livekit.io/` browser check | **BLOCKED** — no `LIVEKIT_*` credentials; redirected to `/login` |
| LiveKit Cloud room creation | `test_livekit_cloud_integration.py` | **SKIPPED** — blocked on `LIVEKIT_*` credentials |
| Participant token generation | Real `livekit-api` JWT signing (unit) + Control Plane `/join` (PG 16.6 + Playwright) | **PASS (local)** — `p_<32 hex>`, `roomAdmin=false`, `canUpdateOwnMetadata=false`; Cloud acceptance **BLOCKED** |
| Browser A connection (LiveKit Cloud) | `yourvideo-e2e.spec.ts` test #4 | **SKIPPED** — blocked on `LIVEKIT_*` credentials |
| Browser B connection (LiveKit Cloud) | `yourvideo-e2e.spec.ts` test #4 | **SKIPPED** — blocked on `LIVEKIT_*` credentials |
| Audio/Video publication & remote subscription | `yourvideo-e2e.spec.ts` test #4 | **SKIPPED** — blocked on `LIVEKIT_*` credentials |
| Reconnection | Unit-tested in `@yourvideo/client-sdk` (`reconnecting`/`reconnected` events); live Cloud reconnect untested | **PASS (unit) / BLOCKED (Cloud)** |
| Playwright E2E #1 (API lifecycle) | Readiness, room A/V create, cross-tenant `403`, PII `422`, opaque JWT, token revoke, kick by `p_<hex>`, close | **PASS** (`1.5s`) |
| Playwright E2E #2 (Playground UI) | `:5173` online, Quick Setup creates room + mints token, refuses `mock://` with `SIMULATED_PROVIDER`, 0 console errors | **PASS** (`3.1s`) |
| Playwright E2E #3 (Developer Console UI) | `:5174` `/login` redirect, register, `Control Ready`, create project, `yvid_live_` key, revoke → `401`, diagnostics/events navigation, 0 console errors | **PASS** (`3.3s`) |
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

## Remaining Blockers
1. Real LiveKit Cloud credentials (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`) are not present in the environment, and no authenticated browser session exists at `https://cloud.livekit.io/`.
2. Physical microphone/camera hardware is not tested (Playwright uses virtual fake media devices when Cloud credentials are supplied).
3. Docker is not installed locally, so `docker-compose.yml` / `docker-compose.staging.yml` builds were not executed.
