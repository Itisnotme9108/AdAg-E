import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

const API_URL = process.env.E2E_CONTROL_API_URL ?? "http://127.0.0.1:8000";
const CONSOLE_URL = process.env.E2E_FRONTEND_URL ?? "http://127.0.0.1:5173";
const PLAYGROUND_URL = process.env.E2E_PLAYGROUND_URL ?? "http://127.0.0.1:5174";

const DEV_EMAIL = `mp_e2e_${Date.now()}@yourvideo.test`;
const DEV_PASS = "StrongE2EPass!99";

interface PeerCtx {
  name: string;
  context: BrowserContext;
  page: Page;
  consoleErrors: string[];
  failedRequests: string[];
}

async function openPeer(browser: Browser, name: string): Promise<PeerCtx> {
  const context = await browser.newContext({
    permissions: ["microphone", "camera"],
    ignoreHTTPSErrors: true
  });
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("response", (resp) => {
    if (resp.status() >= 400 && !resp.url().includes("favicon")) {
      failedRequests.push(`${resp.status()} ${new URL(resp.url()).pathname}`);
    }
  });
  return { name, context, page, consoleErrors, failedRequests };
}

function decodeJwtSub(token: string): string {
  const parts = token.split(".");
  const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const json = Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64").toString("utf8");
  return (JSON.parse(json) as { sub?: string }).sub ?? "";
}

test.describe.serial("Phase 2.6 Multi-Participant & Full Console/Demo/Playground Regression", () => {
  test("4 independent participants stay connected, leave/reconnect, and Console kicks only target", async ({
    browser,
    request
  }) => {
    test.setTimeout(180_000);

    // Scenario A — Developer Console workflow (register, create project, create room, mint A & B)
    const consolePeer = await openPeer(browser, "Console");
    const peers: PeerCtx[] = [];
    let apiKey = "";
    let jwt = "";
    let roomId = "";
    let providerUrl = "";

    try {
      await consolePeer.page.goto(`${CONSOLE_URL}/register`, { waitUntil: "domcontentloaded" });
      await consolePeer.page.getByPlaceholder("Alex Rivera").fill("MP Tester");
      await consolePeer.page.getByPlaceholder("alex@company.com").fill(DEV_EMAIL);
      await consolePeer.page.getByPlaceholder("Minimum 8 characters").fill(DEV_PASS);
      await consolePeer.page.getByRole("button", { name: /create account/i }).click();
      await expect(consolePeer.page).toHaveURL(/\/$/, { timeout: 25_000 });

      // Authenticate via API for read/verify assertions (independent of Console storage format)
      const loginResp = await request.post(`${API_URL}/v1/auth/login`, {
        data: { email: DEV_EMAIL, password: DEV_PASS }
      });
      expect(loginResp.status()).toBe(200);
      jwt = ((await loginResp.json()) as { access_token: string }).access_token;
      expect(jwt).toBeTruthy();

      // Create project via Console UI
      await consolePeer.page.getByRole("link", { name: "Projects" }).click();
      await consolePeer.page.getByRole("button", { name: /new project|create first project/i }).first().click();
      await consolePeer.page.getByPlaceholder("Production Voice App").fill("MP Staging Project");
      await consolePeer.page.locator("form").getByRole("button", { name: /create project/i }).click();
      await expect(consolePeer.page.getByText("MP Staging Project")).toBeVisible({ timeout: 15_000 });

      // Open Rooms and create a room
      await consolePeer.page.getByRole("link", { name: "Rooms" }).click();
      await consolePeer.page.getByRole("button", { name: /create room/i }).first().click();
      await consolePeer.page.getByPlaceholder("daily-standup").fill("mp-four-peer-room");
      await consolePeer.page.locator("form").getByRole("button", { name: /create room/i }).click();
      await expect(consolePeer.page.getByText("mp-four-peer-room")).toBeVisible({ timeout: 15_000 });

      // Open Room Details
      await consolePeer.page.getByRole("row", { name: /mp-four-peer-room/i }).getByRole("link", { name: /open/i }).click();
      await expect(consolePeer.page).toHaveURL(/\/rooms\/[0-9a-f-]+/, { timeout: 15_000 });
      roomId = consolePeer.page.url().split("/rooms/")[1].split("?")[0];

      // Mint Token A in Console UI and verify auto-rotation of participant ID!
      const idInput = consolePeer.page.getByTestId("mint-participant-id");
      const nameInput = consolePeer.page.getByTestId("mint-display-name");
      const idA = await idInput.inputValue();
      await nameInput.fill("Alice");
      await consolePeer.page.getByTestId("mint-token-submit").click();
      await expect(consolePeer.page.getByTestId("minted-token-panel")).toContainText("Alice", {
        timeout: 15_000
      });

      const idB = await idInput.inputValue();
      expect(idB).not.toBe(idA); // CRITICAL REGRESSION CHECK: Console must auto-rotate ID!
      await expect(nameInput).toHaveValue("Participant B");

      // Grab Participant A link from Console DOM (never printed!)
      const linkA = (await consolePeer.page
        .getByTestId("minted-token-panel")
        .locator("code.text-blue-300")
        .textContent()) ?? "";
      expect(linkA).toContain("/demo?roomId=");
      expect(linkA).toContain("&url=wss");

      // Mint Token B in Console UI
      await nameInput.fill("Bob");
      await consolePeer.page.getByTestId("mint-token-submit").click();
      await expect(consolePeer.page.getByTestId("minted-token-panel")).toContainText(`Bob (${idB}`, {
        timeout: 15_000
      });
      const linkB = (await consolePeer.page
        .getByTestId("minted-token-panel")
        .locator("code.text-blue-300")
        .textContent()) ?? "";
      expect(linkB).toContain("/demo?roomId=");

      // Extract providerUrl and verify subA !== subB
      const urlObjA = new URL(linkA);
      const urlObjB = new URL(linkB);
      providerUrl = urlObjA.searchParams.get("url") ?? "";
      const tokenA = urlObjA.searchParams.get("token") ?? "";
      const tokenB = urlObjB.searchParams.get("token") ?? "";
      expect(decodeJwtSub(tokenA)).not.toBe(decodeJwtSub(tokenB));

      // Verify backend rejects accidental duplicate active identity with HTTP 409!
      const dupResp = await request.post(`${API_URL}/v1/rooms/${roomId}/join`, {
        headers: { Authorization: `Bearer ${jwt}` },
        data: { participant_id: idA, display_name: "Accidental Duplicate" }
      });
      expect(dupResp.status()).toBe(409);

      // Also mint C and D via API with unique participant IDs
      const joinC = await (
        await request.post(`${API_URL}/v1/rooms/${roomId}/join`, {
          headers: { Authorization: `Bearer ${jwt}` },
          data: { participant_id: `peer_c_${Date.now()}`, display_name: "Carol" }
        })
      ).json();
      const joinD = await (
        await request.post(`${API_URL}/v1/rooms/${roomId}/join`, {
          headers: { Authorization: `Bearer ${jwt}` },
          data: { participant_id: `peer_d_${Date.now()}`, display_name: "Dave" }
        })
      ).json();

      // Create API key for cleanup later if needed
      const projs = await (
        await request.get(`${API_URL}/v1/projects`, { headers: { Authorization: `Bearer ${jwt}` } })
      ).json();
      const keyData = await (
        await request.post(`${API_URL}/v1/projects/${projs[0].id}/api-keys`, {
          headers: { Authorization: `Bearer ${jwt}` },
          data: { name: "mp-cleanup" }
        })
      ).json();
      apiKey = keyData.api_key;

      // Scenario B — 4 independent Chromium contexts join via Client Demo (no developer login!)
      const links = [
        { name: "Alice", url: linkA },
        { name: "Bob", url: linkB },
        {
          name: "Carol",
          url: `${CONSOLE_URL}/demo?roomId=${encodeURIComponent(roomId)}&url=${encodeURIComponent(
            joinC.provider_url
          )}&token=${encodeURIComponent(joinC.token)}`
        },
        {
          name: "Dave",
          url: `${CONSOLE_URL}/demo?roomId=${encodeURIComponent(roomId)}&url=${encodeURIComponent(
            joinD.provider_url
          )}&token=${encodeURIComponent(joinD.token)}`
        }
      ];

      for (const item of links) {
        const peer = await openPeer(browser, item.name);
        peers.push(peer);
        await peer.page.goto(item.url, { waitUntil: "domcontentloaded" });
        await peer.page.getByTestId("demo-join-btn").click();
        await expect(peer.page.getByTestId("demo-call-status")).toHaveText(/Connected/i, {
          timeout: 30_000
        });
        // Camera now auto-starts on join — assert instead of clicking!
        await expect(peer.page.getByTestId("demo-cam-btn")).toContainText("Turn Off Camera", {
          timeout: 15_000
        });
        await expect(peer.page.getByTestId("demo-local-video")).toBeVisible({ timeout: 15_000 });
      }

      // Verify ALL 4 remain connected simultaneously and see 4 participants + remote video frames!
      for (const peer of peers) {
        await expect(peer.page.getByTestId("demo-call-status")).toHaveText(/Connected/i);
        await expect(peer.page.getByTestId("demo-participants")).toContainText("Participants (4)", {
          timeout: 30_000
        });
        await expect(peer.page.getByTestId("demo-remote-video-camera").first()).toBeVisible({
          timeout: 25_000
        });
        const dims = await peer.page
          .getByTestId("demo-remote-video-camera")
          .first()
          .locator("video")
          .evaluate((v: HTMLVideoElement) => ({ w: v.videoWidth, h: v.videoHeight }));
        expect(dims.w).toBeGreaterThan(0);
        expect(dims.h).toBeGreaterThan(0);
      }

      // Alice disconnects cleanly -> Bob, Carol, Dave MUST remain connected with 3 participants!
      await peers[0].page.getByTestId("demo-leave-btn").click();
      await expect(peers[0].page.getByTestId("demo-join-btn")).toBeVisible({ timeout: 15_000 });
      for (const other of peers.slice(1)) {
        await expect(other.page.getByTestId("demo-call-status")).toHaveText(/Connected/i);
        await expect(other.page.getByTestId("demo-participants")).toContainText("Participants (3)", {
          timeout: 20_000
        });
      }

      // Alice reconnects using refreshed token (POST /v1/rooms/{id}/tokens)
      const refreshA = await (
        await request.post(`${API_URL}/v1/rooms/${roomId}/tokens`, {
          headers: { Authorization: `Bearer ${jwt}` },
          data: { participant_id: idA, display_name: "Alice" }
        })
      ).json();
      expect(refreshA.token).toBeTruthy();
      expect(decodeJwtSub(refreshA.token).startsWith("p_")).toBe(true);
      expect(decodeJwtSub(refreshA.token)).not.toBe(decodeJwtSub(tokenB));
      await peers[0].page.goto(
        `${CONSOLE_URL}/demo?roomId=${encodeURIComponent(roomId)}&url=${encodeURIComponent(
          refreshA.provider_url
        )}&token=${encodeURIComponent(refreshA.token)}`,
        { waitUntil: "domcontentloaded" }
      );
      await peers[0].page.getByTestId("demo-join-btn").click();
      await expect(peers[0].page.getByTestId("demo-call-status")).toHaveText(/Connected/i, {
        timeout: 25_000
      });
      await expect(peers[1].page.getByTestId("demo-participants")).toContainText("Participants (4)", {
        timeout: 20_000
      });

      // Scenario C — Console inspects room & kicks ONLY Bob; Alice, Carol, Dave stay connected!
      await consolePeer.page.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(consolePeer.page.getByTestId(`kick-participant-${idB}`)).toBeVisible({
        timeout: 15_000
      });
      await consolePeer.page.getByTestId(`kick-participant-${idB}`).click();

      // Bob gets disconnected while Alice, Carol, Dave remain Connected with 3 participants
      await expect(peers[1].page.getByTestId("demo-join-btn")).toBeVisible({ timeout: 20_000 });
      for (const survivor of [peers[0], peers[2], peers[3]]) {
        await expect(survivor.page.getByTestId("demo-call-status")).toHaveText(/Connected/i);
        await expect(survivor.page.getByTestId("demo-participants")).toContainText(
          "Participants (3)",
          { timeout: 20_000 }
        );
      }

      // Quick smoke verify standalone Playground loads properly (separate site from Console!)
      const pgPeer = await openPeer(browser, "Playground");
      try {
        await pgPeer.page.goto(PLAYGROUND_URL, { waitUntil: "domcontentloaded" });
        await expect(
          pgPeer.page.getByRole("heading", { name: "YourVideo Playground" })
        ).toBeVisible();
        await expect(pgPeer.page.getByTestId("load-rooms-btn")).toBeVisible();
        await expect(pgPeer.page.getByTestId("quick-setup-btn")).toBeVisible();
      } finally {
        await pgPeer.context.close();
      }
    } finally {
      for (const p of peers) await p.context.close().catch(() => {});
      await consolePeer.context.close().catch(() => {});
      if (roomId && apiKey) {
        await request.post(`${API_URL}/v1/rooms/${roomId}/close`, {
          headers: { "X-API-Key": apiKey }
        }).catch(() => {});
      } else if (roomId && jwt) {
        await request.post(`${API_URL}/v1/rooms/${roomId}/close`, {
          headers: { Authorization: `Bearer ${jwt}` }
        }).catch(() => {});
      }
    }
  });
});
