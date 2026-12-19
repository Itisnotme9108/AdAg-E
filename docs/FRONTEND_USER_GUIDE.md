# YourVideo — Frontend & Multi-Participant User Guide

## Staging URLs
- **Developer Console & Client Demo:** `https://yourvideo-staging-console.netlify.app`
- **Public Client Demo (join-only, no developer login):** `https://yourvideo-staging-console.netlify.app/demo`
- **Standalone Developer Playground:** `https://yourvideo-staging-playground.netlify.app`
- **Control Plane API:** `https://yourvideo-staging-api.onrender.com`

> Note: The Render free-tier backend sleeps after 15 minutes of inactivity. The first request after idle takes ~30–60 seconds to wake up.

## 1. Create a Room (Developer Console)
1. Open the Developer Console and sign in or register.
2. Go to **Projects** and create or select a project.
3. Go to **Rooms** → **Create Room**.
4. Configure **Max Participants**, **TTL**, **Media Capabilities** (`Audio`, `Video`, `Screen Share`), and **Default Participant Permissions**.
5. Click **Create Room**, then click **Open** on the created room row.

Creating a room provisions the control-plane room record; it does **not** join you to the room yet.

## 2. Issue Tokens for Multiple Participants (No Disconnections)
On **Room Detail (`/rooms/:roomId`)**:
1. Ensure **New Participant** mode is selected (default).
2. Leave the auto-generated **External Participant ID** unique (e.g. `peer_xxxxxxxxxx`), enter a public alias (no email/phone), and click **Mint Room Access Token**.
3. Copy Participant A's **Shareable Client Demo Link** or **Invitation Code**.
4. Notice the Console **automatically rotates** External Participant ID and advances Display Name (`Participant B`, `Participant C`, ...). Click **Mint Room Access Token** again to issue an independent invitation for the next user.
5. Never reuse the same raw token or `participant_id` across two independent browser tabs — the backend enforces uniqueness with **HTTP `409 Conflict`** on `POST /v1/rooms/{id}/join`.
6. To deliberately refresh a single user's token without affecting anyone else, click **Refresh Token** on their participant row (uses `POST /v1/rooms/{id}/tokens` to keep their logical identity stable).

## 3. Join via Client Demo (Participant View, No Login Required)
1. Open a participant's **Shareable Client Demo Link** — or open `/demo` and paste the **Invitation Code** (`yv_inv_...`). Room ID, LiveKit Server URL (`wss://...`), Display Name, and Token populate automatically.
2. Optionally click **Check Microphone** to verify browser permission.
3. Click **Join Room**.
4. Use **Mute/Unmute Mic**, **Start/Stop Camera**, **Share Screen / Stop Share**, device dropdowns, and **Leave Room**.

## 4. Test Multi-Peer Audio/Video in Live Media Playground or Standalone Playground
- **Inside Console (`/tools/voice-playground`):** Select/create a room, click **Join Media Room**, view the **Live Video & Screen Share Stage**, kick remote users, configure AI voice agents, and mint extra participants in the **Multi-User Bidirectional WebRTC Lab** (use **Open Client Demo (No Login)** in an incognito/second browser context).
- **Standalone Playground (`https://yourvideo-staging-playground.netlify.app`):** Click **Sign In & Load Rooms** to pick an existing room (or **New Room & Token** to create one). In a second tab, sign in, pick the **same existing room**, enter a different Display Alias, and click **Mint Token** — each click generates a unique `pg_<hex>` identity so all tabs stay connected simultaneously.

## 5. Moderate Participants & Verify Usage
- Open **Room Detail** or **Participants** to inspect `external_user_id`, opaque `LiveKit Identity` (`p_...`), status, and published media types.
- Click **Kick** to remove only that participant (revokes their token and removes them from LiveKit Cloud while all other participants stay connected).
- Open **Sessions** and **Usage and Analytics** to view room sessions and recorded participant duration.
