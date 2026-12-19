# YourVideo Platform Status

Date: 2026-12-19
Host Environment: Windows (x64), Python 3.15.2 (`livekit-api==2.1.0`), Node.js v24.15.0, npm 11.12.1 (`livekit-client==2.26.3`)

## Verified Checks (Local Execution)

| Component | Command | Result | Notes |
| --- | --- | --- | --- |
| Control Plane (Pytest) | `pytest tests/test_adapters.py tests/test_auth_and_projects.py tests/test_security_and_isolation.py tests/test_billing_and_quotas.py tests/test_yourvideo_control_plane.py tests/test_livekit_cloud_integration.py -v` | **21 passed, 1 skipped** (`9.82s`) | Isolated SQLite DB + FakeRedis + `MockMediaProvider` + mocked `LiveKitAPI` |
| Control Plane AI Agents | `pytest tests/test_ai_agents.py -v` | **3 passed** (`11.67s`) | Lifecycle, isolation, Telugu Unicode transcripts, offline 503 check |
| LiveKit Cloud Real Integration | `test_livekit_cloud_integration.py` | **SKIPPED** | `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` not configured |
| AI Runtime (Pytest) | `pytest -q` (in `ai-runtime/`) | **10 passed** (`6.02s`) | Matches baseline 10/10 |
| SDK (`@yourvideo/client-sdk`) | `npm run typecheck && build && test` | **PASS (4/4)** (`0.60s`) | Zero `mediasoup-client` dependency; powered by `livekit-client` |
| Frontend (`@yourvideo/frontend`) | `npm run typecheck && build` | **PASS** (`5.30s`) | 2094 modules, 0 npm vulnerabilities, zero `mediasoup` |
| Playground (`@yourvideo/playground`) | `npm run typecheck && build` | **PASS** (`2.85s`) | Fixed copied broken SDK link; 0 npm vulnerabilities, zero `mediasoup` |
| Python Syntax | `python -m compileall control-plane/app ai-runtime/app` | **PASS** | Exit 0 |
| PowerShell Scripts | AST `Parser::ParseFile` on `infra/scripts/*.ps1` | **PASS** | 0 parse errors on all 4 scripts |
| Active Legacy Scan | Regex search across active source trees | **PASS** | Zero `mediasoup`/`coturn`/`VITE_SIGNALING_URL`/`VITE_MEDIA_WS_URL` imports |

## Not Executable Locally (External Dependencies Required)
- **PostgreSQL 16 + Alembic `0001`–`0006` live execution:** PostgreSQL is not installed/running locally (`.local-infra/` absent, Docker absent).
- **Redis live integration:** Redis is not installed/running locally.
- **Docker Compose build/up & Caddy TLS:** Docker Engine not installed locally.
- **LiveKit Cloud real media / WebRTC A/V / screen-share E2E:** Requires `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`.
- **Legacy `control-plane/tests/test_rooms_and_tokens.py`:** Written for retired YourVoice `/internal/v1/tokens/verify` + `audio_only=true` contract; superseded by `test_yourvideo_control_plane.py` (retained for audit reference until cleanup).
