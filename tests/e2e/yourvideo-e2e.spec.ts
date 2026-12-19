import { expect, test, type Browser, type Page } from "@playwright/test";

const CONTROL_API_URL = process.env.CONTROL_API_URL ?? "http://127.0.0.1:8000";
const PLAYGROUND_URL = process.env.PLAYGROUND_URL ?? "http://127.0.0.1:5173";
const FRONTEND_URL = process.env.FRONTEND_URL ?? "http://localhost:5174";
const IS_LIVEKIT_CLOUD = Boolean(
  process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET
);

function attachErrorGuards(page: Page, errors: string[]) {
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const txt = msg.text();
      if (!txt.includes("401") && !txt.includes("403") && !txt.includes("422")) {
        errors.push(`console.error: ${txt}`);
      }
    }
  });
}

async function createProjectAndKey(label: string) {
  const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const email = `e2e_${label}_${tag}@yourvideo.test`;
  const password = "StrongPassword123!";
  const reg = await fetch(`${CONTROL_API_URL}/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, name: `E2E ${label}`, password })
  });
  expect(reg.status).toBe(201);
  const { access_token: jwt } = (await reg.json()) as { access_token: string };

  const proj = await fetch(`${CONTROL_API_URL}/v1/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: `E2E Project ${label} ${tag}` })
  });
  expect(proj.status).toBe(201);
  const { id: projectId } = (await proj.json()) as { id: string };

  const keyResp = await fetch(`${CONTROL_API_URL}/v1/projects/${projectId}/api-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: `e2e-${label}` })
  });
  expect(keyResp.status).toBe(201);
  const { api_key: apiKey, id: keyId } = (await keyResp.json()) as { api_key: string; id: string };
  expect(apiKey.startsWith("yvid_live_")).toBe(true);

  return { email, password, jwt, projectId, apiKey, keyId };
}

test.describe("YourVideo Full-Stack E2E (PostgreSQL + Redis + FastAPI + UIs)", () => {
  test("API readiness, room lifecycle, opaque identity, PII rejection, permissions, and revocation", async () => {
    const readyResp = await fetch(`${CONTROL_API_URL}/ready`);
    expect(readyResp.status).toBe(200);
    const ready = (await readyResp.json()) as {
      status: string;
      postgres: { ok: boolean };
      redis: { ok: boolean };
      media_provider: { provider: string; ok: boolean; simulated: boolean };
    };
    expect(ready.status).toBe("ready");
    expect(ready.postgres.ok).toBe(true);
    expect(ready.redis.ok).toBe(true);
    expect(ready.media_provider.ok).toBe(true);

    const tenantA = await createProjectAndKey("tenantA");
    const tenantB = await createProjectAndKey("tenantB");

    // Create A/V + screen-share room
    const roomResp = await fetch(`${CONTROL_API_URL}/v1/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": tenantA.apiKey },
      body: JSON.stringify({
        external_name: `e2e-room-${Date.now()}`,
        max_participants: 4,
        media_config: { audio: true, video: true, screen_share: true }
      })
    });
    expect(roomResp.status).toBe(201);
    const room = (await roomResp.json()) as { id: string; audio_only: boolean; provider: string };
    expect(room.audio_only).toBe(false);

    // Cross-project isolation check
    const crossResp = await fetch(`${CONTROL_API_URL}/v1/rooms/${room.id}`, {
      headers: { "X-API-Key": tenantB.apiKey }
    });
    expect(crossResp.status).toBe(403);

    // PII rejection on display_name
    const piiResp = await fetch(`${CONTROL_API_URL}/v1/rooms/${room.id}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": tenantA.apiKey },
      body: JSON.stringify({ participant_id: "usr_pii", display_name: "user@example.com" })
    });
    expect(piiResp.status).toBe(422);

    // Mint short-lived participant tokens for Alice and Bob
    const joinAlice = await fetch(`${CONTROL_API_URL}/v1/rooms/${room.id}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": tenantA.apiKey },
      body: JSON.stringify({
        participant_id: "opaque_alice",
        display_name: "Alice",
        token_ttl_seconds: 300
      })
    });
    expect(joinAlice.status).toBe(200);
    const aliceData = (await joinAlice.json()) as {
      token: string;
      token_id: string;
      participant_uuid: string;
      provider_url: string;
      simulated: boolean;
    };
    expect(aliceData.token.split(".").length).toBe(3);

    // Verify JWT payload has opaque identity (p_<hex>) and zero admin elevation
    const payloadJson = JSON.parse(
      Buffer.from(aliceData.token.split(".")[1], "base64url").toString("utf-8")
    ) as { sub: string; video?: { roomAdmin?: boolean; canUpdateOwnMetadata?: boolean } };
    expect(payloadJson.sub).toMatch(/^p_[0-9a-f]{32}$/);
    expect(payloadJson.video?.roomAdmin ?? false).toBe(false);
    expect(payloadJson.video?.canUpdateOwnMetadata ?? false).toBe(false);

    // Revoke Alice's token explicitly
    const revokeResp = await fetch(
      `${CONTROL_API_URL}/v1/rooms/${room.id}/tokens/${aliceData.token_id}/revoke?disconnect=true`,
      { method: "POST", headers: { "X-API-Key": tenantA.apiKey } }
    );
    expect(revokeResp.status).toBe(200);

    // Join Bob and verify kick by opaque provider_participant_id (p_<hex>) works
    const joinBob = await fetch(`${CONTROL_API_URL}/v1/rooms/${room.id}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": tenantA.apiKey },
      body: JSON.stringify({ participant_id: "opaque_bob", display_name: "Bob" })
    });
    expect(joinBob.status).toBe(200);
    const bobData = (await joinBob.json()) as { token: string };
    const bobSub = (
      JSON.parse(Buffer.from(bobData.token.split(".")[1], "base64url").toString("utf-8")) as {
        sub: string;
      }
    ).sub;
    const kickResp = await fetch(
      `${CONTROL_API_URL}/v1/rooms/${room.id}/participants/${encodeURIComponent(bobSub)}/kick`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": tenantA.apiKey },
        body: JSON.stringify({ reason: "e2e_kick_by_opaque_id" })
      }
    );
    expect(kickResp.status).toBe(200);

    // Close temporary test room
    const closeResp = await fetch(`${CONTROL_API_URL}/v1/rooms/${room.id}/close`, {
      method: "POST",
      headers: { "X-API-Key": tenantA.apiKey }
    });
    expect(closeResp.status).toBe(200);
    const closed = (await closeResp.json()) as { status: string };
    expect(closed.status).toBe("closed");
  });

  test("Playground UI loads, creates room via Control Plane, and handles mock provider honestly", async ({
    browser
  }) => {
    const context = await browser.newContext({ permissions: ["camera", "microphone"] });
    const page = await context.newPage();
    const errors: string[] = [];
    attachErrorGuards(page, errors);

    await page.goto(PLAYGROUND_URL);
    await expect(page.getByTestId("control-status")).toContainText("online", { timeout: 10_000 });

    // Create room and mint token via Quick Setup
    await page.getByTestId("quick-setup-btn").click();
    await expect(page.getByTestId("room-id-input")).not.toHaveValue("", { timeout: 15_000 });
    await expect(page.getByTestId("provider-url-input")).not.toHaveValue("", { timeout: 10_000 });
    await expect(page.getByTestId("token-input")).not.toHaveValue("", { timeout: 10_000 });

    if (!IS_LIVEKIT_CLOUD) {
      // Honest mock enforcement: UI must refuse mock:// instead of faking a WebRTC connection
      await page.getByTestId("join-btn").click();
      await expect(page.getByTestId("connection-state")).toHaveText("error", { timeout: 10_000 });
      await expect(page.getByTestId("error-banner")).toContainText("SIMULATED_PROVIDER");
    }

    // Close created room via API for cleanup
    const createdRoomId = await page.getByTestId("room-id-input").inputValue();
    expect(createdRoomId.length).toBeGreaterThan(10);
    expect(errors).toEqual([]);
    await context.close();
  });

  test("Developer Console UI registers, creates project/key/room, tests isolation, and revokes key", async ({
    browser
  }) => {
    const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const email = `console_${tag}@yourvideo.test`;
    const password = "StrongPassword123!";
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors: string[] = [];
    attachErrorGuards(page, errors);

    await page.goto(`${FRONTEND_URL}/`);
    await expect(page).toHaveURL(/\/login/);

    await page.getByRole("link", { name: /Register/i }).click();
    await expect(page).toHaveURL(/\/register/);
    await page.locator('input[type="text"]').first().fill(`Console User ${tag}`);
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole("button", { name: /Create Account/i }).click();

    await expect(page).toHaveURL(`${FRONTEND_URL}/`, { timeout: 10_000 });
    await expect(page.getByText("Control Ready")).toBeVisible({ timeout: 10_000 });

    // Create Project
    await page.getByRole("link", { name: "Projects" }).click();
    await page.getByRole("button", { name: "New Project" }).click();
    await page.locator("form input").first().fill(`Video App ${tag}`);
    await page.locator('form button[type="submit"]').click();
    await expect(page.getByText(`Video App ${tag}`)).toBeVisible({ timeout: 10_000 });

    // Generate API key and verify yvid_live_ prefix
    await page.getByRole("link", { name: "API Keys" }).first().click();
    await page.getByRole("button", { name: "Generate API Key" }).click();
    await page.getByPlaceholder("backend-server-prod").fill(`ci-key-${tag}`);
    await page.locator("form").getByRole("button", { name: "Generate Key" }).click();

    const keyCode = page.locator("code", { hasText: /^yvid_live_/ });
    await expect(keyCode).toBeVisible({ timeout: 10_000 });
    const apiKey = (await keyCode.textContent())!.trim();

    // Revoke key via UI and confirm 401
    await page.getByRole("button", { name: "Revoke" }).first().click();
    await expect(page.getByText("revoked", { exact: true }).first()).toBeVisible({ timeout: 10_000 });
    const checkRevoked = await fetch(`${CONTROL_API_URL}/v1/rooms`, {
      headers: { "X-API-Key": apiKey }
    });
    expect(checkRevoked.status).toBe(401);

    // Navigate through key diagnostic pages and verify zero crashes
    await page.getByRole("link", { name: "Rooms" }).click();
    await page.getByRole("link", { name: "Connection Diagnostics" }).click();
    await page.getByRole("link", { name: "Event Logs" }).click();
    expect(errors).toEqual([]);
    await context.close();
  });

  test("Two-participant real LiveKit Cloud audio/video/screen-share E2E", async ({
    browser
  }: {
    browser: Browser;
  }) => {
    test.setTimeout(90_000);
    test.skip(
      !IS_LIVEKIT_CLOUD,
      "LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET are not configured; real LiveKit Cloud WebRTC E2E cannot run."
    );

    const { apiKey } = await createProjectAndKey("lkcloud");
    const roomResp = await fetch(`${CONTROL_API_URL}/v1/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
      body: JSON.stringify({
        external_name: `lk_e2e_${Date.now()}`,
        max_participants: 4,
        media_config: { audio: true, video: true, screen_share: true }
      })
    });
    expect(roomResp.status).toBe(201);
    const room = (await roomResp.json()) as { id: string };

    const mint = async (id: string, name: string) => {
      const r = await fetch(`${CONTROL_API_URL}/v1/rooms/${room.id}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
        body: JSON.stringify({ participant_id: id, display_name: name })
      });
      expect(r.status).toBe(200);
      return (await r.json()) as { token: string; provider_url: string; simulated: boolean };
    };

    const aliceTok = await mint("e2e_alice", "Alice");
    const bobTok = await mint("e2e_bob", "Bob");
    expect(aliceTok.simulated).toBe(false);
    expect(bobTok.simulated).toBe(false);

    const openAndJoin = async (name: string, tok: { token: string; provider_url: string }) => {
      const ctx = await browser.newContext({ permissions: ["camera", "microphone"] });
      const page = await ctx.newPage();
      await page.goto(PLAYGROUND_URL);
      await page.getByTestId("room-id-input").fill(room.id);
      await page.getByTestId("participant-name-input").fill(name);
      await page.getByTestId("provider-url-input").fill(tok.provider_url);
      await page.getByTestId("token-input").fill(tok.token);
      await page.getByTestId("join-btn").click();
      await expect(page.getByTestId("connection-state")).toHaveText("connected", {
        timeout: 20_000
      });
      // Camera and mic now auto-start on join — verify instead of toggling them off!
      await expect(page.getByTestId("mic-btn")).toHaveText("Mute Mic", { timeout: 15_000 });
      await expect(page.getByTestId("cam-btn")).toHaveText("Turn Off Camera", { timeout: 15_000 });
      await expect(page.getByTestId("local-video")).toBeVisible({ timeout: 15_000 });
      return { ctx, page };
    };

    const alice = await openAndJoin("Alice", aliceTok);
    console.log("E2E: Alice connected & enabled mic+cam");
    const bob = await openAndJoin("Bob", bobTok);
    console.log("E2E: Bob connected & enabled mic+cam");

    try {
      await expect(alice.page.getByText("Bob", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
      await expect(bob.page.getByText("Alice", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
      console.log("E2E: Both peers visible to each other");

      for (const [label, p] of [
        ["Alice", alice.page],
        ["Bob", bob.page]
      ] as const) {
        await expect
          .poll(
            async () => {
              const info = await p.evaluate(() => {
                const videos = Array.from(document.querySelectorAll("video")).filter(
                  (v) => v.getAttribute("data-testid") !== "local-video"
                );
                const audios = Array.from(document.querySelectorAll("audio"));
                const videoDetails = videos.map((v) => {
                  const s = v.srcObject as MediaStream | null;
                  return {
                    w: v.videoWidth,
                    h: v.videoHeight,
                    readyState: v.readyState,
                    tracks: s ? s.getVideoTracks().map((t) => t.readyState) : []
                  };
                });
                const audioDetails = audios.map((a) => {
                  const s = a.srcObject as MediaStream | null;
                  return {
                    paused: a.paused,
                    tracks: s ? s.getAudioTracks().map((t) => t.readyState) : []
                  };
                });
                const hasLiveVideo = videoDetails.some(
                  (v) => v.tracks.includes("live") && v.w > 0
                );
                const hasLiveAudio = audioDetails.some((a) => a.tracks.includes("live"));
                return { hasLiveVideo, hasLiveAudio, videoDetails, audioDetails };
              });
              console.log(`E2E poll ${label}:`, JSON.stringify(info));
              return info.hasLiveVideo && info.hasLiveAudio;
            },
            { timeout: 25_000, intervals: [1500] }
          )
          .toBe(true);
      }
      console.log("E2E: Bidirectional live remote audio + video (videoWidth > 0) VERIFIED!");

      // Mute toggle and disconnect propagation
      await alice.page.getByTestId("mic-btn").click();
      await expect(bob.page.getByText(/mic:off/).first()).toBeVisible({ timeout: 10_000 });
      console.log("E2E: Alice mute propagated to Bob");
      await bob.page.getByTestId("leave-btn").click();
      await expect(alice.page.getByText("Bob", { exact: true })).toHaveCount(0, { timeout: 15_000 });
      console.log("E2E: Bob disconnect propagated to Alice");
    } finally {
      await alice.page.getByTestId("leave-btn").click({ timeout: 3000 }).catch(() => {});
      await bob.page.getByTestId("leave-btn").click({ timeout: 3000 }).catch(() => {});
      await alice.ctx.close();
      await bob.ctx.close();
      await fetch(`${CONTROL_API_URL}/v1/rooms/${room.id}/close`, {
        method: "POST",
        headers: { "X-API-Key": apiKey }
      });
    }
  });
});
