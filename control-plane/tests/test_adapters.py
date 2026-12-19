from __future__ import annotations

import base64
import hashlib
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import jwt
import pytest
from livekit.protocol import models as lk_models

from app.adapters.ai_participant import AIParticipantConfig, AudioFrame
from app.adapters.livekit import (
    LiveKitMediaProvider,
    MockMediaProvider,
    build_livekit_participant_permission,
    build_livekit_video_grants,
)
from app.adapters.media_provider import (
    MediaProviderAuthError,
    MediaProviderConfigError,
    MediaProviderError,
    MediaProviderUnavailableError,
    ProviderPermissions,
)
from app.adapters.telephony import MockTelephonyAdapter, TelephonyCallStatus


class _FakeRoomService:
    def __init__(self) -> None:
        self.create_room = AsyncMock(
            return_value=SimpleNamespace(
                name="yv_proj_room1",
                sid="RM_123",
                max_participants=20,
                empty_timeout=300,
                num_participants=0,
                num_publishers=0,
                metadata="",
            )
        )
        self.list_rooms = AsyncMock(
            return_value=SimpleNamespace(
                rooms=[
                    SimpleNamespace(
                        name="yv_proj_room1",
                        sid="RM_123",
                        max_participants=20,
                        empty_timeout=300,
                        num_participants=2,
                        num_publishers=1,
                        metadata="",
                    )
                ]
            )
        )
        self.delete_room = AsyncMock(return_value=SimpleNamespace())
        self.list_participants = AsyncMock(
            return_value=SimpleNamespace(
                participants=[
                    SimpleNamespace(
                        identity="p_abc123",
                        sid="PA_1",
                        name="Guest",
                        state=1,
                        is_publisher=True,
                        tracks=[
                            SimpleNamespace(source=lk_models.TrackSource.MICROPHONE),
                            SimpleNamespace(source=lk_models.TrackSource.CAMERA),
                        ],
                        joined_at_ms=int(time.time() * 1000),
                    )
                ]
            )
        )
        self.remove_participant = AsyncMock(return_value=SimpleNamespace())
        self.update_participant = AsyncMock(
            return_value=SimpleNamespace(
                identity="p_abc123",
                sid="PA_1",
                name="Guest",
                state=1,
                is_publisher=False,
                tracks=[],
                joined_at_ms=int(time.time() * 1000),
            )
        )


class _FakeLiveKitAPI:
    def __init__(self, room_service: _FakeRoomService) -> None:
        self.room = room_service
        self.closed = False

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.asyncio
async def test_mock_telephony_adapter_marks_simulated() -> None:
    adapter = MockTelephonyAdapter()
    call = await adapter.originate_call(
        project_id="proj_1",
        room_id="room_1",
        sip_uri="sip:1001@livekit-sip.local",
        caller_id="+15550100",
    )
    assert call.simulated is True
    assert call.status == TelephonyCallStatus.INITIATED
    attached = await adapter.attach_to_room(call_id=call.call_id, room_id="room_1")
    assert attached.status == TelephonyCallStatus.CONNECTED
    ended = await adapter.terminate_call(call_id=call.call_id)
    assert ended.status == TelephonyCallStatus.DISCONNECTED


def test_ai_participant_dataclasses() -> None:
    cfg = AIParticipantConfig(room_id="room_1", participant_id="ai_1")
    frame = AudioFrame(sample_rate=48000, channels=1, payload=b"\x00\x01")
    assert cfg.display_name == "YourVideo AI Agent"
    assert frame.codec == "pcm16"


def test_livekit_video_grants_least_privilege() -> None:
    perms = ProviderPermissions(
        can_join=True,
        can_publish=True,
        can_publish_audio=True,
        can_publish_video=True,
        can_share_screen=False,
        can_subscribe=True,
        can_disconnect_participants=True,
        can_manage_room=True,
    )
    grants = build_livekit_video_grants("yv_room_1", perms)
    assert grants.room_join is True
    assert grants.room == "yv_room_1"
    assert grants.can_publish is True
    assert grants.can_subscribe is True
    assert grants.can_publish_sources == ["microphone", "camera"]
    assert grants.can_publish_data is False
    assert grants.can_update_own_metadata is False
    # Never confer room_admin JWT privilege to clients
    assert grants.room_admin is False
    assert grants.room_create is False

    # Viewer-only with no publish sources forces can_publish=False
    viewer_grants = build_livekit_video_grants(
        "yv_room_1",
        ProviderPermissions(
            can_join=True,
            can_publish=True,
            can_publish_audio=False,
            can_publish_video=False,
            can_share_screen=False,
            can_subscribe=True,
        ),
    )
    assert viewer_grants.can_publish is False
    assert viewer_grants.can_publish_sources == []

    # Without can_join, minting fails explicitly
    with pytest.raises(MediaProviderError):
        build_livekit_video_grants("yv_room_1", ProviderPermissions(can_join=False))


def test_livekit_participant_permission_protobuf() -> None:
    lk_perm = build_livekit_participant_permission(
        ProviderPermissions(
            can_publish=True,
            can_publish_audio=True,
            can_publish_video=False,
            can_share_screen=True,
            can_subscribe=True,
        )
    )
    assert lk_perm.can_publish is True
    assert lk_perm.can_subscribe is True
    assert lk_perm.can_update_metadata is False
    assert lk_models.TrackSource.MICROPHONE in lk_perm.can_publish_sources
    assert lk_models.TrackSource.SCREEN_SHARE in lk_perm.can_publish_sources
    assert lk_models.TrackSource.CAMERA not in lk_perm.can_publish_sources


@pytest.mark.asyncio
async def test_livekit_adapter_room_lifecycle_and_cleanup() -> None:
    fake_room = _FakeRoomService()
    created_clients: list[_FakeLiveKitAPI] = []

    def _factory(_url: str, _key: str, _secret: str) -> _FakeLiveKitAPI:
        c = _FakeLiveKitAPI(fake_room)
        created_clients.append(c)
        return c

    provider = LiveKitMediaProvider(
        url="wss://test.livekit.cloud",
        api_key="APIkeyTest123",
        api_secret="super-secret-livekit-signing-key-32chars",
        api_factory=_factory,
    )

    room = await provider.create_or_ensure_room(room_name="yv_proj_room1", max_participants=20)
    assert room.name == "yv_proj_room1"
    assert room.sid == "RM_123"
    assert room.simulated is False

    fetched = await provider.get_room(room_name="yv_proj_room1")
    assert fetched is not None and fetched.num_participants == 2

    parts = await provider.list_participants(room_name="yv_proj_room1")
    assert len(parts) == 1
    assert parts[0].published_sources == ["microphone", "camera"]

    updated = await provider.update_participant_permissions(
        room_name="yv_proj_room1",
        identity="p_abc123",
        permissions=ProviderPermissions(can_publish=False, can_subscribe=True),
    )
    assert updated is not None and updated.is_publisher is False

    removed = await provider.remove_participant(room_name="yv_proj_room1", identity="p_abc123")
    assert removed is True

    closed = await provider.close_room(room_name="yv_proj_room1")
    assert closed is True

    health = await provider.health_check()
    assert health.ok is True
    assert health.simulated is False
    assert all(c.closed for c in created_clients)


def test_livekit_adapter_token_and_webhook_verification() -> None:
    secret = "super-secret-livekit-signing-key-32chars"
    key = "APIkeyTest123"
    provider = LiveKitMediaProvider(
        url="wss://test.livekit.cloud",
        api_key=key,
        api_secret=secret,
    )

    tok_res = provider.create_participant_token(
        room_name="yv_room_42",
        identity="p_opaque_123",
        display_name="Guest Alias",
        permissions=ProviderPermissions(
            can_join=True,
            can_publish=True,
            can_publish_audio=True,
            can_publish_video=True,
            can_share_screen=True,
            can_subscribe=True,
        ),
        ttl_seconds=600,
    )
    assert tok_res.simulated is False
    assert tok_res.provider_url == "wss://test.livekit.cloud"
    decoded = jwt.decode(tok_res.token, secret, algorithms=["HS256"])
    assert decoded["sub"] == "p_opaque_123"
    assert decoded["name"] == "Guest Alias"
    assert decoded["video"]["room"] == "yv_room_42"
    assert decoded["video"]["roomJoin"] is True
    assert "screen_share" in decoded["video"]["canPublishSources"]
    assert decoded["exp"] - decoded["nbf"] <= 605

    # Valid LiveKit webhook verification (exact SHA-256 body hash + HS256 JWT)
    body = json.dumps(
        {
            "event": "participant_joined",
            "id": "EV_lk_1",
            "createdAt": int(time.time()),
            "room": {"sid": "RM_1", "name": "yv_room_42"},
            "participant": {"sid": "PA_1", "identity": "p_opaque_123", "name": "Guest Alias"},
        }
    )
    sha = base64.b64encode(hashlib.sha256(body.encode("utf-8")).digest()).decode("ascii")
    auth_jwt = jwt.encode(
        {"iss": key, "iat": int(time.time()), "exp": int(time.time()) + 300, "sha256": sha},
        secret,
        algorithm="HS256",
    )
    verified = provider.verify_webhook(raw_body=body, auth_header=f"Bearer {auth_jwt}")
    assert verified.event_id == "EV_lk_1"
    assert verified.canonical_event == "participant.joined"
    assert verified.participant_identity == "p_opaque_123"

    # Tampered body rejected
    with pytest.raises(MediaProviderAuthError):
        provider.verify_webhook(raw_body=body + " ", auth_header=auth_jwt)

    # Wrong key/secret rejected
    bad_jwt = jwt.encode({"iss": key, "exp": int(time.time()) + 300, "sha256": sha}, "wrong-secret-01234567890123456789", algorithm="HS256")
    with pytest.raises(MediaProviderAuthError):
        provider.verify_webhook(raw_body=body, auth_header=bad_jwt)


@pytest.mark.asyncio
async def test_livekit_adapter_missing_credentials_and_errors() -> None:
    unconfigured = LiveKitMediaProvider(url="", api_key="", api_secret="")
    status = await unconfigured.health_check()
    assert status.configured is False
    assert status.ok is False
    with pytest.raises(MediaProviderConfigError):
        await unconfigured.create_or_ensure_room(room_name="r1", max_participants=4)

    class _DownClient:
        room = SimpleNamespace(list_rooms=AsyncMock(side_effect=TimeoutError("boom")))

        async def aclose(self) -> None:
            return None

    down = LiveKitMediaProvider(
        url="wss://test.livekit.cloud",
        api_key="APIkeyTest123",
        api_secret="super-secret-livekit-signing-key-32chars",
        api_factory=lambda *_: _DownClient(),
    )
    with pytest.raises(MediaProviderUnavailableError):
        await down.get_room(room_name="r1")


def test_mock_provider_marks_simulated() -> None:
    mock = MockMediaProvider(signing_secret="test-secret-012345678901234567890")
    tok = mock.create_participant_token(
        room_name="yv_test",
        identity="p_1",
        display_name="Alice",
        permissions=ProviderPermissions(),
        ttl_seconds=300,
    )
    assert tok.simulated is True
    assert tok.provider_url == "mock://localhost"
