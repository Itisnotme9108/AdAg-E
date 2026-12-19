"""Real LiveKit Cloud integration test (ONLY runs when LIVEKIT_* env vars are set).

Usage:
    $env:LIVEKIT_URL="wss://<project>.livekit.cloud"
    $env:LIVEKIT_API_KEY="<key>"
    $env:LIVEKIT_API_SECRET="<secret>"
    pytest tests/test_livekit_cloud_integration.py -v
"""
from __future__ import annotations

import os
import uuid

import pytest

from app.adapters.livekit import LiveKitMediaProvider
from app.adapters.media_provider import ProviderPermissions

_URL = (
    os.environ.get("YOURVIDEO_INTEG_LIVEKIT_URL") or os.environ.get("LIVEKIT_URL", "")
).strip()
_KEY = (
    os.environ.get("YOURVIDEO_INTEG_LIVEKIT_API_KEY") or os.environ.get("LIVEKIT_API_KEY", "")
).strip()
_SECRET = (
    os.environ.get("YOURVIDEO_INTEG_LIVEKIT_API_SECRET")
    or os.environ.get("LIVEKIT_API_SECRET", "")
).strip()

pytestmark = pytest.mark.skipif(
    not (_URL and _KEY and _SECRET),
    reason="Real LiveKit Cloud credentials (LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET) not configured",
)


@pytest.mark.asyncio
async def test_livekit_cloud_room_lifecycle_and_token() -> None:
    provider = LiveKitMediaProvider(url=_URL, api_key=_KEY, api_secret=_SECRET)
    room_name = f"yv_integ_{uuid.uuid4().hex[:12]}"

    health = await provider.health_check()
    assert health.ok is True
    assert health.simulated is False

    try:
        created = await provider.create_or_ensure_room(room_name=room_name, max_participants=4)
        assert created.name == room_name

        fetched = await provider.get_room(room_name=room_name)
        assert fetched is not None
        assert fetched.name == room_name

        tok = provider.create_participant_token(
            room_name=room_name,
            identity=f"p_{uuid.uuid4().hex[:12]}",
            display_name="Integration Probe",
            permissions=ProviderPermissions(
                can_join=True,
                can_publish=True,
                can_publish_audio=True,
                can_publish_video=True,
                can_share_screen=False,
                can_subscribe=True,
            ),
            ttl_seconds=120,
        )
        assert tok.token and tok.simulated is False
    finally:
        await provider.close_room(room_name=room_name)
