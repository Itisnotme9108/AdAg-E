# YourVideo Security & Privacy Architecture

## 1. Credential & Provider Isolation
- **Independent platform:** Dedicated `yourvideo` PostgreSQL database, `yvid:*` Redis key prefix, `YOURVIDEO_*` environment variables, and `yvid_live_` / `yvid_app_` / `yvid_sec_` prefixes. Production startup rejects `yourvoice` in `DATABASE_URL`.
- **Backend-only LiveKit secrets:** `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` are never returned in API responses, never placed in `VITE_*` variables, and never bundled into `@yourvideo/client-sdk`.
- **Production fail-fast validation (`app/config.py`):** In `staging` or `production`, startup fails if:
  - Any secret (`JWT_SECRET_KEY`, `TOKEN_SIGNING_SECRET`, `API_KEY_PEPPER`, `INTERNAL_API_SECRET`) is weak, short, or uses a dev/default/YourVoice value.
  - `MEDIA_PROVIDER` is not `"livekit"` (`mock` is strictly forbidden).
  - `LIVEKIT_URL` is missing, not `wss://`, or points to localhost.
  - `LIVEKIT_API_KEY` or `LIVEKIT_API_SECRET` is missing or placeholder.
  - `DATABASE_URL` or `REDIS_URL` points to localhost or uses dev passwords.
  - `CORS_ORIGINS` is empty, contains `*`, or points to localhost.

## 2. Anonymous Identity & PII Protection
- LiveKit `identity` is always an opaque server-generated identifier (`p_<participant_uuid_hex>`).
- Raw `external_user_id`, emails, phone numbers, real names, or account secrets are **never** written into LiveKit `identity`, `metadata`, `attributes`, or token claims.
- `sanitize_display_name()` rejects non-printable characters and obvious email/phone-number patterns (`HTTP 422`) before forwarding aliases to LiveKit.
- `can_update_own_metadata` is forced `false` in minted client tokens to prevent clients from injecting PII or spoofing aliases.

## 3. Token Least-Privilege & Revocation
- Tokens default to short `900s` (15-minute) TTL and are capped by `ROOM_TOKEN_MAX_TTL_SECONDS` (`3600s`) and the room's `expires_at`.
- `room_admin`, `room_create`, `room_list`, and `room_record` are **never** granted in client tokens.
- Publish grants (`can_publish_sources`) are explicitly clamped to `room.media_config` (`audio`, `video`, `screen_share`).
- `can_publish` is forced `false` when no publish sources are allowed.
- Revoking a token (`POST /v1/rooms/{id}/tokens/{token_id}/revoke`), kicking, or banning marks DB state, caches `yvid:revoked_jti:*` in Redis, **and** calls `MediaProvider.remove_participant()` so active peers disconnect immediately.

## 4. API Keys, Multi-Tenancy, Rate Limiting & Webhooks
- Passwords hashed with `bcrypt`.
- API keys (`yvid_live_*`) and app secrets (`yvid_sec_*`) hashed with `HMAC-SHA256` + server pepper; plaintext shown only once at creation.
- Strict project isolation enforced across every route by `resolve_authorized_project()` and `_authorize_room_access()`.
- Redis-backed sliding-bucket rate limiting with automatic in-process fallback when Redis is unavailable.
- Inbound LiveKit webhooks verified via official `livekit.api.WebhookReceiver` (HS256 JWT + raw request body SHA-256 hash) and deduplicated via `provider_webhook_events`.
- Outbound project webhooks signed with `HMAC-SHA256` (`X-YourVideo-Signature`) and blocked from targeting HTTP/localhost/private IPs in production.
- Security response headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `X-Trace-Id`, and `Cache-Control: no-store` on auth/join/token endpoints).
- Logs never emit secrets, raw tokens, API keys, or webhook signing secrets.
