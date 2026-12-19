# YourVoice Client SDK Usage (`@yourvoice/client-sdk`)

`@yourvoice/client-sdk` is a lightweight, audio-only TypeScript WebRTC SDK built on `mediasoup-client`.

> **Security Rule:** Never embed project API keys (`yv_live_...`) or app secrets in browser code. Your backend calls `POST /v1/rooms/{room_id}/join` using its `X-API-Key` and returns the short-lived `token`, `room_id`, `signaling_url`, and `ice_servers` to the browser.

---

## 1. Installation & Build

```bash
cd sdk
npm install
npm run build
```

---

## 2. Basic Browser Usage

```ts
import { YourVoiceClient } from "@yourvoice/client-sdk";

// 1. Fetch room join credentials from your own backend
const joinData = await fetch("/api/voice/join", { method: "POST" }).then((r) =>
  r.json()
);

// 2. Initialize client
const client = new YourVoiceClient({
  signalingUrl: joinData.signaling_url,
  iceServers: joinData.ice_servers,
  // Optional: set "relay" to force TURN relay traversal across restrictive firewalls
  iceTransportPolicy: "all"
});

// 3. Subscribe to events before connecting
client.on("connectionStateChanged", (state) => {
  console.log("Connection state:", state);
});

client.on("participantJoined", (participant) => {
  console.log("Joined:", participant.displayName);
});

client.on("trackSubscribed", ({ participantId, stream }) => {
  const audio = new Audio();
  audio.srcObject = stream;
  audio.autoplay = true;
  void audio.play();
});

client.on("participantLeft", ({ participantId }) => {
  console.log("Left:", participantId);
});

client.on("error", (err) => {
  console.error(`[${err.code}] ${err.message}`);
});

// 4. Connect, enable mic, and publish audio
await client.connect({
  roomId: joinData.room_id,
  token: joinData.token
});

await client.enableMicrophone();
await client.publishAudio();

// 5. Mute / Unmute
await client.mute();
await client.unmute();

// 6. Inspect real-time WebRTC stats
const stats = await client.getConnectionStats();
console.log(stats.bytesSent, stats.bytesReceived);

// 7. Leave and clean up
await client.leave();
```

---

## 3. Public API Surface

- `new YourVoiceClient(options?: YourVoiceClientOptions)` (`autoReconnect`, `maxReconnectAttempts`, `tokenRefreshMarginSeconds`, `iceTransportPolicy`, `enableVolumeIndicators`)
- `connect(options: ConnectOptions): Promise<void>`
- `enableMicrophone(deviceId?: string): Promise<MediaStreamTrack>`
- `getAudioInputDevices(): Promise<MediaDeviceInfo[]>`
- `switchMicrophone(deviceId: string): Promise<MediaStreamTrack>`
- `publishAudio(track?: MediaStreamTrack): Promise<string>`
- `mute(): Promise<void>`
- `unmute(): Promise<void>`
- `renewToken(newToken: string): Promise<void>`
- `leave(): Promise<void>`
- `getConnectionState(): ConnectionState`
- `getParticipants(): ParticipantInfo[]`
- `getLocalTrack(): MediaStreamTrack | null`
- `getRemoteStreams(): Map<string, MediaStream>`
- `getPermissions(): ParticipantPermissions | null`
- `getConnectionStats(): Promise<ConnectionStatsSnapshot>`
- `on(event, handler) / off(event, handler)` — events include `connectionStateChanged`, `participantJoined`, `participantLeft`, `trackSubscribed`, `trackEnded`, `activeSpeaker`, `volumeIndicator`, `connectionQuality`, `tokenWillExpire`, `reconnecting`, `reconnected`, `roomClosed`, `error`
