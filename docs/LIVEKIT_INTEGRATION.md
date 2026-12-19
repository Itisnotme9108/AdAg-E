# YourVideo — LiveKit Cloud Integration

Date: 2026-12-19

## Architecture Summary
- **Backend Control Plane (`control-plane/`):** Owns auth, tenant isolation, room policy, least-privilege token issuance, revocation, webhooks, billing, and reconciliation. Uses `MediaProvider` ([media_provider.py](../control-plane/app/adapters/media_provider.py)) backed by `LiveKitMediaProvider` ([livekit.py](../control-plane/app/adapters/livekit.py)) via official `livekit-api==2.1.0`.
- **Media Plane (LiveKit Cloud):** Owns WebRTC media transport (ICE/TURN, DTLS-SRTP, SFU routing, audio/video/screen-share tracks). No mediasoup server or custom signaling WebSocket runs in YourVideo.
- **Clients (`@yourvideo/client-sdk`, `frontend/`, `playground/`):** Use official `livekit-client==2.26.3` with short-lived backend-issued tokens and `provider_url` (`wss://...`). Secrets never leave the backend.

## Credential Discovery & Current Auth Status (Updated 2026-12-19)
- Valid LiveKit Cloud credentials are now configured in local `d:\Video API\.env` (`MEDIA_PROVIDER=livekit`, `LIVEKIT_URL` `wss://` 42 chars, `LIVEKIT_API_KEY` 15 chars, `LIVEKIT_API_SECRET` 44 ASCII alphanumeric chars; no values printed or committed).
- **Status:** Real LiveKit Cloud API connectivity, room creation, least-privilege token acceptance, two-participant WebRTC audio/video publish/subscribe (`yourvideo-e2e.spec.ts` **4/4 passed**, virtual media), screen-share track publish/subscribe/render/stop/cleanup (`livekit-screen-and-recovery.spec.ts` **3/3 passed**, synthetic canvas `getDisplayMedia`), unexpected disconnect, invalid token rejection, **and real inbound signed LiveKit Cloud HTTP webhooks** (`room_started`, `participant_joined`, `track_published`, `participant_left`, automatic `usage_records` on `https://yourvideo-staging-api.onrender.com/v1/webhooks/livekit`) are **VERIFIED**.

## Implemented LiveKit Operations (`LiveKitMediaProvider`)
| Operation | SDK Call | Notes |
| --- | --- | --- |
| Create/ensure room | `client.room.create_room(CreateRoomRequest(...))` | Canonical UUID in DB; opaque `yv_<proj8>_<roomhex>` sent to LiveKit |
| Get room | `client.room.list_rooms(ListRoomsRequest(names=[...]))` | Returns `None` if absent |
| Close room | `client.room.delete_room(DeleteRoomRequest(...))` | Triggered on close/expiration reconciliation |
| List participants | `client.room.list_participants(ListParticipantsRequest(...))` | Maps `TrackSource` ints to canonical names |
| Remove participant | `client.room.remove_participant(RoomParticipantIdentity(...))` | Triggered on kick, ban, and `revoke?disconnect=true` |
| Update permissions | `client.room.update_participant(UpdateParticipantRequest(...))` | Maps to protobuf `ParticipantPermission` |
| Mint participant token | `AccessToken(...).with_identity(...).with_name(...).with_ttl(...).with_grants(VideoGrants(...)).to_jwt()` | Least-privilege: `room_admin=False`, `can_update_own_metadata=False`, `can_publish_data=False` |
| Verify webhook | `WebhookReceiver(TokenVerifier(...)).receive(raw_body, auth_token)` | Verifies SHA-256 of raw UTF-8 body; deduplicates in `provider_webhook_events` |
| Health check | `list_rooms` timing probe | Never falls back silently to mock in production |

## Mock Mode Guardrails
- `MEDIA_PROVIDER=mock` is permitted only in `development` / `test` / `testing`.
- Production/staging (`YOURVIDEO_ENV=production|staging`) fail fast on startup if `MEDIA_PROVIDER != livekit`, if `LIVEKIT_URL` is missing/non-`wss://`/localhost, or if credentials are missing/weak.
- Every mock response/token sets `simulated=true` and `provider_url="mock://localhost"`.
- Both `@yourvideo/client-sdk` and `frontend/`'s `MediaEngine` refuse to open WebRTC connections to `mock://` URLs.

## Webhook Configuration (Once LiveKit Cloud Project Is Ready)
- Point LiveKit Cloud webhook endpoint to: `https://<public-api-host>/v1/webhooks/livekit`
- Handled events: `room_started` → `room.started`, `room_finished` → `room.closed`, `participant_joined` → `participant.joined`, `participant_left` / `participant_connection_aborted` → `participant.left`, `track_published` → `track.published`, `track_unpublished` → `track.unpublished`.

## Steps to Unblock Real Cloud Verification
1. Configure `MEDIA_PROVIDER=livekit`, `LIVEKIT_URL=wss://<project>.livekit.cloud`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` in `.env` (or process env).
2. Run backend live probe:
   ```powershell
   pytest tests/test_livekit_cloud_integration.py -v
   ```
3. Run the two-participant Playwright E2E test against real LiveKit Cloud:
   ```powershell
   cd tests\e2e
   npx.cmd playwright test yourvideo-e2e.spec.ts --reporter=list
   ```
