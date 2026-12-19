# YourVoice Security Model

## 1. Credential, Key & Configuration Management
- **No Hardcoded Production Secrets:** All signing keys (`JWT_SECRET_KEY`, `TOKEN_SIGNING_SECRET`, `API_KEY_PEPPER`, `INTERNAL_API_SECRET`, `TURN_SHARED_SECRET`) are loaded from environment variables (`.env` is gitignored).
- **Startup Production Validation:** When `YOURVOICE_ENV` is `production` or `staging`, both the Control Plane (`app/config.py`) and Media Plane (`src/config.ts`) validate configuration at startup and fail fast if default development secrets, weak secrets (`< 32` chars for signing/internal keys, `< 24` chars for TURN secret), identical `JWT_SECRET_KEY`/`TOKEN_SIGNING_SECRET`, `localhost`/`127.0.0.1` URLs, missing `TURN_URLS`, or wildcard `CORS_ORIGINS` (`*`) are detected.
- **API Key Hashing & Active Status:** Project API keys (`yv_live_...`) are shown only once at creation. Only the prefix (`key_prefix`) and an `HMAC-SHA256` digest (`key_hash`) are stored in `project_api_keys`. Authentication rejects revoked keys, inactive projects, and inactive project owner accounts.
- **Password Hashing:** Developer passwords are salted and hashed with `bcrypt`.
- **Zero Browser Master Secrets:** Browser clients never receive project API keys or `app_secret`. Developer backends mint short-lived room access tokens server-side via `POST /v1/rooms/{room_id}/join`.

## 2. Signed & Expiring Room Access Tokens
- Room tokens are `HS256` JWTs signed with `TOKEN_SIGNING_SECRET`, requiring `exp`, `iat`, `jti`, `type`, `project_id`, `room_id`, and `participant_id` claims, capped at room expiration.
- User JWTs require `exp`, `iat`, `sub`, and `type="user_auth"` claims.
- Token hashes and `jti` values are stored in `access_tokens`. Closing or expiring a room revokes all associated tokens in PostgreSQL and caches `yv:revoked_jti:<jti>` in Redis.
- **Fail-Closed Revocation:** The Media Plane verifies every `room.join` token directly with the Control Plane (`/internal/v1/tokens/verify`) and enforces DB-stored `permissions` (`join`, `publishAudio`, `subscribeAudio`, `muteSelf`, `disconnectParticipant`) on every signaling operation (including transport creation, producer/consumer creation, consumer resume, mute, and participant disconnect). If the Redis revocation store is unreachable during `/internal/v1/tokens/verify`, verification fails closed (`valid: false`).

## 3. Multi-Tenant Project Isolation
- Every API key and developer JWT is checked against `project_id` ownership and active project/owner status on all `/v1/projects/*` and `/v1/rooms/*` endpoints. Cross-tenant reads, joins, room closures, or internal session events return HTTP `403`.
- Row-level locking (`SELECT ... FOR UPDATE`) on `rooms` prevents concurrent joins from exceeding `max_participants`, and PostgreSQL partial unique indexes prevent duplicate active participant or room session records.

## 4. Transport, Signaling & Availability Controls
- **Media Encryption:** All WebRTC audio travels over **DTLS-SRTP** via mediasoup `WebRtcTransport`.
- **Signaling Validation:** All WebSocket messages require `protocolVersion: "1.0"`, pass strict `Zod` schema validation, enforce a 64 KiB frame limit and join timeout, and reject non-audio producers (`kind !== "audio"`).
- **Internal Service Boundary:** Control Plane `/internal/v1/*` and Media Plane `/metrics` and `/internal/rooms/{id}/close` require constant-time comparison against `X-Internal-Secret`.
- **Rate Limiting & Outage Policy:** Redis-backed sliding minute windows protect Control Plane routes (`RATE_LIMIT_REQUESTS_PER_MINUTE`) with a stricter bucket (`AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE`) on authentication, credential rotation, API key creation, and room join endpoints. During Redis outages, rate limiting falls back to an in-process rate limiter so endpoints never silently become unrestricted, while `/v1/health` reports `degraded` and `/ready` returns HTTP `503`.
- **ICE Protection:** Time-limited `coturn` HMAC-SHA1 REST credentials are generated per join response; internal media worker ports/secrets are never exposed.
- **Security Headers & CORS:** Control Plane sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Cache-Control: no-store` on auth/join responses, and restricts CORS methods/headers explicitly.
- **Audit Logging:** Security-sensitive operations (`user.registered`, `user.logged_in`, `project.created`, `project.credentials_rotated`, `api_key.created`, `api_key.revoked`, `room.created`, `room.updated`, `room.token_issued`, `room.participant_kicked`, `room.participant_banned`, `room.closed`, `media.room_closed`, `media.room_failed`, `webhook.created`, `webhook.deleted`, `agent.started`, `agent.updated`, `agent.stopped`, `billing.plan_changed`, `billing.credits_adjusted`) are recorded in `audit_logs` and structured logs without exposing secrets. Customer audio is never recorded by default.

## 5. Webhooks, Conversational AI & Billing Controls
- **HMAC-Signed Outbox Webhooks:** Project webhook payloads include `X-YourVoice-Signature: t=<unix>,v1=<hmac_sha256>` computed using per-endpoint secrets so receivers can verify authenticity and prevent replay attacks.
- **AI Runtime Tool Allowlisting:** `ai-runtime/app/tools.py` restricts function calls to explicitly enabled names in `AgentConfigPayload.tools`, validates arguments against strict schemas, enforces execution timeouts (`5s`), and records audited tool calls without arbitrary code/shell access.
- **Billing & Credit Ledger Integrity:** Row-level locks (`SELECT ... FOR UPDATE`) and unique `reference_id` ledger keys prevent race conditions and duplicate usage debits.

## 6. Production Launch Security Checklist
- [x] Non-default `>=32`-byte secrets generated for `JWT_SECRET_KEY`, `TOKEN_SIGNING_SECRET`, `API_KEY_PEPPER`, `INTERNAL_API_SECRET`
- [x] Non-default `>=24`-char `TURN_SHARED_SECRET` configured identically across `control-plane` and `coturn`
- [x] `YOURVOICE_ENV=production` verified (rejects `localhost` URLs, default secrets, wildcard CORS)
- [x] TLS reverse proxy (`infra/caddy/Caddyfile`) blocking `/internal/*` and `/metrics*` from public ingress
- [x] `.env`, `.local-infra/`, `dump.rdb`, and `.logs/` excluded from git via `.gitignore` and `.dockerignore`
- [x] Alembic database schema at `0005_stage5_billing_plans` with backup/restore verified
