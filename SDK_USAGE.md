# `@yourvideo/client-sdk` Usage Guide

`@yourvideo/client-sdk` is YourVideo's official TypeScript client SDK powered by `livekit-client`.

## Installation
```bash
npm install @yourvideo/client-sdk
```
(Within this monorepo, `@yourvideo/client-sdk` lives in `sdk/` and builds to `sdk/dist/`.)

## Recommended Browser Flow (Zero Secrets in Client)
Always mint participant tokens on your **application backend** using `X-API-Key` against `POST /v1/rooms/{room_id}/join`, return only `{ provider_url, token }` to the browser, and call `client.connect(...)`:

```ts
import { YourVideoClient, YourVideoError } from "@yourvideo/client-sdk";

const client = new YourVideoClient();

client.on("connectionStateChanged", (state) => {
  console.log("Connection state:", state);
});

client.on("trackSubscribed", (event) => {
  const el = event.attach(); // <video> or <audio>
  document.getElementById("media-grid")?.appendChild(el);
});

client.on("trackUnsubscribed", (event) => {
  console.log("Removed track:", event.participantId, event.source);
});

client.on("connectionQualityChanged", ({ participantId, quality, isLocal }) => {
  console.log("Quality:", { participantId, quality, isLocal });
});

client.on("reconnecting", () => console.log("Reconnecting..."));
client.on("reconnected", () => console.log("Reconnected!"));
client.on("error", (err: YourVideoError) => console.error(err.code, err.message));

await client.connect({
  url: providerUrlFromBackend, // e.g. wss://<project>.livekit.cloud
  token: tokenFromBackend,
  roomId,
  enableMicrophone: true,
  enableCamera: true
});

// Controls
await client.mute();
await client.unmute();
await client.disableCamera();
await client.enableCamera();
await client.enableScreenShare(false);
await client.disableScreenShare();

// Device selection
const devices = await client.listDevices();
if (devices.audioInputs[0]) {
  await client.switchDevice("audioinput", devices.audioInputs[0].deviceId);
}

// Disconnect
await client.leave();
```

## Trusted / Server-Assisted `joinRoom()`
For trusted server tools or dev sandboxes where an `authToken` or backend `apiKey` is available:
```ts
const client = new YourVideoClient({
  apiUrl: "https://api.yourvideo.example",
  apiKey: process.env.YOURVIDEO_API_KEY
});

await client.joinRoom({
  roomId,
  participant: {
    identity: "opaque-participant-id", // Never pass emails, phones, or PII
    displayName: "Guest"
  },
  enableMicrophone: true,
  enableCamera: false
});
```
> **Security Note:** Never embed project master API keys in public browser or mobile bundles. If the backend runs with `MEDIA_PROVIDER=mock`, `YourVideoClient` explicitly throws `YourVideoError("SIMULATED_PROVIDER", ...)` instead of pretending a media connection succeeded.

See [`sdk/examples/basic-video-room.ts`](./sdk/examples/basic-video-room.ts) for a complete example.
