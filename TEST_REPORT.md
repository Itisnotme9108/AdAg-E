# YourVoice Test Report (Stages 1–5 Complete)

Date: 2026-12-07  
Environment: Windows 11 (x64), Python 3.15.2, Node.js v24.15.0, PostgreSQL 16.6, Redis 8.12.1, mediasoup 3.34.0, Google Chrome (headless with fake media stream)

---

## 1. Final Test Execution Summary

| Suite | Command | Result | Scope |
| --- | --- | --- | --- |
| Alembic Migrations | `.\.venv\Scripts\python.exe -m alembic upgrade head && downgrade -1 && upgrade head` (in `control-plane/`) | **0005_stage5_billing_plans (head)** | Full forward/backward verification across `0001` through `0005` on PostgreSQL 16.6 |
| Control Plane (Pytest) | `.\.venv\Scripts\pytest.exe -v` (in `control-plane/`) | **17 passed** (0 failed, 24.58s) | Auth, projects, API keys & revocation, rooms, concurrent capacity (`FOR UPDATE`), cross-tenant isolation, internal secret auth, production config validation, Redis outage fail-closed policies, crash reconciliation, DB constraints, Stage 2 participant/kick/ban/webhook outbox + HMAC signatures, Stage 3 Prometheus `/metrics` & multi-node Redis routing + `X-Trace-Id`, Stage 4 AI agent lifecycle/transcripts/isolation, Stage 5 billing plans/quotas/HTTP 402 credit exhaustion/CSV & JSON invoice exports |
| AI Runtime (Pytest) | `..\control-plane\.venv\Scripts\pytest.exe -v` (in `ai-runtime/`) | **4 passed** (0 failed, 22.69s) | Multilingual pipeline (`en`/`es`/`hi` auto-detect & mid-conversation switch), `book_appointment` tool allowlist/schema validation/timeout, barge-in LLM cancellation + TTS flush, FastAPI internal HTTP endpoints |
| Client SDK (Vitest) | `npm run typecheck && npm run build && npm test` (in `sdk/`) | **4 passed** (0 failed, 1.57s) | SDK state machine, `iceTransportPolicy`, `activeSpeaker`/`volumeIndicator`, `connectionQuality`, token refresh flow |
| Media Plane (Vitest) | `npm run typecheck && npm run build && npm test` (in `media-plane/`) | **9 passed** (0 failed, 2.15s) | Config validation, Zod signaling v1.0 schemas, real `mediasoup-worker.exe` spawn, Opus router, worker `SIGKILL` respawn, multi-worker `PipeTransport`, draining, IP limits, `/metrics/prometheus`, `AIMediaBridge` `PlainTransport` attach/detach |
| Playground Build | `npm run typecheck && npm run build` (in `playground/`) | **Passed** (1.53s) | TypeScript (`tsc -b`) + Vite bundle (`VoiceRoom`, Force TURN toggle, `SFU Health` dashboard, `AgentPanel`) |
| Postgres Backup/Restore | `infra/scripts/backup-restore-check.ps1` | **Passed** | `BACKUP_RESTORE_OK alembic=0005_stage5_billing_plans plans_restored=3 bytes=213` |
| Live AI Agent E2E | Control (`:8000`) ↔ AI Runtime (`:8010`) ↔ Media Bridge (`:3001`) | **Passed** | Started AI participant, processed Spanish turn (`lang=es`), persisted 2 transcripts, stopped cleanly, verified `ai_cents=5` on invoice export |
| Multi-Browser E2E (Playwright) | `npx playwright test --reporter=list` (in `tests/e2e/`) | **2 passed** (0 failed, 8.2s) | Invalid token rejection in UI; 2- & 3-browser real Chrome DTLS-SRTP WebRTC audio, mute/unmute sync, leave cleanup |
| Dual-Peer Connectivity | `node tests/e2e/verify-connectivity.mjs` | **Passed** | Alice (`bytesSent=1441, bytesReceived=315`) & Bob (`bytesSent=1448, bytesReceived=1975`) |
| Load Test | `node tests/load/load_test.mjs` | **Passed** | 5 concurrent rooms × 4 peers = 20 peers, `0` errors, `p50=335ms`, `p95=387ms`, SFU `cpuPercent=6.82%`, `memoryRssMb=77.57MB` |
| Static & YAML Validation | WSL `yaml.safe_load`, `node --check`, `python -m compileall` | **Passed** | `YAML_OK` on Compose & CI workflows; JS & Python syntax clean |

---

## 2. Known Limitations & Test Constraints

- **Synthetic Microphone Stream in Headless E2E:** Playwright runs Chrome with `--use-fake-ui-for-media-stream` and `--use-fake-device-for-media-stream`.
- **`coturn` & Docker Runtime Not Executed Locally:** `coturn` and Docker Desktop are not installed on this Windows host, so container builds and live TURN relay traversal (`FORCE_TURN_RELAY=true`) must be executed in a Linux/Docker environment or via GitHub Actions CI.
- **External AI Provider Keys:** Real OpenAI/Deepgram/ElevenLabs streaming providers require external API keys at runtime; automated tests run deterministic `Mock*` providers offline.
