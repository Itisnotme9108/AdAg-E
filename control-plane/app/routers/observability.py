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
_http_errors_total = 0
_http_duration_ms_sum = 0.0
_http_duration_ms_count = 0
_room_create_failures_total = 0
_token_issue_failures_total = 0
_provider_errors_total = 0
_webhook_failures_total = 0


def increment_http_requests() -> None:
    global _http_requests_total
    with _metrics_lock:
        _http_requests_total += 1


def record_http_request(*, status_code: int, duration_ms: float) -> None:
    global _http_requests_total, _http_errors_total, _http_duration_ms_sum, _http_duration_ms_count
    with _metrics_lock:
        _http_requests_total += 1
        if status_code >= 400:
            _http_errors_total += 1
        _http_duration_ms_sum += max(0.0, float(duration_ms))
        _http_duration_ms_count += 1


def record_room_create_failure() -> None:
    global _room_create_failures_total
    with _metrics_lock:
        _room_create_failures_total += 1


def record_token_issue_failure() -> None:
    global _token_issue_failures_total
    with _metrics_lock:
        _token_issue_failures_total += 1


def record_provider_error() -> None:
    global _provider_errors_total
    with _metrics_lock:
        _provider_errors_total += 1


def record_webhook_failure() -> None:
    global _webhook_failures_total
    with _metrics_lock:
        _webhook_failures_total += 1


@router.get("/health")
def liveness() -> dict[str, str]:
    """Process liveness probe — returns 200 whenever the FastAPI worker is alive."""
    return {"status": "ok", "service": "yourvideo-control-plane"}


@router.get("/health/provider")
def provider_health(response: Response) -> dict[str, Any]:
    """Dedicated external media-provider probe (LiveKit Cloud reachability & config)."""
    provider = get_media_provider()
    ps = run_provider_async(provider.health_check())
    if not ps.ok:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {
        "status": "ok" if ps.ok else "unavailable",
        "provider": ps.provider_name,
        "configured": ps.configured,
        "ok": ps.ok,
        "simulated": ps.simulated,
        "latency_ms": ps.latency_ms,
        "active_room_count": ps.active_room_count,
        "detail": ps.detail,
    }


@router.get("/ready")
def readiness(response: Response, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Backend readiness probe.

    Returns 503 only when core dependencies (PostgreSQL or Redis) are unavailable.
    An external LiveKit Cloud outage marks `status: "degraded"` while keeping core
    readiness distinguishable from a backend crash.
    """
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

    core_ready = db_ok and redis_ok
    if not core_ready:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        overall = "not_ready"
    elif not provider_status.ok:
        overall = "degraded"
    else:
        overall = "ready"

    return {
        "status": overall,
        "core_ready": core_ready,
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
    db_up = 0
    active_rooms = 0
    joined_participants = 0
    pending_webhooks = 0
    failed_webhooks = 0
    try:
        db.execute(text("SELECT 1"))
        db_up = 1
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
    except Exception:
        db_up = 0

    redis_up = 0
    try:
        redis_up = 1 if bool(get_redis().ping()) else 0
    except Exception:
        redis_up = 0

    with _metrics_lock:
        req_total = _http_requests_total
        err_total = _http_errors_total
        dur_sum = _http_duration_ms_sum
        dur_count = _http_duration_ms_count
        room_fail = _room_create_failures_total
        tok_fail = _token_issue_failures_total
        prov_err = _provider_errors_total
        wh_fail = _webhook_failures_total

    lines = [
        "# TYPE yourvideo_http_requests_total counter",
        f"yourvideo_http_requests_total {req_total}",
        "# TYPE yourvideo_http_errors_total counter",
        f"yourvideo_http_errors_total {err_total}",
        "# TYPE yourvideo_http_request_duration_ms_sum counter",
        f"yourvideo_http_request_duration_ms_sum {dur_sum:.2f}",
        "# TYPE yourvideo_http_request_duration_ms_count counter",
        f"yourvideo_http_request_duration_ms_count {dur_count}",
        "# TYPE yourvideo_room_create_failures_total counter",
        f"yourvideo_room_create_failures_total {room_fail}",
        "# TYPE yourvideo_token_issue_failures_total counter",
        f"yourvideo_token_issue_failures_total {tok_fail}",
        "# TYPE yourvideo_provider_errors_total counter",
        f"yourvideo_provider_errors_total {prov_err}",
        "# TYPE yourvideo_webhook_failures_total counter",
        f"yourvideo_webhook_failures_total {wh_fail}",
        "# TYPE yourvideo_db_up gauge",
        f"yourvideo_db_up {db_up}",
        "# TYPE yourvideo_redis_up gauge",
        f"yourvideo_redis_up {redis_up}",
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
