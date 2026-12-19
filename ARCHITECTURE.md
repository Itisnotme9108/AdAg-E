# YourVideo Architecture

## 1. Control Plane / Media Provider Separation

```
Developer Backend ──(X-API-Key / Bearer JWT)──▶ YourVideo Control Plane (FastAPI)
                                                  ├── MediaProvider ABC (app/adapters/media_provider.py)
                                                  │     ├── LiveKitMediaProvider (official livekit-api 2.x)
                                                  │     └── MockMediaProvider (dev/test only, simulated=true)
                                                  ├── PostgreSQL ("yourvideo", Alembic 0001..0006)
                                                  ├── Redis ("yvid:*" prefix — rate limits, revocations)
                                                  ├── Inbound Webhook Receiver (POST /v1/webhooks/livekit)
                                                  ├── Outbound Webhook Outbox (HMAC-SHA256, X-YourVideo-*)
                                                  └── Reconciliation Engine (non-destructive drift detection)
                                                            ▲
                                                            │ Signed LiveKit Cloud Webhooks
                                                            ▼
Browser / App ──(@yourvideo/client-sdk)──WSS/WebRTC──▶ LiveKit Cloud (SFU, ICE/STUN/TURN, DTLS-SRTP)
```

### Core Invariants
1. **No media through backend:** Continuous audio/video/screen-share streams flow strictly between clients and LiveKit Cloud.
2. **Backend-only provider secrets:** `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` exist exclusively on the Control Plane backend.
3. **Provider abstraction:** Application modules depend on `MediaProvider` (`create_or_ensure_room`, `get_room`, `close_room`, `list_participants`, `remove_participant`, `update_participant_permissions`, `create_participant_token`, `verify_webhook`, `health_check`), never directly on LiveKit SDK internals.
4. **Canonical UUID vs provider room name:** `rooms.id` (UUID) is canonical. `rooms.provider_room_name` (`yv_<proj8>_<roomhex>`) isolates tenant rooms inside LiveKit Cloud.
5. **Opaque participant identities:** LiveKit `identity` is strictly `p_<participant_uuid_hex>`. Raw account identifiers, emails, and phone numbers are never transmitted to LiveKit identity, metadata, attributes, or access tokens.
6. **Honest simulation mode:** `MockMediaProvider` explicitly sets `simulated=true` and returns `mock://localhost`. It is forbidden in `staging` and `production`.

## 2. Database Schema (PostgreSQL + Alembic `0001`–`0006`)

Revision `0006_yourvideo_livekit` is additive and non-destructive over `0001`–`0005`:
- `users`, `projects`, `project_api_keys` (multi-tenant isolation, `yvid_app_`, `yvid_sec_`, `yvid_live_`)
- `rooms` (+ `provider_name`, `provider_room_name`, `media_config` JSON; `audio_only` defaults `false`)
- `participants` (+ `provider_participant_id`, `provider_sid`, `published_media_types` JSON)
- `room_sessions` (partial unique index ensuring one active session per room)
- `access_tokens` (+ `provider_name`, `provider_identity`; stores token hash/JTI, never raw token)
- `media_sessions` (+ `provider_name`, `provider_room_name`, `provider_participant_sid`, `published_media_types`, `reconcile_status`)
- `usage_records` (+ `provider_name`, `provider_room_name`, `provider_participant_id`, `published_media_types`; unique `media_session_id` prevents double billing; byte fields remain `0` when provider doesn't report bytes)
- `provider_webhook_events` (new idempotency ledger keyed on `(provider_name, provider_event_id)`)
- `audit_logs`, `room_bans`, `webhook_endpoints`, `webhook_deliveries`
- `agent_sessions`, `agent_transcripts` (optional isolated AI runtime)
- `billing_plans`, `project_subscriptions`, `credit_ledger_entries`

## 3. Unified Permission Model → LiveKit Mapping

| YourVideo Flag | LiveKit Grant / Enforcement |
| --- | --- |
| `can_join` | `VideoGrants.room_join` (required to mint token) |
| `can_publish` | `VideoGrants.can_publish` (forced `false` when no sources allowed) |
| `can_publish_audio` | `can_publish_sources` includes `"microphone"` (clamped by `media_config.audio`) |
| `can_publish_video` | `can_publish_sources` includes `"camera"` (clamped by `media_config.video`) |
| `can_share_screen` | `can_publish_sources` includes `"screen_share"`, `"screen_share_audio"` (clamped by `media_config.screen_share`) |
| `can_subscribe` | `VideoGrants.can_subscribe` |
| `can_mute_self` | Application/UI-level policy |
| `can_disconnect_participants` | Backend API authorization (`room_admin` is never granted to client JWTs) |
| `can_manage_room` | Backend API authorization (`room_admin` is never granted to client JWTs) |

`can_update_own_metadata` and `can_publish_data` are set `false` by default in client tokens.

## 4. Access Revocation Flow

Because revoking a DB row alone cannot disconnect an active WebRTC peer in LiveKit Cloud:
1. Mark `access_tokens.revoked_at` and cache `yvid:revoked_jti:<jti>` in Redis.
2. Mark participant `left` and finalize open `MediaSession` + idempotent `UsageRecord`.
3. Call `MediaProvider.remove_participant(room_name, opaque_identity)` to disconnect the active peer immediately.
4. Record structured audit log and enqueue canonical outbound webhook events.
5. If provider API fails transiently, log warning for non-destructive background reconciliation.

## 5. Retired Components
- `media-plane/` (`mediasoup` SFU + custom WebSocket v1 signaling) — replaced by LiveKit Cloud.
- `infra/coturn/turnserver.conf` — replaced by LiveKit Cloud managed STUN/TURN.
- `ai-runtime/app/{opus_rtp.py,rtp_audio.py}` — legacy `PlainTransport` RTP helpers, retained solely inside `ai-runtime` for existing unit tests pending a LiveKit Python RTC agent adapter.
