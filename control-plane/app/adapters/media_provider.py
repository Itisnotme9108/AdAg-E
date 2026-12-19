"""Abstract Media Provider interface decoupling YourVideo Control Plane from SFU vendors."""
from __future__ import annotations

import asyncio
from abc import ABC, abstractmethod
from collections.abc import Coroutine
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, TypeVar

T = TypeVar("T")


class MediaProviderError(RuntimeError):
    """Base error raised by a media provider adapter."""

    def __init__(self, message: str, *, code: str = "provider_error", status_code: int | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code


class MediaProviderConfigError(MediaProviderError):
    """Raised when required provider credentials or settings are missing/invalid."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="provider_not_configured")


class MediaProviderUnavailableError(MediaProviderError):
    """Raised when the provider API cannot be reached or timed out."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="provider_unavailable")


class MediaProviderAuthError(MediaProviderError):
    """Raised when webhook verification or provider authentication fails."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="provider_auth_error", status_code=401)


@dataclass(frozen=True)
class ProviderPermissions:
    """Normalized application-level permissions passed into a provider adapter."""

    can_join: bool = True
    can_publish: bool = True
    can_publish_audio: bool = True
    can_publish_video: bool = True
    can_share_screen: bool = False
    can_subscribe: bool = True
    can_mute_self: bool = True
    can_disconnect_participants: bool = False
    can_manage_room: bool = False

    def allowed_publish_sources(self) -> list[str]:
        if not self.can_publish:
            return []
        sources: list[str] = []
        if self.can_publish_audio:
            sources.append("microphone")
        if self.can_publish_video:
            sources.append("camera")
        if self.can_share_screen:
            sources.extend(["screen_share", "screen_share_audio"])
        return sources


@dataclass(frozen=True)
class ProviderRoom:
    name: str
    sid: str | None = None
    max_participants: int = 16
    empty_timeout_seconds: int = 300
    num_participants: int = 0
    num_publishers: int = 0
    metadata: str = ""
    simulated: bool = False


@dataclass(frozen=True)
class ProviderParticipant:
    identity: str
    sid: str | None = None
    name: str = ""
    state: str = "active"
    is_publisher: bool = False
    published_sources: list[str] = field(default_factory=list)
    joined_at: datetime | None = None
    simulated: bool = False


@dataclass(frozen=True)
class ProviderTokenResult:
    token: str
    provider_url: str
    provider_name: str
    room_name: str
    identity: str
    expires_at: datetime
    grants: dict[str, Any]
    simulated: bool = False


@dataclass(frozen=True)
class ProviderWebhookEvent:
    event_id: str
    provider_event: str
    canonical_event: str | None
    room_name: str | None = None
    room_sid: str | None = None
    participant_identity: str | None = None
    participant_sid: str | None = None
    participant_name: str | None = None
    disconnect_reason: str | None = None
    track_source: str | None = None
    track_type: str | None = None
    track_sid: str | None = None
    created_at: datetime | None = None
    raw_summary: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ProviderHealthStatus:
    provider_name: str
    configured: bool
    ok: bool
    simulated: bool
    latency_ms: int | None = None
    active_room_count: int | None = None
    detail: str | None = None


class MediaProvider(ABC):
    """Contract between YourVideo Control Plane and any underlying RTC media provider."""

    provider_name: str
    simulated: bool

    @abstractmethod
    async def create_or_ensure_room(
        self,
        *,
        room_name: str,
        max_participants: int,
        empty_timeout_seconds: int = 300,
        metadata: str = "",
    ) -> ProviderRoom:
        raise NotImplementedError

    @abstractmethod
    async def get_room(self, *, room_name: str) -> ProviderRoom | None:
        raise NotImplementedError

    async def list_rooms(self) -> list[ProviderRoom]:
        """Lists active provider rooms (used for non-destructive orphan drift detection)."""
        return []

    @abstractmethod
    async def close_room(self, *, room_name: str) -> bool:
        raise NotImplementedError

    @abstractmethod
    async def list_participants(self, *, room_name: str) -> list[ProviderParticipant]:
        raise NotImplementedError

    @abstractmethod
    async def remove_participant(self, *, room_name: str, identity: str) -> bool:
        raise NotImplementedError

    @abstractmethod
    async def update_participant_permissions(
        self,
        *,
        room_name: str,
        identity: str,
        permissions: ProviderPermissions,
    ) -> ProviderParticipant | None:
        raise NotImplementedError

    @abstractmethod
    def create_participant_token(
        self,
        *,
        room_name: str,
        identity: str,
        display_name: str,
        permissions: ProviderPermissions,
        ttl_seconds: int,
    ) -> ProviderTokenResult:
        raise NotImplementedError

    @abstractmethod
    def verify_webhook(self, *, raw_body: str, auth_header: str) -> ProviderWebhookEvent:
        raise NotImplementedError

    @abstractmethod
    async def health_check(self) -> ProviderHealthStatus:
        raise NotImplementedError


def run_provider_async(coro: Coroutine[Any, Any, T]) -> T:
    """Runs an async provider coroutine from synchronous FastAPI handlers/workers."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    # Fallback only if accidentally invoked inside an active event loop thread
    import concurrent.futures

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()
