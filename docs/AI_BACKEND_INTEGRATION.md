# YourVoice AI Backend Inspection & Integration Architecture

**Date:** 2026-12-08  
**Workspace:** `D:\Audio Agent\Audio API - Frontend`

---

## 1. Existing Backend Inspection Summary

### Control Plane (`control-plane/app/routers/agents.py`, `app/schemas.py`)
- Existing endpoints:
  - `POST /v1/agents/start`
  - `POST /v1/agents/stop`
  - `GET /v1/agents`
  - `PATCH /v1/agents/{agent_id}`
  - `GET /v1/agents/{agent_id}/transcripts`
  - `POST /v1/agents/{agent_id}/turn`
  - `POST /internal/v1/agents/{agent_id}/telemetry`
- Existing `AgentConfigPayload` supported only `stt_provider: ^(mock|deepgram|openai)$`, `llm_provider: ^(mock|openai)$`, `tts_provider: ^(mock|elevenlabs|openai)$`, with no `gemini` provider, no `model` selection field, no `barge_in_enabled`, no `context_window_turns`, and no `GET /v1/agents/providers` capability endpoint.
- Previously, `POST /v1/agents/start` still marked `AgentSession.status = "active"` even if `ai-runtime` (`:8010`) was unreachable.

### Media Plane (`media-plane/src/media/aiBridge.ts`, `src/media/roomManager.ts`, `src/index.ts`)
- `AIMediaBridge` creates paired `PlainTransport`s per AI participant:
  - `egressTransport`: consumes all human audio producers in the room and streams RTP/Opus UDP packets to `ai-runtime`.
  - `ingestTransport`: accepts RTP/Opus UDP packets (`PT=111`, `48000Hz`, 2ch, `ssrc=22222222`) from `ai-runtime` and publishes them as a live mediasoup `Producer` (`audio`) to all browsers in the room.
- Missing: An internal broadcast route for `ai-runtime` to push real-time `agent.state`, `agent.transcript`, and `agent.usage` events to WebSocket peers in the room.

### AI Runtime (`ai-runtime/app/`)
- Not launched by `infra/scripts/start-local.ps1`.
- Contained `Mock*`, `OpenAI*`, `Deepgram*`, and `ElevenLabs*` adapters, with **no Gemini support**.
- `RtpMediaEndpoint` incremented incoming packet counters and triggered barge-in activity callbacks, but did **not** parse RFC 3550 RTP headers/extensions, decode incoming Opus audio into WAV for STT, run VAD end-of-utterance turn triggering, or encode TTS audio into paced 20ms Opus RTP packets (`MockTTSEngine` previously emitted raw UTF-8 text chunks instead of valid Opus frames).

---

## 2. Implemented Backend Integration Extensions

All changes are isolated inside `D:\Audio Agent\Audio API - Frontend`:

1. **AI Runtime Service Lifecycle (`infra/scripts/start-local.ps1`, `stop-local.ps1`)**:
   - Launches `ai-runtime` on `127.0.0.1:8010` alongside PostgreSQL, Redis, Control Plane, and Media Plane, and terminates it cleanly on stop.
2. **Gemini & Local Neural Speech Provider Abstraction (`ai-runtime/app/config.py`, `providers.py`)**:
   - Reads server-side `GEMINI_API_KEY` (never exposed to browser).
   - Implements `GeminiSTTEngine` (`gemini-2.5-flash` audio input transcription), `GeminiLLMResponder` (`gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-pro` with conversation history and `book_appointment` tool calling), `LocalSpeechTTSEngine` (Windows SAPI5 WAV -> Opus RTP), and `GeminiTTSEngine` (`gemini-2.5-flash-preview-tts` PCM -> Opus RTP).
   - `GET /internal/v1/providers` reports exact supported providers, models, voices, and boolean server credential availability.
3. **Real Opus RTP Audio Loop & VAD (`ai-runtime/app/opus_rtp.py`, `rtp_audio.py`, `pipeline.py`)**:
   - Parses full RFC 3550 RTP packets (including `CC`, `X` header extensions, and `P` padding) from `egressTransport`.
   - Buffers active human Opus packets, detects speech start (`listening` / barge-in `interrupted`) and end-of-utterance silence (`thinking`), decodes Opus -> WAV via `ffmpeg`, runs STT -> LLM -> TTS, and streams paced 20ms `libopus` RTP packets back into `ingestTransport` (`speaking` -> `connected`).
4. **Real-Time AI Events over Media Plane WS (`media-plane/src/index.ts`, `wsServer.ts`)**:
   - Added `POST /internal/rooms/:id/ai-events` (`X-Internal-Secret`) which broadcasts `agent.state`, `agent.transcript`, and `agent.usage` messages to WebSocket clients in the room.
5. **Control Plane Agent API Parity (`control-plane/app/schemas.py`, `app/routers/agents.py`)**:
   - Added `GET /v1/agents/providers` to surface live `ai-runtime` availability, supported providers, models, and voices.
   - Added `GET /v1/agents/{agent_id}/status` and `POST /v1/agents/{agent_id}/interrupt` to inspect runtime status and trigger immediate server-side barge-in.
   - Added `GET /internal/v1/sessions/{agent_id}` and `POST /internal/v1/sessions/{agent_id}/audio-turn` on `ai-runtime`.
   - Extended `AgentConfigPayload` & `AgentUpdateRequest` with `gemini`, `local_speech`, `gemini_tts`, `model`, `barge_in_enabled`, and `context_window_turns`.
   - Enforced honest `503` failure in `POST /v1/agents/start` when non-mock AI providers are requested while `ai-runtime` is unreachable.

## 3. Lifecycle State Mapping
- `ai-runtime` emits authentic `agent.state` transitions over `POST /internal/rooms/:id/ai-events` -> Media Plane WebSocket:
  - `connecting` -> `connected` -> `listening` -> `thinking` -> `speaking` -> `listening` (or `interrupted`, `disconnected`, `failed`).
- Playback returns queued 20ms `libopus` RTP packets (`PT=111`, `48000Hz`, 2ch, `ssrc=22222222`) into `AIMediaBridge.ingestTransport`, which mediasoup forwards directly to all human WebRTC consumers in the room.
