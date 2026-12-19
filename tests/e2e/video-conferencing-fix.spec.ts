import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

const API_URL = process.env.CONTROL_API_URL ?? "https://yourvideo-staging-api.onrender.com";
const CONSOLE_URL = process.env.FRONTEND_URL ?? "https://yourvideo-staging-console.netlify.app";
const PLAYGROUND_URL =
  process.env.PLAYGROUND_URL ?? "https://yourvideo-staging-playground.netlify.app";

async function createRoomAndTokens() {
  const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const reg = await fetch(`${API_URL}/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `vfix_${tag}@yourvideo.test`,
      name: "Video Fix Tester",
      password: "StrongPassword123!"
    })
  });
  expect(reg.status).toBe(201);
  const { access_token: jwt } = (await reg.json()) as { access_token: string };

  const proj = await fetch(`${API_URL}/v1/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: `VideoFix ${tag}` })
  });
  expect(proj.status).toBe(201);
  const { id: projectId } = (await proj.json()) as { id: string };

  const keyResp = await fetch(`${API_URL}/v1/projects/${projectId}/api-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: "vfix-key" })
  });
  expect(keyResp.status).toBe(201);
  const { api_key: apiKey } = (await keyResp.json()) as { api_key: string };

  const roomResp = await fetch(`${API_URL}/v1/rooms`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
    body: JSON.stringify({
      external_name: `vfix_${tag}`,
      max_participants: 6,
      media_config: { audio: true, video: true, screen_share: true }
    })
  });
  expect(roomResp.status).toBe(201);
  const room = (await roomResp.json()) as { id: string };

  const mint = async (id: string, name: string) => {
    const r = await fetch(`${API_URL}/v1/rooms/${room.id}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
      body: JSON.stringify({ participant_id: id, display_name: name })
    });
    expect(r.status).toBe(200);
    return (await r.json()) as {
      token: string;
      provider_url: string;
      external_user_id: string;
      simulated: boolean;
    };
  };

  return {
    apiKey,
    roomId: room.id,
    alice: await mint(`vfix_alice_${tag}`, "Alice"),
    bob: await mint(`vfix_bob_${tag}`, "Bob"),
    carol: await mint(`vfix_carol_${tag}`, "Carol")
  };
}

async function waitForLiveVideo(locator: ReturnType<Page["locator"]>, timeout = 25_000) {
  await expect(locator).toBeVisible({ timeout });
  await expect
    .poll(
      async () =>
        locator.evaluate((el: HTMLVideoElement) => {
          const s = el.srcObject as MediaStream | null;
          return {
            w: el.videoWidth,
            h: el.videoHeight,
            ready: el.readyState,
            tracks: s ? s.getVideoTracks().map((t) => t.readyState) : []
          };
        }),
      { timeout, intervals: [500, 1000] }
    )
    .toMatchObject({
      tracks: ["live"]
    });
  const dims = await locator.evaluate((el: HTMLVideoElement) => ({
    w: el.videoWidth,
    h: el.videoHeight
  }));
  expect(dims.w).toBeGreaterThan(0);
  expect(dims.h).toBeGreaterThan(0);
  return dims;
}

async function openContext(browser: Browser): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await ctx.newPage();
  return { ctx, page };
}

test.describe("Critical Video Conferencing Auto-Camera & Grid Verification", () => {
  test("Client Demo (/demo): auto-camera, bidirectional video, toggles, independent mute, leave & 3rd peer", async ({
    browser
  }) => {
    test.setTimeout(150_000);
    const { apiKey, roomId, alice, bob, carol } = await createRoomAndTokens();
    expect(alice.simulated).toBe(false);

    const a = await openContext(browser);
    const b = await openContext(browser);
    const c = await openContext(browser);

    const demoLink = (tok: { token: string; provider_url: string }) =>
      `${CONSOLE_URL}/demo?roomId=${encodeURIComponent(roomId)}&url=${encodeURIComponent(
        tok.provider_url
      )}&token=${encodeURIComponent(tok.token)}`;

    try {
      // 1. Participant A joins — camera MUST auto-start without clicking Turn On Camera!
      await a.page.goto(demoLink(alice), { waitUntil: "domcontentloaded" });
      await a.page.getByTestId("demo-join-btn").click();
      await expect(a.page.getByTestId("demo-call-status")).toHaveText(/Connected/i, {
        timeout: 25_000
      });
      await expect(a.page.getByTestId("demo-cam-btn")).toContainText("Turn Off Camera", {
        timeout: 15_000
      });
      await expect(a.page.getByTestId("demo-camera-off-local")).toHaveCount(0);
      const localADims = await waitForLiveVideo(a.page.getByTestId("demo-local-video"));
      console.log("DEMO Alice local auto-cam:", localADims);

      // 2. Participant B joins — camera MUST auto-start without clicking Turn On Camera!
      await b.page.goto(demoLink(bob), { waitUntil: "domcontentloaded" });
      await b.page.getByTestId("demo-join-btn").click();
      await expect(b.page.getByTestId("demo-call-status")).toHaveText(/Connected/i, {
        timeout: 25_000
      });
      await expect(b.page.getByTestId("demo-cam-btn")).toContainText("Turn Off Camera", {
        timeout: 15_000
      });
      await expect(b.page.getByTestId("demo-camera-off-local")).toHaveCount(0);
      const localBDims = await waitForLiveVideo(b.page.getByTestId("demo-local-video"));
      console.log("DEMO Bob local auto-cam:", localBDims);

      // 3 & 4. Bidirectional remote live video
      const remoteOnA = await waitForLiveVideo(
        a.page.getByTestId("demo-remote-video-camera").first().locator("video")
      );
      const remoteOnB = await waitForLiveVideo(
        b.page.getByTestId("demo-remote-video-camera").first().locator("video")
      );
      console.log("DEMO remote video A<-B:", remoteOnA, "B<-A:", remoteOnB);
      // Confirm Alice's camera stayed ON when Bob joined
      await expect(a.page.getByTestId("demo-cam-btn")).toContainText("Turn Off Camera");

      // 5. Participant A turns off camera -> Participant B sees Camera Off placeholder
      await a.page.getByTestId("demo-cam-btn").click();
      await expect(a.page.getByTestId("demo-cam-btn")).toContainText("Turn On Camera");
      await expect(a.page.getByTestId("demo-camera-off-local")).toBeVisible({ timeout: 10_000 });
      await expect(b.page.getByText("Camera Off", { exact: true }).first()).toBeVisible({
        timeout: 15_000
      });
      console.log("DEMO Step 5 PASS: A camera off -> B sees placeholder");

      // 6. Participant A turns camera back on -> Participant B sees restored live video
      await a.page.getByTestId("demo-cam-btn").click();
      await expect(a.page.getByTestId("demo-cam-btn")).toContainText("Turn Off Camera");
      await waitForLiveVideo(a.page.getByTestId("demo-local-video"));
      await waitForLiveVideo(
        b.page.getByTestId("demo-remote-video-camera").first().locator("video")
      );
      console.log("DEMO Step 6 PASS: A camera restored -> B sees live video");

      // 7. Participant B turns off camera -> Participant A sees Camera Off placeholder, then B turns back on
      await b.page.getByTestId("demo-cam-btn").click();
      await expect(b.page.getByTestId("demo-cam-btn")).toContainText("Turn On Camera");
      await expect(a.page.getByText("Camera Off", { exact: true }).first()).toBeVisible({
        timeout: 15_000
      });
      await b.page.getByTestId("demo-cam-btn").click();
      await waitForLiveVideo(
        a.page.getByTestId("demo-remote-video-camera").first().locator("video")
      );
      console.log("DEMO Step 7 PASS: B camera off/on propagated to A");

      // 8. Independent mute/unmute MUST NOT disable camera
      await a.page.getByTestId("demo-mic-btn").click();
      await expect(a.page.getByTestId("demo-mic-btn")).toContainText("Unmute Mic");
      await expect(a.page.getByTestId("demo-cam-btn")).toContainText("Turn Off Camera");
      await waitForLiveVideo(a.page.getByTestId("demo-local-video"));
      await a.page.getByTestId("demo-mic-btn").click();
      await expect(a.page.getByTestId("demo-mic-btn")).toContainText("Mute Mic");
      console.log("DEMO Step 8 PASS: Independent mic mute leaves camera ON");

      // 9. Bob leaves -> Alice video grid shrinks to 1 tile (local only)
      await b.page.getByTestId("demo-leave-btn").click();
      await expect(b.page.getByTestId("demo-join-btn")).toBeVisible({ timeout: 15_000 });
      await expect(a.page.getByTestId("demo-participants")).toContainText("Participants (1)", {
        timeout: 20_000
      });
      await expect(a.page.getByTestId("demo-remote-video-camera")).toHaveCount(0, {
        timeout: 15_000
      });
      console.log("DEMO Step 9 PASS: Grid shrunk to 1 tile after Bob left");

      // 10. Third participant (Carol) joins -> auto-cam ON, grid expands back to 2 tiles with live video
      await c.page.goto(demoLink(carol), { waitUntil: "domcontentloaded" });
      await c.page.getByTestId("demo-join-btn").click();
      await expect(c.page.getByTestId("demo-call-status")).toHaveText(/Connected/i, {
        timeout: 25_000
      });
      await expect(c.page.getByTestId("demo-cam-btn")).toContainText("Turn Off Camera", {
        timeout: 15_000
      });
      await expect(a.page.getByTestId("demo-participants")).toContainText("Participants (2)", {
        timeout: 20_000
      });
      await waitForLiveVideo(
        a.page.getByTestId("demo-remote-video-camera").first().locator("video")
      );
      await waitForLiveVideo(
        c.page.getByTestId("demo-remote-video-camera").first().locator("video")
      );
      console.log("DEMO Step 10 PASS: Carol joined with auto-cam, bidirectional video verified");
    } finally {
      await a.ctx.close().catch(() => {});
      await b.ctx.close().catch(() => {});
      await c.ctx.close().catch(() => {});
      await fetch(`${API_URL}/v1/rooms/${roomId}/close`, {
        method: "POST",
        headers: { "X-API-Key": apiKey }
      }).catch(() => {});
    }
  });

  test("Standalone Playground: auto-camera on join & bidirectional live video + camera toggle", async ({
    browser
  }) => {
    test.setTimeout(120_000);
    const { apiKey, roomId, alice, bob } = await createRoomAndTokens();
    const a = await openContext(browser);
    const b = await openContext(browser);

    const joinPlayground = async (page: Page, name: string, tok: { token: string; provider_url: string }) => {
      await page.goto(PLAYGROUND_URL, { waitUntil: "domcontentloaded" });
      await page.getByTestId("room-id-input").fill(roomId);
      await page.getByTestId("participant-name-input").fill(name);
      await page.getByTestId("provider-url-input").fill(tok.provider_url);
      await page.getByTestId("token-input").fill(tok.token);
      await page.getByTestId("join-btn").click();
      await expect(page.getByTestId("connection-state")).toHaveText("connected", {
        timeout: 25_000
      });
      await expect(page.getByTestId("cam-btn")).toHaveText("Turn Off Camera", { timeout: 15_000 });
      await expect(page.getByTestId("local-camera-off")).toHaveCount(0);
      await waitForLiveVideo(page.getByTestId("local-video"));
    };

    try {
      await joinPlayground(a.page, "Alice", alice);
      await joinPlayground(b.page, "Bob", bob);
      await waitForLiveVideo(a.page.getByTestId("remote-video-tile").first().locator("video"));
      await waitForLiveVideo(b.page.getByTestId("remote-video-tile").first().locator("video"));

      // Toggle A camera off -> B sees Camera Off placeholder
      await a.page.getByTestId("cam-btn").click();
      await expect(a.page.getByTestId("cam-btn")).toHaveText("Turn On Camera");
      await expect(b.page.getByText("Camera Off", { exact: true }).first()).toBeVisible({
        timeout: 15_000
      });

      // Toggle A camera back on -> B sees live video again
      await a.page.getByTestId("cam-btn").click();
      await waitForLiveVideo(b.page.getByTestId("remote-video-tile").first().locator("video"));
      console.log("PLAYGROUND auto-cam + bidirectional toggle PASS");
    } finally {
      await a.ctx.close().catch(() => {});
      await b.ctx.close().catch(() => {});
      await fetch(`${API_URL}/v1/rooms/${roomId}/close`, {
        method: "POST",
        headers: { "X-API-Key": apiKey }
      }).catch(() => {});
    }
  });
});
