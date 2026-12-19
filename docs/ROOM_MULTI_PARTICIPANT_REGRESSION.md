# Room Multi-Participant Identity & Token Lifecycle Regression

Date: 2026-12-19  
Branch: `staging-deploy` (commit `78dca88`, not merged to `main`)

## Reported Issue
When a second user joined an existing room during manual testing on staging, the first participant got disconnected.

## Proven Root Cause
Note: Live Render backend log streaming was unavailable in this environment (no Render CLI/MCP configured). The exact failure mechanism was proven from source inspection, backend unit/concurrency tests, and live staging verification:

1. **Developer Console reused the same `participant_id` across mints (`frontend/src/features/rooms/RoomDetailPage.tsx`).**  
   `participantId` was initialized once on mount (`useState("dev_" + ...)`) and never regenerated after `joinMutation.onSuccess`. Minting a token for Participant A, editing Display Name to "Participant B" without manually editing `External Participant ID`, and clicking **Mint Room Access Token** again submitted the exact same `participant_id`.
2. **Backend silently reused `provider_participant_id` on `POST /v1/rooms/{id}/join` (`control-plane/app/routers/rooms.py`).**  
   `_issue_participant_token()` matched any `existing_participant` with `status IN ('invited', 'joined')`, reused its opaque LiveKit identity (`p_<uuid_hex>`), and called `revoke_room_tokens()`.
3. **Stateless LiveKit JWT validation triggered `DUPLICATE_IDENTITY` disconnects.**  
   LiveKit Cloud validates JWT signatures and `exp` statelessly using `LIVEKIT_API_SECRET` — revoking Token A in PostgreSQL/Redis does **not** invalidate Token A at the LiveKit SFU. When Participant B connected with Token B carrying the identical `sub` (`p_<uuid_hex>`), LiveKit Cloud immediately disconnected Participant A with `DUPLICATE_IDENTITY`.

## Identity & Token Lifecycle Rules (Fixed)
| Flow | Endpoint / Flag | Behavior |
| --- | --- | --- |
| **New participant joining** | `POST /v1/rooms/{id}/join` (`reconnect: false`, default) | Creates a new `Participant` row and a fresh opaque `provider_participant_id` (`p_<uuid_hex>`). Never touches or revokes other participants' tokens. |
| **Accidental duplicate active/invited ID** | `POST /v1/rooms/{id}/join` (`reconnect: false`) | Rejects with **HTTP `409 Conflict`** and clear guidance; leaves the existing participant's token untouched. Concurrent duplicate races return `1 × 200` and `N-1 × 409`. |
| **Explicit token refresh / reconnect** | `POST /v1/rooms/{id}/tokens` or `POST /v1/rooms/{id}/join` (`reconnect: true`) | Reuses the existing logical `Participant` row and opaque `provider_participant_id`; revokes **only** that participant's previous tokens. |
| **Rejoin after leaving** | `POST /v1/rooms/{id}/join` (when prior row has `status = 'left'`) | Registers a fresh participant record and token without affecting active peers. |
| **Participant leave / kick** | `POST /v1/rooms/{id}/leave` or `.../participants/{ref}/kick` | Revokes/disconnects **only** the targeted participant (by UUID, `external_user_id`, or opaque `provider_participant_id`). |
| **Display name independence** | `display_name` | Never used as participant identity. Two users with the same display name and distinct `participant_id` values receive distinct LiveKit identities. |
| **Empty/whitespace ID** | `participant_id` | Stripped and rejected with HTTP `422` when empty/whitespace. |

## Code Changes
- `control-plane/app/schemas.py`: Added `reconnect: bool = False` and whitespace validator on `RoomJoinRequest`; added `provider_participant_id: str | None = None` to `ParticipantResponse`.
- `control-plane/app/routers/rooms.py`: Added `allow_existing` guard in `_issue_participant_token()` returning HTTP `409` on duplicate active/invited IDs unless `reconnect=True` or called via `/tokens`; added `IntegrityError` safety net returning `409`; recorded `is_refresh` in audit log `details`; returned `provider_participant_id` in `_to_participant_response()`.
- `frontend/src/features/rooms/RoomDetailPage.tsx`: Auto-rotates `participantId` using `crypto.randomUUID()` after every new-participant mint; adds **New Participant** vs **Refresh Existing Token** mode toggle; adds **Refresh Token** button per participant row; shows session invitation history; clamps TTL input `max={3600}`; includes `provider_url` inside invite codes.
- `frontend/src/features/voice-playground/VoicePlaygroundPage.tsx`: Uses `generateParticipantId()` for every mint and exposes Client Demo + Playground links for additional participants.
- `playground/src/App.tsx`: Uses `crypto.randomUUID()`-backed `pg_<hex>` IDs and `reconnect: false`; adds **Sign In & Load Rooms** to join existing rooms with unique tokens.

## Regression Test Results
- **Backend PostgreSQL 16.6 (`control-plane/tests/test_multi_participant_regression.py` + full control-plane suite):** **37 passed, 0 failed, 0 skipped** (`30.42s`):
  - `test_four_participants_unique_identities_no_cross_revocation`: 4 independent users (including 2 sharing identical `display_name`) receive 4 unique UUIDs, 4 unique token IDs, 4 unique `p_<hex>` JWT `sub` claims, and 0 cross-revocations; leaving A and kicking B affect only A and B.
  - `test_duplicate_active_identity_rejected_with_409_and_explicit_refresh_works`: whitespace rejected (`422`), duplicate `invited` & `joined` rejected (`409`) without revoking A, `/tokens` and `/join` (`reconnect=true`) preserve A's identity while sparing B.
  - `test_participant_can_rejoin_after_leaving`: clean rejoin without affecting B.
  - `test_concurrent_distinct_and_duplicate_joins_pg`: 4 simultaneous distinct joins → `4 × 200` (4 distinct `sub`s); 5 simultaneous duplicate joins → `1 × 200` + `4 × 409`.
- **Live Staging Playwright E2E (`tests/e2e/multi-participant-regression.spec.ts`):** **PASS (`33.4s`)** against Render API + Netlify Console/Demo/Playground + real LiveKit Cloud:
  - Console registers, creates project & room, mints Token A, **auto-rotates ID**, mints Token B (verified distinct `sub`s and `url=wss://...` in invite code and link).
  - Duplicate active identity returns live HTTP `409`.
  - **4 independent Chromium contexts** connect simultaneously via `/demo` (no developer login), all 4 show `Participants (4)` and receive remote camera video (`videoWidth > 0 && videoHeight > 0`).
  - Alice leaves → Bob, Carol, Dave stay connected (`Participants (3)`).
  - Alice reconnects via `POST /v1/rooms/{id}/tokens` → all 4 connected again.
  - Console clicks Kick on Bob → Bob disconnects; Alice, Carol, Dave remain connected (`Participants (3)`).
