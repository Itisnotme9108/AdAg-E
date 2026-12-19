from __future__ import annotations

import math
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import (
    AgentSession,
    BillingPlan,
    CreditLedgerEntry,
    ProjectSubscription,
    Room,
    UsageRecord,
)


def _seed_default_plans_if_empty(db: Session) -> None:
    existing = db.scalar(select(BillingPlan.id).limit(1))
    if existing is not None:
        return
    defaults = [
        BillingPlan(
            id=uuid.UUID("00000000-0000-0000-0000-000000000001"),
            slug="free",
            name="Free Developer",
            max_concurrent_rooms=20,
            max_participants_per_room=50,
            monthly_audio_minutes_limit=2000,
            monthly_ai_minutes_limit=120,
            audio_rate_cents_per_min=1,
            ai_rate_cents_per_min=5,
            included_credits_cents=10000,
            is_active=True,
        ),
        BillingPlan(
            id=uuid.UUID("00000000-0000-0000-0000-000000000002"),
            slug="pro",
            name="Pro Production",
            max_concurrent_rooms=100,
            max_participants_per_room=100,
            monthly_audio_minutes_limit=50000,
            monthly_ai_minutes_limit=5000,
            audio_rate_cents_per_min=1,
            ai_rate_cents_per_min=4,
            included_credits_cents=50000,
            is_active=True,
        ),
        BillingPlan(
            id=uuid.UUID("00000000-0000-0000-0000-000000000003"),
            slug="enterprise",
            name="Enterprise Scale",
            max_concurrent_rooms=1000,
            max_participants_per_room=500,
            monthly_audio_minutes_limit=1000000,
            monthly_ai_minutes_limit=100000,
            audio_rate_cents_per_min=1,
            ai_rate_cents_per_min=3,
            included_credits_cents=250000,
            is_active=True,
        ),
    ]
    for plan in defaults:
        db.add(plan)
    db.flush()


def get_or_create_subscription(
    db: Session,
    project_id: uuid.UUID,
    *,
    for_update: bool = False,
) -> tuple[ProjectSubscription, BillingPlan]:
    _seed_default_plans_if_empty(db)
    stmt = select(ProjectSubscription).where(ProjectSubscription.project_id == project_id)
    if for_update:
        stmt = stmt.with_for_update()
    sub = db.scalar(stmt)
    if sub is None:
        free_plan = db.scalar(select(BillingPlan).where(BillingPlan.slug == "free"))
        assert free_plan is not None
        now = datetime.now(timezone.utc)
        sub = ProjectSubscription(
            project_id=project_id,
            plan_id=free_plan.id,
            status="active",
            credit_balance_cents=free_plan.included_credits_cents,
            enforce_hard_limits=True,
            current_period_start=now,
            current_period_end=now + timedelta(days=30),
        )
        db.add(sub)
        db.flush()
        db.add(
            CreditLedgerEntry(
                project_id=project_id,
                entry_type="grant",
                amount_cents=free_plan.included_credits_cents,
                balance_after_cents=sub.credit_balance_cents,
                reference_id=f"welcome_grant:{project_id}",
                description=f"Initial {free_plan.name} plan credit grant",
            )
        )
        db.flush()
    plan = db.get(BillingPlan, sub.plan_id)
    assert plan is not None
    return sub, plan


def get_period_usage_totals(
    db: Session,
    project_id: uuid.UUID,
    period_start: datetime,
) -> dict[str, int]:
    audio_seconds = int(
        db.scalar(
            select(func.coalesce(func.sum(UsageRecord.duration_seconds), 0)).where(
                UsageRecord.project_id == project_id,
                UsageRecord.recorded_at >= period_start,
            )
        )
        or 0
    )
    ai_stt_seconds = int(
        db.scalar(
            select(func.coalesce(func.sum(AgentSession.stt_seconds), 0)).where(
                AgentSession.project_id == project_id,
                AgentSession.started_at >= period_start,
            )
        )
        or 0
    )
    return {
        "audio_seconds": audio_seconds,
        "audio_minutes": math.ceil(audio_seconds / 60) if audio_seconds > 0 else 0,
        "ai_seconds": ai_stt_seconds,
        "ai_minutes": math.ceil(ai_stt_seconds / 60) if ai_stt_seconds > 0 else 0,
    }


def enforce_room_creation_quota(
    db: Session,
    project_id: uuid.UUID,
    requested_max_participants: int,
) -> None:
    sub, plan = get_or_create_subscription(db, project_id)
    if not sub.enforce_hard_limits:
        return
    if sub.status != "active":
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=f"Subscription status '{sub.status}' prevents creating new rooms",
        )
    if sub.credit_balance_cents <= 0:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail="Insufficient project credits; top up billing balance to create rooms",
        )
    if requested_max_participants > plan.max_participants_per_room:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=(
                f"Plan '{plan.slug}' allows max {plan.max_participants_per_room} participants per room "
                f"(requested {requested_max_participants})"
            ),
        )
    now = datetime.now(timezone.utc)
    active_rooms = int(
        db.scalar(
            select(func.count(Room.id)).where(
                Room.project_id == project_id,
                Room.status == "active",
                Room.expires_at > now,
            )
        )
        or 0
    )
    if active_rooms >= plan.max_concurrent_rooms:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=f"Plan '{plan.slug}' max_concurrent_rooms limit ({plan.max_concurrent_rooms}) reached",
        )


def enforce_join_quota(
    db: Session,
    project_id: uuid.UUID,
    current_room_participants: int,
) -> None:
    sub, plan = get_or_create_subscription(db, project_id)
    if not sub.enforce_hard_limits:
        return
    if sub.status != "active" or sub.credit_balance_cents <= 0:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail="Insufficient project credits or inactive billing subscription",
        )
    if current_room_participants >= plan.max_participants_per_room:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=f"Plan '{plan.slug}' max_participants_per_room ({plan.max_participants_per_room}) reached",
        )
    usage = get_period_usage_totals(db, project_id, sub.current_period_start)
    if usage["audio_minutes"] >= plan.monthly_audio_minutes_limit:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=f"Plan '{plan.slug}' monthly_audio_minutes_limit ({plan.monthly_audio_minutes_limit}) exceeded",
        )


def enforce_agent_start_quota(db: Session, project_id: uuid.UUID) -> None:
    sub, plan = get_or_create_subscription(db, project_id)
    if not sub.enforce_hard_limits:
        return
    if sub.status != "active" or sub.credit_balance_cents <= 0:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail="Insufficient project credits or inactive billing subscription",
        )
    usage = get_period_usage_totals(db, project_id, sub.current_period_start)
    if usage["ai_minutes"] >= plan.monthly_ai_minutes_limit:
        raise HTTPException(
            status_code=status.HTTP_402_PAYMENT_REQUIRED,
            detail=f"Plan '{plan.slug}' monthly_ai_minutes_limit ({plan.monthly_ai_minutes_limit}) exceeded",
        )


def debit_usage_record_credits(db: Session, usage_row: UsageRecord) -> int:
    if usage_row.duration_seconds <= 0:
        return 0
    ref_id = f"usage:{usage_row.id}"
    if db.scalar(select(CreditLedgerEntry.id).where(CreditLedgerEntry.reference_id == ref_id)):
        return 0
    sub, plan = get_or_create_subscription(db, usage_row.project_id, for_update=True)
    minutes = max(1, math.ceil(usage_row.duration_seconds / 60))
    cost_cents = minutes * max(0, plan.audio_rate_cents_per_min)
    if cost_cents <= 0:
        return 0
    sub.credit_balance_cents -= cost_cents
    db.add(
        CreditLedgerEntry(
            project_id=usage_row.project_id,
            entry_type="usage_debit",
            amount_cents=-cost_cents,
            balance_after_cents=sub.credit_balance_cents,
            reference_id=ref_id,
            description=f"Audio usage ({minutes} min @ {plan.audio_rate_cents_per_min}c/min, room {usage_row.room_id})",
        )
    )
    return cost_cents


def debit_agent_telemetry_credits(
    db: Session,
    agent: AgentSession,
    stt_seconds_delta: int,
    sequence_token: str,
) -> int:
    if stt_seconds_delta <= 0:
        return 0
    ref_id = f"ai:{agent.id}:{sequence_token}"
    if db.scalar(select(CreditLedgerEntry.id).where(CreditLedgerEntry.reference_id == ref_id)):
        return 0
    sub, plan = get_or_create_subscription(db, agent.project_id, for_update=True)
    minutes = max(1, math.ceil(stt_seconds_delta / 60))
    cost_cents = minutes * max(0, plan.ai_rate_cents_per_min)
    if cost_cents <= 0:
        return 0
    sub.credit_balance_cents -= cost_cents
    db.add(
        CreditLedgerEntry(
            project_id=agent.project_id,
            entry_type="ai_debit",
            amount_cents=-cost_cents,
            balance_after_cents=sub.credit_balance_cents,
            reference_id=ref_id,
            description=f"Conversational AI usage ({stt_seconds_delta}s, agent {agent.id})",
        )
    )
    return cost_cents
