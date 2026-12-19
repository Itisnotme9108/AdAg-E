# YourVoice Development Roadmap

## Phase 1 — Core Audio-Only Infrastructure (Completed Today)
- Control Plane API (FastAPI, PostgreSQL 10-table schema, Alembic, Redis)
- Project isolation, API keys, signed room tokens, server-authoritative permissions
- Self-hosted mediasoup SFU (Opus 48kHz audio-only, DTLS-SRTP, WebSocket signaling v1.0)
- `@yourvoice/client-sdk` TypeScript WebRTC client SDK
- React Audio Testing Playground & multi-browser Playwright WebRTC verification

## Phase 2 — Production Hardening & Observability
- Prometheus `/metrics` exporter & OpenTelemetry distributed tracing across Control/Media planes
- Multi-worker mediasoup pipe-transport routing for rooms exceeding single-worker capacity
- Automated TURN relay (`coturn`) deployment on Linux/Kubernetes with public ICE probing
- Webhook notifications (`room.started`, `participant.joined`, `participant.left`, `room.closed`)

## Phase 3 — AI Voice Agent Runtime (Using `AbstractAIParticipant` & `AIMediaBridge`)
- Standalone AI Media Bridge service connecting to mediasoup `PlainTransport` (RTP/Opus)
- Streaming VAD + STT ingestion -> LLM turn orchestration -> low-latency streaming TTS back into room
- Multilingual speech pipeline and barge-in / interruption handling

## Phase 4 — Authorized Telephony & SIP Integration (Using `TelephonyAdapter`)
- Asterisk / FreeSWITCH SIP trunk adapter implementing `TelephonyAdapter`
- Inbound & outbound carrier-authorized PSTN calls bridged into YourVoice rooms
- E.164 verified caller ID policies and compliance controls

## Phase 5 — Recording, Transcription & Billing
- Opt-in, consent-flagged server-side Opus/WAV recording via mediasoup `PlainTransport`
- Post-call & real-time transcription pipelines
- Usage-based billing aggregation from `usage_records`
