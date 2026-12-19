"""Stage 5: Billing plans, project subscriptions, credit ledger, and usage quotas.

Revision ID: 0005_stage5_billing_plans
Revises: 0004_stage4_ai_agents
Create Date: 2026-12-07
"""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "0005_stage5_billing_plans"
down_revision = "0004_stage4_ai_agents"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "billing_plans",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("slug", sa.String(length=64), nullable=False, unique=True),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("max_concurrent_rooms", sa.Integer(), nullable=False, server_default="20"),
        sa.Column("max_participants_per_room", sa.Integer(), nullable=False, server_default="50"),
        sa.Column("monthly_audio_minutes_limit", sa.Integer(), nullable=False, server_default="2000"),
        sa.Column("monthly_ai_minutes_limit", sa.Integer(), nullable=False, server_default="120"),
        sa.Column("audio_rate_cents_per_min", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("ai_rate_cents_per_min", sa.Integer(), nullable=False, server_default="5"),
        sa.Column("included_credits_cents", sa.Integer(), nullable=False, server_default="10000"),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "max_concurrent_rooms > 0 AND max_participants_per_room > 0 "
            "AND monthly_audio_minutes_limit > 0 AND monthly_ai_minutes_limit >= 0",
            name="ck_billing_plans_limits_valid",
        ),
        sa.CheckConstraint(
            "audio_rate_cents_per_min >= 0 AND ai_rate_cents_per_min >= 0 AND included_credits_cents >= 0",
            name="ck_billing_plans_rates_nonneg",
        ),
    )
    op.create_index("ix_billing_plans_slug", "billing_plans", ["slug"], unique=True)

    op.create_table(
        "project_subscriptions",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False, unique=True),
        sa.Column("plan_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False, server_default="active"),
        sa.Column("credit_balance_cents", sa.Integer(), nullable=False, server_default="10000"),
        sa.Column("enforce_hard_limits", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("current_period_start", sa.DateTime(timezone=True), nullable=False),
        sa.Column("current_period_end", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["plan_id"], ["billing_plans.id"], ondelete="RESTRICT"),
        sa.CheckConstraint(
            "status IN ('active', 'past_due', 'suspended', 'canceled')",
            name="ck_project_subscriptions_status",
        ),
    )
    op.create_index(
        "ix_project_subscriptions_project_id",
        "project_subscriptions",
        ["project_id"],
        unique=True,
    )

    op.create_table(
        "credit_ledger_entries",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("entry_type", sa.String(length=32), nullable=False),
        sa.Column("amount_cents", sa.Integer(), nullable=False),
        sa.Column("balance_after_cents", sa.Integer(), nullable=False),
        sa.Column("reference_id", sa.String(length=128), nullable=True, unique=True),
        sa.Column("description", sa.String(length=255), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
        sa.CheckConstraint(
            "entry_type IN ('grant', 'topup', 'usage_debit', 'ai_debit', 'adjustment')",
            name="ck_credit_ledger_entry_type",
        ),
    )
    op.create_index(
        "ix_credit_ledger_entries_project_id",
        "credit_ledger_entries",
        ["project_id"],
        unique=False,
    )
    op.create_index(
        "ix_credit_ledger_project_created",
        "credit_ledger_entries",
        ["project_id", "created_at"],
        unique=False,
    )

    now = datetime.now(timezone.utc)
    plans_table = sa.table(
        "billing_plans",
        sa.column("id", postgresql.UUID(as_uuid=True)),
        sa.column("slug", sa.String),
        sa.column("name", sa.String),
        sa.column("max_concurrent_rooms", sa.Integer),
        sa.column("max_participants_per_room", sa.Integer),
        sa.column("monthly_audio_minutes_limit", sa.Integer),
        sa.column("monthly_ai_minutes_limit", sa.Integer),
        sa.column("audio_rate_cents_per_min", sa.Integer),
        sa.column("ai_rate_cents_per_min", sa.Integer),
        sa.column("included_credits_cents", sa.Integer),
        sa.column("is_active", sa.Boolean),
        sa.column("created_at", sa.DateTime(timezone=True)),
    )
    free_plan_id = uuid.UUID("00000000-0000-0000-0000-000000000001")
    op.bulk_insert(
        plans_table,
        [
            {
                "id": free_plan_id,
                "slug": "free",
                "name": "Free Developer",
                "max_concurrent_rooms": 20,
                "max_participants_per_room": 50,
                "monthly_audio_minutes_limit": 2000,
                "monthly_ai_minutes_limit": 120,
                "audio_rate_cents_per_min": 1,
                "ai_rate_cents_per_min": 5,
                "included_credits_cents": 10000,
                "is_active": True,
                "created_at": now,
            },
            {
                "id": uuid.UUID("00000000-0000-0000-0000-000000000002"),
                "slug": "pro",
                "name": "Pro Production",
                "max_concurrent_rooms": 100,
                "max_participants_per_room": 100,
                "monthly_audio_minutes_limit": 50000,
                "monthly_ai_minutes_limit": 5000,
                "audio_rate_cents_per_min": 1,
                "ai_rate_cents_per_min": 4,
                "included_credits_cents": 50000,
                "is_active": True,
                "created_at": now,
            },
            {
                "id": uuid.UUID("00000000-0000-0000-0000-000000000003"),
                "slug": "enterprise",
                "name": "Enterprise Scale",
                "max_concurrent_rooms": 1000,
                "max_participants_per_room": 500,
                "monthly_audio_minutes_limit": 1000000,
                "monthly_ai_minutes_limit": 100000,
                "audio_rate_cents_per_min": 1,
                "ai_rate_cents_per_min": 3,
                "included_credits_cents": 250000,
                "is_active": True,
                "created_at": now,
            },
        ],
    )

    conn = op.get_bind()
    existing_projects = conn.execute(sa.text("SELECT id FROM projects")).fetchall()
    period_end = now + timedelta(days=30)
    for row in existing_projects:
        conn.execute(
            sa.text(
                "INSERT INTO project_subscriptions "
                "(id, project_id, plan_id, status, credit_balance_cents, enforce_hard_limits, "
                "current_period_start, current_period_end, created_at, updated_at) "
                "VALUES (:id, :pid, :plan_id, 'active', 10000, true, :start, :end, :now, :now)"
            ),
            {
                "id": uuid.uuid4(),
                "pid": row[0],
                "plan_id": free_plan_id,
                "start": now,
                "end": period_end,
                "now": now,
            },
        )


def downgrade() -> None:
    op.drop_index("ix_credit_ledger_project_created", table_name="credit_ledger_entries")
    op.drop_index("ix_credit_ledger_entries_project_id", table_name="credit_ledger_entries")
    op.drop_table("credit_ledger_entries")
    op.drop_index("ix_project_subscriptions_project_id", table_name="project_subscriptions")
    op.drop_table("project_subscriptions")
    op.drop_index("ix_billing_plans_slug", table_name="billing_plans")
    op.drop_table("billing_plans")
