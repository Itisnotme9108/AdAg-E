from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    JSON,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base, GUID


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def default_media_config() -> dict[str, bool]:
    return {"audio": True, "video": True, "screen_share": True}


class User(Base):
    __tablename__ = "users"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(255), unique=True, nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow
    )

    projects: Mapped[list[Project]] = relationship(back_populates="owner", cascade="all, delete-orphan")


class Project(Base):
    __tablename__ = "projects"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    app_id: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    app_secret_hash: Mapped[str] = mapped_column(String(128), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow
    )

    owner: Mapped[User] = relationship(back_populates="projects")
    api_keys: Mapped[list[ProjectApiKey]] = relationship(
        back_populates="project", cascade="all, delete-orphan"
    )
    rooms: Mapped[list[Room]] = relationship(back_populates="project", cascade="all, delete-orphan")


class ProjectApiKey(Base):
    __tablename__ = "project_api_keys"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    key_prefix: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    key_hash: Mapped[str] = mapped_column(String(128), unique=True, nullable=False, index=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)

    project: Mapped[Project] = relationship(back_populates="api_keys")


class Room(Base):
    __tablename__ = "rooms"
    __table_args__ = (
        UniqueConstraint("project_id", "external_name", name="uq_rooms_project_external_name"),
        Index("ix_rooms_project_status", "project_id", "status"),
        CheckConstraint("max_participants >= 2 AND max_participants <= 200", name="ck_rooms_max_participants"),
        CheckConstraint("status IN ('active', 'closed', 'expired', 'failed')", name="ck_rooms_status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    external_name: Mapped[str | None] = mapped_column(String(128), nullable=True)
    provider_name: Mapped[str] = mapped_column(String(32), nullable=False, default="livekit")
    provider_room_name: Mapped[str | None] = mapped_column(
        String(160), unique=True, nullable=True, index=True
    )
    max_participants: Mapped[int] = mapped_column(Integer, nullable=False, default=16)
    audio_only: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    media_config: Mapped[dict[str, Any]] = mapped_column(
        JSON, nullable=False, default=default_media_config
    )
    default_permissions: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    closed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    project: Mapped[Project] = relationship(back_populates="rooms")
    participants: Mapped[list[Participant]] = relationship(
        back_populates="room", cascade="all, delete-orphan"
    )
    sessions: Mapped[list[RoomSession]] = relationship(
        back_populates="room", cascade="all, delete-orphan"
    )


class Participant(Base):
    __tablename__ = "participants"
    __table_args__ = (
        Index("ix_participants_room_status", "room_id", "status"),
        CheckConstraint("status IN ('invited', 'joined', 'left')", name="ck_participants_status"),
        Index(
            "uq_participants_room_ext_active",
            "room_id",
            "external_user_id",
            unique=True,
            postgresql_where=text("status IN ('invited', 'joined')"),
            sqlite_where=text("status IN ('invited', 'joined')"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    room_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="CASCADE"), nullable=False, index=True
    )
    external_user_id: Mapped[str] = mapped_column(String(128), nullable=False)
    provider_participant_id: Mapped[str | None] = mapped_column(
        String(128), nullable=True, index=True
    )
    provider_sid: Mapped[str | None] = mapped_column(String(128), nullable=True)
    display_name: Mapped[str] = mapped_column(String(128), nullable=False)
    participant_type: Mapped[str] = mapped_column(String(32), nullable=False, default="human")
    permissions: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    published_media_types: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="invited")
    joined_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    left_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)

    room: Mapped[Room] = relationship(back_populates="participants")


class RoomSession(Base):
    __tablename__ = "room_sessions"
    __table_args__ = (
        Index("ix_room_sessions_project_room", "project_id", "room_id"),
        CheckConstraint("status IN ('active', 'ended', 'failed')", name="ck_room_sessions_status"),
        CheckConstraint("peak_participants >= 0", name="ck_room_sessions_peak_nonneg"),
        Index(
            "uq_room_sessions_active_room",
            "room_id",
            unique=True,
            postgresql_where=text("status = 'active'"),
            sqlite_where=text("status = 'active'"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    room_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="CASCADE"), nullable=False, index=True
    )
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    peak_participants: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    room: Mapped[Room] = relationship(back_populates="sessions")


class AccessToken(Base):
    __tablename__ = "access_tokens"
    __table_args__ = (
        Index("ix_access_tokens_room_participant", "room_id", "participant_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    room_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="CASCADE"), nullable=False, index=True
    )
    participant_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("participants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    provider_name: Mapped[str] = mapped_column(String(32), nullable=False, default="livekit")
    provider_identity: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)
    jti: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    token_hash: Mapped[str] = mapped_column(String(128), unique=True, nullable=False)
    permissions: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class MediaSession(Base):
    __tablename__ = "media_sessions"
    __table_args__ = (
        Index("ix_media_sessions_room_participant", "room_id", "participant_id"),
        Index("ix_media_sessions_status_heartbeat", "status", "last_heartbeat_at"),
        CheckConstraint(
            "status IN ('connecting', 'active', 'ended', 'failed')",
            name="ck_media_sessions_status",
        ),
        CheckConstraint(
            "producer_count >= 0 AND consumer_count >= 0",
            name="ck_media_sessions_counts_nonneg",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    room_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="CASCADE"), nullable=False, index=True
    )
    participant_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("participants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    session_id: Mapped[uuid.UUID | None] = mapped_column(
        GUID(), ForeignKey("room_sessions.id", ondelete="SET NULL"), nullable=True, index=True
    )
    provider_name: Mapped[str] = mapped_column(String(32), nullable=False, default="livekit")
    provider_room_name: Mapped[str | None] = mapped_column(String(160), nullable=True)
    provider_participant_sid: Mapped[str | None] = mapped_column(
        String(128), nullable=True, index=True
    )
    published_media_types: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    reconcile_status: Mapped[str] = mapped_column(String(32), nullable=False, default="synced")
    connection_id: Mapped[str | None] = mapped_column(String(64), nullable=True, unique=True)
    worker_pid: Mapped[int | None] = mapped_column(Integer, nullable=True)
    ice_state: Mapped[str] = mapped_column(String(32), nullable=False, default="new")
    dtls_state: Mapped[str] = mapped_column(String(32), nullable=False, default="new")
    producer_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    consumer_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="connecting")
    disconnect_reason: Mapped[str | None] = mapped_column(String(255), nullable=True)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class UsageRecord(Base):
    __tablename__ = "usage_records"
    __table_args__ = (
        Index("ix_usage_records_project_recorded", "project_id", "recorded_at"),
        Index("ix_usage_records_session_id", "session_id"),
        Index("ix_usage_records_participant_id", "participant_id"),
        Index("ix_usage_records_room_participant", "room_id", "participant_id"),
        CheckConstraint(
            "duration_seconds >= 0 AND audio_bytes_sent >= 0 AND audio_bytes_received >= 0",
            name="ck_usage_records_nonneg",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    room_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="CASCADE"), nullable=False, index=True
    )
    session_id: Mapped[uuid.UUID | None] = mapped_column(
        GUID(), ForeignKey("room_sessions.id", ondelete="SET NULL"), nullable=True
    )
    participant_id: Mapped[uuid.UUID | None] = mapped_column(
        GUID(), ForeignKey("participants.id", ondelete="SET NULL"), nullable=True
    )
    media_session_id: Mapped[uuid.UUID | None] = mapped_column(
        GUID(), ForeignKey("media_sessions.id", ondelete="SET NULL"), nullable=True, unique=True
    )
    provider_name: Mapped[str] = mapped_column(String(32), nullable=False, default="livekit")
    provider_room_name: Mapped[str | None] = mapped_column(String(160), nullable=True)
    provider_participant_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    published_media_types: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    duration_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    audio_bytes_sent: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    audio_bytes_received: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    billing_unit: Mapped[str] = mapped_column(String(32), nullable=False, default="participant_seconds")
    recorded_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class AuditLog(Base):
    __tablename__ = "audit_logs"
    __table_args__ = (
        Index("ix_audit_logs_project_created", "project_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True, index=True
    )
    actor_type: Mapped[str] = mapped_column(String(32), nullable=False)
    actor_id: Mapped[str] = mapped_column(String(128), nullable=False)
    action: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    resource_type: Mapped[str] = mapped_column(String(64), nullable=False)
    resource_id: Mapped[str] = mapped_column(String(128), nullable=False)
    details: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    ip_address: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class RoomBan(Base):
    __tablename__ = "room_bans"
    __table_args__ = (
        Index("ix_room_bans_room_ext_user", "room_id", "external_user_id"),
        Index("ix_room_bans_expires_at", "expires_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    room_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="CASCADE"), nullable=False, index=True
    )
    external_user_id: Mapped[str] = mapped_column(String(128), nullable=False)
    reason: Mapped[str | None] = mapped_column(String(255), nullable=True)
    banned_by: Mapped[str] = mapped_column(String(128), nullable=False)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class WebhookEndpoint(Base):
    __tablename__ = "webhook_endpoints"
    __table_args__ = (
        Index("ix_webhook_endpoints_project_status", "project_id", "status"),
        CheckConstraint("status IN ('active', 'disabled')", name="ck_webhook_endpoints_status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    url: Mapped[str] = mapped_column(String(512), nullable=False)
    signing_secret: Mapped[str] = mapped_column(String(128), nullable=False)
    events: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow
    )


class WebhookDelivery(Base):
    __tablename__ = "webhook_deliveries"
    __table_args__ = (
        UniqueConstraint("endpoint_id", "event_id", name="uq_webhook_deliveries_endpoint_event"),
        Index("ix_webhook_deliveries_status_next", "status", "next_attempt_at"),
        Index("ix_webhook_deliveries_project_created", "project_id", "created_at"),
        CheckConstraint(
            "status IN ('pending', 'delivered', 'failed', 'dead')",
            name="ck_webhook_deliveries_status",
        ),
        CheckConstraint("attempt_count >= 0", name="ck_webhook_deliveries_attempts_nonneg"),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    endpoint_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("webhook_endpoints.id", ondelete="CASCADE"), nullable=False, index=True
    )
    event_id: Mapped[str] = mapped_column(String(64), nullable=False)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    next_attempt_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    last_status_code: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_error: Mapped[str | None] = mapped_column(String(512), nullable=True)
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class ProviderWebhookEvent(Base):
    """Idempotency ledger for incoming LiveKit / provider webhooks."""

    __tablename__ = "provider_webhook_events"
    __table_args__ = (
        UniqueConstraint("provider_name", "provider_event_id", name="uq_provider_webhook_event"),
        CheckConstraint(
            "status IN ('processed', 'ignored', 'failed')",
            name="ck_provider_webhook_events_status",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    provider_name: Mapped[str] = mapped_column(String(32), nullable=False)
    provider_event_id: Mapped[str] = mapped_column(String(128), nullable=False)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    provider_room_name: Mapped[str | None] = mapped_column(String(160), nullable=True, index=True)
    room_id: Mapped[uuid.UUID | None] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="SET NULL"), nullable=True, index=True
    )
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="processed")
    error_message: Mapped[str | None] = mapped_column(String(512), nullable=True)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    processed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class AgentSession(Base):
    __tablename__ = "agent_sessions"
    __table_args__ = (
        Index("ix_agent_sessions_project_room", "project_id", "room_id"),
        Index("ix_agent_sessions_status", "status"),
        CheckConstraint(
            "status IN ('starting', 'active', 'stopping', 'stopped', 'failed')",
            name="ck_agent_sessions_status",
        ),
        CheckConstraint(
            "stt_seconds >= 0 AND llm_prompt_tokens >= 0 AND llm_completion_tokens >= 0 AND tts_characters >= 0",
            name="ck_agent_sessions_usage_nonneg",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    room_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="CASCADE"), nullable=False, index=True
    )
    participant_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("participants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="starting")
    config: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    stt_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    llm_prompt_tokens: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    llm_completion_tokens: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    tts_characters: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    turn_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    avg_turn_latency_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    error_message: Mapped[str | None] = mapped_column(String(512), nullable=True)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class AgentTranscript(Base):
    __tablename__ = "agent_transcripts"
    __table_args__ = (
        Index("ix_agent_transcripts_session_created", "agent_session_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    room_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("rooms.id", ondelete="CASCADE"), nullable=False, index=True
    )
    agent_session_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("agent_sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    speaker_type: Mapped[str] = mapped_column(String(32), nullable=False)
    speaker_id: Mapped[str] = mapped_column(String(128), nullable=False)
    language: Mapped[str] = mapped_column(String(32), nullable=False, default="en")
    text: Mapped[str] = mapped_column(String(4000), nullable=False)
    latency_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class BillingPlan(Base):
    __tablename__ = "billing_plans"
    __table_args__ = (
        CheckConstraint(
            "max_concurrent_rooms > 0 AND max_participants_per_room > 0 "
            "AND monthly_audio_minutes_limit > 0 AND monthly_ai_minutes_limit >= 0",
            name="ck_billing_plans_limits_valid",
        ),
        CheckConstraint(
            "audio_rate_cents_per_min >= 0 AND ai_rate_cents_per_min >= 0 AND included_credits_cents >= 0",
            name="ck_billing_plans_rates_nonneg",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    slug: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    max_concurrent_rooms: Mapped[int] = mapped_column(Integer, nullable=False, default=20)
    max_participants_per_room: Mapped[int] = mapped_column(Integer, nullable=False, default=50)
    monthly_audio_minutes_limit: Mapped[int] = mapped_column(Integer, nullable=False, default=2000)
    monthly_ai_minutes_limit: Mapped[int] = mapped_column(Integer, nullable=False, default=120)
    audio_rate_cents_per_min: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    ai_rate_cents_per_min: Mapped[int] = mapped_column(Integer, nullable=False, default=5)
    included_credits_cents: Mapped[int] = mapped_column(Integer, nullable=False, default=10000)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)


class ProjectSubscription(Base):
    __tablename__ = "project_subscriptions"
    __table_args__ = (
        CheckConstraint(
            "status IN ('active', 'past_due', 'suspended', 'canceled')",
            name="ck_project_subscriptions_status",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, unique=True, index=True
    )
    plan_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("billing_plans.id", ondelete="RESTRICT"), nullable=False
    )
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    credit_balance_cents: Mapped[int] = mapped_column(Integer, nullable=False, default=10000)
    enforce_hard_limits: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    current_period_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    current_period_end: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow
    )


class CreditLedgerEntry(Base):
    __tablename__ = "credit_ledger_entries"
    __table_args__ = (
        Index("ix_credit_ledger_project_created", "project_id", "created_at"),
        CheckConstraint(
            "entry_type IN ('grant', 'topup', 'usage_debit', 'ai_debit', 'adjustment')",
            name="ck_credit_ledger_entry_type",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    entry_type: Mapped[str] = mapped_column(String(32), nullable=False)
    amount_cents: Mapped[int] = mapped_column(Integer, nullable=False)
    balance_after_cents: Mapped[int] = mapped_column(Integer, nullable=False)
    reference_id: Mapped[str | None] = mapped_column(String(128), unique=True, nullable=True)
    description: Mapped[str] = mapped_column(String(255), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utcnow)
