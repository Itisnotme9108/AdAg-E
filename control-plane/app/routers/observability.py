from __future__ import annotations

import logging
import threading
from typing import Any

from fastapi import APIRouter, Depends, Response, status
from fastapi.responses import PlainTextResponse
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.adapters.livekit import get_media_provider
from app.adapters.media_provider import run_provider_async
from app.db import get_db
from app.models import Participant, Room, WebhookDelivery
from app.redis_client import get_redis
from app.security import AuthContext, get_auth_context, verify_internal_secret

logger = logging.getLogger("yourvideo.observability")
router = APIRouter(tags=["observability"])

_metrics_lock = threading.Lock()
_http_requests_total = 0


def increment_http_requests() -> None:
    global _http_requests_total
    with _metrics_lock:
        _http_requests_total += 1


@router.get("/health")
def liveness() -> dict[str, str]:
    return {"status": "ok", "service": "yourvideo-control-plane"}


@router.get("/ready")
def readiness(response: Response, db: Session = Depends(get_db)) -> dict[str, Any]:
    db_ok = False
    try:
        db.execute(text("SELECT 1"))
        db_ok = True
    except Exception:
        db_ok = False

    redis_ok = False
    try:
        redis_ok = bool(get_redis().ping())
    except Exception:
        redis_ok = False

    provider = get_media_provider()
    provider_status = run_provider_async(provider.health_check())

    ready = db_ok and redis_ok and provider_status.ok
    if not ready:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {
        "status": "ready" if ready else "not_ready",
        "postgres": {"ok": db_ok},
        "redis": {"ok": redis_ok},
        "media_provider": {
            "provider": provider_status.provider_name,
            "configured": provider_status.configured,
            "ok": provider_status.ok,
            "simulated": provider_status.simulated,
            "latency_ms": provider_status.latency_ms,
            "detail": provider_status.detail,
        },
    }


@router.get("/v1/health")
def authenticated_health(
    _ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    db_ok = False
    active_rooms_db: int | None = None
    joined_participants_db: int | None = None
    try:
        db.execute(text("SELECT 1"))
        db_ok = True
        active_rooms_db = int(
            db.scalar(select(func.count(Room.id)).where(Room.status == "active")) or 0
        )
        joined_participants_db = int(
            db.scalar(select(func.count(Participant.id)).where(Participant.status == "joined")) or 0
        )
    except Exception as exc:
        logger.warning("Database health check failed: %s", type(exc).__name__)
        db_ok = False

    redis_ok = False
    try:
        redis_ok = bool(get_redis().ping())
    except Exception as exc:
        logger.warning("Redis health check failed: %s", type(exc).__name__)
        redis_ok = False

    provider = get_media_provider()
    ps = run_provider_async(provider.health_check())

    overall_ok = db_ok and redis_ok and ps.ok
    return {
        "status": "ok" if overall_ok else "degraded",
        "postgres": {"ok": db_ok},
        "redis": {"ok": redis_ok},
        "database_counts": {
            "active_rooms": active_rooms_db,
            "joined_participants": joined_participants_db,
        },
        "media_provider": {
            "provider": ps.provider_name,
            "configured": ps.configured,
            "ok": ps.ok,
            "simulated": ps.simulated,
            "latency_ms": ps.latency_ms,
            "active_room_count": ps.active_room_count,
            "detail": ps.detail,
        },
    }


@router.get(
    "/metrics",
    response_class=PlainTextResponse,
    dependencies=[Depends(verify_internal_secret)],
)
def prometheus_metrics(db: Session = Depends(get_db)) -> str:
    active_rooms = int(
        db.scalar(select(func.count(Room.id)).where(Room.status == "active")) or 0
    )
    joined_participants = int(
        db.scalar(select(func.count(Participant.id)).where(Participant.status == "joined")) or 0
    )
    pending_webhooks = int(
        db.scalar(
            select(func.count(WebhookDelivery.id)).where(WebhookDelivery.status == "pending")
        )
        or 0
    )
    failed_webhooks = int(
        db.scalar(
            select(func.count(WebhookDelivery.id)).where(
                WebhookDelivery.status.in_(["failed", "dead"])
            )
        )
        or 0
    )
    with _metrics_lock:
        req_total = _http_requests_total

    lines = [
        "# TYPE yourvideo_http_requests_total counter",
        f"yourvideo_http_requests_total {req_total}",
        "# TYPE yourvideo_active_rooms gauge",
        f"yourvideo_active_rooms {active_rooms}",
        "# TYPE yourvideo_joined_participants gauge",
        f"yourvideo_joined_participants {joined_participants}",
        "# TYPE yourvideo_webhook_deliveries_pending gauge",
        f"yourvideo_webhook_deliveries_pending {pending_webhooks}",
        "# TYPE yourvideo_webhook_deliveries_failed gauge",
        f"yourvideo_webhook_deliveries_failed {failed_webhooks}",
        "",
    ]
    return "\n".join(lines)
