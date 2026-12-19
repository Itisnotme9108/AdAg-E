/**
 * SERVER-SIDE EXAMPLE: Create a YourVideo room and mint short-lived tokens for two clients.
 *
 * SECURITY: Run this ONLY on your trusted backend server. Never embed `YOURVIDEO_API_KEY`
 * in browser, React, or mobile bundles. Send only `{ url: provider_url, token }` to clients.
 */
import { YourVideoClient } from "@yourvideo/client-sdk";

async function main() {
  const apiUrl = process.env.YOURVIDEO_API_URL ?? "http://127.0.0.1:8000";
  const apiKey = process.env.YOURVIDEO_API_KEY;
  if (!apiKey) {
    throw new Error("Set YOURVIDEO_API_KEY on your backend server before running this example.");
  }

  const serverClient = new YourVideoClient({ apiUrl, apiKey });

  // 1. Create an audio + video + screen-share room
  const room = await serverClient.createRoom({
    externalName: `demo-${Date.now()}`,
    maxParticipants: 8,
    ttlSeconds: 3600,
    mediaConfig: { audio: true, video: true, screen_share: true }
  });
  console.log("Created room:", room.id);

  // 2. Mint short-lived least-privilege tokens for Alice & Bob (opaque IDs, no PII!)
  const aliceJoin = await serverClient.mintParticipantToken({
    roomId: room.id,
    participant: { identity: "app_usr_101", displayName: "Alice" },
    tokenTtlSeconds: 900
  });
  const bobJoin = await serverClient.mintParticipantToken({
    roomId: room.id,
    participant: { identity: "app_usr_102", displayName: "Bob" },
    tokenTtlSeconds: 900
  });

  // Deliver only { provider_url, token } to each respective browser session
  console.log("Alice credentials ready (simulated=%s, expires=%s)", aliceJoin.simulated, aliceJoin.expires_at);
  console.log("Bob credentials ready (simulated=%s, expires=%s)", bobJoin.simulated, bobJoin.expires_at);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
