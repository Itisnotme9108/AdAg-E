/**
 * BROWSER EXAMPLE: Join a room with pre-minted credentials, publish A/V, toggle screen share,
 * subscribe to remote tracks, and disconnect cleanly.
 *
 * SECURITY: No project API key or LiveKit secret belongs in browser code.
 */
import { YourVideoClient } from "@yourvideo/client-sdk";

export async function runScreenShareSession(
  providerUrl: string,
  participantToken: string,
  remoteContainer: HTMLElement
): Promise<() => Promise<void>> {
  const client = new YourVideoClient({ adaptiveStream: true, dynacast: true });

  client.on("participantJoined", (p) => console.log("Joined:", p.displayName));
  client.on("participantLeft", (p) => console.log("Left:", p.participantId));
  client.on("reconnecting", () => console.warn("Reconnecting..."));
  client.on("reconnected", () => console.info("Reconnected!"));
  client.on("trackSubscribed", (evt) => {
    const mediaEl = evt.attach();
    mediaEl.dataset.trackSid = evt.trackSid;
    if (evt.source === "screen_share") {
      mediaEl.style.width = "100%";
    }
    remoteContainer.appendChild(mediaEl);
  });
  client.on("trackUnsubscribed", ({ trackSid }) => {
    remoteContainer.querySelector(`[data-track-sid="${trackSid}"]`)?.remove();
  });

  await client.connect({
    url: providerUrl,
    token: participantToken,
    enableMicrophone: true,
    enableCamera: true
  });

  // Toggle screen share (without system audio; pass true to request tab/system audio)
  await client.enableScreenShare(false);

  return async () => {
    await client.disableScreenShare().catch(() => {});
    await client.leave();
  };
}
