from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import record_audit_log
from app.db import get_db
from app.models import WebhookDelivery, WebhookEndpoint
from app.schemas import (
    WebhookCreatedResponse,
    WebhookCreateRequest,
    WebhookDeliveryResponse,
    WebhookResponse,
    WebhookUpdateRequest,
)
from app.security import (
    AuthContext,
    enforce_rate_limit,
    get_auth_context,
    resolve_authorized_project,
)
from app.webhooks import (
    deliver_webhook_row,
    ensure_webhook_url_allowed,
    generate_webhook_secret,
    validate_events_list,
)

router = APIRouter(
    prefix="/v1/projects/{project_id}/webhooks",
    tags=["webhooks"],
    dependencies=[Depends(enforce_rate_limit)],
)


def _to_webhook_response(ep: WebhookEndpoint) -> WebhookResponse:
    return WebhookResponse(
        id=ep.id,
        project_id=ep.project_id,
        url=ep.url,
        events=list(ep.events or []),
        status=ep.status,
        created_at=ep.created_at,
        updated_at=ep.updated_at,
    )


def _to_delivery_response(d: WebhookDelivery) -> WebhookDeliveryResponse:
    return WebhookDeliveryResponse(
        id=d.id,
        project_id=d.project_id,
        endpoint_id=d.endpoint_id,
        event_id=d.event_id,
        event_type=d.event_type,
        status=d.status,
        attempt_count=d.attempt_count,
        next_attempt_at=d.next_attempt_at,
        last_status_code=d.last_status_code,
        last_error=d.last_error,
        delivered_at=d.delivered_at,
        created_at=d.created_at,
    )


@router.post("", response_model=WebhookCreatedResponse, status_code=status.HTTP_201_CREATED)
def create_webhook(
    project_id: uuid.UUID,
    payload: WebhookCreateRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> WebhookCreatedResponse:
    project = resolve_authorized_project(db, ctx, project_id)
    try:
        validated_url = ensure_webhook_url_allowed(payload.url)
        validated_events = validate_events_list(payload.events)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    secret = generate_webhook_secret()
    ep = WebhookEndpoint(
        project_id=project.id,
        url=validated_url,
        signing_secret=secret,
        events=validated_events,
        status="active",
    )
    db.add(ep)
    db.flush()

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=project.id,
        action="webhook.created",
        resource_type="webhook_endpoint",
        resource_id=str(ep.id),
        details={"url": validated_url, "events": validated_events},
        request=request,
    )
    db.commit()
    db.refresh(ep)

    return WebhookCreatedResponse(
        id=ep.id,
        project_id=ep.project_id,
        url=ep.url,
        events=list(ep.events or []),
        status=ep.status,
        created_at=ep.created_at,
        updated_at=ep.updated_at,
        signing_secret=secret,
    )


@router.get("", response_model=list[WebhookResponse])
def list_webhooks(
    project_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[WebhookResponse]:
    project = resolve_authorized_project(db, ctx, project_id)
    endpoints = list(
        db.scalars(
            select(WebhookEndpoint)
            .where(WebhookEndpoint.project_id == project.id)
            .order_by(WebhookEndpoint.created_at.desc())
        )
    )
    return [_to_webhook_response(ep) for ep in endpoints]


@router.patch("/{webhook_id}", response_model=WebhookResponse)
def update_webhook(
    project_id: uuid.UUID,
    webhook_id: uuid.UUID,
    payload: WebhookUpdateRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> WebhookResponse:
    project = resolve_authorized_project(db, ctx, project_id)
    ep = db.get(WebhookEndpoint, webhook_id)
    if not ep or ep.project_id != project.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Webhook endpoint not found")

    try:
        if payload.url is not None:
            ep.url = ensure_webhook_url_allowed(payload.url)
        if payload.events is not None:
            ep.events = validate_events_list(payload.events)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    if payload.status is not None:
        ep.status = payload.status

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=project.id,
        action="webhook.updated",
        resource_type="webhook_endpoint",
        resource_id=str(ep.id),
        details={"status": ep.status},
        request=request,
    )
    db.commit()
    db.refresh(ep)
    return _to_webhook_response(ep)


@router.delete("/{webhook_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_webhook(
    project_id: uuid.UUID,
    webhook_id: uuid.UUID,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> None:
    project = resolve_authorized_project(db, ctx, project_id)
    ep = db.get(WebhookEndpoint, webhook_id)
    if not ep or ep.project_id != project.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Webhook endpoint not found")

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=project.id,
        action="webhook.deleted",
        resource_type="webhook_endpoint",
        resource_id=str(ep.id),
        request=request,
    )
    db.delete(ep)
    db.commit()


@router.get("/deliveries", response_model=list[WebhookDeliveryResponse])
def list_webhook_deliveries(
    project_id: uuid.UUID,
    endpoint_id: uuid.UUID | None = Query(default=None),
    delivery_status: str | None = Query(default=None, alias="status"),
    limit: int = Query(default=50, ge=1, le=200),
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[WebhookDeliveryResponse]:
    project = resolve_authorized_project(db, ctx, project_id)
    stmt = select(WebhookDelivery).where(WebhookDelivery.project_id == project.id)
    if endpoint_id is not None:
        stmt = stmt.where(WebhookDelivery.endpoint_id == endpoint_id)
    if delivery_status is not None:
        stmt = stmt.where(WebhookDelivery.status == delivery_status)
    rows = list(db.scalars(stmt.order_by(WebhookDelivery.created_at.desc()).limit(limit)))
    return [_to_delivery_response(d) for d in rows]


@router.post("/deliveries/{delivery_id}/redeliver", response_model=WebhookDeliveryResponse)
def redeliver_webhook(
    project_id: uuid.UUID,
    delivery_id: uuid.UUID,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> WebhookDeliveryResponse:
    project = resolve_authorized_project(db, ctx, project_id)
    delivery = db.get(WebhookDelivery, delivery_id)
    if not delivery or delivery.project_id != project.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Webhook delivery not found")

    endpoint = db.get(WebhookEndpoint, delivery.endpoint_id)
    if not endpoint:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Webhook endpoint not found")

    deliver_webhook_row(db, delivery, endpoint)

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=project.id,
        action="webhook.redelivered",
        resource_type="webhook_delivery",
        resource_id=str(delivery.id),
        details={"status": delivery.status, "attempt_count": delivery.attempt_count},
        request=request,
    )
    db.commit()
    db.refresh(delivery)
    return _to_delivery_response(delivery)
