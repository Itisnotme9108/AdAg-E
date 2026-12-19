import { expect, test } from "@playwright/test";

const CONTROL_API_URL = process.env.CONTROL_API_URL ?? "http://127.0.0.1:8000";
const PLAYGROUND_URL = process.env.PLAYGROUND_URL ?? "http://127.0.0.1:5173";
const IS_LIVEKIT_CLOUD = Boolean(
  process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET
);

async function createTenantAndRoom() {
  const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const reg = await fetch(`${CONTROL_API_URL}/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `sr_${tag}@yourvideo.test`,
      name: `SR ${tag}`,
      password: "StrongPassword123!"
    })
  });
  expect(reg.status).toBe(201);
  const { access_token: jwt } = (await reg.json()) as { access_token: string };

  const proj = await fetch(`${CONTROL_API_URL}/v1/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: `SR Project ${tag}` })
  });
  expect(proj.status).toBe(201);
  const { id: projectId } = (await proj.json()) as { id: string };

  const keyResp = await fetch(`${CONTROL_API_URL}/v1/projects/${projectId}/api-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: "sr-key" })
  });
  expect(keyResp.status).toBe(201);
  const { api_key: apiKey } = (await keyResp.json()) as { api_key: string };

  const roomResp = await fetch(`${CONTROL_API_URL}/v1/rooms`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
    body: JSON.stringify({
      external_name: `sr-room-${tag}`,
      max_participants: 4,
      media_config: { audio: true, video: true, screen_share: true }
    })
  });
  expect(roomResp.status).toBe(201);
  const room = (await roomResp.json()) as { id: string };

  const mint = async (id: string, name: string, canShareScreen = true) => {
    const r = await fetch(`${CONTROL_API_URL}/v1/rooms/${room.id}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
      body: JSON.stringify({
        participant_id: id,
        display_name: name,
        permissions: {
          can_join: true,
          can_publish: true,
          can_publish_audio: true,
          can_publish_video: true,
          can_share_screen: canShareScreen,
          can_subscribe: true
        }
      })
    });
    expect(r.status).toBe(200);
    return (await r.json()) as { token: string; provider_url: string; simulated: boolean };
  };

  return { apiKey, roomId: room.id, mint };
}

test.describe("Phase 2.5 — Screen Sharing & Failure Recovery (Real LiveKit Cloud)", () => {
  test("Screen-share track publish, remote subscribe, render, stop, and cleanup (synthetic canvas)", async ({
    browser
  }) => {
    test.setTimeout(90_000);
    test.skip(!IS_LIVEKIT_CLOUD, "Requires real LiveKit Cloud credentials");

    const { apiKey, roomId, mint } = await createTenantAndRoom();
    const aliceTok = await mint("ss_alice", "Alice", true);
    const bobTok = await mint("ss_bob", "Bob", false);

    const ctxAlice = await browser.newContext({ permissions: ["camera", "microphone"] });
    // Provide a real animated canvas MediaStream for getDisplayMedia (headless OS picker unavailable)
    await ctxAlice.addInitScript(() => {
      const origMedia = navigator.mediaDevices;
      Object.defineProperty(origMedia, "getDisplayMedia", {
        configurable: true,
        value: async () => {
          const canvas = document.createElement("canvas");
          canvas.width = 640;
          canvas.height = 360;
          const ctx = canvas.getContext("2d")!;
          let frame = 0;
          const draw = () => {
            ctx.fillStyle = "#1e1b4b";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = "#818cf8";
            ctx.fillRect((frame * 8) % 540, 120, 100, 100);
            ctx.fillStyle = "#ffffff";
            ctx.font = "24px sans-serif";
            ctx.fillText(`YourVideo Screen ${frame}`, 24, 56);
            frame += 1;
          };
          draw();
          const timer = window.setInterval(draw, 100);
          const stream = canvas.captureStream(10);
          const track = stream.getVideoTracks()[0];
          const origStop = track.stop.bind(track);
          track.stop = () => {
            window.clearInterval(timer);
            origStop();
          };
          return stream;
        }
      });
    });

    const ctxBob = await browser.newContext({ permissions: ["camera", "microphone"] });
    const pageA = await ctxAlice.newPage();
    const pageB = await ctxBob.newPage();

    try {
      for (const [page, name, tok] of [
        [pageA, "Alice", aliceTok],
        [pageB, "Bob", bobTok]
      ] as const) {
        await page.goto(PLAYGROUND_URL);
        await page.getByTestId("room-id-input").fill(roomId);
        await page.getByTestId("participant-name-input").fill(name);
        await page.getByTestId("provider-url-input").fill(tok.provider_url);
        await page.getByTestId("token-input").fill(tok.token);
        await page.getByTestId("join-btn").click();
        await expect(page.getByTestId("connection-state")).toHaveText("connected", {
          timeout: 20_000
        });
      }

      // Alice initiates screen share
      await pageA.getByTestId("screen-btn").click();
      await expect(pageA.getByTestId("screen-btn")).toContainText("Stop Screen Share", {
        timeout: 10_000
      });

      // Verify Bob receives and renders remote screen_share video track with decoded frames (w > 0, h > 0)
      await expect(pageB.getByText("Alice (screen_share)")).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(
          async () => {
            const info = await pageB.evaluate(() => {
              const videos = Array.from(document.querySelectorAll("video")).filter(
                (v) => v.getAttribute("data-testid") !== "local-video"
              );
              return videos.map((v) => {
                const s = v.srcObject as MediaStream | null;
                return {
                  w: v.videoWidth,
                  h: v.videoHeight,
                  readyState: v.readyState,
                  tracks: s ? s.getVideoTracks().map((t) => t.readyState) : []
                };
              });
            });
            console.log("E2E SCREEN-SHARE poll Bob:", JSON.stringify(info));
            return info.some((v) => v.tracks.includes("live") && v.w > 0 && v.h > 0);
          },
          { timeout: 25_000, intervals: [1000] }
        )
        .toBe(true);
      const dims = await pageB.evaluate(() => {
        const v = Array.from(document.querySelectorAll("video")).find(
          (el) => el.getAttribute("data-testid") !== "local-video"
        );
        return v ? { w: v.videoWidth, h: v.videoHeight } : { w: 0, h: 0 };
      });
      expect(dims.w).toBeGreaterThan(0);
      expect(dims.h).toBeGreaterThan(0);
      console.log(`E2E SCREEN-SHARE VERIFIED on Bob: ${dims.w}x${dims.h} (synthetic canvas)`);

      // Alice stops screen share -> remote tile removed cleanly on Bob
      await pageA.getByTestId("screen-btn").click();
      await expect(pageB.getByText("Alice (screen_share)")).toHaveCount(0, { timeout: 15_000 });
      console.log("E2E SCREEN-SHARE CLEANUP VERIFIED on Bob");

      // Unexpected disconnect: close Bob's browser context abruptly (no Leave click)
      await ctxBob.close();
      await expect(pageA.getByText("Bob", { exact: true })).toHaveCount(0, { timeout: 20_000 });
      console.log("E2E UNEXPECTED DISCONNECT propagation VERIFIED on Alice");
    } finally {
      await ctxAlice.close().catch(() => {});
      await ctxBob.close().catch(() => {});
      await fetch(`${CONTROL_API_URL}/v1/rooms/${roomId}/close`, {
        method: "POST",
        headers: { "X-API-Key": apiKey }
      });
    }
  });

  test("Invalid token rejected cleanly by LiveKit Cloud in Playground UI", async ({ browser }) => {
    test.skip(!IS_LIVEKIT_CLOUD, "Requires real LiveKit Cloud credentials");
    const { apiKey, roomId, mint } = await createTenantAndRoom();
    const valid = await mint("inv_ref", "Ref");
    const ctx = await browser.newContext({ permissions: ["camera", "microphone"] });
    const page = await ctx.newPage();
    try {
      await page.goto(PLAYGROUND_URL);
      await page.getByTestId("room-id-input").fill(roomId);
      await page.getByTestId("participant-name-input").fill("Intruder");
      await page.getByTestId("provider-url-input").fill(valid.provider_url);
      await page.getByTestId("token-input").fill("invalid.jwt.signature");
      await page.getByTestId("join-btn").click();
      await expect(page.getByTestId("connection-state")).toHaveText("error", { timeout: 15_000 });
      await expect(page.getByTestId("error-banner")).toBeVisible();
      console.log("E2E INVALID TOKEN rejected cleanly by LiveKit Cloud");
    } finally {
      await ctx.close();
      await fetch(`${CONTROL_API_URL}/v1/rooms/${roomId}/close`, {
        method: "POST",
        headers: { "X-API-Key": apiKey }
      });
    }
  });

  test("Invalid inbound LiveKit webhook signature rejected with 401", async () => {
    const resp = await fetch(`${CONTROL_API_URL}/v1/webhooks/livekit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer invalid.webhook.jwt"
      },
      body: JSON.stringify({ event: "participant_joined", id: "EV_bad_sig" })
    });
    expect(resp.status).toBe(401);
    console.log("E2E INVALID WEBHOOK SIG rejected with 401");
  });
});
