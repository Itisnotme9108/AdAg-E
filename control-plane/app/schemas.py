from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, field_validator

from app.adapters.media_provider import ProviderPermissions


class MediaConfig(BaseModel):
    """Flexible room media capabilities (replaces legacy audio_only lock)."""

    audio: bool = True
    video: bool = True
    screen_share: bool = True


class ParticipantPermissions(BaseModel):
    """Unified YourVideo application-level permission model.

    Explicitly mapped to least-privilege LiveKit VideoGrants / ParticipantPermission
    by the media provider adapter. `can_mute_self`, `can_disconnect_participants`, and
    `can_manage_room` are application-enforced and never confer raw LiveKit `room_admin`
    JWT privileges to clients.
    """

    can_join: bool = True
    can_publish: bool = True
    can_publish_audio: bool = True
    can_publish_video: bool = True
    can_share_screen: bool = False
    can_subscribe: bool = True
    can_mute_self: bool = True
    can_disconnect_participants: bool = False
    can_manage_room: bool = False

    @classmethod
    def from_stored(cls, raw: dict[str, Any] | None) -> ParticipantPermissions:
        """Loads both canonical YourVideo permissions and legacy YourVoice JSON rows."""
        if not raw:
            return cls()
        if "can_join" in raw or "can_publish_audio" in raw or "can_publish_video" in raw:
            return cls(
                can_join=bool(raw.get("can_join", True)),
                can_publish=bool(raw.get("can_publish", True)),
                can_publish_audio=bool(raw.get("can_publish_audio", True)),
                can_publish_video=bool(raw.get("can_publish_video", True)),
                can_share_screen=bool(raw.get("can_share_screen", False)),
                can_subscribe=bool(raw.get("can_subscribe", True)),
                can_mute_self=bool(raw.get("can_mute_self", True)),
                can_disconnect_participants=bool(raw.get("can_disconnect_participants", False)),
                can_manage_room=bool(raw.get("can_manage_room", False)),
            )
        # Legacy YourVoice schema fallback
        pub_audio = bool(raw.get("publish_audio", True))
        return cls(
            can_join=bool(raw.get("join", True)),
            can_publish=pub_audio,
            can_publish_audio=pub_audio,
            can_publish_video=False,
            can_share_screen=False,
            can_subscribe=bool(raw.get("subscribe_audio", True)),
            can_mute_self=bool(raw.get("mute_self", True)),
            can_disconnect_participants=bool(raw.get("disconnect_participant", False)),
            can_manage_room=False,
        )

    def to_provider_permissions(self) -> ProviderPermissions:
        return ProviderPermissions(
            can_join=self.can_join,
            can_publish=self.can_publish,
            can_publish_audio=self.can_publish_audio,
            can_publish_video=self.can_publish_video,
            can_share_screen=self.can_share_screen,
            can_subscribe=self.can_subscribe,
            can_mute_self=self.can_mute_self,
            can_disconnect_participants=self.can_disconnect_participants,
            can_manage_room=self.can_manage_room,
        )

    def to_camel(self) -> dict[str, bool]:
        return {
            "canJoin": self.can_join,
            "canPublish": self.can_publish,
            "canPublishAudio": self.can_publish_audio,
            "canPublishVideo": self.can_publish_video,
            "canShareScreen": self.can_share_screen,
            "canSubscribe": self.can_subscribe,
            "canMuteSelf": self.can_mute_self,
            "canDisconnectParticipants": self.can_disconnect_participants,
            "canManageRoom": self.can_manage_room,
        }


# --- Auth ---

class UserRegisterRequest(BaseModel):
    email: str = Field(min_length=3, max_length=255)
    name: str = Field(min_length=1, max_length=120)
    password: str = Field(min_length=8, max_length=128)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, v: str) -> str:
        v = v.strip().lower()
        if "@" not in v or "." not in v.split("@")[-1]:
            raise ValueError("Invalid email address")
        return v


class UserLoginRequest(BaseModel):
    email: str = Field(min_length=3, max_length=255)
    password: str = Field(min_length=1, max_length=128)


class UserResponse(BaseModel):
    id: uuid.UUID
    email: str
    name: str
    status: str
    created_at: datetime


class TokenAuthResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int
    user: UserResponse


# --- Projects & API Keys ---

class ProjectCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class ProjectResponse(BaseModel):
    id: uuid.UUID
    name: str
    app_id: str
    status: str
    created_at: datetime


class ProjectCredentialsResponse(BaseModel):
    project_id: uuid.UUID
    app_id: str
    app_secret: str
    note: str = "Store app_secret securely; it will not be shown again."


class ApiKeyCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class ApiKeyResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    name: str
    key_prefix: str
    status: str
    last_used_at: datetime | None
    revoked_at: datetime | None
    created_at: datetime


class ApiKeyCreatedResponse(ApiKeyResponse):
    api_key: str
    note: str = "Store this API key securely; it cannot be retrieved again."


class ProjectUsageResponse(BaseModel):
    project_id: uuid.UUID
    total_duration_seconds: int
    total_audio_bytes_sent: int
    total_audio_bytes_received: int
    record_count: int


# --- Rooms & Participants ---

class RoomCreateRequest(BaseModel):
    project_id: uuid.UUID | None = None
    external_name: str | None = Field(default=None, max_length=128)
    max_participants: int = Field(default=16, ge=2, le=200)
    media_config: MediaConfig | None = None
    audio_only: bool | None = Field(
        default=None,
        description="Deprecated compatibility flag. Prefer media_config {audio, video, screen_share}.",
    )
    ttl_seconds: int = Field(default=7200, ge=60, le=86400)
    default_permissions: ParticipantPermissions = Field(default_factory=ParticipantPermissions)


class RoomResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    external_name: str | None
    max_participants: int
    audio_only: bool
    media_config: MediaConfig
    default_permissions: ParticipantPermissions
    status: str
    provider: str
    expires_at: datetime
    created_at: datetime
    closed_at: datetime | None
    active_participants: int = 0


class RoomJoinRequest(BaseModel):
    participant_id: str = Field(min_length=1, max_length=128)
    display_name: str = Field(min_length=1, max_length=128)
    participant_type: str = Field(default="human", pattern="^(human|ai_agent|sip)$")
    permissions: ParticipantPermissions | None = None
    token_ttl_seconds: int = Field(default=900, ge=60, le=3600)
    reconnect: bool = Field(
        default=False,
        description=(
            "Set true only when intentionally refreshing/reconnecting an existing participant "
            "with the same participant_id. New participants must supply a unique participant_id."
        ),
    )

    @field_validator("participant_id")
    @classmethod
    def validate_participant_id(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("participant_id cannot be empty or whitespace")
        return cleaned


class RoomJoinResponse(BaseModel):
    room_id: uuid.UUID
    project_id: uuid.UUID
    participant_uuid: uuid.UUID
    external_user_id: str
    display_name: str
    token: str
    token_id: uuid.UUID
    expires_at: datetime
    provider_url: str
    provider: str
    simulated: bool = False
    media_config: MediaConfig
    permissions: ParticipantPermissions


class RoomLeaveRequest(BaseModel):
    participant_id: uuid.UUID | None = None
    external_user_id: str | None = None


class RoomSessionResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    room_id: uuid.UUID
    status: str
    peak_participants: int
    started_at: datetime
    ended_at: datetime | None


class RoomUpdateRequest(BaseModel):
    external_name: str | None = Field(default=None, max_length=128)
    max_participants: int | None = Field(default=None, ge=2, le=200)
    media_config: MediaConfig | None = None
    ttl_seconds: int | None = Field(default=None, ge=60, le=86400)
    default_permissions: ParticipantPermissions | None = None


class ParticipantResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    room_id: uuid.UUID
    external_user_id: str
    provider_participant_id: str | None = None
    display_name: str
    participant_type: str
    permissions: ParticipantPermissions
    published_media_types: list[str] = Field(default_factory=list)
    status: str
    joined_at: datetime | None
    left_at: datetime | None
    created_at: datetime


class ParticipantPermissionsUpdateRequest(BaseModel):
    permissions: ParticipantPermissions


class ParticipantKickRequest(BaseModel):
    reason: str | None = Field(default="kicked_by_moderator", max_length=255)


class TokenRevokeResponse(BaseModel):
    token_id: uuid.UUID
    room_id: uuid.UUID
    participant_id: uuid.UUID
    revoked_at: datetime
    provider_disconnected: bool = False


class RoomBanCreateRequest(BaseModel):
    external_user_id: str = Field(min_length=1, max_length=128)
    reason: str | None = Field(default=None, max_length=255)
    ttl_seconds: int | None = Field(default=None, ge=60, le=2592000)


class RoomBanResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    room_id: uuid.UUID
    external_user_id: str
    reason: str | None
    banned_by: str
    expires_at: datetime | None
    revoked_at: datetime | None
    created_at: datetime


class WebhookCreateRequest(BaseModel):
    url: str = Field(min_length=8, max_length=512)
    events: list[str] = Field(default_factory=list)


class WebhookUpdateRequest(BaseModel):
    url: str | None = Field(default=None, min_length=8, max_length=512)
    events: list[str] | None = None
    status: str | None = Field(default=None, pattern="^(active|disabled)$")


class WebhookResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    url: str
    events: list[str]
    status: str
    created_at: datetime
    updated_at: datetime


class WebhookCreatedResponse(WebhookResponse):
    signing_secret: str
    note: str = "Store signing_secret securely to verify X-YourVideo-Signature headers."


class WebhookDeliveryResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    endpoint_id: uuid.UUID
    event_id: str
    event_type: str
    status: str
    attempt_count: int
    next_attempt_at: datetime
    last_status_code: int | None
    last_error: str | None
    delivered_at: datetime | None
    created_at: datetime


# --- AI Agents ---

class AgentConfigPayload(BaseModel):
    display_name: str = Field(default="YourVideo AI Agent", min_length=1, max_length=128)
    language: str = Field(default="en", min_length=2, max_length=32)
    auto_detect_language: bool = True
    voice: str | None = Field(default=None, max_length=64)
    system_prompt: str = Field(
        default="You are a helpful, concise multilingual voice assistant.",
        max_length=4000,
    )
    stt_provider: str = Field(default="mock", pattern="^(mock|deepgram|openai|gemini)$")
    llm_provider: str = Field(default="mock", pattern="^(mock|openai|gemini)$")
    tts_provider: str = Field(
        default="mock",
        pattern="^(mock|elevenlabs|openai|local_speech|gemini_tts|google_tts)$",
    )
    model: str | None = Field(default=None, max_length=128)
    barge_in_enabled: bool = True
    context_window_turns: int = Field(default=10, ge=1, le=30)
    vad_silence_ms: int = Field(default=450, ge=200, le=2000)
    tools: list[str] = Field(default_factory=lambda: ["book_appointment"])
    idle_timeout_seconds: int = Field(default=300, ge=10, le=3600)


class AgentStartRequest(BaseModel):
    room_id: uuid.UUID
    config: AgentConfigPayload = Field(default_factory=AgentConfigPayload)


class AgentStopRequest(BaseModel):
    agent_id: uuid.UUID | None = None
    room_id: uuid.UUID | None = None
    reason: str = Field(default="stopped_by_api", max_length=255)


class AgentUpdateRequest(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=128)
    language: str | None = Field(default=None, min_length=2, max_length=32)
    auto_detect_language: bool | None = None
    voice: str | None = Field(default=None, max_length=64)
    model: str | None = Field(default=None, max_length=128)
    system_prompt: str | None = Field(default=None, max_length=4000)
    barge_in_enabled: bool | None = None
    context_window_turns: int | None = Field(default=None, ge=1, le=30)
    vad_silence_ms: int | None = Field(default=None, ge=200, le=2000)
    stt_provider: str | None = Field(default=None, pattern="^(mock|deepgram|openai|gemini)$")
    llm_provider: str | None = Field(default=None, pattern="^(mock|openai|gemini)$")
    tts_provider: str | None = Field(
        default=None,
        pattern="^(mock|elevenlabs|openai|local_speech|gemini_tts|google_tts)$",
    )
    tools: list[str] | None = None


class AgentSessionResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    room_id: uuid.UUID
    participant_id: uuid.UUID
    status: str
    runtime_state: str | None = None
    config: dict[str, Any]
    stt_seconds: int
    llm_prompt_tokens: int
    llm_completion_tokens: int
    tts_characters: int
    turn_count: int
    avg_turn_latency_ms: int
    error_message: str | None
    started_at: datetime
    ended_at: datetime | None


class AgentTranscriptResponse(BaseModel):
    id: uuid.UUID
    agent_session_id: uuid.UUID
    speaker_type: str
    speaker_id: str
    language: str
    text: str
    latency_ms: int | None
    created_at: datetime


class AgentTurnSimulateRequest(BaseModel):
    text: str = Field(min_length=1, max_length=2000)
    speaker_id: str = Field(default="human_user", max_length=128)
    language: str | None = Field(default=None, max_length=32)


class InternalAgentTelemetryRequest(BaseModel):
    status: str | None = Field(
        default=None, pattern="^(starting|active|stopping|stopped|failed)$"
    )
    error_message: str | None = Field(default=None, max_length=512)
    stt_seconds_delta: int = Field(default=0, ge=0)
    llm_prompt_tokens_delta: int = Field(default=0, ge=0)
    llm_completion_tokens_delta: int = Field(default=0, ge=0)
    tts_characters_delta: int = Field(default=0, ge=0)
    turn_latency_ms: int | None = Field(default=None, ge=0)
    transcripts: list[dict[str, Any]] = Field(default_factory=list)


# --- Internal Service ---

class InternalSessionEventRequest(BaseModel):
    event: str = Field(
        pattern="^(participant_joined|participant_left|transport_state|room_closed)$"
    )
    project_id: uuid.UUID
    room_id: uuid.UUID
    participant_id: uuid.UUID | None = None
    session_id: uuid.UUID | None = None
    connection_id: str | None = Field(default=None, max_length=64)
    duration_seconds: int = Field(default=0, ge=0)
    audio_bytes_sent: int = Field(default=0, ge=0)
    audio_bytes_received: int = Field(default=0, ge=0)
    disconnect_reason: str | None = Field(default=None, max_length=255)
    metadata: dict[str, Any] = Field(default_factory=dict)


# --- Billing & Quotas ---

class BillingPlanResponse(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    max_concurrent_rooms: int
    max_participants_per_room: int
    monthly_audio_minutes_limit: int
    monthly_ai_minutes_limit: int
    audio_rate_cents_per_min: int
    ai_rate_cents_per_min: int
    included_credits_cents: int
    is_active: bool


class ProjectSubscriptionResponse(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    plan_slug: str
    plan_name: str
    status: str
    credit_balance_cents: int
    enforce_hard_limits: bool
    max_concurrent_rooms: int
    max_participants_per_room: int
    monthly_audio_minutes_limit: int
    monthly_ai_minutes_limit: int
    current_period_start: datetime
    current_period_end: datetime


class CreditLedgerEntryResponse(BaseModel):
    id: uuid.UUID
    entry_type: str
    amount_cents: int
    balance_after_cents: int
    reference_id: str | None
    description: str
    created_at: datetime


class BillingOverviewResponse(BaseModel):
    subscription: ProjectSubscriptionResponse
    period_usage: dict[str, int]
    recent_ledger: list[CreditLedgerEntryResponse]


class ChangePlanRequest(BaseModel):
    plan_slug: str = Field(min_length=1, max_length=64)
    enforce_hard_limits: bool | None = None


class CreditTopUpRequest(BaseModel):
    amount_cents: int = Field(ge=-10000000, le=10000000)
    description: str = Field(default="Manual credit adjustment", min_length=1, max_length=255)
    reference_id: str | None = Field(default=None, max_length=128)

    @field_validator("amount_cents")
    @classmethod
    def must_be_non_zero(cls, v: int) -> int:
        if v == 0:
            raise ValueError("amount_cents must be non-zero")
        return v
