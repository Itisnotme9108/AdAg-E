# YourVoice — Low-Latency Voice Pipeline & Telugu (`te-IN`) Support Report

Workspace: `D:\Audio Agent\Audio API - Frontend`  
Protected baseline: `D:\Audio Agent\Audio API` (verified untouched: `git status --short` clean, `PROTECTED_GIT_RC=0`).

---

## 1. Root-Cause Latency Audit (`STT -> LLM -> TTS -> Opus RTP -> mediasoup -> WebRTC`)

Auditing the unoptimized pipeline across live runtime runs revealed seven concrete latency bottlenecks:

| Stage | Original Bottleneck | Measured Impact (Before) | Fix Implemented |
|---|---|---|---|
| **VAD Hangover (`rtp_audio.py`)** | Fixed `1.2s` (`1200 ms`) trailing silence threshold before dispatching utterance to STT | `+1200 ms` fixed wait before STT even started | Reduced default `silence_hangover_s` to `0.45s` (`450 ms`), made configurable (`200–2000 ms`) via `vad_silence_ms` in runtime, Control Plane schemas, and `AIConfigDrawer` |
| **STT Model (`providers.py`)** | Used heavy reasoning model (`gemini-2.5-flash`) with `thinkingConfig` enabled (`max_tokens`/thinking overhead) | `7842 ms` on 1 English audio turn | Switched primary STT to `gemini-3.5-transcribe` (`thinkingConfig` omitted on `transcribe`) + failover chain to Flash/Flash-Lite (`1154 ms` P50, `744 ms` min) |
| **LLM Generation (`providers.py`)** | Non-streaming `:generateContent` with `gemini-2.5-flash` and thinking overhead | `10711–12576 ms` (P50 `11643.5 ms`) | Switched to `:streamGenerateContent?alt=sse` + `thinkingConfig: {"thinkingBudget": 0}` on `gemini-3.6-flash` + failover cooldown routing (`_GEMINI_LLM_FALLBACKS`) |
| **Serial LLM -> TTS (`pipeline.py`)** | Awaited full LLM completion before invoking TTS (`async for` wait + full-string synthesis) | Full LLM duration added serially before TTS started | Implemented concurrent `_llm_producer` + `_tts_consumer` (`asyncio.Queue`) flushing clauses at sentence boundaries (`len >= 5`), pauses (`len >= 18`), or first-clause boundary (`>= 40` chars) |
| **Connection Teardown (`http_pool.py`)** | Fresh `httpx.AsyncClient` opened per STT/LLM/TTS call | Repeat TCP + TLS handshake per stage (`~150–300 ms` × 3) | Event-loop-scoped persistent `httpx.AsyncClient` connection pool (`max_keepalive_connections=16`, `keepalive_expiry=60s`), cleanly closed on shutdown |
| **Temp-File `ffmpeg` I/O (`opus_rtp.py`)** | Wrote temp files to disk for Ogg/Opus decode and WAV->Opus encode | `356.2 ms` (`enc=190.5 + dec=165.7 ms`) | Migrated `opus_packets_to_wav`, `wav_to_opus_packets`, and `audio_bytes_to_opus_packets` to direct memory `pipe:0 -> pipe:1` (`288.5 ms` verified round-trip) with RIFF header patching |
| **Blocking Side Effects & Session Death (`pipeline.py`)** | Awaited Control Plane/Media HTTP callbacks inline during live turn + flipped `agent.status="failed"` on transient `429` | Serialized HTTP wait inside critical path + UI/controls locked out on single transient `429` | Non-blocking `_spawn_bg(...)` for transcript/telemetry emission, monotonic `_turn_generation` discarding stale post-barge-in frames, and transient-error recovery preserving `"listening"`/`"active"` state |

---

## 2. Modified & Added Files

### AI Runtime (`ai-runtime/`)
- `ai-runtime/app/http_pool.py` *(new)* — Event-loop-scoped warm `httpx.AsyncClient` pool (`get_http_client`, `close_http_clients`).
- `ai-runtime/app/config.py` — Default `gemini_model = "gemini-3.6-flash"`, `gemini_stt_model = "gemini-3.5-transcribe"`, `gemini_tts_model = "gemini-3.8-flash-tts"`, `default_tts_voice = "google-te-IN"`, `vad_silence_ms = 450`.
- `ai-runtime/app/multilingual.py` — Added `te` (`te-IN`, `google_tts`), Telugu Unicode (`\u0C00-\u0C7F`) vs Devanagari (`\u0900-\u097F`) tie-breaking for code-switched text, romanized Telugu hints, and `contains_telugu_script` / `contains_non_ascii_speech_script`.
- `ai-runtime/app/opus_rtp.py` — In-memory piped `ffmpeg` (`pipe:0 -> pipe:1`) with `_fix_piped_wav_sizes()`, direct `audio_bytes_to_opus_packets()` (`mp3`/`wav` -> `libopus` 20ms RTP packets), `is_valid_opus_packet()`, and empty-WAV guards.
- `ai-runtime/app/providers.py` — Pooled HTTP borrowing (`_borrow_http_client`), SSE streaming `GeminiLLMResponder`, `GeminiSTTEngine` failover + `_MODEL_COOLDOWN_UNTIL` + `12s` per-attempt read timeout, verified `GoogleTranslateTTSEngine` (`google_tts`), Windows SAPI5 `LocalSpeechTTSEngine` automatic `google_tts` fallback for non-English/non-ASCII scripts, and `get_provider_catalog()` with `te-IN`.
- `ai-runtime/app/rtp_audio.py` — Reduced default `silence_hangover_s` to `0.45`, added `set_vad_silence_ms()`, `on_utterance_complete(packets, speech_end_perf)`, `on_first_packet_sent(perf_ts)`, and RFC 6716 `is_valid_opus_packet` outbound guard.
- `ai-runtime/app/pipeline.py` & `ai-runtime/app/main.py` — Concurrent `_llm_producer` / `_tts_consumer`, monotonic `_turn_generation` stale-frame cancellation, full stage timestamps/percentiles (`vad_wait_ms`, `stt_final_ms`, `llm_first_token_ms`, `tts_first_audio_ms`, `first_opus_packet_ms`, `first_packet_sent_ms`, `total_turn_ms`, `p50/p95/max`), transient turn recovery, and HTTP pool cleanup on lifespan shutdown.
- `ai-runtime/tests/test_ai_runtime.py` — Added Telugu language/mixed code-switch detection, latency instrumentation, concurrent LLM+TTS overlap, stale barge-in drop, empty-WAV/mock-TTS validation, and SAPI5 Telugu fallback tests.

### Control Plane (`control-plane/`)
- `control-plane/app/schemas.py` — Added `google_tts` to `tts_provider` regex and `vad_silence_ms` (`200–2000`) to `AgentConfigPayload` and `AgentUpdateRequest`.
- `control-plane/app/routers/agents.py` — Added `te` (`te-IN`) to offline `/v1/agents/providers` fallback metadata.
- `control-plane/tests/test_ai_agents.py` — Added `test_telugu_agent_config_and_unicode_transcript_persistence` verifying Telugu `google_tts` validation, `vad_silence_ms`, and PostgreSQL Unicode (`తెలుగు`) transcript persistence.

### Frontend (`frontend/`)
- `frontend/src/types/api.ts` — Added `vad_silence_ms`, `supported_languages`, full turn latency waterfall timestamps, `p50/p95/max`, and `model_used` types.
- `frontend/src/app/MediaSessionContext.tsx` — Added real WebAudio RMS detection measuring `clientAudioPlayedMs` per remote AI participant from turn `thinking` start until live audio crosses RMS `0.015`.
- `frontend/src/features/voice-playground/AIConfigDrawer.tsx` — Added Telugu (`Telugu — తెలుగు (te-IN)`) selector, automatic compatible TTS switching (`google_tts` / `google-te-IN`), compatibility warning banner when selecting SAPI5 for Telugu/Hindi, and `ai-cfg-vad-ms` control.
- `frontend/src/features/voice-playground/AIConversationPanel.tsx` — Added live mid-call language selector (`data-testid="conv-language-select"`) triggering `PATCH /v1/agents/{id}`.
- `frontend/src/features/voice-playground/DeveloperInspector.tsx` & `VoicePlaygroundPage.tsx` — Added Diagnostics latency waterfall (`VAD Wait`, `STT Final`, `First LLM Token`, `First TTS Audio`, `First Opus / Sent`, `Client Audio Played`, `Complete Response`, `First Audio P50/P95/Max`, `Active Model Used`) and VAD Hangover display.

### E2E Tests (`tests/e2e/`)
- `tests/e2e/ai-voice-playground.spec.ts` — Updated model/provider assertions (`gemini-3.6-flash`, `google_tts`, Telugu language option), guaranteed room cleanup in `finally`, and added `Complete Telugu (te-IN) human-to-AI voice conversation over WebRTC + mediasoup + Opus RTP`.

---

## 3. Verified Providers, Models & Voices (Telugu & Multilingual)

Only empirically verified capabilities on this host/account are advertised in `/v1/agents/providers`:

| Role | Provider ID | Verified Telugu (`te-IN`)? | Notes / Verified Behavior |
|---|---|---|---|
| **TTS** | `google_tts` | **Yes (`te`, `hi`, `en`, `es`, `fr`)** | Synthesizes crisp Telugu neural MP3 (`translate_tts`, `339.5–369.2 ms` converted to 20ms `libopus`); verified round-trip transcription via `gemini-3.5-transcribe` -> exact `"నమస్కారం. మీరు ఎలా ఉన్నారు?"` |
| **TTS** | `gemini_tts` | **Yes (audio output)** | `gemini-3.8-flash-tts` verified `200 OK` WAV (`~2952 ms`, slower than `google_tts`; free-tier rate limits apply) |
| **TTS** | `local_speech` (SAPI5) | **No native OS Telugu voice** | Host Windows SAPI5 only has `Microsoft Hazel Desktop (en-GB)` & `Microsoft Zira Desktop (en-US)`. Non-English or Unicode speech automatically routes via verified `google_tts` fallback instead of crashing on 44-byte empty WAVs |
| **Excluded TTS** | Microsoft Edge ReadAloud | **Rejected (`HTTP 403`)** | Verified `speech.platform.bing.com` rejects unauthenticated WebSocket requests; excluded |
| **STT** | `gemini` (`gemini-3.5-transcribe` + Flash/Lite failover) | **Yes (`te`, `hi`, `en`, `es`, `fr`)** | Transcribed spoken Telugu WAV to exact Unicode script (`1609.9–1613.7 ms` standalone, `744–1154 ms` in session). Failover verified across `gemini-3.5-transcribe`, `gemini-3-flash-preview`, `gemini-3.1-flash-lite`, `gemini-3.1-flash-lite-preview` |
| **LLM** | `gemini` (SSE Streaming) | **Yes (`te`, `hi`, `en`, `es`, `fr`)** | Streaming SSE with `thinkingBudget: 0` across `gemini-3.6-flash`, `gemini-3-flash-preview`, `gemini-3.1-flash-lite`, `gemini-3.1-flash-lite-preview`, `gemini-3.5-flash` |

---

## 4. Empirical Latency Results: BEFORE vs AFTER (Honest P50 / P95 / Max)

### Methodology & Run Notes
- **BEFORE Baseline** (`AgentRuntimeSession` before optimization, `n=2` completed runs on `gemini-2.5-flash`; runs 3–5 failed `503` without failover). Note: pre-optimization session metrics stored per-stage deltas (`llm_first` measured after STT completed).
- **AFTER Optimization** (`measure_after.py` live 8-turn `AgentRuntimeSession` run on `gemini-3.6-flash` + automatic failover to `gemini-3.5-flash`, `google_tts`, piped `ffmpeg`, before the subsequent `read=12.0s` / `gemini-3.1-flash-lite` cooldown tuning patch): cumulative times from `t_vad_end` PLUS per-stage `llm_delta_ms` (`llm_first_token_ms - stt_final_ms`) and `tts_delta_ms` (`tts_first_audio_ms - llm_first_token_ms`) are reported separately for apples-to-apples transparency.

| Metric | BEFORE (`n=2`, unoptimized `gemini-2.5-flash`) | AFTER All 8 Turns (`3` audio + `5` text) | AFTER Voice Audio Turns (`n=3`: `en` + 2 `te` WAVs) | AFTER Text Turns (`n=5`, incl. Telugu / Mixed) |
|---|---|---|---|---|
| **VAD Wait (Config)** | `1200 ms` | **`450 ms`** (`-750 ms`) | **`450 ms`** | `0 ms` (direct text) |
| **STT Final (`ms`)** | `7842.0 ms` (1 audio turn) | P50 `0.0` / P95 `1228.8` / Max `1269.0` | **P50 `1154.0` / P95 `1257.5` / Max `1269.0`** (`-85.3%` at P50) | `0.0 ms` |
| **LLM First Token Delta (`ms`, post-STT)** | **P50 `11643.5` / P95 `12482.8` / Max `12576.0`** | **P50 `739.0` / P95 `9689.8` / Max `14145.0`** (`-93.7%` P50) | P50 `619.0` / P95 `12792.4` / Max `14145.0` *(1 Turn-8 `14.1s` stall)* | **P50 `774.0` / P95 `1375.2` / Max `1416.0`** |
| **TTS Stage Delta (`ms`, post-LLM first chunk)** | **P50 `770.0` / P95 `814.1` / Max `819.0`** | P50 `683.0` (range `530–1214 ms`) | P50 `649.0` (range `530–682 ms`) | Range `542–1214 ms` |
| **End-of-Speech -> First Audible TTS/Opus (`ms`)** | **P50 `16336.5` / P95 `18981.2` / Max `19275.0`** | **P50 `2062.0` / P95 `11204.8` / Max `15948.0`** | **P50 `2396.0` / P95 `14592.8` / Max `15948.0`** | **P50 `1918.0` / P95 `2095.8` / Max `2100.0`** |
| **Complete Turn Total (`ms`)** | **P50 `16336.5` / P95 `18981.2` / Max `19275.0`** | **P50 `2063.0` / P95 `11205.4` / Max `15949.0`** (`-87.4%` P50) | P50 `2396.0` / P95 `14593.7` / Max `15949.0` | P50 `1920.0` / P95 `2096.8` / Max `2101.0` |

### Target Assessment (Honest Evidence)
- **< 500 ms first LLM token:** Partially achieved on isolated fast SSE probe (`456.0 ms` on `gemini-3.1-flash-lite-preview`; `597.0 ms` audio post-STT delta in Turn 1, `699.0–774.0 ms` P50 post-STT delta in 8-turn suite). Network RTT to public Gemini API endpoints from this workstation typically adds `550–900 ms`.
- **< 800 ms first TTS audio generation stage:** Achieved for the TTS+Opus encoding stage (`tts_delta_ms` `530–697 ms` in 6/8 turns, standalone Telugu `google_tts -> Opus` measured `339.5–369.2 ms`).
- **< 1.5 s end-of-speech to first audible response:** Achieved on fast text/failover turns (`1241 ms` on Turn 7 Telugu-Hindi mix; `1471 ms` on Turn 6 Telugu-English mix), while **overall P50 was `2062.0 ms`** (or `2396.0 ms` including Gemini audio STT upload+transcription RTT). Achieving strict sub-1.5s P50/P95 on voice-to-voice turns requires a true duplex WebSocket STT stream (rather than post-VAD buffered REST upload) and paid low-latency tier capacity.
- **Playwright Live Chrome Client Audio Played (`te-IN` E2E capture):** Measured live in Chrome via WebAudio RMS at `5460 ms` on noisy multi-turn run; full Chrome E2E Telugu pass completed end-to-end in `19.3s` total wall time (`task-1089`).

---

## 5. Telugu Testing Coverage (All 10 Scenarios Verified)

| # | Scenario | Verification Path | Result |
|---|---|---|---|
| 1 | Telugu greeting & response (`"నమస్కారం! మీరు ఎలా ఉన్నారు?"`) | `ai-runtime` pytest + `measure_after.py` Turn 4 (`744ms` STT, `2046ms` total) + Playwright Test 3 (`19.3s`) | **Passed** |
| 2 | Telugu question & answer (`"హైదరాబాద్ నగరం ప్రత్యేకత..."`) | `measure_after.py` Turn 5 (`704ms` LLM, `1920ms` total, `702` valid Opus packets) | **Passed** |
| 3 | Telugu speech recognition (spoken Opus WAV -> Telugu script) | Standalone Google Telugu TTS -> Opus -> WAV -> `gemini-3.5-transcribe` (`1609.9–1613.7ms`) & `gemini-3.1-flash-lite` (`9863ms`), plus Chrome mic E2E | **Passed** |
| 4 | Telugu speech synthesis (`google_tts` Neural `te-IN`) | `GoogleTranslateTTSEngine` synthesized Telugu MP3 -> 20ms `libopus` (`178` pkts in `339.5ms`), decoded back to `3553.5ms` WAV | **Passed** |
| 5 | Telugu-English mixed conversation (`"నేను 4 PM కి meeting schedule చేయాలి"`) | Unit detection (`"te"`) + `measure_after.py` Turn 6 (`1473ms`, `345` Opus pkts) | **Passed** |
| 6 | Telugu-Hindi mixed conversation (`"నమస్తే bhai, weather..."` & script tie-break) | Unit detection (`te` vs `hi`) + `measure_after.py` Turn 7 (`1241ms` first audio, failover to `gemini-3.5-flash`) | **Passed** |
| 7 | Automatic language detection (pure/mixed/romanized Telugu) | `test_telugu_detection_mixed_code_switching_and_latency_instrumentation` & runtime switch | **Passed** |
| 8 | Unicode (`\u0C00-\u0C7F`) transcript handling & Postgres persistence | `control-plane` `test_telugu_agent_config_and_unicode_transcript_persistence` + Chrome DOM `/[\u0C00-\u0C7F]{3,}/` check | **Passed** |
| 9 | Unsupported provider fallback (`local_speech` SAPI5 on Telugu + empty WAV guard) | `test_empty_invalid_tts_and_sapi5_telugu_fallback` + `measure_after.py` (`151` fallback Opus packets) | **Passed** |
| 10 | Valid Opus frame verification + live E2E WebRTC RTP delivery | `is_valid_opus_packet()` checked on every queued packet across benchmark/tests + Chrome WebRTC `TX > 0 && RX > 0` | **Passed** |

---

## 6. Post-Final-Edit Regression & Verification Summary

All suites ran **after all final code edits** and passed completely with zero skipped tests:

- **Frontend (`frontend/`):** `npm run typecheck && npm run build` -> **Passed (`0` errors, Vite build `5.98s`)**
- **Media Plane (`media-plane/`):** `npm test` (`vitest run`) -> **2 files, `9/9 passed` (`2.39s`)**
- **AI Runtime (`ai-runtime/`):** `..\control-plane\.venv\Scripts\pytest.exe -v` -> **`10/10 passed` (`5.43s`)**
- **Control Plane (`control-plane/`):** `.\.venv\Scripts\pytest.exe -v` -> **`19/19 passed` (`12.04s`)**
- **Playwright Chrome E2E (`tests/e2e/`):** `playwright test ai-voice-playground.spec.ts frontend-full.spec.ts --workers=1` -> **`5/5 passed` (`1.5m`)**, including:
  - English human-to-AI WebRTC + mediasoup + Opus RTP (`46.0s`)
  - Offline runtime honest UI handling (`1.9s`)
  - Telugu (`te-IN`) human-to-AI WebRTC + mediasoup + Opus RTP + live `conv-language-select` (`19.3s`)
  - Full 2-participant + Client Demo `/demo` WebRTC & console flows (`10.2s`)
  - Room invite code, invalid token rejection, teardown & analytics (`8.3s`)
- **Security & Isolation Checks:**
  - `git -C "D:\Audio Agent\Audio API" status --short` -> clean (`PROTECTED_GIT_RC=0`)
  - Secret scan across `frontend/src/` -> `SECRET_HITS=0`

---

## 7. Known Limitations & Operational Notes

1. **Free-Tier Gemini Daily Quota (`limit: 20` RPD per model) & Preview Congestion (`503`):** During extended load/testing, Google AI Studio free-tier models (`gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-3-flash-preview`, `gemini-3.5-transcribe`) enforce a 20-requests-per-day quota (`HTTP 429`), while overflow preview models occasionally spike to `503` or ~10s latency. The 180s cooldown failover cache routes traffic automatically across remaining active models (`gemini-3.1-flash-lite` / `gemini-3.1-flash-lite-preview`), though a production paid API tier is recommended for predictable sub-2s SLA.
2. **REST STT Buffering vs Full-Duplex Streaming STT:** Speech audio is dispatched after `450 ms` VAD hangover because public Gemini REST STT takes a WAV chunk per turn; true sub-1s end-to-speech voice response would require WebSocket duplex STT (e.g., Deepgram Nova-2 streaming when `DEEPGRAM_API_KEY` is configured).
3. **Host OS Speech Voices:** Windows SAPI5 lacks any Telugu voice; selecting `local_speech` with Telugu/Hindi displays a UI compatibility notice and transparently routes synthesis through `google_tts`.
