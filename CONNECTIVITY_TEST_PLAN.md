# YourVoice Connectivity Test Plan (Cross-Network & Forced-TURN Relay)

This plan verifies end-to-end WebRTC audio connectivity across separate networks, NATs, and strict firewalls using `coturn` and `mediasoup`.

---

## 1. Prerequisites on Public / Staging Server

1. **Public DNS & Ports Open in Firewall / Security Group:**
   - `80/tcp`, `443/tcp` (Caddy TLS reverse proxy -> Control API, Playground, `wss://.../ws`)
   - `3478/udp`, `3478/tcp`, `5349/tcp` (`coturn` STUN/TURN)
   - `40000-40100/udp`, `40000-40100/tcp` (`mediasoup` RTP/RTCP media)
   - `49152-49252/udp` (`coturn` TURN relay range)

2. **Required Environment Variables (`.env.staging` / `.env`):**
   - `YOURVOICE_ENV=staging` (or `production`)
   - `STAGING_DOMAIN=rtc.yourdomain.com`
   - `MEDIASOUP_ANNOUNCED_IP=<PUBLIC_IPV4>`
   - `TURN_EXTERNAL_IP=<PUBLIC_IPV4>`
   - `STUN_URLS=stun:rtc.yourdomain.com:3478`
   - `TURN_URLS=turn:rtc.yourdomain.com:3478?transport=udp,turn:rtc.yourdomain.com:3478?transport=tcp`
   - `PUBLIC_SIGNALING_URL=wss://rtc.yourdomain.com/ws`
   - Strong non-default values for `JWT_SECRET_KEY`, `TOKEN_SIGNING_SECRET`, `API_KEY_PEPPER`, `INTERNAL_API_SECRET`, `TURN_SHARED_SECRET`, and `POSTGRES_PASSWORD`.

3. **Start Staging Stack:**
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.staging.yml --env-file .env.staging up -d --build
   ```

---

## 2. Automated Connectivity Verification Script

The script [verify-connectivity.mjs](tests/e2e/verify-connectivity.mjs) creates a temporary project and room via Control Plane, mints two participant tokens with live `ice_servers` (including HMAC-SHA1 TURN credentials), connects two headless Chromium browsers via Playground, verifies bidirectional Opus RTP (`bytesSent > 0` and `bytesReceived > 0`), and logs the active `RTCPeerConnection` ICE candidate-pair types.

### Mode A: Standard ICE (Host / STUN / TURN)
```bash
cd tests/e2e
CONTROL_API_URL=https://rtc.yourdomain.com \
PLAYGROUND_URL=https://rtc.yourdomain.com \
node verify-connectivity.mjs
```

### Mode B: Forced TURN Relay (`iceTransportPolicy: "relay"`)
Forces both browsers to ignore host and server-reflexive candidates and transmit media exclusively through `coturn`. Fails if either browser does not establish a `relay` candidate pair:
```bash
cd tests/e2e
CONTROL_API_URL=https://rtc.yourdomain.com \
PLAYGROUND_URL=https://rtc.yourdomain.com \
FORCE_TURN_RELAY=true \
REQUIRE_RELAY_CANDIDATE=true \
node verify-connectivity.mjs
```
*(If using Caddy `tls internal` self-signed certs in staging, add `IGNORE_HTTPS_ERRORS=true`.)*

---

## 3. Manual Two-Network Acceptance Test

1. **Client A (e.g. Corporate Wi-Fi / Desktop):** Open `https://rtc.yourdomain.com`, click **Create Room & Mint Token**, copy `Room ID`, then click **Join Audio Room**.
2. **Client B (e.g. Mobile LTE Hotspot / Phone or Second Laptop):** Open `https://rtc.yourdomain.com`, paste the `Room ID`, click **Mint Token** (or generate a second token via `POST /v1/rooms/{id}/join`), enable **Force TURN Relay** to test strict symmetric-NAT traversal, and click **Join Audio Room**.
3. **Verify Pass Criteria:**
   - Both clients reach `connected` state (`wss://` signaling handshake succeeds).
   - `ICE` state shows `connected`/`completed` and both `TX` and `RX` byte counters increase continuously.
   - Speaking on Client A is audible on Client B and vice versa; Mute/Unmute state synchronizes immediately.
   - Closing browser or clicking **Leave Room** decrements `activeParticipants` to `0` on `GET /v1/health`.
