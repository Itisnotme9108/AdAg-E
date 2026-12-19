# Local Development Setup

YourVoice supports two local development paths:
1. **Native Windows Setup** (zero Docker required; uses portable PostgreSQL 16.6 + Redis 8.12.1 + native Node.js `mediasoup-worker.exe` + Python venv).
2. **Docker Compose / WSL2 Setup** (includes containerized `coturn` STUN/TURN server).

---

## Option A: Native Windows Setup (Verified on Windows 11)

### Prerequisites
- Python `>= 3.11` (verified with `3.15.2`)
- Node.js `>= 22` (verified with `v24.15.0` and npm `11.12.1`)
- PowerShell 5.1+

### 1. Bootstrap Infrastructure & Python Venv
```powershell
powershell -ExecutionPolicy Bypass -File .\infra\scripts\setup-windows-infra.ps1
```
This script:
- Downloads and initializes portable **PostgreSQL 16.6** under `.local-infra/postgres` and `.local-infra/pgdata`.
- Downloads portable **Redis 8.12.1** under `.local-infra/redis`.
- Creates `control-plane/.venv` and installs FastAPI, SQLAlchemy, Alembic, `psycopg[binary]`, `redis`, `pyjwt`, `bcrypt`, `pytest`, etc.
- Creates the `yourvoice` PostgreSQL database.

### 2. Build Node/TypeScript Workspaces
```powershell
cd media-plane; npm install; npm run build; cd ..
cd sdk; npm install; npm run build; cd ..
cd playground; npm install; npm run build; cd ..
```

### 3. Configure Environment
```powershell
Copy-Item .env.example .env
```

### 4. Start All Local Services
```powershell
powershell -ExecutionPolicy Bypass -File .\infra\scripts\start-local.ps1
```
Services started:
- PostgreSQL 16.6: `127.0.0.1:5432`
- Redis 8.12.1: `127.0.0.1:6379`
- Control Plane (FastAPI): `http://127.0.0.1:8000` (`/docs`)
- Media Plane (mediasoup + WS): `ws://127.0.0.1:3001/ws`
- React Playground (Vite): `http://127.0.0.1:5173`

To stop all local services:
```powershell
powershell -ExecutionPolicy Bypass -File .\infra\scripts\stop-local.ps1
```

---

## Option B: Docker Compose / WSL2 (with `coturn`)

`coturn` does not ship native Windows binaries and Docker Desktop host-network UDP ranges (`40000-40100`) run most reliably on Linux/WSL2.

```bash
cp .env.example .env
docker compose up --build
```

If running services natively on Windows while needing a local TURN relay (`coturn`), install `coturn` inside WSL2 Ubuntu:
```bash
sudo apt-get update && sudo apt-get install -y coturn
turnserver -c /mnt/d/Audio\ Agent/Audio\ API/infra/coturn/turnserver.conf
```
Then set `TURN_URLS=turn:127.0.0.1:3478?transport=udp,turn:127.0.0.1:3478?transport=tcp` in `.env`.
