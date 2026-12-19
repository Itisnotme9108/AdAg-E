from __future__ import annotations

import logging
import threading
from typing import Any

import httpx
from fastapi import APIRouter, Depends, Response, status
from fastapi.responses import PlainTextResponse
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db
from app.models import Participant, Room, WebhookDelivery
from app.redis_client import get_redis
from app.security import AuthContext, get_auth_context, verify_internal_secret

logger = logging.getLogger("yourvoice.observability")
router = APIRouter(tags=["observability"])

_metrics_lock = threading.Lock()
_http_requests_total = 0


def increment_http_requests() -> None:
    global _http_requests_total
    with _metrics_lock:
        _http_requests_total += 1


@router.get("/health")
def liveness() -> dict[str, str]:
    return {"status": "ok", "service": "yourvoice-control-plane"}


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

    ready = db_ok and redis_ok
    if not ready:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {
        "status": "ready" if ready else "not_ready",
        "postgres": {"ok": db_ok},
        "redis": {"ok": redis_ok},
    }


@router.get("/v1/health")
def authenticated_health(
    _ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    settings = get_settings()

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

    media_metrics: dict[str, Any] = {"reachable": False}
    try:
        resp = httpx.get(
            f"{settings.media_internal_url}/metrics",
            headers={"X-Internal-Secret": settings.internal_api_secret},
            timeout=2.0,
        )
        if resp.status_code == 200:
            media_metrics = {"reachable": True, **resp.json()}
        else:
            media_metrics = {"reachable": False, "status_code": resp.status_code}
    except Exception as exc:
        logger.debug("Media plane metrics unreachable: %s", type(exc).__name__)
        media_metrics = {"reachable": False, "error": "Media plane unreachable"}

    overall_ok = db_ok and redis_ok and bool(media_metrics.get("reachable"))
    return {
        "status": "ok" if overall_ok else "degraded",
        "postgres": {"ok": db_ok},
        "redis": {"ok": redis_ok},
        "database_counts": {
            "active_rooms": active_rooms_db,
            "joined_participants": joined_participants_db,
        },
        "media_plane": media_metrics,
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
        "# TYPE yourvoice_http_requests_total counter",
        f"yourvoice_http_requests_total {req_total}",
        "# TYPE yourvoice_active_rooms gauge",
        f"yourvoice_active_rooms {active_rooms}",
        "# TYPE yourvoice_joined_participants gauge",
        f"yourvoice_joined_participants {joined_participants}",
        "# TYPE yourvoice_webhook_deliveries_pending gauge",
        f"yourvoice_webhook_deliveries_pending {pending_webhooks}",
        "# TYPE yourvoice_webhook_deliveries_failed gauge",
        f"yourvoice_webhook_deliveries_failed {failed_webhooks}",
        "",
    ]
    return "\n".join(lines)
