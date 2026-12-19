# YourVideo — Security Audit

Date: 2026-12-19

## Scope
Static source/bundle scans, configuration validation review, backend authorization/isolation tests on PostgreSQL 16.6, Redis 8.12.1 revocation/rate-limit verification, and Git tracking inspection.

## Findings & Remediations
| Area | Finding | Status |
| --- | --- | --- |
| Git hygiene | Verified `.env`, `dump.rdb`, `.local-infra/`, `.logs/`, `.pids/` are **not** tracked in Git (`git ls-files` returned empty). | **Pass** |
| Client bundle secrets | Scanned `frontend/dist`, `playground/dist`, `sdk/dist` for `dev-yourvideo-`, `yvid_live_`, `yourvoice_dev_pass`, `yourvideo_dev_pass`, `BEGIN PRIVATE KEY`. **0 hits.** | **Pass** |
| Client source references | Only explanatory UI messages mention `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET` as backend-only variables (`mediaEngine.ts`, `MediaRoom.tsx`). No secrets or server keys are read into `VITE_*`. | **Pass** |
| Legacy brand / prefix cleanup | Removed leftover `yv_live_` placeholder/copy in `ApiKeysPage.tsx` and `ApiPlaygroundPage.tsx`, `yourvoice-usage` CSV filename in `UsagePage.tsx`, `YourVoice AI Agent` defaults in `AIConfigDrawer.tsx`, `YourVoice` docstring in `control-plane/app/__init__.py`, and `yourvoice-hook` URL in `test_ai_agents.py`. | **Fixed** |
| Backend secret/CORS scan | Zero wildcard `allow_origins=["*"]`, zero active `mediasoup`/`coturn`/`PUBLIC_SIGNALING_URL` references, zero secret/token logging calls. Remaining `yourvoice` strings in `config.py` and `schemas.py` are intentional rejection guards and legacy JSON fallback deserialization. | **Pass** |
| Production fail-fast validation | `Settings` rejects `MEDIA_PROVIDER=mock`, missing/non-`wss://`/localhost `LIVEKIT_URL`, weak/dev/YourVoice secrets or DB password, reused `JWT_SECRET_KEY == TOKEN_SIGNING_SECRET`, and localhost DB. Tested in `test_security_and_isolation.py` and `test_yourvideo_control_plane.py`. | **Pass** |
| Tenant & project isolation | Cross-project room/project reads rejected (`403`) in both PostgreSQL pytest and Playwright E2E. API keys (`yvid_live_*`) are HMAC-SHA256 hashed with `API_KEY_PEPPER`, shown once, and immediately fail with `401` after revocation. | **Pass** |
| Anonymous identity & PII protection | LiveKit `identity` is strictly opaque `p_<participant_uuid_hex>`. `display_name` rejects emails/phones (`422`). `can_update_own_metadata` is hardcoded `False`. | **Pass** |
| Least-privilege token grants | `build_livekit_video_grants()` hardcodes `room_admin=False`, `room_create=False`, `room_list=False`, `room_record=False`, `can_publish_data=False`, `can_update_own_metadata=False`, and clamps `can_publish_sources` to `room.media_config`. Verified via JWT payload inspection in pytest and Playwright E2E. | **Pass** |
| Revocation / kick bug | Found & fixed bug in `control-plane/app/routers/rooms.py`: `kick_participant` and `update_participant_permissions` previously matched only UUID `id` or `external_user_id`, causing Playground's kick by opaque `provider_participant_id` (`p_<hex>`) to return `404`. Fixed and verified via Playwright E2E. | **Fixed** |
| SDK/MediaEngine disconnect-on-error | Found & fixed connection leak in `sdk/src/client.ts` and `frontend/src/services/media/mediaEngine.ts`: failed `connect()` now disconnects the room cleanly; post-connect mic/cam permission denials keep the room connected instead of leaving an orphaned session. | **Fixed** |
| Playground reconnect bug | Found & fixed `useEffect` dependency bug in `playground/src/components/MediaRoom.tsx` where selecting a mic/cam device triggered `leave()` cleanup. | **Fixed** |
| Webhook authenticity & idempotency | `POST /v1/webhooks/livekit` verifies raw body SHA-256 signature via official `WebhookReceiver(TokenVerifier)` and deduplicates via `uq_provider_webhook_event(provider_name, provider_event_id)`. Invalid signatures return `401`. | **Pass** |
| Redis outage & rate limiting | Verified live Redis 8.12.1 `yvid:revoked_jti:*` caching and `yvid:ratelimit:*` `429` enforcement, plus in-process fallback test during Redis outage. | **Pass** |
| Request size limit (Phase 2) | Added `max_request_body_bytes` (default 1 MiB) middleware returning HTTP `413 Content Too Large`. Verified in `test_phase2_hardening.py`. | **Pass** |
| Security headers & HSTS (Phase 2) | Added `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, production `Strict-Transport-Security`, and `Cache-Control: no-store` on `/v1/auth`, `/join`, `/tokens`, and `/api-keys`. | **Pass** |
| Brute-force auth protection (Phase 2) | Added `yvid:authfail:<ip>:<bucket>` rate limiter (`auth_failure_limit_per_minute`, default 30) on failed `X-API-Key` and `Bearer` JWT attempts. Verified returning `429` in `test_phase2_hardening.py`. | **Pass** |
| Structured log redaction (Phase 2) | Added `SecretRedactingFilter` in `logging_utils.py` masking `yvid_live_*`, `yvid_sec_*`, `Bearer` tokens, JWTs (`eyJ...`), and secret/password key-value pairs. | **Pass** |
| LiveKit credential check (Phase 2) | Verified `.env` now holds valid ASCII alphanumeric `LIVEKIT_API_KEY` (15 chars) and `LIVEKIT_API_SECRET` (44 chars) after earlier masked bullet copy was replaced; authenticated LiveKit Cloud probe passed (`test_livekit_cloud_integration.py`). No secret values were logged or committed. | **Pass** |
| Unprivileged container (Phase 2) | Updated `control-plane/Dockerfile` to install missing `livekit-api`/`opentelemetry-api` and run as non-root user `yourvideo`. | **Fixed** |
| Global exception sanitization (Phase 2) | Added FastAPI global exception handler returning `{"detail":"Internal server error","trace_id":...}` without stack traces. | **Pass** |
| Extended cross-project isolation (Phase 2) | Verified `403` across `PATCH /rooms`, `join`, `revoke`, `kick`, `bans`, `webhooks`, and `usage/export` in `test_phase2_hardening.py` on PG 16.6. | **Pass** |

## Open Security / Operational Items
1. Real LiveKit Cloud webhook signature verification against live signed Cloud HTTP callbacks awaits a public staging HTTPS endpoint pointing to `POST /v1/webhooks/livekit`.
2. Verify `d:\Video API\tests\e2e\test-results` remains excluded from Git (cleared after fixing test #4 teardown).
3. `frontend/` and `playground/` use Vite dev servers locally; production builds should be served behind TLS (e.g., Caddy) with CSP headers and no `VITE_*` secrets.
4. Legacy `control-plane/tests/test_rooms_and_tokens.py` and `media-plane/` remain on disk as deprecated references with zero active imports; remove them once staging verification completes.
