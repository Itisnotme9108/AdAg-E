"""Alembic migration 0006: Adapt schema for YourVideo + LiveKit Cloud.

Revision ID: 0006_yourvideo_livekit
Revises: 0005_stage5_billing_plans
Create Date: 2026-12-19

Non-destructive additive migration preserving revisions 0001-0005 intact.
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "0006_yourvideo_livekit"
down_revision = "0005_stage5_billing_plans"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # --- rooms: provider separation & flexible media_config ---
    op.add_column(
        "rooms",
        sa.Column("provider_name", sa.String(length=32), nullable=False, server_default="livekit"),
    )
    op.add_column(
        "rooms",
        sa.Column("provider_room_name", sa.String(length=160), nullable=True),
    )
    op.add_column(
        "rooms",
        sa.Column(
            "media_config",
            sa.JSON(),
            nullable=False,
            server_default=sa.text('\'{"audio": true, "video": true, "screen_share": true}\'::json'),
        ),
    )
    # Backfill provider_room_name from existing canonical UUIDs
    op.execute(
        "UPDATE rooms SET provider_room_name = 'yv_' || replace(id::text, '-', '') "
        "WHERE provider_room_name IS NULL"
    )
    op.create_index(
        "ix_rooms_provider_room_name", "rooms", ["provider_room_name"], unique=True
    )
    op.alter_column("rooms", "audio_only", server_default=sa.text("false"))

    # --- participants: opaque provider identity, SID, published media types ---
    op.add_column(
        "participants",
        sa.Column("provider_participant_id", sa.String(length=128), nullable=True),
    )
    op.add_column(
        "participants",
        sa.Column("provider_sid", sa.String(length=128), nullable=True),
    )
    op.add_column(
        "participants",
        sa.Column(
            "published_media_types",
            sa.JSON(),
            nullable=False,
            server_default=sa.text("'[]'::json"),
        ),
    )
    op.create_index(
        "ix_participants_provider_participant_id",
        "participants",
        ["provider_participant_id"],
        unique=False,
    )

    # --- access_tokens: provider identity tracking ---
    op.add_column(
        "access_tokens",
        sa.Column("provider_name", sa.String(length=32), nullable=False, server_default="livekit"),
    )
    op.add_column(
        "access_tokens",
        sa.Column("provider_identity", sa.String(length=128), nullable=True),
    )
    op.create_index(
        "ix_access_tokens_provider_identity",
        "access_tokens",
        ["provider_identity"],
        unique=False,
    )

    # --- media_sessions: provider metadata & reconciliation status ---
    op.add_column(
        "media_sessions",
        sa.Column("provider_name", sa.String(length=32), nullable=False, server_default="livekit"),
    )
    op.add_column(
        "media_sessions",
        sa.Column("provider_room_name", sa.String(length=160), nullable=True),
    )
    op.add_column(
        "media_sessions",
        sa.Column("provider_participant_sid", sa.String(length=128), nullable=True),
    )
    op.add_column(
        "media_sessions",
        sa.Column(
            "published_media_types",
            sa.JSON(),
            nullable=False,
            server_default=sa.text("'[]'::json"),
        ),
    )
    op.add_column(
        "media_sessions",
        sa.Column("reconcile_status", sa.String(length=32), nullable=False, server_default="synced"),
    )
    op.create_index(
        "ix_media_sessions_provider_sid",
        "media_sessions",
        ["provider_participant_sid"],
        unique=False,
    )

    # --- usage_records: provider identifiers & published media types ---
    op.add_column(
        "usage_records",
        sa.Column("provider_name", sa.String(length=32), nullable=False, server_default="livekit"),
    )
    op.add_column(
        "usage_records",
        sa.Column("provider_room_name", sa.String(length=160), nullable=True),
    )
    op.add_column(
        "usage_records",
        sa.Column("provider_participant_id", sa.String(length=128), nullable=True),
    )
    op.add_column(
        "usage_records",
        sa.Column(
            "published_media_types",
            sa.JSON(),
            nullable=False,
            server_default=sa.text("'[]'::json"),
        ),
    )

    # --- provider_webhook_events: idempotency store for incoming provider webhooks ---
    op.create_table(
        "provider_webhook_events",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("provider_name", sa.String(length=32), nullable=False),
        sa.Column("provider_event_id", sa.String(length=128), nullable=False),
        sa.Column("event_type", sa.String(length=64), nullable=False),
        sa.Column("provider_room_name", sa.String(length=160), nullable=True),
        sa.Column("room_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("status", sa.String(length=32), nullable=False, server_default="processed"),
        sa.Column("error_message", sa.String(length=512), nullable=True),
        sa.Column("received_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("processed_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["room_id"], ["rooms.id"], ondelete="SET NULL"),
        sa.UniqueConstraint(
            "provider_name", "provider_event_id", name="uq_provider_webhook_event"
        ),
        sa.CheckConstraint(
            "status IN ('processed', 'ignored', 'failed')",
            name="ck_provider_webhook_events_status",
        ),
    )
    op.create_index(
        "ix_provider_webhook_events_type",
        "provider_webhook_events",
        ["event_type"],
        unique=False,
    )
    op.create_index(
        "ix_provider_webhook_events_room_name",
        "provider_webhook_events",
        ["provider_room_name"],
        unique=False,
    )
    op.create_index(
        "ix_provider_webhook_events_room_id",
        "provider_webhook_events",
        ["room_id"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_provider_webhook_events_room_id", table_name="provider_webhook_events")
    op.drop_index("ix_provider_webhook_events_room_name", table_name="provider_webhook_events")
    op.drop_index("ix_provider_webhook_events_type", table_name="provider_webhook_events")
    op.drop_table("provider_webhook_events")

    op.drop_column("usage_records", "published_media_types")
    op.drop_column("usage_records", "provider_participant_id")
    op.drop_column("usage_records", "provider_room_name")
    op.drop_column("usage_records", "provider_name")

    op.drop_index("ix_media_sessions_provider_sid", table_name="media_sessions")
    op.drop_column("media_sessions", "reconcile_status")
    op.drop_column("media_sessions", "published_media_types")
    op.drop_column("media_sessions", "provider_participant_sid")
    op.drop_column("media_sessions", "provider_room_name")
    op.drop_column("media_sessions", "provider_name")

    op.drop_index("ix_access_tokens_provider_identity", table_name="access_tokens")
    op.drop_column("access_tokens", "provider_identity")
    op.drop_column("access_tokens", "provider_name")

    op.drop_index("ix_participants_provider_participant_id", table_name="participants")
    op.drop_column("participants", "published_media_types")
    op.drop_column("participants", "provider_sid")
    op.drop_column("participants", "provider_participant_id")

    op.alter_column("rooms", "audio_only", server_default=sa.text("true"))
    op.drop_index("ix_rooms_provider_room_name", table_name="rooms")
    op.drop_column("rooms", "media_config")
    op.drop_column("rooms", "provider_room_name")
    op.drop_column("rooms", "provider_name")
