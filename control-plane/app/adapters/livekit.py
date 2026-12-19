"""Official LiveKit Cloud adapter plus explicit MockMediaProvider for offline dev/testing."""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

import aiohttp
import jwt
from livekit import api as lk_api
from livekit.protocol import models as lk_models

from app.adapters.media_provider import (
    MediaProvider,
    MediaProviderAuthError,
    MediaProviderConfigError,
    MediaProviderError,
    MediaProviderUnavailableError,
    ProviderHealthStatus,
    ProviderParticipant,
    ProviderPermissions,
    ProviderRoom,
    ProviderTokenResult,
    ProviderWebhookEvent,
)
from app.config import Settings, get_settings

logger = logging.getLogger("yourvideo.adapters.livekit")

# Mapping from LiveKit TrackSource enum values to canonical YourVideo source names
_TRACK_SOURCE_TO_NAME: dict[int, str] = {
    lk_models.TrackSource.CAMERA: "camera",
    lk_models.TrackSource.MICROPHONE: "microphone",
    lk_models.TrackSource.SCREEN_SHARE: "screen_share",
    lk_models.TrackSource.SCREEN_SHARE_AUDIO: "screen_share_audio",
}

_SOURCE_NAME_TO_ENUM: dict[str, int] = {
    "camera": lk_models.TrackSource.CAMERA,
    "microphone": lk_models.TrackSource.MICROPHONE,
    "screen_share": lk_models.TrackSource.SCREEN_SHARE,
    "screen_share_audio": lk_models.TrackSource.SCREEN_SHARE_AUDIO,
}

# Mapping from LiveKit webhook events to canonical YourVideo events
LIVEKIT_EVENT_MAP: dict[str, str] = {
    "room_started": "room.started",
    "room_finished": "room.closed",
    "participant_joined": "participant.joined",
    "participant_left": "participant.left",
    "participant_connection_aborted": "participant.left",
    "track_published": "track.published",
    "track_unpublished": "track.unpublished",
}


def build_livekit_video_grants(room_name: str, permissions: ProviderPermissions) -> lk_api.VideoGrants:
    """Explicit least-privilege mapping from YourVideo permissions to LiveKit VideoGrants.

    SECURITY:
    - Never grants `room_admin`, `room_create`, `room_list`, or `room_record` to client tokens.
    - `can_update_own_metadata` is strictly False so clients cannot inject PII or spoof metadata.
    - `can_disconnect_participants` and `can_manage_room` are enforced exclusively server-side.
    """
    if not permissions.can_join:
        raise MediaProviderError(
            "Cannot mint LiveKit token without can_join permission",
            code="permission_denied",
            status_code=403,
        )
    allowed_sources = permissions.allowed_publish_sources()
    can_publish = bool(permissions.can_publish and len(allowed_sources) > 0)
    return lk_api.VideoGrants(
        room_join=True,
        room=room_name,
        can_publish=can_publish,
        can_subscribe=bool(permissions.can_subscribe),
        can_publish_data=False,
        can_publish_sources=allowed_sources,
        can_update_own_metadata=False,
        room_admin=False,
        room_create=False,
        room_list=False,
        room_record=False,
    )


def build_livekit_participant_permission(
    permissions: ProviderPermissions,
) -> lk_models.ParticipantPermission:
    """Builds a protobuf ParticipantPermission for UpdateParticipantRequest."""
    allowed_names = permissions.allowed_publish_sources()
    can_publish = bool(permissions.can_publish and len(allowed_names) > 0)
    enum_sources = [_SOURCE_NAME_TO_ENUM[name] for name in allowed_names if name in _SOURCE_NAME_TO_ENUM]
    return lk_models.ParticipantPermission(
        can_subscribe=bool(permissions.can_subscribe),
        can_publish=can_publish,
        can_publish_data=False,
        can_publish_sources=enum_sources,
        can_update_metadata=False,
    )


def _strip_bearer(auth_header: str) -> str:
    raw = auth_header.strip()
    if raw.lower().startswith("bearer "):
        return raw[7:].strip()
    return raw


def _epoch_to_dt(ts: int | None) -> datetime | None:
    if not ts:
        return None
    if ts > 10_000_000_000:
        return datetime.fromtimestamp(ts / 1000.0, tz=timezone.utc)
    return datetime.fromtimestamp(ts, tz=timezone.utc)


def _is_not_found_twirp(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    if code is None:
        return False
    return str(code).lower().endswith("not_found") or str(code).lower() == "not_found"


class LiveKitMediaProvider(MediaProvider):
    """Production media provider backed by the official LiveKit Python Server SDK (`livekit-api`)."""

    provider_name = "livekit"
    simulated = False

    def __init__(
        self,
        *,
        url: str,
        api_key: str,
        api_secret: str,
        timeout_seconds: float = 10.0,
        api_factory: Any | None = None,
    ) -> None:
        self._url = url.strip()
        self._api_key = api_key.strip()
        self._api_secret = api_secret.strip()
        self._timeout_seconds = timeout_seconds
        self._api_factory = api_factory

    def _require_configured(self) -> None:
        if not self._url or not self._api_key or not self._api_secret:
            raise MediaProviderConfigError(
                "LiveKit credentials (LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET) are not configured"
            )

    def _create_api_client(self) -> Any:
        self._require_configured()
        if self._api_factory is not None:
            return self._api_factory(self._url, self._api_key, self._api_secret)
        return lk_api.LiveKitAPI(
            url=self._url,
            api_key=self._api_key,
            api_secret=self._api_secret,
            timeout=aiohttp.ClientTimeout(total=self._timeout_seconds),
        )

    def _wrap_provider_exception(self, op: str, exc: Exception) -> MediaProviderError:
        if isinstance(exc, MediaProviderError):
            return exc
        if isinstance(exc, (aiohttp.ClientError, TimeoutError)):
            logger.warning("LiveKit API %s unreachable: %s", op, type(exc).__name__)
            return MediaProviderUnavailableError(f"LiveKit unavailable during {op}")
        twirp_code = getattr(exc, "code", None)
        status_code = getattr(exc, "status", None)
        logger.warning("LiveKit API %s failed (type=%s code=%s)", op, type(exc).__name__, twirp_code)
        return MediaProviderError(
            f"LiveKit operation '{op}' failed",
            code=str(twirp_code) if twirp_code else "livekit_error",
            status_code=int(status_code) if isinstance(status_code, int) else None,
        )

    def _to_provider_room(self, room: Any) -> ProviderRoom:
        return ProviderRoom(
            name=str(room.name),
            sid=str(room.sid) if getattr(room, "sid", None) else None,
            max_participants=int(getattr(room, "max_participants", 0) or 0),
            empty_timeout_seconds=int(getattr(room, "empty_timeout", 0) or 0),
            num_participants=int(getattr(room, "num_participants", 0) or 0),
            num_publishers=int(getattr(room, "num_publishers", 0) or 0),
            metadata=str(getattr(room, "metadata", "") or ""),
            simulated=False,
        )

    def _to_provider_participant(self, p: Any) -> ProviderParticipant:
        sources: list[str] = []
        for track in getattr(p, "tracks", []) or []:
            src_val = getattr(track, "source", 0)
            if isinstance(src_val, int) and src_val in _TRACK_SOURCE_TO_NAME:
                name = _TRACK_SOURCE_TO_NAME[src_val]
                if name not in sources:
                    sources.append(name)
        joined_ts = getattr(p, "joined_at_ms", None) or getattr(p, "joined_at", None)
        return ProviderParticipant(
            identity=str(p.identity),
            sid=str(p.sid) if getattr(p, "sid", None) else None,
            name=str(getattr(p, "name", "") or ""),
            state=str(getattr(p, "state", "active")),
            is_publisher=bool(getattr(p, "is_publisher", False)),
            published_sources=sources,
            joined_at=_epoch_to_dt(joined_ts),
            simulated=False,
        )

    async def create_or_ensure_room(
        self,
        *,
        room_name: str,
        max_participants: int,
        empty_timeout_seconds: int = 300,
        metadata: str = "",
    ) -> ProviderRoom:
        client = self._create_api_client()
        try:
            room = await client.room.create_room(
                lk_api.CreateRoomRequest(
                    name=room_name,
                    max_participants=max_participants,
                    empty_timeout=empty_timeout_seconds,
                    metadata=metadata,
                )
            )
            return self._to_provider_room(room)
        except Exception as exc:
            raise self._wrap_provider_exception("create_room", exc) from exc
        finally:
            await client.aclose()

    async def get_room(self, *, room_name: str) -> ProviderRoom | None:
        client = self._create_api_client()
        try:
            resp = await client.room.list_rooms(lk_api.ListRoomsRequest(names=[room_name]))
            rooms = list(getattr(resp, "rooms", []) or [])
            if not rooms:
                return None
            return self._to_provider_room(rooms[0])
        except Exception as exc:
            if _is_not_found_twirp(exc):
                return None
            raise self._wrap_provider_exception("list_rooms", exc) from exc
        finally:
            await client.aclose()

    async def list_rooms(self) -> list[ProviderRoom]:
        client = self._create_api_client()
        try:
            resp = await client.room.list_rooms(lk_api.ListRoomsRequest())
            return [self._to_provider_room(r) for r in (getattr(resp, "rooms", []) or [])]
        except Exception as exc:
            raise self._wrap_provider_exception("list_rooms", exc) from exc
        finally:
            await client.aclose()

    async def close_room(self, *, room_name: str) -> bool:
        client = self._create_api_client()
        try:
            await client.room.delete_room(lk_api.DeleteRoomRequest(room=room_name))
            return True
        except Exception as exc:
            if _is_not_found_twirp(exc):
                return False
            raise self._wrap_provider_exception("delete_room", exc) from exc
        finally:
            await client.aclose()

    async def list_participants(self, *, room_name: str) -> list[ProviderParticipant]:
        client = self._create_api_client()
        try:
            resp = await client.room.list_participants(
                lk_api.ListParticipantsRequest(room=room_name)
            )
            return [self._to_provider_participant(p) for p in (getattr(resp, "participants", []) or [])]
        except Exception as exc:
            if _is_not_found_twirp(exc):
                return []
            raise self._wrap_provider_exception("list_participants", exc) from exc
        finally:
            await client.aclose()

    async def remove_participant(self, *, room_name: str, identity: str) -> bool:
        client = self._create_api_client()
        try:
            await client.room.remove_participant(
                lk_api.RoomParticipantIdentity(room=room_name, identity=identity)
            )
            return True
        except Exception as exc:
            if _is_not_found_twirp(exc):
                return False
            raise self._wrap_provider_exception("remove_participant", exc) from exc
        finally:
            await client.aclose()

    async def update_participant_permissions(
        self,
        *,
        room_name: str,
        identity: str,
        permissions: ProviderPermissions,
    ) -> ProviderParticipant | None:
        client = self._create_api_client()
        try:
            lk_perm = build_livekit_participant_permission(permissions)
            updated = await client.room.update_participant(
                lk_api.UpdateParticipantRequest(
                    room=room_name,
                    identity=identity,
                    permission=lk_perm,
                )
            )
            return self._to_provider_participant(updated)
        except Exception as exc:
            if _is_not_found_twirp(exc):
                return None
            raise self._wrap_provider_exception("update_participant", exc) from exc
        finally:
            await client.aclose()

    def create_participant_token(
        self,
        *,
        room_name: str,
        identity: str,
        display_name: str,
        permissions: ProviderPermissions,
        ttl_seconds: int,
    ) -> ProviderTokenResult:
        self._require_configured()
        grants = build_livekit_video_grants(room_name, permissions)
        now = datetime.now(timezone.utc)
        expires_at = now + timedelta(seconds=ttl_seconds)

        token_builder = (
            lk_api.AccessToken(self._api_key, self._api_secret)
            .with_identity(identity)
            .with_name(display_name)
            .with_ttl(timedelta(seconds=ttl_seconds))
            .with_grants(grants)
        )
        jwt_token = token_builder.to_jwt()

        return ProviderTokenResult(
            token=jwt_token,
            provider_url=self._url,
            provider_name=self.provider_name,
            room_name=room_name,
            identity=identity,
            expires_at=expires_at,
            grants={
                "room_join": True,
                "room": room_name,
                "can_publish": grants.can_publish,
                "can_subscribe": grants.can_subscribe,
                "can_publish_sources": list(grants.can_publish_sources or []),
                "can_publish_data": False,
                "can_update_own_metadata": False,
            },
            simulated=False,
        )

    def verify_webhook(self, *, raw_body: str, auth_header: str) -> ProviderWebhookEvent:
        self._require_configured()
        if not auth_header or not auth_header.strip():
            raise MediaProviderAuthError("Missing Authorization header on LiveKit webhook")
        token = _strip_bearer(auth_header)
        verifier = lk_api.TokenVerifier(api_key=self._api_key, api_secret=self._api_secret)
        receiver = lk_api.WebhookReceiver(verifier)
        try:
            event = receiver.receive(raw_body, token)
        except Exception as exc:
            raise MediaProviderAuthError(f"Invalid LiveKit webhook signature: {exc}") from exc

        lk_event_name = str(getattr(event, "event", "") or "")
        canonical = LIVEKIT_EVENT_MAP.get(lk_event_name)
        room = event.room if event.HasField("room") else None
        participant = event.participant if event.HasField("participant") else None
        track = event.track if event.HasField("track") else None

        track_source = None
        if track is not None:
            src_val = getattr(track, "source", 0)
            track_source = _TRACK_SOURCE_TO_NAME.get(src_val, "unknown")

        disconnect_reason = None
        if participant is not None:
            raw_reason = getattr(participant, "disconnect_reason", 0)
            if raw_reason:
                disconnect_reason = lk_models.DisconnectReason.Name(raw_reason).lower()
            elif lk_event_name == "participant_connection_aborted":
                disconnect_reason = "connection_aborted"

        event_id = str(getattr(event, "id", "") or "")
        if not event_id:
            event_id = hashlib.sha256(raw_body.encode("utf-8")).hexdigest()[:48]

        return ProviderWebhookEvent(
            event_id=event_id,
            provider_event=lk_event_name,
            canonical_event=canonical,
            room_name=str(room.name) if room and room.name else None,
            room_sid=str(room.sid) if room and room.sid else None,
            participant_identity=str(participant.identity) if participant and participant.identity else None,
            participant_sid=str(participant.sid) if participant and participant.sid else None,
            participant_name=str(participant.name) if participant and participant.name else None,
            disconnect_reason=disconnect_reason,
            track_source=track_source,
            track_type=lk_models.TrackType.Name(track.type).lower() if track is not None else None,
            track_sid=str(track.sid) if track and track.sid else None,
            created_at=_epoch_to_dt(getattr(event, "created_at", None)),
            raw_summary={
                "event": lk_event_name,
                "room_name": str(room.name) if room and room.name else None,
                "participant_sid": str(participant.sid) if participant and participant.sid else None,
                "track_source": track_source,
            },
        )

    async def health_check(self) -> ProviderHealthStatus:
        if not self._url or not self._api_key or not self._api_secret:
            return ProviderHealthStatus(
                provider_name=self.provider_name,
                configured=False,
                ok=False,
                simulated=False,
                detail="LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET must be set",
            )
        start = time.monotonic()
        client = self._create_api_client()
        try:
            resp = await client.room.list_rooms(lk_api.ListRoomsRequest())
            latency_ms = int(round((time.monotonic() - start) * 1000))
            return ProviderHealthStatus(
                provider_name=self.provider_name,
                configured=True,
                ok=True,
                simulated=False,
                latency_ms=latency_ms,
                active_room_count=len(getattr(resp, "rooms", []) or []),
                detail="LiveKit Cloud API reachable",
            )
        except Exception as exc:
            latency_ms = int(round((time.monotonic() - start) * 1000))
            status_code = getattr(exc, "status", None)
            if status_code == 401:
                detail = "LiveKit authentication failed (HTTP 401) — verify LIVEKIT_API_KEY and LIVEKIT_API_SECRET"
            else:
                detail = f"LiveKit unreachable ({type(exc).__name__})"
            return ProviderHealthStatus(
                provider_name=self.provider_name,
                configured=True,
                ok=False,
                simulated=False,
                latency_ms=latency_ms,
                detail=detail,
            )
        finally:
            await client.aclose()


class MockMediaProvider(MediaProvider):
    """Explicit development/testing media provider (NEVER enabled in staging/production).

    All rooms, participants, tokens, and health checks are explicitly marked `simulated=True`
    so no caller can confuse mocked operation with a real LiveKit Cloud connection.
    """

    provider_name = "mock"
    simulated = True

    def __init__(self, *, signing_secret: str) -> None:
        self._signing_secret = signing_secret
        self._lock = threading.Lock()
        self._rooms: dict[str, ProviderRoom] = {}
        self._participants: dict[str, dict[str, ProviderParticipant]] = {}
        self.removed_calls: list[tuple[str, str]] = []
        self.closed_calls: list[str] = []

    async def create_or_ensure_room(
        self,
        *,
        room_name: str,
        max_participants: int,
        empty_timeout_seconds: int = 300,
        metadata: str = "",
    ) -> ProviderRoom:
        with self._lock:
            existing = self._rooms.get(room_name)
            if existing is not None:
                return existing
            room = ProviderRoom(
                name=room_name,
                sid=f"RM_mock_{uuid.uuid4().hex[:10]}",
                max_participants=max_participants,
                empty_timeout_seconds=empty_timeout_seconds,
                num_participants=0,
                num_publishers=0,
                metadata=metadata,
                simulated=True,
            )
            self._rooms[room_name] = room
            self._participants.setdefault(room_name, {})
            return room

    async def get_room(self, *, room_name: str) -> ProviderRoom | None:
        with self._lock:
            return self._rooms.get(room_name)

    async def list_rooms(self) -> list[ProviderRoom]:
        with self._lock:
            return list(self._rooms.values())

    async def close_room(self, *, room_name: str) -> bool:
        with self._lock:
            self.closed_calls.append(room_name)
            existed = room_name in self._rooms
            self._rooms.pop(room_name, None)
            self._participants.pop(room_name, None)
            return existed

    async def list_participants(self, *, room_name: str) -> list[ProviderParticipant]:
        with self._lock:
            return list(self._participants.get(room_name, {}).values())

    async def remove_participant(self, *, room_name: str, identity: str) -> bool:
        with self._lock:
            self.removed_calls.append((room_name, identity))
            room_parts = self._participants.get(room_name)
            if not room_parts or identity not in room_parts:
                return False
            room_parts.pop(identity, None)
            return True

    async def update_participant_permissions(
        self,
        *,
        room_name: str,
        identity: str,
        permissions: ProviderPermissions,
    ) -> ProviderParticipant | None:
        with self._lock:
            room_parts = self._participants.get(room_name, {})
            existing = room_parts.get(identity)
            if existing is None:
                return None
            updated = ProviderParticipant(
                identity=existing.identity,
                sid=existing.sid,
                name=existing.name,
                state=existing.state,
                is_publisher=bool(permissions.can_publish and permissions.allowed_publish_sources()),
                published_sources=existing.published_sources,
                joined_at=existing.joined_at,
                simulated=True,
            )
            room_parts[identity] = updated
            return updated

    def seed_participant(
        self,
        *,
        room_name: str,
        identity: str,
        name: str = "Simulated Guest",
        sid: str | None = None,
        published_sources: list[str] | None = None,
    ) -> ProviderParticipant:
        """Test helper to simulate an active participant connected inside the mock SFU."""
        with self._lock:
            self._rooms.setdefault(
                room_name,
                ProviderRoom(name=room_name, sid=f"RM_mock_{uuid.uuid4().hex[:10]}", simulated=True),
            )
            p = ProviderParticipant(
                identity=identity,
                sid=sid or f"PA_mock_{uuid.uuid4().hex[:10]}",
                name=name,
                state="active",
                is_publisher=bool(published_sources),
                published_sources=list(published_sources or []),
                joined_at=datetime.now(timezone.utc),
                simulated=True,
            )
            self._participants.setdefault(room_name, {})[identity] = p
            return p

    def create_participant_token(
        self,
        *,
        room_name: str,
        identity: str,
        display_name: str,
        permissions: ProviderPermissions,
        ttl_seconds: int,
    ) -> ProviderTokenResult:
        if not permissions.can_join:
            raise MediaProviderError(
                "Cannot mint token without can_join permission",
                code="permission_denied",
                status_code=403,
            )
        allowed_sources = permissions.allowed_publish_sources()
        can_publish = bool(permissions.can_publish and len(allowed_sources) > 0)
        now = datetime.now(timezone.utc)
        expires_at = now + timedelta(seconds=ttl_seconds)
        video_grants = {
            "roomJoin": True,
            "room": room_name,
            "canPublish": can_publish,
            "canSubscribe": bool(permissions.can_subscribe),
            "canPublishSources": allowed_sources,
            "canPublishData": False,
            "canUpdateOwnMetadata": False,
            "roomAdmin": False,
        }
        payload = {
            "iss": "yourvideo-mock-provider",
            "sub": identity,
            "name": display_name,
            "nbf": int(now.timestamp()),
            "iat": int(now.timestamp()),
            "exp": int(expires_at.timestamp()),
            "jti": uuid.uuid4().hex,
            "simulated": True,
            "video": video_grants,
        }
        token = jwt.encode(payload, self._signing_secret, algorithm="HS256")
        return ProviderTokenResult(
            token=token,
            provider_url="mock://localhost",
            provider_name=self.provider_name,
            room_name=room_name,
            identity=identity,
            expires_at=expires_at,
            grants={
                "room_join": True,
                "room": room_name,
                "can_publish": can_publish,
                "can_subscribe": bool(permissions.can_subscribe),
                "can_publish_sources": allowed_sources,
                "can_publish_data": False,
                "can_update_own_metadata": False,
            },
            simulated=True,
        )

    def sign_mock_webhook(self, raw_body: str) -> str:
        """Helper for tests to generate a validly signed webhook Authorization JWT."""
        digest = base64.b64encode(hashlib.sha256(raw_body.encode("utf-8")).digest()).decode("ascii")
        now = int(time.time())
        return jwt.encode(
            {"iss": "yourvideo-mock-provider", "iat": now, "exp": now + 300, "sha256": digest},
            self._signing_secret,
            algorithm="HS256",
        )

    def verify_webhook(self, *, raw_body: str, auth_header: str) -> ProviderWebhookEvent:
        if not auth_header or not auth_header.strip():
            raise MediaProviderAuthError("Missing Authorization header on webhook")
        token = _strip_bearer(auth_header)
        try:
            claims = jwt.decode(
                token,
                self._signing_secret,
                algorithms=["HS256"],
                options={"require": ["exp", "sha256"]},
            )
        except jwt.PyJWTError as exc:
            raise MediaProviderAuthError(f"Invalid mock webhook signature: {exc}") from exc

        expected_hash = base64.b64decode(claims["sha256"])
        actual_hash = hashlib.sha256(raw_body.encode("utf-8")).digest()
        if expected_hash != actual_hash:
            raise MediaProviderAuthError("Webhook body SHA-256 mismatch")

        try:
            data = json.loads(raw_body)
        except ValueError as exc:
            raise MediaProviderAuthError("Invalid webhook JSON body") from exc

        ev_name = str(data.get("event") or "")
        room = data.get("room") or {}
        participant = data.get("participant") or {}
        track = data.get("track") or {}
        event_id = str(data.get("id") or hashlib.sha256(raw_body.encode("utf-8")).hexdigest()[:48])
        return ProviderWebhookEvent(
            event_id=event_id,
            provider_event=ev_name,
            canonical_event=LIVEKIT_EVENT_MAP.get(ev_name),
            room_name=room.get("name"),
            room_sid=room.get("sid"),
            participant_identity=participant.get("identity"),
            participant_sid=participant.get("sid"),
            participant_name=participant.get("name"),
            disconnect_reason=participant.get("disconnectReason") or participant.get("disconnect_reason"),
            track_source=track.get("source"),
            track_type=track.get("type"),
            track_sid=track.get("sid"),
            created_at=_epoch_to_dt(data.get("createdAt") or data.get("created_at")),
            raw_summary={
                "event": ev_name,
                "room_name": room.get("name"),
                "participant_sid": participant.get("sid"),
                "track_source": track.get("source"),
                "simulated": True,
            },
        )

    async def health_check(self) -> ProviderHealthStatus:
        with self._lock:
            count = len(self._rooms)
        return ProviderHealthStatus(
            provider_name=self.provider_name,
            configured=True,
            ok=True,
            simulated=True,
            latency_ms=0,
            active_room_count=count,
            detail="Mock media provider active (development/test only — not connected to LiveKit Cloud)",
        )


_provider_lock = threading.Lock()
_provider_override: MediaProvider | None = None
_provider_singleton: MediaProvider | None = None


def set_media_provider_override(provider: MediaProvider | None) -> None:
    """Allows tests to inject a deterministic provider instance."""
    global _provider_override
    with _provider_lock:
        _provider_override = provider


def reset_media_provider() -> None:
    global _provider_singleton
    with _provider_lock:
        _provider_singleton = None


def get_media_provider(settings: Settings | None = None) -> MediaProvider:
    global _provider_singleton
    with _provider_lock:
        if _provider_override is not None:
            return _provider_override
        if _provider_singleton is not None and settings is None:
            return _provider_singleton
        cfg = settings or get_settings()
        if cfg.media_provider == "mock":
            if cfg.is_production:
                raise MediaProviderConfigError("MockMediaProvider cannot be used in production")
            provider: MediaProvider = MockMediaProvider(signing_secret=cfg.token_signing_secret)
        else:
            provider = LiveKitMediaProvider(
                url=cfg.livekit_url,
                api_key=cfg.livekit_api_key,
                api_secret=cfg.livekit_api_secret,
                timeout_seconds=cfg.livekit_request_timeout_seconds,
            )
        if settings is None:
            _provider_singleton = provider
        return provider
