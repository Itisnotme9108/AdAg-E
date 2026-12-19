"""Stage 4: AI agent sessions and multilingual transcripts.

Revision ID: 0004_stage4_ai_agents
Revises: 0003_stage2_api_parity_webhooks
Create Date: 2026-12-07
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "0004_stage4_ai_agents"
down_revision = "0003_stage2_api_parity_webhooks"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "agent_sessions",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("room_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("participant_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False, server_default="starting"),
        sa.Column("config", sa.JSON(), nullable=False),
        sa.Column("stt_seconds", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("llm_prompt_tokens", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("llm_completion_tokens", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("tts_characters", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("turn_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("avg_turn_latency_ms", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("error_message", sa.String(length=512), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["room_id"], ["rooms.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["participant_id"], ["participants.id"], ondelete="CASCADE"),
        sa.CheckConstraint(
            "status IN ('starting', 'active', 'stopping', 'stopped', 'failed')",
            name="ck_agent_sessions_status",
        ),
        sa.CheckConstraint(
            "stt_seconds >= 0 AND llm_prompt_tokens >= 0 AND llm_completion_tokens >= 0 AND tts_characters >= 0",
            name="ck_agent_sessions_usage_nonneg",
        ),
    )
    op.create_index("ix_agent_sessions_project_id", "agent_sessions", ["project_id"], unique=False)
    op.create_index("ix_agent_sessions_room_id", "agent_sessions", ["room_id"], unique=False)
    op.create_index(
        "ix_agent_sessions_participant_id", "agent_sessions", ["participant_id"], unique=False
    )
    op.create_index(
        "ix_agent_sessions_project_room",
        "agent_sessions",
        ["project_id", "room_id"],
        unique=False,
    )
    op.create_index("ix_agent_sessions_status", "agent_sessions", ["status"], unique=False)

    op.create_table(
        "agent_transcripts",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("room_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("agent_session_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("speaker_type", sa.String(length=32), nullable=False),
        sa.Column("speaker_id", sa.String(length=128), nullable=False),
        sa.Column("language", sa.String(length=32), nullable=False, server_default="en"),
        sa.Column("text", sa.String(length=4000), nullable=False),
        sa.Column("latency_ms", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["room_id"], ["rooms.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["agent_session_id"], ["agent_sessions.id"], ondelete="CASCADE"),
    )
    op.create_index(
        "ix_agent_transcripts_project_id", "agent_transcripts", ["project_id"], unique=False
    )
    op.create_index("ix_agent_transcripts_room_id", "agent_transcripts", ["room_id"], unique=False)
    op.create_index(
        "ix_agent_transcripts_agent_session_id",
        "agent_transcripts",
        ["agent_session_id"],
        unique=False,
    )
    op.create_index(
        "ix_agent_transcripts_session_created",
        "agent_transcripts",
        ["agent_session_id", "created_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_table("agent_transcripts")
    op.drop_table("agent_sessions")
