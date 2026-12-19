# Local Setup Guide (YourVideo)

## Prerequisites
- Python 3.11+ (tested on Python 3.15.2)
- Node.js 22+ and npm (tested on Node v24.15.0 / npm 11.12.1)
- Optional: Docker Desktop (for Compose workflow)
- Optional: A LiveKit Cloud project (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`) for real WebRTC media

## Option A — Windows Native (No Docker)
```powershell
# 1. Configure environment (ensure DB/Redis/LiveKit settings match YourVideo, not YourVoice)
Copy-Item .env.example .env

# 2. Download portable PostgreSQL 16.6 + Redis 8.12.1, create 'yourvideo' DB, install Python deps
powershell -ExecutionPolicy Bypass -File .\infra\scripts\setup-windows-infra.ps1

# 3. Install & build JS packages
cd sdk; npm install; npm run build; cd ..
cd frontend; npm install; npm run build; cd ..
cd playground; npm install; npm run build; cd ..

# 4. Start PostgreSQL, Redis, Control Plane (:8000), Playground (:5173), and Frontend (:5174)
powershell -ExecutionPolicy Bypass -File .\infra\scripts\start-local.ps1
```
Stop all local services:
```powershell
powershell -ExecutionPolicy Bypass -File .\infra\scripts\stop-local.ps1
```

## Option B — Docker Compose
```bash
cp .env.example .env
docker compose up --build
```
Include optional AI runtime:
```bash
docker compose --profile ai up --build
```

## Offline Mock vs Real LiveKit Cloud
- `MEDIA_PROVIDER=mock`: Offline API/control-plane development only. Returns `provider_url: "mock://localhost"` and `simulated: true`. Browser WebRTC clients explicitly refuse to open media connections to `mock://`.
- `MEDIA_PROVIDER=livekit`: Requires `LIVEKIT_URL` (`wss://...`), `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET`. Point your LiveKit Cloud webhook URL to `https://<your-public-api>/v1/webhooks/livekit` (use a tunnel like Cloudflare Tunnel or ngrok in local dev).
