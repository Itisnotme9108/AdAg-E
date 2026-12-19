from __future__ import annotations

import csv
import io
import math
import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import record_audit_log
from app.billing import get_or_create_subscription, get_period_usage_totals
from app.db import get_db
from app.models import (
    AgentSession,
    BillingPlan,
    CreditLedgerEntry,
    UsageRecord,
)
from app.schemas import (
    BillingOverviewResponse,
    BillingPlanResponse,
    ChangePlanRequest,
    CreditLedgerEntryResponse,
    CreditTopUpRequest,
    ProjectSubscriptionResponse,
)
from app.security import AuthContext, enforce_rate_limit, get_auth_context, resolve_authorized_project

router = APIRouter(prefix="/v1", tags=["billing"], dependencies=[Depends(enforce_rate_limit)])


def _to_sub_response(sub, plan: BillingPlan) -> ProjectSubscriptionResponse:
    return ProjectSubscriptionResponse(
        id=sub.id,
        project_id=sub.project_id,
        plan_slug=plan.slug,
        plan_name=plan.name,
        status=sub.status,
        credit_balance_cents=sub.credit_balance_cents,
        enforce_hard_limits=sub.enforce_hard_limits,
        max_concurrent_rooms=plan.max_concurrent_rooms,
        max_participants_per_room=plan.max_participants_per_room,
        monthly_audio_minutes_limit=plan.monthly_audio_minutes_limit,
        monthly_ai_minutes_limit=plan.monthly_ai_minutes_limit,
        current_period_start=sub.current_period_start,
        current_period_end=sub.current_period_end,
    )


@router.get("/billing/plans", response_model=list[BillingPlanResponse])
def list_billing_plans(
    _ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[BillingPlanResponse]:
    plans = list(
        db.scalars(
            select(BillingPlan)
            .where(BillingPlan.is_active.is_(True))
            .order_by(BillingPlan.max_concurrent_rooms.asc())
        )
    )
    return [
        BillingPlanResponse(
            id=p.id,
            slug=p.slug,
            name=p.name,
            max_concurrent_rooms=p.max_concurrent_rooms,
            max_participants_per_room=p.max_participants_per_room,
            monthly_audio_minutes_limit=p.monthly_audio_minutes_limit,
            monthly_ai_minutes_limit=p.monthly_ai_minutes_limit,
            audio_rate_cents_per_min=p.audio_rate_cents_per_min,
            ai_rate_cents_per_min=p.ai_rate_cents_per_min,
            included_credits_cents=p.included_credits_cents,
            is_active=p.is_active,
        )
        for p in plans
    ]


@router.get("/projects/{project_id}/billing", response_model=BillingOverviewResponse)
def get_project_billing(
    project_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> BillingOverviewResponse:
    project = resolve_authorized_project(db, ctx, project_id)
    sub, plan = get_or_create_subscription(db, project.id)
    db.commit()
    usage = get_period_usage_totals(db, project.id, sub.current_period_start)
    ledger_rows = list(
        db.scalars(
            select(CreditLedgerEntry)
            .where(CreditLedgerEntry.project_id == project.id)
            .order_by(CreditLedgerEntry.created_at.desc())
            .limit(50)
        )
    )
    return BillingOverviewResponse(
        subscription=_to_sub_response(sub, plan),
        period_usage=usage,
        recent_ledger=[
            CreditLedgerEntryResponse(
                id=e.id,
                entry_type=e.entry_type,
                amount_cents=e.amount_cents,
                balance_after_cents=e.balance_after_cents,
                reference_id=e.reference_id,
                description=e.description,
                created_at=e.created_at,
            )
            for e in ledger_rows
        ],
    )


@router.post("/projects/{project_id}/billing/plan", response_model=ProjectSubscriptionResponse)
def change_project_plan(
    project_id: uuid.UUID,
    payload: ChangePlanRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> ProjectSubscriptionResponse:
    project = resolve_authorized_project(db, ctx, project_id)
    sub, _old_plan = get_or_create_subscription(db, project.id, for_update=True)
    new_plan = db.scalar(
        select(BillingPlan).where(
            BillingPlan.slug == payload.plan_slug.strip().lower(),
            BillingPlan.is_active.is_(True),
        )
    )
    if new_plan is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Billing plan '{payload.plan_slug}' not found",
        )
    sub.plan_id = new_plan.id
    if payload.enforce_hard_limits is not None:
        sub.enforce_hard_limits = payload.enforce_hard_limits

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=project.id,
        action="billing.plan_changed",
        resource_type="project_subscription",
        resource_id=str(sub.id),
        details={"plan_slug": new_plan.slug, "enforce_hard_limits": sub.enforce_hard_limits},
        request=request,
    )
    db.commit()
    db.refresh(sub)
    return _to_sub_response(sub, new_plan)


@router.post("/projects/{project_id}/billing/credits", response_model=CreditLedgerEntryResponse)
def adjust_project_credits(
    project_id: uuid.UUID,
    payload: CreditTopUpRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> CreditLedgerEntryResponse:
    project = resolve_authorized_project(db, ctx, project_id)
    if payload.reference_id:
        existing = db.scalar(
            select(CreditLedgerEntry).where(CreditLedgerEntry.reference_id == payload.reference_id)
        )
        if existing is not None:
            return CreditLedgerEntryResponse(
                id=existing.id,
                entry_type=existing.entry_type,
                amount_cents=existing.amount_cents,
                balance_after_cents=existing.balance_after_cents,
                reference_id=existing.reference_id,
                description=existing.description,
                created_at=existing.created_at,
            )

    sub, _plan = get_or_create_subscription(db, project.id, for_update=True)
    sub.credit_balance_cents += payload.amount_cents
    entry_type = "topup" if payload.amount_cents > 0 else "adjustment"
    entry = CreditLedgerEntry(
        project_id=project.id,
        entry_type=entry_type,
        amount_cents=payload.amount_cents,
        balance_after_cents=sub.credit_balance_cents,
        reference_id=payload.reference_id,
        description=payload.description.strip(),
    )
    db.add(entry)
    db.flush()

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=project.id,
        action="billing.credits_adjusted",
        resource_type="credit_ledger_entry",
        resource_id=str(entry.id),
        details={
            "amount_cents": payload.amount_cents,
            "balance_after_cents": sub.credit_balance_cents,
        },
        request=request,
    )
    db.commit()
    db.refresh(entry)
    return CreditLedgerEntryResponse(
        id=entry.id,
        entry_type=entry.entry_type,
        amount_cents=entry.amount_cents,
        balance_after_cents=entry.balance_after_cents,
        reference_id=entry.reference_id,
        description=entry.description,
        created_at=entry.created_at,
    )


@router.get("/projects/{project_id}/usage/export")
def export_project_usage_invoice(
    project_id: uuid.UUID,
    export_format: str = Query(default="json", alias="format", pattern="^(json|csv)$"),
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> Any:
    project = resolve_authorized_project(db, ctx, project_id)
    sub, plan = get_or_create_subscription(db, project.id)
    db.commit()

    usage_rows = list(
        db.scalars(
            select(UsageRecord)
            .where(UsageRecord.project_id == project.id)
            .order_by(UsageRecord.recorded_at.asc())
        )
    )
    agent_rows = list(
        db.scalars(
            select(AgentSession)
            .where(AgentSession.project_id == project.id)
            .order_by(AgentSession.started_at.asc())
        )
    )

    line_items: list[dict[str, Any]] = []
    total_audio_cents = 0
    total_ai_cents = 0

    for u in usage_rows:
        mins = max(1, math.ceil(u.duration_seconds / 60)) if u.duration_seconds > 0 else 0
        amount_cents = mins * plan.audio_rate_cents_per_min
        total_audio_cents += amount_cents
        line_items.append(
            {
                "item_type": "rtc_audio",
                "record_id": str(u.id),
                "room_id": str(u.room_id),
                "participant_id": str(u.participant_id),
                "duration_seconds": u.duration_seconds,
                "billable_minutes": mins,
                "unit_rate_cents": plan.audio_rate_cents_per_min,
                "amount_cents": amount_cents,
                "audio_bytes_sent": u.audio_bytes_sent,
                "audio_bytes_received": u.audio_bytes_received,
                "recorded_at": u.recorded_at.isoformat(),
            }
        )

    for a in agent_rows:
        mins = max(1, math.ceil(a.stt_seconds / 60)) if a.stt_seconds > 0 else 0
        amount_cents = mins * plan.ai_rate_cents_per_min
        total_ai_cents += amount_cents
        line_items.append(
            {
                "item_type": "ai_agent",
                "record_id": str(a.id),
                "room_id": str(a.room_id),
                "participant_id": str(a.participant_id),
                "duration_seconds": a.stt_seconds,
                "billable_minutes": mins,
                "unit_rate_cents": plan.ai_rate_cents_per_min,
                "amount_cents": amount_cents,
                "audio_bytes_sent": 0,
                "audio_bytes_received": 0,
                "recorded_at": a.started_at.isoformat(),
            }
        )

    if export_format == "csv":
        buf = io.StringIO()
        fieldnames = [
            "item_type",
            "record_id",
            "room_id",
            "participant_id",
            "duration_seconds",
            "billable_minutes",
            "unit_rate_cents",
            "amount_cents",
            "audio_bytes_sent",
            "audio_bytes_received",
            "recorded_at",
        ]
        writer = csv.DictWriter(buf, fieldnames=fieldnames)
        writer.writeheader()
        for row in line_items:
            writer.writerow(row)
        return Response(
            content=buf.getvalue(),
            media_type="text/csv",
            headers={
                "Content-Disposition": f'attachment; filename="yourvoice-invoice-{project.id}.csv"'
            },
        )

    return {
        "project_id": str(project.id),
        "project_name": project.name,
        "plan_slug": plan.slug,
        "credit_balance_cents": sub.credit_balance_cents,
        "summary": {
            "line_item_count": len(line_items),
            "rtc_audio_cents": total_audio_cents,
            "ai_agent_cents": total_ai_cents,
            "total_amount_cents": total_audio_cents + total_ai_cents,
        },
        "line_items": line_items,
    }
