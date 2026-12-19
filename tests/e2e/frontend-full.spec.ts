import { expect, test, type Page } from "@playwright/test";

const FRONTEND_URL = process.env.FRONTEND_URL ?? "http://localhost:5174";
const API_URL = process.env.CONTROL_API_URL ?? "http://127.0.0.1:8000";

function attachConsoleGuards(page: Page, errors: string[]) {
  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      // Ignore intentional 401/403 negative test network logs when testing invalid auth/isolation
      if (!text.includes("401") && !text.includes("403")) {
        errors.push(`console.error: ${text}`);
      }
    }
  });
}

function parseBytesValue(raw: string): number {
  const m = raw.match(/([\d.]+)\s*(B|KB|MB|GB)/);
  if (!m) return 0;
  const num = Number(m[1]);
  const unit = m[2];
  if (unit === "KB") return num * 1024;
  if (unit === "MB") return num * 1024 * 1024;
  if (unit === "GB") return num * 1024 * 1024 * 1024;
  return num;
}

function parseVpCounters(text: string): { tx: number; rx: number } {
  const txMatch = text.match(/TX\s+([\d.]+\s*(?:B|KB|MB|GB))/);
  const rxMatch = text.match(/RX\s+([\d.]+\s*(?:B|KB|MB|GB))/);
  return {
    tx: txMatch ? parseBytesValue(txMatch[1]) : 0,
    rx: rxMatch ? parseBytesValue(rxMatch[1]) : 0
  };
}

test.describe("YourVoice Full-Stack Frontend + WebRTC Verification", () => {
  test("Developer Console, API Key Isolation, API Playground, Two-Participant Audio, Diagnostics, Events, and Client Demo", async ({
    browser
  }) => {
    const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const emailA = `dev_a_${tag}@yourvoice.test`;
    const emailB = `dev_b_${tag}@yourvoice.test`;
    const password = "StrongPassword123!";

    const errorsA: string[] = [];
    const errorsB: string[] = [];
    const errorsDemo: string[] = [];

    // 1. Protected route redirects unauthenticated user to /login
    const ctxA = await browser.newContext({ permissions: ["microphone"] });
    const pageA = await ctxA.newPage();
    attachConsoleGuards(pageA, errorsA);

    await pageA.goto(`${FRONTEND_URL}/`);
    await expect(pageA).toHaveURL(/\/login/);

    // 2. Register Developer A via UI
    await pageA.getByRole("link", { name: /Register developer account/i }).click();
    await expect(pageA).toHaveURL(/\/register/);
    await pageA.getByPlaceholder("Alex Rivera").fill(`Developer A ${tag}`);
    await pageA.getByPlaceholder("alex@company.com").fill(emailA);
    await pageA.getByPlaceholder("Minimum 8 characters").fill(password);
    await pageA.getByRole("button", { name: "Create Account" }).click();

    await expect(pageA).toHaveURL(`${FRONTEND_URL}/`);
    await expect(pageA.getByText("Control Ready")).toBeVisible({ timeout: 10_000 });
    await expect(pageA.getByText("Media SFU Online")).toBeVisible({ timeout: 10_000 });

    // 3. Create Project via UI
    await pageA.getByRole("link", { name: "Projects" }).click();
    await pageA.getByRole("button", { name: "New Project" }).click();
    await pageA.getByPlaceholder("Production Voice App").fill(`Voice App ${tag}`);
    await pageA.getByRole("button", { name: "Create Project" }).click();

    await expect(pageA.getByText(`Voice App ${tag}`)).toBeVisible({ timeout: 10_000 });
    await pageA.getByRole("link", { name: /Inspect/i }).first().click();
    await expect(pageA).toHaveURL(/\/projects\/[0-9a-f-]+/);
    const projectUrl = pageA.url();
    const projectId = projectUrl.split("/projects/")[1];

    // 4. Generate API Key via UI, verify shown once, authenticate via X-API-Key, then revoke
    await pageA.getByRole("link", { name: "API Keys" }).first().click();
    await pageA.getByRole("button", { name: "Generate API Key" }).click();
    await pageA.getByPlaceholder("backend-server-prod").fill(`ci-key-${tag}`);
    await pageA.locator("form").getByRole("button", { name: "Generate Key" }).click();

    const apiKeyCodeEl = pageA.locator("code", { hasText: /^yv_live_/ });
    await expect(apiKeyCodeEl).toBeVisible({ timeout: 10_000 });
    const apiKeySecret = (await apiKeyCodeEl.textContent())!.trim();
    expect(apiKeySecret.startsWith("yv_live_")).toBe(true);

    // Verify API key works directly without bearer token
    const apiKeyCheck = await fetch(`${API_URL}/v1/projects/${projectId}`, {
      headers: { "X-API-Key": apiKeySecret }
    });
    expect(apiKeyCheck.status).toBe(200);

    // Cross-user isolation check via Developer B registration
    const regB = await fetch(`${API_URL}/v1/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emailB, name: "Dev B", password })
    });
    expect(regB.status).toBe(201);
    const { access_token: jwtB } = (await regB.json()) as { access_token: string };
    const isoCheck = await fetch(`${API_URL}/v1/projects/${projectId}`, {
      headers: { Authorization: `Bearer ${jwtB}` }
    });
    expect(isoCheck.status).toBe(403);

    // Revoke API key in UI and verify it no longer authenticates
    await pageA.getByRole("button", { name: "Revoke" }).first().click();
    await expect(pageA.getByText("revoked", { exact: true }).first()).toBeVisible({ timeout: 10_000 });
    const revokedCheck = await fetch(`${API_URL}/v1/projects/${projectId}`, {
      headers: { "X-API-Key": apiKeySecret }
    });
    expect(revokedCheck.status).toBe(401);

    // 5. Create Room via UI, inspect Room Detail, and test API Playground
    await pageA.getByRole("link", { name: "Rooms" }).click();
    await pageA.getByRole("button", { name: "Create Room" }).first().click();
    await pageA.getByPlaceholder("daily-standup").fill(`room-${tag}`);
    await pageA.locator("form").getByRole("button", { name: "Create Room" }).click();

    await expect(pageA.getByText(`room-${tag}`)).toBeVisible({ timeout: 10_000 });
    await pageA.getByRole("link", { name: /Open/i }).first().click();
    await expect(pageA).toHaveURL(/\/rooms\/[0-9a-f-]+/);
    const roomId = pageA.url().split("/rooms/")[1];

    // Check API Playground executes real request
    await pageA.getByRole("link", { name: "API Playground" }).click();
    await pageA.getByRole("button", { name: /GET \/v1\/projects/i }).first().click();
    await pageA.getByRole("button", { name: "Send", exact: true }).click();
    await expect(pageA.getByText("HTTP 200")).toBeVisible({ timeout: 10_000 });
    await expect(pageA.locator("pre")).toContainText(projectId);

    // 6. Live Voice Playground: Participant A joins & publishes audio
    await pageA.getByRole("link", { name: "Live Voice Playground" }).click();
    await pageA.getByTestId("vp-room-id").fill(roomId);
    await pageA.getByTestId("vp-participant-name").fill("Alice Console");
    await pageA.getByRole("button", { name: "Mint Token for Room" }).click();
    await expect(pageA.getByTestId("vp-room-token")).not.toHaveValue("", { timeout: 10_000 });
    await pageA.getByTestId("vp-join-btn").click();

    await expect(pageA.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });
    await expect(pageA.getByText(/Transports Connected|Media Flowing/)).toBeVisible({
      timeout: 15_000
    });

    // 7. Participant B joins from a genuinely independent Browser Context (Voice Playground)
    const ctxB = await browser.newContext({ permissions: ["microphone"] });
    const pageB = await ctxB.newPage();
    attachConsoleGuards(pageB, errorsB);

    // Log in as Dev A in separate browser context B (like a second browser tab)
    await pageB.goto(`${FRONTEND_URL}/login`);
    await pageB.getByPlaceholder("developer@company.com").fill(emailA);
    await pageB.getByPlaceholder("••••••••").fill(password);
    await pageB.getByRole("button", { name: "Sign In" }).click();
    await expect(pageB).toHaveURL(`${FRONTEND_URL}/`);

    await pageB.getByRole("navigation").getByRole("link", { name: "Live Voice Playground" }).click();
    await pageB.getByTestId("vp-room-id").fill(roomId);
    await pageB.getByTestId("vp-participant-name").fill("Bob Console");
    await pageB.getByRole("button", { name: "Mint Token for Room" }).click();
    await expect(pageB.getByTestId("vp-room-token")).not.toHaveValue("", { timeout: 10_000 });
    await pageB.getByTestId("vp-join-btn").click();

    await expect(pageB.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });
    await expect(pageB.getByTestId("vp-participant-list")).toContainText("Alice Console", {
      timeout: 10_000
    });
    await expect(pageA.getByTestId("vp-participant-list")).toContainText("Bob Console", {
      timeout: 10_000
    });

    // Verify genuine bidirectional RTP TX > 0 and RX > 0 on BOTH participants
    await expect
      .poll(
        async () => {
          const aText = (await pageA.getByTestId("vp-rtp-counters").textContent()) ?? "";
          const bText = (await pageB.getByTestId("vp-rtp-counters").textContent()) ?? "";
          const a = parseVpCounters(aText);
          const b = parseVpCounters(bText);
          return a.tx > 0 && a.rx > 0 && b.tx > 0 && b.rx > 0;
        },
        { timeout: 15_000, intervals: [500] }
      )
      .toBe(true);

    // Verify live remote <audio> MediaStreamTrack in BOTH browsers
    for (const p of [pageA, pageB]) {
      const hasLiveTrack = await p.evaluate(() => {
        const audios = Array.from(document.querySelectorAll("audio"));
        return audios.some((el) => {
          const s = el.srcObject as MediaStream | null;
          return Boolean(s && s.getAudioTracks().some((t) => t.readyState === "live"));
        });
      });
      expect(hasLiveTrack).toBe(true);
    }

    // Verify mute/unmute synchronization
    await pageA.getByTestId("vp-mute-btn").click();
    await expect(pageB.getByTestId("vp-participant-list")).toContainText("Muted", {
      timeout: 5_000
    });
    await pageA.getByTestId("vp-mute-btn").click();

    // Check Connection Diagnostics & Event Logs while call is live on Page A
    await pageA.getByRole("link", { name: "Connection Diagnostics" }).click();
    await expect(pageA.getByText("Send Transport State")).toBeVisible();
    await expect(pageA.getByTestId("diag-rtp-bytes")).not.toContainText("0 B / 0 B");

    await pageA.getByRole("link", { name: "Event Logs" }).click();
    await expect(pageA.getByText("room.joined")).toBeVisible();
    await expect(pageA.getByText("producer.created")).toBeVisible();
    await expect(pageA.getByText("consumer.created")).toBeVisible();

    // Navigate back to Voice Playground — session stayed alive across routes!
    await pageA.getByRole("link", { name: "Live Voice Playground" }).click();
    await expect(pageA.getByTestId("vp-participant-list")).toContainText("Bob Console");

    // 8. Client Demo (/demo): Unauthenticated customer joins same room via invite link and exchanges real audio with Page A
    // Mint an invitation token via Room Detail or API (simulating developer sharing invite link)
    const devJwtA = await pageA.evaluate(() => sessionStorage.getItem("yv_dev_session_token"));
    expect(devJwtA).toBeTruthy();

    const inviteResp = await fetch(`${API_URL}/v1/rooms/${roomId}/join`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${devJwtA}`
      },
      body: JSON.stringify({
        participant_id: `demo_guest_${tag}`,
        display_name: "Customer Guest"
      })
    });
    expect(inviteResp.status).toBe(200);
    const inviteData = (await inviteResp.json()) as { token: string };

    const ctxDemo = await browser.newContext({ permissions: ["microphone"] });
    const pageDemo = await ctxDemo.newPage();
    attachConsoleGuards(pageDemo, errorsDemo);

    // Open /demo without any developer auth
    await pageDemo.goto(
      `${FRONTEND_URL}/demo?roomId=${encodeURIComponent(roomId)}&token=${encodeURIComponent(
        inviteData.token
      )}`
    );
    // Verify no developer secrets or API key UI is present
    const demoStorageLen = await pageDemo.evaluate(() => sessionStorage.length + localStorage.length);
    expect(demoStorageLen).toBe(0);
    await expect(pageDemo.getByText("API Keys")).toHaveCount(0);

    await pageDemo.getByTestId("demo-join-btn").click();
    await expect(pageDemo.getByTestId("demo-call-status")).toContainText(/Media Ready|Voice Connected/, {
      timeout: 15_000
    });
    await expect(pageDemo.getByTestId("demo-participants")).toContainText("Alice Console", {
      timeout: 10_000
    });
    await expect(pageA.getByTestId("vp-participant-list")).toContainText("Customer Guest", {
      timeout: 10_000
    });

    // Verify Demo page actually receives live remote audio stream from Alice & Bob
    await expect
      .poll(
        async () => {
          return await pageDemo.evaluate(() => {
            const audios = Array.from(document.querySelectorAll("audio"));
            return audios.some((el) => {
              const s = el.srcObject as MediaStream | null;
              return Boolean(s && s.getAudioTracks().some((t) => t.readyState === "live"));
            });
          });
        },
        { timeout: 10_000, intervals: [500] }
      )
      .toBe(true);

    // Test mute and leave on Client Demo
    await pageDemo.getByTestId("demo-mute-btn").click();
    await expect(pageDemo.getByTestId("demo-participants")).toContainText("Microphone muted");
    await pageDemo.getByTestId("demo-leave-btn").click();
    await expect(pageDemo.getByTestId("demo-join-btn")).toBeVisible({ timeout: 10_000 });

    // Leave in both Console contexts and verify clean room/SFU teardown
    await pageB.getByTestId("vp-leave-btn").click();
    await pageA.getByTestId("vp-leave-btn").click();

    await expect
      .poll(
        async () => {
          const h = await fetch(`${API_URL}/v1/health`, {
            headers: { Authorization: `Bearer ${devJwtA}` }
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

    // Verify Workspace pages render cleanly (Sessions, Participants, Usage, Webhooks, Profile)
    await pageA.getByRole("link", { name: "Sessions" }).click();
    await expect(pageA.getByText(roomId).first()).toBeVisible({ timeout: 10_000 });

    await pageA.getByRole("link", { name: "Usage and Analytics" }).click();
    await expect(pageA.getByText("Total Audio Duration")).toBeVisible();

    await pageA.getByRole("link", { name: "Webhooks" }).click();
    await expect(pageA.getByText("Configured Endpoints")).toBeVisible();

    await pageA.getByRole("link", { name: "Profile" }).click();
    await expect(pageA.getByRole("main").getByText(emailA)).toBeVisible();

    await ctxDemo.close();
    await ctxB.close();
    await ctxA.close();

    expect(errorsA).toEqual([]);
    expect(errorsB).toEqual([]);
    expect(errorsDemo).toEqual([]);
  });

  test("Room Detail invite code, invalid token rejection, live room close teardown, webhooks, usage, and sign out", async ({
    browser
  }) => {
    const tag = `audit_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const email = `audit_${tag}@yourvoice.test`;
    const password = "StrongPassword123!";

    const errorsConsole: string[] = [];
    const errorsDemo: string[] = [];

    const ctx = await browser.newContext({ permissions: ["microphone"] });
    const page = await ctx.newPage();
    attachConsoleGuards(page, errorsConsole);

    // Register via UI
    await page.goto(`${FRONTEND_URL}/register`);
    await page.getByPlaceholder("Alex Rivera").fill(`Audit ${tag}`);
    await page.getByPlaceholder("alex@company.com").fill(email);
    await page.getByPlaceholder("Minimum 8 characters").fill(password);
    await page.getByRole("button", { name: "Create Account" }).click();
    await expect(page).toHaveURL(`${FRONTEND_URL}/`);

    // Create project & room
    await page.getByRole("navigation").getByRole("link", { name: "Projects" }).click();
    await page.getByRole("button", { name: "New Project" }).click();
    await page.getByPlaceholder("Production Voice App").fill(`Audit Proj ${tag}`);
    await page.getByRole("button", { name: "Create Project" }).click();
    await expect(page.getByText(`Audit Proj ${tag}`)).toBeVisible({ timeout: 10_000 });

    // Configure a webhook endpoint
    await page.getByRole("navigation").getByRole("link", { name: "Webhooks" }).click();
    await page.getByRole("button", { name: "Add Webhook" }).click();
    await page.getByRole("button", { name: "Create Webhook" }).click();
    await expect(page.locator("code", { hasText: /^whsec_/ })).toBeVisible({ timeout: 10_000 });

    // Create room and open detail page
    await page.getByRole("navigation").getByRole("link", { name: "Rooms" }).click();
    await page.getByRole("button", { name: "Create Room" }).first().click();
    await page.getByPlaceholder("daily-standup").fill(`audit-room-${tag}`);
    await page.locator("form").getByRole("button", { name: "Create Room" }).click();
    await page.getByRole("link", { name: /Open/i }).first().click();
    await expect(page).toHaveURL(/\/rooms\/[0-9a-f-]+/);

    // Mint invite code in Room Detail UI
    await page.getByRole("button", { name: "Mint Room Access Token" }).click();
    const inviteCodeEl = page.locator("code", { hasText: /^yv_inv_/ });
    await expect(inviteCodeEl).toBeVisible({ timeout: 10_000 });
    const inviteCode = (await inviteCodeEl.textContent())!.trim();

    // Open unauthenticated Client Demo, test invalid token first, then valid invite code
    const demoCtx = await browser.newContext({ permissions: ["microphone"] });
    const demoPage = await demoCtx.newPage();
    attachConsoleGuards(demoPage, errorsDemo);

    await demoPage.goto(`${FRONTEND_URL}/demo`);
    await demoPage.getByTestId("demo-room-input").fill("00000000-0000-0000-0000-000000000000");
    await demoPage.getByTestId("demo-token-input").fill("invalid.token.value");
    await demoPage.getByTestId("demo-join-btn").click();
    await expect(demoPage.getByTestId("demo-error")).toContainText(/Invalid token/i, {
      timeout: 10_000
    });

    // Paste real invite code into /demo (decodes roomId + token automatically)
    await demoPage.getByTestId("demo-room-input").fill(inviteCode);
    await demoPage.getByTestId("demo-join-btn").click();
    await expect(demoPage.getByTestId("demo-call-status")).toContainText(/Media Ready|Voice Connected/, {
      timeout: 15_000
    });

    // Close the room from Console Room Detail -> Demo client receives room.closed and disconnects
    await page.getByRole("button", { name: "Close Room" }).click();
    await expect(demoPage.getByTestId("demo-join-btn")).toBeVisible({ timeout: 15_000 });
    await expect(demoPage.getByTestId("demo-error")).toContainText(/closed/i, {
      timeout: 10_000
    });

    // Check Usage & Analytics reflects non-zero recorded duration after session closed
    await page.getByRole("navigation").getByRole("link", { name: "Usage and Analytics" }).click();
    await expect(page.getByText("1 usage records")).toBeVisible({ timeout: 10_000 });

    // Sign Out clears session and redirects to /login
    await page.getByRole("button", { name: "Sign Out" }).click();
    await expect(page).toHaveURL(/\/login/);
    const remainingToken = await page.evaluate(() => sessionStorage.getItem("yv_dev_session_token"));
    expect(remainingToken).toBeNull();

    await demoCtx.close();
    await ctx.close();

    expect(errorsConsole).toEqual([]);
    expect(errorsDemo).toEqual([]);
  });
});
