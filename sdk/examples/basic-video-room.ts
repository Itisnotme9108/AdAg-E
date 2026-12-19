import { YourVideoClient } from "../src/index.js";

/**
 * Recommended browser pattern:
 * 1. Your application backend authenticates the user and calls
 *    POST /v1/rooms/{roomId}/join with its X-API-Key.
 * 2. Your backend returns ONLY { provider_url, token } to the browser.
 * 3. The browser connects via YourVideoClient with zero API secrets.
 */
export async function joinVideoRoomExample(params: {
  providerUrl: string;
  token: string;
  roomId: string;
  container: HTMLElement;
}) {
  const client = new YourVideoClient();

  client.on("connectionStateChanged", (state) => {
    console.log("[YourVideo] state:", state);
  });

  client.on("trackSubscribed", (event) => {
    const el = event.attach();
    el.dataset.participantId = event.participantId;
    el.dataset.source = event.source;
    params.container.appendChild(el);
  });

  client.on("trackUnsubscribed", (event) => {
    console.log("[YourVideo] unsubscribed:", event.participantId, event.source);
  });

  client.on("error", (err) => {
    console.error(`[YourVideo] ${err.code}: ${err.message}`);
  });

  await client.connect({
    url: params.providerUrl,
    token: params.token,
    roomId: params.roomId,
    enableMicrophone: true,
    enableCamera: true
  });

  // Toggle controls as needed
  // await client.disableCamera();
  // await client.enableScreenShare();
  // await client.leave();

  return client;
}
