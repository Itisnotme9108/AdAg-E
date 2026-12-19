# YourVideo — Local Development Guide (Windows PowerShell)

Date: 2026-12-19

## Verified Local Environment
- OS: Windows (PowerShell 5.1)
- Python: `control-plane\.venv\Scripts\python.exe` (Python `3.15.2`, `livekit-api==2.1.0`, `fastapi==0.165.2`, `alembic==1.20.1`, `psycopg==3.3.9`, `redis==8.2.0`)
- Node.js / npm: `v24.15.0` / `npm.cmd 11.12.1`
- Docker: not installed — portable PostgreSQL 16.6 & Redis 8.12.1 are used instead via `.local-infra/` (gitignored).
- Browser E2E: Playwright + Chromium cached in `%LOCALAPPDATA%\ms-playwright` and `tests\e2e\node_modules`.

## Fixes Applied to Windows Scripts
1. `infra\scripts\setup-windows-infra.ps1`:
   - Uses `$VenvPython` (falling back to `python`) instead of bare `python`.
   - Replaced `pg_isready.exe` (not shipped in Zonky's embedded PostgreSQL 16.6 archive) with a TCP `127.0.0.1:5432` readiness loop.
   - Pipes Python scripts via stdin (`@'...'@ | & $VenvPython -`) to avoid PowerShell 5.1 quote-stripping on `-c`.
   - Supports `-SkipPip` when dependencies are already installed in `control-plane\.venv`.
2. `infra\scripts\start-local.ps1`:
   - Replaced `pg_isready.exe` with TCP `127.0.0.1:5432` wait loop.
   - Adds Redis `PING` readiness check, Alembic `upgrade head` exit-code guard, FastAPI `/health` + `/ready` HTTP polling, and Vite port readiness checks.

## Important `.env` Note
The copied root `.env` (gitignored, never committed) still contains legacy YourVoice dev settings (`DATABASE_URL` pointing to `yourvoice`, no `LIVEKIT_*` or `MEDIA_PROVIDER`). Before running `start-local.ps1`, replace `.env` using `.env.example` or override env vars in your PowerShell session:

```powershell
$env:YOURVIDEO_ENV = "development"
$env:DATABASE_URL = "postgresql+psycopg://yourvideo:yourvideo_dev_pass@127.0.0.1:5432/yourvideo"
$env:REDIS_URL = "redis://127.0.0.1:6379/0"
$env:MEDIA_PROVIDER = "mock" # switch to "livekit" + LIVEKIT_* for real LiveKit Cloud
```

## One-Time Setup & Starting Services
```powershell
# 1. Install portable PostgreSQL 16.6 + Redis 8.12.1 + create 'yourvideo' DB
powershell -ExecutionPolicy Bypass -File infra\scripts\setup-windows-infra.ps1

# 2. Start PostgreSQL, Redis, Alembic migrations, Control Plane (:8000), Playground (:5173), Console (:5174)
powershell -ExecutionPolicy Bypass -File infra\scripts\start-local.ps1

# 3. Stop all local services cleanly
powershell -ExecutionPolicy Bypass -File infra\scripts\stop-local.ps1
```

## Recommended Separate Test Database
When running `control-plane` pytest against PostgreSQL, point `TEST_DATABASE_URL` at a dedicated database (or truncate test tables afterward) so test webhook outbox rows do not get picked up by a running Control Plane server.
