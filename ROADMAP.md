# YourVideo Roadmap

## Completed Foundation (Current Release)
- Independent YourVideo identity, config, database naming (`yourvideo`), Redis prefix (`yvid:*`), and API key prefixes (`yvid_live_*`).
- `MediaProvider` abstraction and official `LiveKitMediaProvider` (`livekit-api` 2.1.0) + explicit `MockMediaProvider`.
- Alembic migration `0006_yourvideo_livekit` extending `0001`–`0005` non-destructively.
- Audio/video/screen-share room lifecycle, unified permission model mapped to least-privilege LiveKit `VideoGrants`, opaque anonymous identities, PII rejection in aliases, token revocation with provider disconnect, kick & ban flows.
- Inbound LiveKit webhook ingestion (`POST /v1/webhooks/livekit`) with official JWT + SHA-256 verification and idempotency ledger (`provider_webhook_events`).
- LiveKit-aware non-destructive reconciliation engine.
- `@yourvideo/client-sdk` migrated from `mediasoup-client` to `livekit-client`.
- Both React apps (`frontend/` developer console and `playground/` developer playground) migrated to LiveKit with zero `mediasoup` dependencies.
- Windows local scripts, Docker Compose, and Caddy staging config updated for LiveKit Cloud.

## Next Milestones
1. **External Verification with LiveKit Cloud & PostgreSQL 16 + Redis 7/8:** Run `alembic upgrade head/downgrade -1/upgrade head`, `test_livekit_cloud_integration.py`, and real multi-browser A/V/screen-share Playwright E2E tests.
2. **LiveKit-Native AI Participant Adapter:** Replace legacy `ai-runtime/app/{opus_rtp.py,rtp_audio.py}` with a LiveKit Python RTC / Agents participant worker so AI agents join LiveKit Cloud rooms directly.
3. **Egress / Recording & Transcription:** Integrate LiveKit Egress for optional room recording with per-project consent policies and metering.
4. **LiveKit SIP Integration:** Implement a concrete `LiveKitSIPTelephonyAdapter` fulfilling `control-plane/app/adapters/telephony.py`.
5. **Cleanup of Retired Legacy Files:** Remove deprecated `media-plane/` and `infra/coturn/` directories once audit archive sign-off is complete.
6. **CI Pipeline & Code Splitting:** Restore `.github/workflows/ci.yml` for YourVideo (Python, SDK, frontend, playground, Compose validation) and split large Vite chunks.
