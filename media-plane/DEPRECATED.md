# DEPRECATED — Legacy YourVoice Media Plane (`mediasoup` SFU)

> **Status: Retired / Not Used by YourVideo**

This directory was inherited from the **YourVoice** repository (self-hosted `mediasoup` SFU + custom WebSocket v1 signaling).

**YourVideo uses LiveKit Cloud** via:
- `control-plane/app/adapters/media_provider.py`
- `control-plane/app/adapters/livekit.py` (`livekit-api` Python Server SDK)
- `sdk/` (`@yourvideo/client-sdk`, powered by `livekit-client`)
- `frontend/` (Developer Console, powered by `livekit-client`)
- `playground/` (Developer Playground, powered by `@yourvideo/client-sdk`)

Nothing in YourVideo's active backend, SDK, frontend, playground, Docker Compose, or Windows local scripts depends on `media-plane/` or `infra/coturn/`.

This directory is retained temporarily solely as an audit reference before final repository cleanup.
