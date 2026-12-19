from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import logging
import secrets
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import WebhookDelivery, WebhookEndpoint

logger = logging.getLogger("yourvideo.webhooks")

WEBHOOK_EVENT_TYPES = (
    "room.started",
    "room.closed",
    "participant.joined",
    "participant.left",
    "participant.kicked",
    "track.published",
    "track.unpublished",
    "usage.recorded",
    "agent.started",
    "agent.stopped",
)

MAX_DELIVERY_ATTEMPTS = 5


def generate_webhook_secret() -> str:
    return f"whsec_{secrets.token_urlsafe(32)}"


def validate_webhook_url(raw_url: str, *, is_production: bool) -> str:
    url = raw_url.strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Webhook URL must be a valid http:// or https:// URL")

    host = parsed.hostname.lower()
    if is_production:
        if parsed.scheme != "https":
            raise ValueError("Webhook URL must use https:// in production")
        if host in {"localhost", "127.0.0.1", "::1", "0.0.0.0"}:
            raise ValueError("Webhook URL cannot target localhost in production")
        try:
            ip = ipaddress.ip_address(host)
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
                raise ValueError("Webhook URL cannot target private or loopback IPs in production")
        except ValueError as exc:
            if "Webhook URL" in str(exc):
                raise
    return url


def sign_webhook_payload(secret: str, timestamp: int, raw_body: str) -> str:
    signed_content = f"{timestamp}.{raw_body}".encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), signed_content, hashlib.sha256).hexdigest()
    return f"t={timestamp},v1={digest}"


def enqueue_webhook_event(
    db: Session,
    *,
    project_id: uuid.UUID,
    event_type: str,
    data: dict[str, Any],
    event_id: str | None = None,
) -> list[WebhookDelivery]:
    """Writes durable outbox delivery rows inside the caller's DB transaction."""
    endpoints = list(
        db.scalars(
            select(WebhookEndpoint).where(
                WebhookEndpoint.project_id == project_id,
                WebhookEndpoint.status == "active",
            )
        )
    )
    if not endpoints:
        return []

    now = datetime.now(timezone.utc)
    eid = (event_id or uuid.uuid4().hex)[:64]
    envelope = {
        "id": eid,
        "type": event_type,
        "created_at": now.isoformat(),
        "project_id": str(project_id),
        "data": data,
    }

    created: list[WebhookDelivery] = []
    for ep in endpoints:
        if ep.events and event_type not in ep.events:
            continue
        existing = db.scalar(
            select(WebhookDelivery.id).where(
                WebhookDelivery.endpoint_id == ep.id,
                WebhookDelivery.event_id == eid,
            )
        )
        if existing is not None:
            continue
        delivery = WebhookDelivery(
            project_id=project_id,
            endpoint_id=ep.id,
            event_id=eid,
            event_type=event_type,
            payload=envelope,
            status="pending",
            attempt_count=0,
            next_attempt_at=now,
        )
        db.add(delivery)
        created.append(delivery)
    return created


def deliver_webhook_row(
    db: Session,
    delivery: WebhookDelivery,
    endpoint: WebhookEndpoint,
    *,
    timeout_seconds: float = 5.0,
) -> bool:
    now = datetime.now(timezone.utc)
    raw_body = json.dumps(delivery.payload, separators=(",", ":"), sort_keys=True)
    ts = int(time.time())
    signature = sign_webhook_payload(endpoint.signing_secret, ts, raw_body)

    delivery.attempt_count += 1
    try:
        resp = httpx.post(
            endpoint.url,
            content=raw_body,
            headers={
                "Content-Type": "application/json",
                "X-YourVideo-Event": delivery.event_type,
                "X-YourVideo-Delivery-Id": str(delivery.id),
                "X-YourVideo-Signature": signature,
            },
            timeout=timeout_seconds,
        )
        delivery.last_status_code = resp.status_code
        if 200 <= resp.status_code < 300:
            delivery.status = "delivered"
            delivery.delivered_at = now
            delivery.last_error = None
            return True
        delivery.last_error = f"HTTP {resp.status_code}"
    except Exception as exc:
        delivery.last_status_code = None
        delivery.last_error = f"{type(exc).__name__}: {str(exc)[:300]}"

    if delivery.attempt_count >= MAX_DELIVERY_ATTEMPTS:
        delivery.status = "dead"
    else:
        delivery.status = "failed"
        backoff = min(3600, 5 * (2 ** (delivery.attempt_count - 1)))
        delivery.next_attempt_at = now + timedelta(seconds=backoff)
    return False


def process_pending_webhooks(db: Session, *, limit: int = 50) -> int:
    now = datetime.now(timezone.utc)
    deliveries = list(
        db.scalars(
            select(WebhookDelivery)
            .where(
                WebhookDelivery.status.in_(["pending", "failed"]),
                WebhookDelivery.next_attempt_at <= now,
            )
            .order_by(WebhookDelivery.next_attempt_at.asc())
            .limit(limit)
            .with_for_update(skip_locked=True)
        )
    )
    if not deliveries:
        return 0

    processed = 0
    for delivery in deliveries:
        endpoint = db.get(WebhookEndpoint, delivery.endpoint_id)
        if not endpoint or endpoint.status != "active":
            delivery.status = "dead"
            delivery.last_error = "Endpoint disabled or deleted"
            processed += 1
            continue
        deliver_webhook_row(db, delivery, endpoint)
        processed += 1

    db.commit()
    return processed


def validate_events_list(events: list[str]) -> list[str]:
    if not events:
        return []
    cleaned = [e.strip() for e in events if e.strip()]
    invalid = [e for e in cleaned if e not in WEBHOOK_EVENT_TYPES]
    if invalid:
        raise ValueError(f"Unsupported webhook event types: {', '.join(invalid)}")
    return list(dict.fromkeys(cleaned))


def ensure_webhook_url_allowed(url: str) -> str:
    return validate_webhook_url(url, is_production=get_settings().is_production)
