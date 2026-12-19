"""Add hardening constraints, idempotency keys, and indexes.

Revision ID: 0002_hardening_constraints
Revises: 0001_initial_schema
Create Date: 2026-12-07
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "0002_hardening_constraints"
down_revision = "0001_initial_schema"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Clean up any pre-existing duplicate active rows before creating partial unique indexes
    op.execute(
        """
        WITH ranked AS (
            SELECT id, ROW_NUMBER() OVER (
                PARTITION BY room_id, external_user_id ORDER BY created_at DESC, id DESC
            ) AS rn
            FROM participants
            WHERE status IN ('invited', 'joined')
        )
        UPDATE participants
        SET status = 'left', left_at = COALESCE(left_at, NOW())
        WHERE id IN (SELECT id FROM ranked WHERE rn > 1)
        """
    )
    op.execute(
        """
        WITH ranked AS (
            SELECT id, ROW_NUMBER() OVER (
                PARTITION BY room_id ORDER BY started_at DESC, id DESC
            ) AS rn
            FROM room_sessions
            WHERE status = 'active'
        )
        UPDATE room_sessions
        SET status = 'ended', ended_at = COALESCE(ended_at, NOW())
        WHERE id IN (SELECT id FROM ranked WHERE rn > 1)
        """
    )

    op.add_column(
        "media_sessions",
        sa.Column("session_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.add_column(
        "media_sessions",
        sa.Column("connection_id", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "media_sessions",
        sa.Column("last_heartbeat_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_foreign_key(
        "fk_media_sessions_session_id",
        "media_sessions",
        "room_sessions",
        ["session_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_media_sessions_session_id", "media_sessions", ["session_id"], unique=False)
    op.create_index("uq_media_sessions_connection_id", "media_sessions", ["connection_id"], unique=True)
    op.create_index(
        "ix_media_sessions_status_heartbeat",
        "media_sessions",
        ["status", "last_heartbeat_at"],
        unique=False,
    )

    op.add_column(
        "usage_records",
        sa.Column("media_session_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.create_foreign_key(
        "fk_usage_records_media_session_id",
        "usage_records",
        "media_sessions",
        ["media_session_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "uq_usage_records_media_session_id",
        "usage_records",
        ["media_session_id"],
        unique=True,
    )
    op.create_index("ix_usage_records_session_id", "usage_records", ["session_id"], unique=False)
    op.create_index("ix_usage_records_participant_id", "usage_records", ["participant_id"], unique=False)
    op.create_index(
        "ix_usage_records_room_participant",
        "usage_records",
        ["room_id", "participant_id"],
        unique=False,
    )

    op.create_index(
        "uq_participants_room_ext_active",
        "participants",
        ["room_id", "external_user_id"],
        unique=True,
        postgresql_where=sa.text("status IN ('invited', 'joined')"),
    )
    op.create_index(
        "uq_room_sessions_active_room",
        "room_sessions",
        ["room_id"],
        unique=True,
        postgresql_where=sa.text("status = 'active'"),
    )

    op.create_check_constraint(
        "ck_rooms_max_participants",
        "rooms",
        "max_participants >= 2 AND max_participants <= 200",
    )
    op.create_check_constraint(
        "ck_rooms_status",
        "rooms",
        "status IN ('active', 'closed', 'expired', 'failed')",
    )
    op.create_check_constraint(
        "ck_participants_status",
        "participants",
        "status IN ('invited', 'joined', 'left')",
    )
    op.create_check_constraint(
        "ck_room_sessions_status",
        "room_sessions",
        "status IN ('active', 'ended', 'failed')",
    )
    op.create_check_constraint(
        "ck_room_sessions_peak_nonneg",
        "room_sessions",
        "peak_participants >= 0",
    )
    op.create_check_constraint(
        "ck_media_sessions_status",
        "media_sessions",
        "status IN ('connecting', 'active', 'ended', 'failed')",
    )
    op.create_check_constraint(
        "ck_media_sessions_counts_nonneg",
        "media_sessions",
        "producer_count >= 0 AND consumer_count >= 0",
    )
    op.create_check_constraint(
        "ck_usage_records_nonneg",
        "usage_records",
        "duration_seconds >= 0 AND audio_bytes_sent >= 0 AND audio_bytes_received >= 0",
    )


def downgrade() -> None:
    op.drop_constraint("ck_usage_records_nonneg", "usage_records", type_="check")
    op.drop_constraint("ck_media_sessions_counts_nonneg", "media_sessions", type_="check")
    op.drop_constraint("ck_media_sessions_status", "media_sessions", type_="check")
    op.drop_constraint("ck_room_sessions_peak_nonneg", "room_sessions", type_="check")
    op.drop_constraint("ck_room_sessions_status", "room_sessions", type_="check")
    op.drop_constraint("ck_participants_status", "participants", type_="check")
    op.drop_constraint("ck_rooms_status", "rooms", type_="check")
    op.drop_constraint("ck_rooms_max_participants", "rooms", type_="check")

    op.drop_index("uq_room_sessions_active_room", table_name="room_sessions")
    op.drop_index("uq_participants_room_ext_active", table_name="participants")

    op.drop_index("ix_usage_records_room_participant", table_name="usage_records")
    op.drop_index("ix_usage_records_participant_id", table_name="usage_records")
    op.drop_index("ix_usage_records_session_id", table_name="usage_records")
    op.drop_index("uq_usage_records_media_session_id", table_name="usage_records")
    op.drop_constraint("fk_usage_records_media_session_id", "usage_records", type_="foreignkey")
    op.drop_column("usage_records", "media_session_id")

    op.drop_index("ix_media_sessions_status_heartbeat", table_name="media_sessions")
    op.drop_index("uq_media_sessions_connection_id", table_name="media_sessions")
    op.drop_index("ix_media_sessions_session_id", table_name="media_sessions")
    op.drop_constraint("fk_media_sessions_session_id", "media_sessions", type_="foreignkey")
    op.drop_column("media_sessions", "last_heartbeat_at")
    op.drop_column("media_sessions", "connection_id")
    op.drop_column("media_sessions", "session_id")
