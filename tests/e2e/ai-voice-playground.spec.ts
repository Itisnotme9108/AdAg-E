import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, expect, test, type Page } from "@playwright/test";

const FRONTEND_URL = process.env.FRONTEND_URL ?? "http://localhost:5174";
const API_URL = process.env.CONTROL_API_URL ?? "http://127.0.0.1:8000";

function attachConsoleGuards(page: Page, errors: string[]) {
  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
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

/**
 * Generates a spoken 16kHz mono PCM WAV with trailing silence so Chromium's
 * fake-audio-capture sends intelligible speech followed by a VAD pause.
 */
function createSpokenSpeechWav(targetPath: string, text: string): void {
  const rawWav = path.join(path.dirname(targetPath), "raw_sapi.wav");
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${text}<break time="3500ms"/></speak>`;
  const psScript = `
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $synth.Rate = 0
  $synth.SetOutputToWaveFile('${rawWav.replace(/'/g, "''")}')
  $synth.SpeakSsml('${ssml.replace(/'/g, "''")}')
} finally {
  $synth.Dispose()
}
`;
  execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", psScript]);

  const ffmpegCandidates = [
    "ffmpeg",
    "C:\\Users\\Admin\\AppData\\Local\\Python\\bin\\ffmpeg.exe"
  ];
  let ffmpegBin = ffmpegCandidates.find((p) => p === "ffmpeg" || fs.existsSync(p))!;
  if (ffmpegBin === "ffmpeg") {
    try {
      execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    } catch {
      ffmpegBin = "C:\\Users\\Admin\\AppData\\Local\\Python\\bin\\ffmpeg.exe";
    }
  }
  // Resample SAPI5 WAV (which includes 2.2s trailing break silence) to 16kHz mono PCM
  execFileSync(ffmpegBin, [
    "-loglevel",
    "error",
    "-y",
    "-i",
    rawWav,
    "-ar",
    "16000",
    "-ac",
    "1",
    "-c:a",
    "pcm_s16le",
    targetPath
  ]);
  try {
    fs.unlinkSync(rawWav);
  } catch {
    // ignore cleanup error
  }
}

function findFfmpegBin(): string {
  const candidates = ["ffmpeg", "C:\\Users\\Admin\\AppData\\Local\\Python\\bin\\ffmpeg.exe"];
  for (const cand of candidates) {
    if (cand === "ffmpeg") {
      try {
        execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
        return "ffmpeg";
      } catch {
        continue;
      }
    }
    if (fs.existsSync(cand)) return cand;
  }
  return "C:\\Users\\Admin\\AppData\\Local\\Python\\bin\\ffmpeg.exe";
}

/**
 * Generates a spoken Telugu 16kHz mono PCM WAV using verified Google Neural TTS (tl=te)
 * padded with 1.8s trailing PCM silence so Chromium fake-audio-capture triggers VAD end-of-speech.
 */
async function createSpokenTeluguSpeechWav(targetPath: string, text: string): Promise<void> {
  const rawMp3 = path.join(path.dirname(targetPath), "raw_telugu.mp3");
  const rawPcm = path.join(path.dirname(targetPath), "raw_telugu.pcm");
  const url =
    `https://translate.google.com/translate_tts?ie=UTF-8&tl=te&client=tw-ob&q=` +
    encodeURIComponent(text);
  const resp = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
  });
  if (!resp.ok) {
    throw new Error(`Google TTS Telugu generation failed with status ${resp.status}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  expect(buf.byteLength).toBeGreaterThan(1024);
  fs.writeFileSync(rawMp3, buf);

  const ffmpegBin = findFfmpegBin();
  execFileSync(ffmpegBin, [
    "-loglevel",
    "error",
    "-y",
    "-i",
    rawMp3,
    "-f",
    "s16le",
    "-ar",
    "16000",
    "-ac",
    "1",
    rawPcm
  ]);

  const speechPcm = fs.readFileSync(rawPcm);
  const silencePcm = Buffer.alloc(16000 * 2 * 3.5); // 3.5s trailing silence at 16kHz mono s16le
  const pcmLen = speechPcm.length + silencePcm.length;
  const wavHeader = Buffer.alloc(44);
  wavHeader.write("RIFF", 0, "ascii");
  wavHeader.writeUInt32LE(36 + pcmLen, 4);
  wavHeader.write("WAVE", 8, "ascii");
  wavHeader.write("fmt ", 12, "ascii");
  wavHeader.writeUInt32LE(16, 16);
  wavHeader.writeUInt16LE(1, 20);
  wavHeader.writeUInt16LE(1, 22);
  wavHeader.writeUInt32LE(16000, 24);
  wavHeader.writeUInt32LE(32000, 28);
  wavHeader.writeUInt16LE(2, 32);
  wavHeader.writeUInt16LE(16, 34);
  wavHeader.write("data", 36, "ascii");
  wavHeader.writeUInt32LE(pcmLen, 40);
  fs.writeFileSync(targetPath, Buffer.concat([wavHeader, speechPcm, silencePcm]));

  for (const tmpFile of [rawMp3, rawPcm]) {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
  }
}

test.describe("AI Voice Playground UI, Gemini Integration & Real RTP Conversation E2E", () => {
  test.setTimeout(90_000);

  let tempDir = "";
  let spokenWavPath = "";
  let spokenTeluguWavPath = "";

  test.beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "yv_ai_e2e_"));
    spokenWavPath = path.join(tempDir, "human_speech.wav");
    createSpokenSpeechWav(
      spokenWavPath,
      "Hello YourVoice AI assistant, please confirm that you hear my voice clearly."
    );
    expect(fs.existsSync(spokenWavPath)).toBe(true);

    spokenTeluguWavPath = path.join(tempDir, "telugu_speech.wav");
    await createSpokenTeluguSpeechWav(
      spokenTeluguWavPath,
      "నమస్కారం, మీరు ఎలా ఉన్నారు?"
    );
    expect(fs.existsSync(spokenTeluguWavPath)).toBe(true);
  });

  test.afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("End-to-end human-to-AI voice conversation over WebRTC + mediasoup + Gemini + Opus RTP", async () => {
    const windowsChrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const browser = await chromium.launch({
      ...(fs.existsSync(windowsChrome) ? { executablePath: windowsChrome } : {}),
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${spokenWavPath}`,
        "--autoplay-policy=no-user-gesture-required"
      ]
    });

    const errors: string[] = [];
    const context = await browser.newContext({
      permissions: ["microphone"],
      viewport: { width: 1280, height: 800 }
    });
    const page = await context.newPage();
    attachConsoleGuards(page, errors);
    let authJwt = "";
    let createdRoomId = "";
    page.on("response", async (res) => {
      try {
        if (
          res.request().method() === "POST" &&
          res.url().includes("/v1/rooms") &&
          !res.url().includes("/tokens") &&
          !res.url().includes("/close") &&
          res.status() === 201
        ) {
          const data = (await res.json()) as { id?: string };
          if (data?.id) createdRoomId = data.id;
        }
      } catch {
        // ignore parse errors
      }
    });

    try {
      const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const email = `ai_e2e_${tag}@yourvoice.test`;
      const password = "StrongPassword123!";

      // 1. Register developer + ensure project exists
      const reg = await fetch(`${API_URL}/v1/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, name: `AI Dev ${tag}`, password })
      });
      expect(reg.status).toBe(201);
      const { access_token: jwt } = (await reg.json()) as { access_token: string };
      authJwt = jwt;

      const projResp = await fetch(`${API_URL}/v1/projects`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`
        },
        body: JSON.stringify({ name: `AI Voice App ${tag}` })
      });
      expect(projResp.status).toBe(201);

      // 2. Log in through UI and navigate to AI Voice Playground
      await page.goto(`${FRONTEND_URL}/login`);
      await page.getByPlaceholder("developer@company.com").fill(email);
      await page.getByPlaceholder("••••••••").fill(password);
      await page.getByRole("button", { name: "Sign In" }).click();
      await expect(page).toHaveURL(`${FRONTEND_URL}/`);

      await page.getByRole("navigation").getByRole("link", { name: "Live Voice Playground" }).click();
      await expect(page.getByRole("heading", { name: "AI Voice Playground" })).toBeVisible({
        timeout: 10_000
      });

      // Verify three-column layout: Sidebar nav + Center workspace + Developer Inspector visible simultaneously
      await expect(page.getByRole("navigation")).toBeVisible();
      await expect(page.getByTestId("ai-conversation-panel")).toBeVisible();
      await expect(page.getByTestId("developer-inspector")).toBeVisible();

      // 3. Create Room, Mint Token & Join WebRTC Room
      await page.getByRole("button", { name: "Create Room & Mint Token" }).click();
      await expect(page.getByTestId("vp-room-token")).not.toHaveValue("", { timeout: 10_000 });
      await page.getByTestId("vp-join-btn").click();
      await expect(page.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(/Transports Connected|Media Flowing/)).toBeVisible({
        timeout: 15_000
      });

      // 4. Open Add AI Participant Drawer, test validation & inspect server-side Gemini config
      await page.getByTestId("header-add-ai-btn").click();
      await expect(page.getByTestId("ai-config-drawer")).toBeVisible();

      // Ensure Gemini option is populated from backend and zero secret key material appears
      await expect(page.getByTestId("ai-cfg-llm-provider")).toHaveValue("gemini");
      await expect(page.getByTestId("ai-cfg-model")).toHaveValue("gemini-3.6-flash");
      await expect(page.getByTestId("ai-cfg-tts-provider")).toHaveValue("google_tts");
      await expect(page.getByTestId("ai-cfg-language")).toContainText("Telugu");
      const drawerHtml = await page.getByTestId("ai-config-drawer").textContent();
      expect(drawerHtml).not.toContain("AIza");

      // Validation check: blank display name blocked cleanly
      await page.getByTestId("ai-cfg-name").fill("");
      await page.getByTestId("ai-cfg-submit-btn").click();
      await expect(page.getByTestId("ai-config-error")).toContainText("required");

      // Submit valid Gemini AI agent configuration
      await page.getByTestId("ai-cfg-name").fill("Gemini Live Assistant");
      await page.getByTestId("ai-cfg-system-prompt").fill(
        "You are Gemini inside YourVoice. Reply briefly and friendly confirming audio reception."
      );
      await page.getByTestId("ai-cfg-submit-btn").click();
      await expect(page.getByTestId("ai-config-drawer")).toHaveCount(0, { timeout: 10_000 });

      // 5. Verify AI Participant joined room, subscribed via WebRTC, and receives/sends REAL Opus RTP audio
      await expect(page.getByTestId("ai-participant-list")).toContainText("Gemini Live Assistant", {
        timeout: 10_000
      });
      await expect(page.getByTestId("ai-participant-list")).toContainText("RTP Subscribed", {
        timeout: 15_000
      });

      // Wait for real human speech audio -> Gemini STT -> Gemini LLM -> LocalSpeech/Opus -> mediasoup RTP -> browser RX!
      await expect
        .poll(
          async () => {
            const feed = (await page.getByTestId("ai-transcript-feed").textContent()) ?? "";
            const hasHumanTurn = (await page.getByTestId("transcript-item-human").count()) > 0;
            const hasAgentTurn = (await page.getByTestId("transcript-item-agent").count()) > 0;
            const counters = (await page.getByTestId("vp-rtp-counters").textContent()) ?? "";
            const { tx, rx } = parseVpCounters(counters);
            return hasHumanTurn && hasAgentTurn && tx > 0 && rx > 0 && feed.length > 10;
          },
          { timeout: 35_000, intervals: [1000] }
        )
        .toBe(true);

      // Confirm live remote <audio> stream is active in Chrome from the AI agent's PlainTransport producer
      const hasLiveAiTrack = await page.evaluate(() => {
        const audios = Array.from(document.querySelectorAll("audio"));
        return audios.some((el) => {
          const s = el.srcObject as MediaStream | null;
          return Boolean(s && s.getAudioTracks().some((t) => t.readyState === "live"));
        });
      });
      expect(hasLiveAiTrack).toBe(true);

      // 6. Mute mic cleanly so looping WAV does not trigger barge-in during inspector & prompt turn checks
      await page.getByTestId("vp-mute-btn").click();
      await expect(page.getByTestId("vp-participant-list")).toContainText("Muted", {
        timeout: 5_000
      });

      // Test Developer Inspector tabs (Config, Audio, Diagnostics, Events) & Collapse/Expand
      await expect(page.getByTestId("inspector-panel-configuration")).toContainText("gemini-3.6-flash");
      await page.getByTestId("inspector-tab-audio").click();
      await expect(page.getByTestId("inspector-panel-audio")).toContainText("Microphone Input Device");
      await page.getByTestId("inspector-tab-diagnostics").click();
      await expect(page.getByTestId("inspector-panel-diagnostics")).toContainText("Total Turns");
      await page.getByTestId("inspector-tab-events").click();
      await expect(page.getByTestId("inspector-panel-events")).toContainText("agent.");

      await page.getByTestId("inspector-collapse-btn").click();
      await expect(page.getByTestId("inspector-expand-btn")).toBeVisible();
      await page.getByTestId("inspector-expand-btn").click();
      await expect(page.getByTestId("developer-inspector")).toBeVisible();

      // 7. Update agent configuration mid-session + test direct prompt turn
      await page.getByTestId("inspector-tab-configuration").click();
      await page.getByRole("button", { name: /^Edit$/i }).click();
      await expect(page.getByTestId("ai-config-drawer")).toBeVisible();
      await page.getByTestId("ai-cfg-system-prompt").fill(
        "Always reply in one short sentence ending with YourVoice Verified."
      );
      await page.getByTestId("ai-cfg-submit-btn").click();
      await expect(page.getByTestId("ai-config-drawer")).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId("inspector-panel-configuration")).toContainText("YourVoice Verified");

      // Send a multi-turn prompt via conversation bar to exercise follow-up turn cleanly
      await page.getByTestId("ai-turn-input").fill("Confirm my audio pipeline works.");
      await page.getByTestId("ai-turn-submit-btn").click();
      await expect(page.getByTestId("ai-transcript-feed")).toContainText("YourVoice Verified", {
        timeout: 25_000
      });

      // 8. End AI & Voice Session cleanly
      await page.getByTestId("ai-end-session-btn").click();
      await expect(page.getByText("WS: disconnected")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId("ai-participant-list")).toContainText("Disconnected", {
        timeout: 10_000
      });

      expect(errors).toEqual([]);
    } finally {
      if (authJwt && createdRoomId) {
        await fetch(`${API_URL}/v1/rooms/${createdRoomId}/close`, {
          method: "POST",
          headers: { Authorization: `Bearer ${authJwt}` }
        }).catch(() => {});
      }
      await context.close();
      await browser.close();
    }
  });

  test("Displays honest unavailable state when backend AI runtime reports offline", async ({
    browser
  }) => {
    const context = await browser.newContext({
      permissions: ["microphone"],
      viewport: { width: 1280, height: 800 }
    });
    const page = await context.newPage();

    try {
      const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const email = `ai_off_${tag}@yourvoice.test`;
      const password = "StrongPassword123!";

      const reg = await fetch(`${API_URL}/v1/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, name: "Offline Check", password })
      });
      expect(reg.status).toBe(201);
      const { access_token: jwt } = (await reg.json()) as { access_token: string };
      await fetch(`${API_URL}/v1/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
        body: JSON.stringify({ name: `Offline Project ${tag}` })
      });

      // Simulate control-plane reporting ai-runtime unreachable
      await page.route("**/v1/agents/providers", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ai_runtime_reachable: false,
            provider_mode: "unavailable",
            llm_providers: [],
            stt_providers: [],
            tts_providers: [],
            languages: [{ code: "en", label: "English" }],
            defaults: null,
            detail: "AI runtime service is currently unreachable"
          })
        });
      });

      await page.goto(`${FRONTEND_URL}/login`);
      await page.getByPlaceholder("developer@company.com").fill(email);
      await page.getByPlaceholder("••••••••").fill(password);
      await page.getByRole("button", { name: "Sign In" }).click();
      await expect(page).toHaveURL(`${FRONTEND_URL}/`);

      await page.getByRole("navigation").getByRole("link", { name: "Live Voice Playground" }).click();
      await page.getByRole("button", { name: "Create Room & Mint Token" }).click();
      await expect(page.getByTestId("vp-room-token")).not.toHaveValue("", { timeout: 10_000 });

      await page.getByTestId("header-add-ai-btn").click();
      await expect(page.getByTestId("ai-runtime-unavailable-alert")).toBeVisible({ timeout: 5_000 });
      await expect(page.getByTestId("ai-cfg-submit-btn")).toBeDisabled();
    } finally {
      await context.close();
    }
  });

  test("Complete Telugu (te-IN) human-to-AI voice conversation over WebRTC + mediasoup + Opus RTP", async () => {
    const windowsChrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const browser = await chromium.launch({
      ...(fs.existsSync(windowsChrome) ? { executablePath: windowsChrome } : {}),
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${spokenTeluguWavPath}`,
        "--autoplay-policy=no-user-gesture-required"
      ]
    });

    const errors: string[] = [];
    const context = await browser.newContext({
      permissions: ["microphone"],
      viewport: { width: 1280, height: 800 }
    });
    const page = await context.newPage();
    attachConsoleGuards(page, errors);
    let authJwt = "";
    let createdRoomId = "";
    page.on("response", async (res) => {
      try {
        if (
          res.request().method() === "POST" &&
          res.url().includes("/v1/rooms") &&
          !res.url().includes("/tokens") &&
          !res.url().includes("/close") &&
          res.status() === 201
        ) {
          const data = (await res.json()) as { id?: string };
          if (data?.id) createdRoomId = data.id;
        }
      } catch {
        // ignore parse errors
      }
    });

    try {
      const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const email = `ai_te_${tag}@yourvoice.test`;
      const password = "StrongPassword123!";

      const reg = await fetch(`${API_URL}/v1/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, name: `Telugu Dev ${tag}`, password })
      });
      expect(reg.status).toBe(201);
      const { access_token: jwt } = (await reg.json()) as { access_token: string };
      authJwt = jwt;

      const projResp = await fetch(`${API_URL}/v1/projects`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`
        },
        body: JSON.stringify({ name: `Telugu Voice Project ${tag}` })
      });
      expect(projResp.status).toBe(201);

      await page.goto(`${FRONTEND_URL}/login`);
      await page.getByPlaceholder("developer@company.com").fill(email);
      await page.getByPlaceholder("••••••••").fill(password);
      await page.getByRole("button", { name: "Sign In" }).click();
      await expect(page).toHaveURL(`${FRONTEND_URL}/`);

      await page.getByRole("navigation").getByRole("link", { name: "Live Voice Playground" }).click();
      await expect(page.getByRole("heading", { name: "AI Voice Playground" })).toBeVisible({
        timeout: 10_000
      });

      // Create room & join WebRTC SFU
      await page.getByRole("button", { name: "Create Room & Mint Token" }).click();
      await expect(page.getByTestId("vp-room-token")).not.toHaveValue("", { timeout: 10_000 });
      await page.getByTestId("vp-join-btn").click();
      await expect(page.getByText("WS: connected")).toBeVisible({ timeout: 15_000 });

      // Configure AI participant for Telugu (te-IN) with verified Google Neural TTS
      await page.getByTestId("header-add-ai-btn").click();
      await expect(page.getByTestId("ai-cfg-language")).toBeVisible({ timeout: 10_000 });
      await page.getByTestId("ai-cfg-language").selectOption("te");
      await expect(page.getByTestId("ai-cfg-tts-provider")).toHaveValue("google_tts");
      await expect(page.getByTestId("ai-cfg-vad-ms")).toBeVisible();
      await page.getByTestId("ai-cfg-system-prompt").fill(
        "You are a helpful Telugu voice assistant. Reply concisely in natural Telugu script."
      );
      await page.getByTestId("ai-cfg-submit-btn").click();

      // Wait for AI bridge connection and live media TX/RX flow
      await expect(page.getByTestId("ai-participant-list")).toContainText("Connected", {
        timeout: 20_000
      });
      await expect(page.getByTestId("conv-language-select")).toHaveValue("te", { timeout: 10_000 });

      await page.waitForFunction(
        () => {
          const txt = document.body.innerText;
          const tx = txt.match(/TX\s+([\d.]+\s*(?:B|KB|MB|GB))/);
          const rx = txt.match(/RX\s+([\d.]+\s*(?:B|KB|MB|GB))/);
          if (!tx || !rx) return false;
          return parseFloat(tx[1]) > 0 && parseFloat(rx[1]) > 0;
        },
        undefined,
        { timeout: 30_000 }
      );

      // Verify Telugu Unicode transcript arrives in conversation feed after real STT -> LLM -> TTS
      await page.waitForFunction(
        () => {
          const feed = document.querySelector('[data-testid="ai-transcript-feed"]');
          if (!feed) return false;
          const text = feed.textContent || "";
          return /[\u0C00-\u0C7F]{3,}/.test(text);
        },
        undefined,
        { timeout: 45_000 }
      );

      // Verify audio stream and RTP stats, then mute mic cleanly before inspector/language switch checks
      const diagAfterSpeech = await page.getByTestId("ai-conversation-panel").innerText();
      const counters = parseVpCounters(diagAfterSpeech);
      expect(counters.tx).toBeGreaterThan(0);
      expect(counters.rx).toBeGreaterThan(0);
      await page.getByTestId("vp-mute-btn").click();
      await expect(page.getByTestId("vp-participant-list")).toContainText("Muted", {
        timeout: 5_000
      });

      // Inspect latency waterfall & percentiles in Diagnostics tab
      await page.getByTestId("inspector-tab-diagnostics").click();
      await expect(page.getByTestId("diag-latency-percentiles")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId("diag-client-audio-played")).toBeVisible({ timeout: 10_000 });
      const diagText = await page.getByTestId("developer-inspector").innerText();
      expect(diagText).toContain("First LLM Token");
      expect(diagText).toContain("First TTS Audio");

      // Test live language switching from conversation bar (PATCH /v1/agents/{id})
      await page.getByTestId("conv-language-select").selectOption("en");
      await expect(page.getByTestId("conv-language-select")).toHaveValue("en", { timeout: 10_000 });
      await page.getByTestId("conv-language-select").selectOption("te");
      await expect(page.getByTestId("conv-language-select")).toHaveValue("te", { timeout: 10_000 });

      // End AI session cleanly
      await page.getByTestId("ai-end-session-btn").click();
      await expect(page.getByText("WS: disconnected")).toBeVisible({ timeout: 10_000 });
      expect(errors).toEqual([]);
    } finally {
      if (authJwt && createdRoomId) {
        await fetch(`${API_URL}/v1/rooms/${createdRoomId}/close`, {
          method: "POST",
          headers: { Authorization: `Bearer ${authJwt}` }
        }).catch(() => {});
      }
      await context.close();
      await browser.close();
    }
  });
});
