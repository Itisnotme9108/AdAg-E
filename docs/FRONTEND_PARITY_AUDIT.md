# Frontend Feature Parity Audit (YourVideo vs YourVoice Baseline `9e0b52a`)

Date: 2026-12-19  
Branch: `staging-deploy`

## Deployment Separation Verified
| Surface | Repository Directory | Live Netlify Site | Site ID | Current Deploy ID |
| --- | --- | --- | --- | --- |
| **Developer Console + Client Demo (`/demo`)** | `frontend/` (`dist/`) | `https://yourvideo-staging-console.netlify.app` | `baffcdab-90d3-44a9-9ba2-c669768736f1` | `6b26c7183e3830bac9ef810b` |
| **Standalone Developer Playground** | `playground/` (`dist/`) | `https://yourvideo-staging-playground.netlify.app` | `9f0b82ec-b736-4aa0-99e2-55e9793b7f9d` | `6b26c720072e5f02a59ab120` |

Both Netlify deployments were confirmed live and serving the intended applications (Console serves the full authenticated Console + `/demo`; Playground serves the standalone `@yourvideo/client-sdk` testing app with `Sign In & Load Rooms` + `New Room & Token`). Both include SPA fallback `_redirects` (`/* /index.html 200`).

## Regressions / Gaps Found Against `9e0b52a` & Fixed
| Area | Issue Found | Fix Applied |
| --- | --- | --- |
| `frontend/src/utils/format.ts` | `encodeInviteCode(roomId, token)` dropped `providerUrl`, leaving LiveKit Server URL empty when pasted into `/demo`. `parseJwtClaims()` only inspected legacy `room_id`, `display_name`, `external_user_id` instead of LiveKit `video.room`, `name`, `sub`. | Added optional `providerUrl` to `encodeInviteCode` / `decodeInviteCode` (backward-compatible); added `getTokenIdentity()` supporting both LiveKit & legacy JWT claims; added `generateParticipantId()` using `crypto.randomUUID()`. |
| `frontend/src/features/rooms/RoomDetailPage.tsx` | Reused a single `participantId` across mints (direct cause of `DUPLICATE_IDENTITY` disconnects); lacked New vs Refresh mode; TTL `<input max={86400}>` exceeded backend cap (`3600`); omitted `provider_url` from invite code; lacked per-session invitation list; still labeled "Voice Playground". | Auto-rotates `participantId` & advances display label (`A` → `B` → `C`…); adds **New Participant** (`/join`, `reconnect: false`) vs **Refresh Existing Token** (`/tokens`) toggle and per-row **Refresh Token** button; shows `provider_participant_id` & `published_media_types`; shows session invitation history with Copy Invite / Copy Link; clamps TTL `max={3600}`; updated label to **Live Media Playground**. |
| `frontend/src/features/client-demo/ClientDemoPage.tsx` | Missing screen-share button and local screen-share preview; missing mic/cam device selectors; missing reconnecting banner; `decodeInviteCode()` did not fill `providerUrlInput`; did not read LiveKit `claims.name`; no invite-loaded indicator. | Restored/added screen-share toggle + local screen preview, mic/cam device dropdowns with live switching, reconnecting banner, `providerUrl` auto-fill from invite codes, LiveKit `name` pre-fill, and "No developer login required" banner on invite links. |
| `frontend/src/features/voice-playground/VoicePlaygroundPage.tsx` | Had **Start Camera** and **Share Screen** buttons but rendered **no `<video>` tiles**; lost **Kick** button during migration from `9e0b52a`; `tokenClaims` display ignored LiveKit `name`/`sub`; Multi-User Lab started collapsed and only offered authenticated Playground links; legacy "Voice Playground" / "Voice Room" copy. | Added Live Video & Screen-Share Stage (`localVideoTrack`, `localScreenTrack`, `remoteVideoStreams`); restored **Kick** button on remote human participant cards; fixed `tokenIdentity` display; added reconnecting banner; defaulted Multi-User Lab expanded with **Open Client Demo (No Login)**, **Open Tab (Playground)**, Copy Invite Code, Copy Demo Link, and Copy Token with auto-incremented unique IDs. |
| `frontend/src/features/participants/ParticipantsPage.tsx` | Omitted opaque LiveKit identity and published media types; legacy "Live Voice Playground" text. | Added **LiveKit Identity** and **Media** columns; updated copy to **Live Media Playground**. |
| `playground/src/App.tsx` & `playground/src/components/MediaRoom.tsx` | Only supported creating a brand-new room; could not sign in and pick an existing room to join as Participant B/C/D; lacked local screen-share preview; did not show minted `external_user_id` / `token_id`. | Added **Sign In & Load Rooms**, active room dropdown, `crypto.randomUUID()`-backed `pg_<hex>` IDs (`reconnect: false`), minted participant/token metadata box, and local screen-share preview tile. |

## Developer Console Route Inventory (All Preserved)
`/`, `/projects`, `/projects/:projectId`, `/api-keys`, `/rooms`, `/rooms/:roomId`, `/sessions`, `/participants`, `/usage`, `/webhooks`, `/tools/api-playground`, `/tools/voice-playground`, `/tools/diagnostics`, `/tools/events`, `/account/profile`, `/account/settings`, plus public `/demo`.
