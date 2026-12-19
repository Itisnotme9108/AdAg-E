import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

const CONTROL_API_URL = process.env.CONTROL_API_URL ?? "http://127.0.0.1:8000";

async function createProjectAndApiKey(): Promise<{
  jwt: string;
  projectId: string;
  apiKey: string;
}> {
  const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const regResp = await fetch(`${CONTROL_API_URL}/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `e2e_${tag}@yourvoice.test`,
      name: `E2E ${tag}`,
      password: "StrongPassword123!"
    })
  });
  expect(regResp.status).toBe(201);
  const { access_token: jwt } = (await regResp.json()) as { access_token: string };

  const projResp = await fetch(`${CONTROL_API_URL}/v1/projects`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${jwt}`
    },
    body: JSON.stringify({ name: `E2E Project ${tag}` })
  });
  expect(projResp.status).toBe(201);
  const project = (await projResp.json()) as { id: string };

  const keyResp = await fetch(`${CONTROL_API_URL}/v1/projects/${project.id}/api-keys`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${jwt}`
    },
    body: JSON.stringify({ name: "e2e-key" })
  });
  expect(keyResp.status).toBe(201);
  const keyData = (await keyResp.json()) as { api_key: string };

  return { jwt, projectId: project.id, apiKey: keyData.api_key };
}

async function createRoom(apiKey: string, maxParticipants = 5): Promise<string> {
  const resp = await fetch(`${CONTROL_API_URL}/v1/rooms`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": apiKey
    },
    body: JSON.stringify({ max_participants: maxParticipants, audio_only: true })
  });
  expect(resp.status).toBe(201);
  const data = (await resp.json()) as { id: string };
  return data.id;
}

async function mintJoinToken(
  apiKey: string,
  roomId: string,
  participantId: string,
  displayName: string
): Promise<string> {
  const resp = await fetch(`${CONTROL_API_URL}/v1/rooms/${roomId}/join`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": apiKey
    },
    body: JSON.stringify({ participant_id: participantId, display_name: displayName })
  });
  expect(resp.status).toBe(200);
  const data = (await resp.json()) as { token: string };
  return data.token;
}

async function openParticipantPage(
  browser: Browser,
  roomId: string,
  token: string,
  displayName: string
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ permissions: ["microphone"] });
  const page = await context.newPage();
  await page.goto("/");

  await expect(page.getByTestId("control-status")).toContainText("online");
  await expect(page.getByTestId("media-status")).toContainText("online");

  await page.getByTestId("room-id-input").fill(roomId);
  await page.getByTestId("participant-name-input").fill(displayName);
  await page.getByTestId("token-input").fill(token);
  await page.getByTestId("join-btn").click();

  await expect(page.getByTestId("connection-state")).toHaveText("connected", {
    timeout: 15_000
  });
  return { context, page };
}

function parseRtpStats(text: string): { bytesSent: number; bytesReceived: number } {
  const txMatch = text.match(/TX\s+(\d+)B/);
  const rxMatch = text.match(/RX\s+(\d+)B/);
  return {
    bytesSent: txMatch ? Number(txMatch[1]) : 0,
    bytesReceived: rxMatch ? Number(rxMatch[1]) : 0
  };
}

test.describe("YourVoice End-to-End WebRTC Audio Room", () => {
  test("rejects invalid token in playground UI", async ({ browser }) => {
    const { apiKey } = await createProjectAndApiKey();
    const roomId = await createRoom(apiKey);

    const context = await browser.newContext({ permissions: ["microphone"] });
    const page = await context.newPage();
    await page.goto("/");
    await page.getByTestId("room-id-input").fill(roomId);
    await page.getByTestId("participant-name-input").fill("Intruder");
    await page.getByTestId("token-input").fill("invalid.jwt.token.here");
    await page.getByTestId("join-btn").click();

    await expect(page.getByTestId("connection-state")).toHaveText("error", {
      timeout: 10_000
    });
    await expect(page.getByTestId("error-banner")).toContainText("UNAUTHORIZED");
    await context.close();
  });

  test("2 and 3 browsers transmit real audio through mediasoup SFU, mute/unmute, leave, and cleanup", async ({
    browser
  }) => {
    const { apiKey } = await createProjectAndApiKey();
    const roomId = await createRoom(apiKey, 5);

    const tokenAlice = await mintJoinToken(apiKey, roomId, "alice", "Alice");
    const tokenBob = await mintJoinToken(apiKey, roomId, "bob", "Bob");
    const tokenCharlie = await mintJoinToken(apiKey, roomId, "charlie", "Charlie");

    // 1. Two independent browsers join the same room
    const alice = await openParticipantPage(browser, roomId, tokenAlice, "Alice");
    const bob = await openParticipantPage(browser, roomId, tokenBob, "Bob");

    await expect(alice.page.getByTestId("participant-bob")).toBeVisible({
      timeout: 10_000
    });
    await expect(bob.page.getByTestId("participant-alice")).toBeVisible({
      timeout: 10_000
    });

    // 2. Verify real bidirectional Opus RTP bytes sent & received via mediasoup
    await expect
      .poll(
        async () => {
          const aText = (await alice.page.getByTestId("rtp-stats").textContent()) ?? "";
          const bText = (await bob.page.getByTestId("rtp-stats").textContent()) ?? "";
          const a = parseRtpStats(aText);
          const b = parseRtpStats(bText);
          return a.bytesSent > 0 && a.bytesReceived > 0 && b.bytesSent > 0 && b.bytesReceived > 0;
        },
        { timeout: 15_000, intervals: [500] }
      )
      .toBe(true);

    // Verify live remote <audio> stream tracks exist in both browsers
    const aliceHasLiveRemoteTrack = await alice.page.evaluate(() => {
      const audios = Array.from(document.querySelectorAll("audio"));
      return audios.some((el) => {
        const stream = el.srcObject as MediaStream | null;
        return Boolean(stream && stream.getAudioTracks().some((t) => t.readyState === "live"));
      });
    });
    const bobHasLiveRemoteTrack = await bob.page.evaluate(() => {
      const audios = Array.from(document.querySelectorAll("audio"));
      return audios.some((el) => {
        const stream = el.srcObject as MediaStream | null;
        return Boolean(stream && stream.getAudioTracks().some((t) => t.readyState === "live"));
      });
    });
    expect(aliceHasLiveRemoteTrack).toBe(true);
    expect(bobHasLiveRemoteTrack).toBe(true);

    // 3. Mute & Unmute synchronization
    await alice.page.getByTestId("mute-btn").click();
    await expect(alice.page.getByTestId("mute-badge-alice")).toHaveText("Muted");
    await expect(bob.page.getByTestId("mute-badge-alice")).toHaveText("Muted", {
      timeout: 5_000
    });

    await alice.page.getByTestId("mute-btn").click();
    await expect(alice.page.getByTestId("mute-badge-alice")).toHaveText("Live");
    await expect(bob.page.getByTestId("mute-badge-alice")).toHaveText("Live", {
      timeout: 5_000
    });

    // 4. Third participant joins & communicates
    const charlie = await openParticipantPage(browser, roomId, tokenCharlie, "Charlie");
    await expect(charlie.page.getByTestId("participant-alice")).toBeVisible({
      timeout: 10_000
    });
    await expect(charlie.page.getByTestId("participant-bob")).toBeVisible({
      timeout: 10_000
    });
    await expect(alice.page.getByTestId("participant-charlie")).toBeVisible({
      timeout: 10_000
    });

    await expect
      .poll(
        async () => {
          const cText = (await charlie.page.getByTestId("rtp-stats").textContent()) ?? "";
          const c = parseRtpStats(cText);
          return c.bytesSent > 0 && c.bytesReceived > 0;
        },
        { timeout: 15_000, intervals: [500] }
      )
      .toBe(true);

    // 5. Charlie leaves and is removed from Alice & Bob's lists; can also reconnect
    await charlie.page.getByTestId("leave-btn").click();
    await expect(charlie.page.getByTestId("connection-state")).toHaveText("disconnected");
    await expect(alice.page.getByTestId("participant-charlie")).toHaveCount(0, {
      timeout: 10_000
    });
    await expect(bob.page.getByTestId("participant-charlie")).toHaveCount(0, {
      timeout: 10_000
    });

    // 6. Clean up remaining participants and verify Media Plane metrics return to 0
    await alice.page.getByTestId("leave-btn").click();
    await bob.page.getByTestId("leave-btn").click();
    await alice.context.close();
    await bob.context.close();
    await charlie.context.close();

    await expect
      .poll(
        async () => {
          const h = await fetch(`${CONTROL_API_URL}/v1/health`, {
            headers: { "X-API-Key": apiKey }
          });
          const data = (await h.json()) as {
            media_plane: { activeRooms?: number; activeParticipants?: number };
          };
          return (
            data.media_plane.activeRooms === 0 &&
            data.media_plane.activeParticipants === 0
          );
        },
        { timeout: 10_000, intervals: [500] }
      )
      .toBe(true);
  });
});
