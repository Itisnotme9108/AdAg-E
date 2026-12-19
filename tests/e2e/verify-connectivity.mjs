import fs from "node:fs";
import { chromium } from "playwright";

const CONTROL_API_URL = process.env.CONTROL_API_URL ?? "http://127.0.0.1:8000";
const PLAYGROUND_URL = process.env.PLAYGROUND_URL ?? "http://127.0.0.1:5173";
const FORCE_TURN_RELAY = process.env.FORCE_TURN_RELAY === "true";
const REQUIRE_RELAY_CANDIDATE =
  process.env.REQUIRE_RELAY_CANDIDATE !== undefined
    ? process.env.REQUIRE_RELAY_CANDIDATE === "true"
    : FORCE_TURN_RELAY;
const IGNORE_HTTPS_ERRORS = process.env.IGNORE_HTTPS_ERRORS === "true";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function parseRtpStats(text) {
  const txMatch = text.match(/TX\s+(\d+)B/);
  const rxMatch = text.match(/RX\s+(\d+)B/);
  return {
    bytesSent: txMatch ? Number(txMatch[1]) : 0,
    bytesReceived: rxMatch ? Number(rxMatch[1]) : 0
  };
}

async function apiJson(path, init = {}) {
  const resp = await fetch(`${CONTROL_API_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) }
  });
  const body = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${path}: ${body}`);
  }
  return JSON.parse(body);
}

async function openClient(browser, { roomId, joinData, name }) {
  const context = await browser.newContext({
    permissions: ["microphone"],
    ignoreHTTPSErrors: IGNORE_HTTPS_ERRORS
  });
  const page = await context.newPage();

  // Instrument RTCPeerConnection so we can inspect active nominated ICE candidate types
  await page.addInitScript(() => {
    const OrigPC = window.RTCPeerConnection;
    window.__yvPeerConnections = [];
    window.RTCPeerConnection = function (...args) {
      const pc = new OrigPC(...args);
      window.__yvPeerConnections.push(pc);
      return pc;
    };
    window.RTCPeerConnection.prototype = OrigPC.prototype;
  });

  await page.goto(PLAYGROUND_URL, { waitUntil: "domcontentloaded" });
  await page.getByTestId("control-status").waitFor({ state: "visible", timeout: 15_000 });
  await page.getByTestId("room-id-input").fill(roomId);
  await page.getByTestId("participant-name-input").fill(name);
  await page.getByTestId("token-input").fill(joinData.token);
  await page.getByTestId("signaling-url-input").fill(joinData.signaling_url);
  await page.getByTestId("ice-servers-input").fill(JSON.stringify(joinData.ice_servers));

  if (FORCE_TURN_RELAY) {
    await page.getByTestId("force-relay-checkbox").check();
  }

  await page.getByTestId("join-btn").click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="connection-state"]')?.textContent === "connected",
    { timeout: 20_000 }
  );
  return { context, page };
}

async function getSelectedCandidateTypes(page) {
  return await page.evaluate(async () => {
    const pcs = window.__yvPeerConnections || [];
    const pairs = [];
    for (const pc of pcs) {
      const stats = await pc.getStats();
      const byId = new Map();
      stats.forEach((r) => byId.set(r.id, r));
      stats.forEach((r) => {
        if (r.type === "candidate-pair" && (r.nominated || r.state === "succeeded")) {
          const local = byId.get(r.localCandidateId);
          const remote = byId.get(r.remoteCandidateId);
          pairs.push({
            state: r.state,
            nominated: Boolean(r.nominated),
            localType: local?.candidateType ?? "unknown",
            remoteType: remote?.candidateType ?? "unknown",
            protocol: local?.protocol ?? "unknown"
          });
        }
      });
    }
    return pairs;
  });
}

async function main() {
  const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  console.log("==> Provisioning test project & room via", CONTROL_API_URL);

  const reg = await apiJson("/v1/auth/register", {
    method: "POST",
    body: JSON.stringify({
      email: `conn_${tag}@yourvoice.test`,
      name: `Conn ${tag}`,
      password: "StrongPassword123!"
    })
  });
  const jwt = reg.access_token;
  const proj = await apiJson("/v1/projects", {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: `Connectivity ${tag}` })
  });
  const keyResp = await apiJson(`/v1/projects/${proj.id}/api-keys`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: "conn-key" })
  });
  const apiKey = keyResp.api_key;
  const room = await apiJson("/v1/rooms", {
    method: "POST",
    headers: { "X-API-Key": apiKey },
    body: JSON.stringify({ max_participants: 4, audio_only: true })
  });

  const aliceJoin = await apiJson(`/v1/rooms/${room.id}/join`, {
    method: "POST",
    headers: { "X-API-Key": apiKey },
    body: JSON.stringify({ participant_id: "alice_net", display_name: "Alice" })
  });
  const bobJoin = await apiJson(`/v1/rooms/${room.id}/join`, {
    method: "POST",
    headers: { "X-API-Key": apiKey },
    body: JSON.stringify({ participant_id: "bob_net", display_name: "Bob" })
  });

  console.log("==> Signaling URL:", aliceJoin.signaling_url);
  console.log("==> ICE servers:", JSON.stringify(aliceJoin.ice_servers.map((s) => s.urls)));

  if (FORCE_TURN_RELAY) {
    const hasTurn = aliceJoin.ice_servers.some(
      (s) => Array.isArray(s.urls) && s.urls.some((u) => u.startsWith("turn:") || u.startsWith("turns:"))
    );
    assert(hasTurn, "FORCE_TURN_RELAY=true requires Control Plane to return TURN URLs in ice_servers");
  }

  const windowsChrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const executablePath =
    process.env.CHROME_PATH ||
    (process.platform === "win32" && fs.existsSync(windowsChrome) ? windowsChrome : undefined);

  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required"
    ]
  });

  let alice;
  let bob;
  try {
    alice = await openClient(browser, { roomId: room.id, joinData: aliceJoin, name: "Alice" });
    bob = await openClient(browser, { roomId: room.id, joinData: bobJoin, name: "Bob" });

    const deadline = Date.now() + 20_000;
    let aliceStats = { bytesSent: 0, bytesReceived: 0 };
    let bobStats = { bytesSent: 0, bytesReceived: 0 };
    while (Date.now() < deadline) {
      const aText = (await alice.page.getByTestId("rtp-stats").textContent().catch(() => "")) ?? "";
      const bText = (await bob.page.getByTestId("rtp-stats").textContent().catch(() => "")) ?? "";
      aliceStats = parseRtpStats(aText);
      bobStats = parseRtpStats(bText);
      if (
        aliceStats.bytesSent > 0 &&
        aliceStats.bytesReceived > 0 &&
        bobStats.bytesSent > 0 &&
        bobStats.bytesReceived > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    assert(
      aliceStats.bytesSent > 0 && aliceStats.bytesReceived > 0,
      `Alice RTP stats did not progress: ${JSON.stringify(aliceStats)}`
    );
    assert(
      bobStats.bytesSent > 0 && bobStats.bytesReceived > 0,
      `Bob RTP stats did not progress: ${JSON.stringify(bobStats)}`
    );

    const aliceCandidates = await getSelectedCandidateTypes(alice.page);
    const bobCandidates = await getSelectedCandidateTypes(bob.page);
    console.log("==> Alice RTP:", aliceStats, "ICE pairs:", JSON.stringify(aliceCandidates));
    console.log("==> Bob   RTP:", bobStats, "ICE pairs:", JSON.stringify(bobCandidates));

    if (REQUIRE_RELAY_CANDIDATE) {
      const aliceRelayed = aliceCandidates.some((c) => c.localType === "relay");
      const bobRelayed = bobCandidates.some((c) => c.localType === "relay");
      assert(aliceRelayed && bobRelayed, "Expected TURN relay candidate pairs for both clients");
    }

    await alice.page.getByTestId("leave-btn").click();
    await bob.page.getByTestId("leave-btn").click();
    await apiJson(`/v1/rooms/${room.id}/close`, {
      method: "POST",
      headers: { "X-API-Key": apiKey }
    });
    console.log("PASS: Connectivity verification succeeded.");
  } finally {
    await alice?.context.close();
    await bob?.context.close();
    await browser.close();
  }
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
