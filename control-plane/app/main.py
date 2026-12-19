from __future__ import annotations

import asyncio
import contextlib
import logging
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from opentelemetry import trace

from app.adapters.livekit import get_media_provider
from app.config import get_settings
from app.db import SessionLocal, engine
from app.reconciliation import reconcile_incomplete_sessions
from app.redis_client import close_redis
from app.routers import (
    agents,
    auth,
    billing,
    internal,
    livekit_webhooks,
    observability,
    projects,
    rooms,
    webhooks,
)
from app.routers.observability import increment_http_requests
from app.webhooks import process_pending_webhooks

settings = get_settings()

logging.basicConfig(
    level=getattr(logging, settings.log_level.upper(), logging.INFO),
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger("yourvideo.main")


async def _reconcile_loop(interval_seconds: int = 60) -> None:
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            provider = get_media_provider()
            with SessionLocal() as db:
                reconcile_incomplete_sessions(
                    db,
                    stale_after_seconds=settings.reconcile_stale_seconds,
                    provider=provider,
                )
        except Exception as exc:
            logger.warning("Background session reconciliation failed: %s", type(exc).__name__)


async def _webhook_loop(interval_seconds: float = 2.0) -> None:
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            with SessionLocal() as db:
                process_pending_webhooks(db, limit=25)
        except Exception as exc:
            logger.warning("Background webhook delivery failed: %s", type(exc).__name__)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if settings.media_provider == "mock":
        logger.warning(
            "MEDIA_PROVIDER=mock is active (development/test only — NOT connected to LiveKit Cloud)"
        )
    elif not settings.livekit_configured:
        logger.error(
            "MEDIA_PROVIDER=livekit but LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET are missing"
        )
    try:
        provider = get_media_provider()
        with SessionLocal() as db:
            reconcile_incomplete_sessions(
                db,
                stale_after_seconds=settings.reconcile_stale_seconds,
                provider=provider if provider.simulated or settings.livekit_configured else None,
            )
    except Exception as exc:
        logger.warning("Startup session reconciliation skipped: %s", type(exc).__name__)

    reconcile_task = asyncio.create_task(_reconcile_loop())
    webhook_task = asyncio.create_task(_webhook_loop())
    try:
        yield
    finally:
        reconcile_task.cancel()
        webhook_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await reconcile_task
        with contextlib.suppress(asyncio.CancelledError):
            await webhook_task
        close_redis()
        engine.dispose()


app = FastAPI(
    title="YourVideo Control Plane API",
    version="0.1.0",
    description=(
        "Developer-facing real-time audio/video communication infrastructure Control Plane "
        "powered by LiveKit Cloud. Manages developer accounts, multi-tenant projects, API keys, "
        "rooms, least-privilege participant tokens, permissions, webhooks, billing, and observability."
    ),
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-API-Key", "X-Trace-Id"],
)


@app.middleware("http")
async def add_security_and_trace_headers(request: Request, call_next):
    increment_http_requests()
    trace_id = request.headers.get("X-Trace-Id") or uuid.uuid4().hex
    tracer = trace.get_tracer(settings.otel_service_name)
    with tracer.start_as_current_span(f"{request.method} {request.url.path}") as span:
        span.set_attribute("http.method", request.method)
        span.set_attribute("http.target", request.url.path)
        span.set_attribute("yourvideo.trace_id", trace_id)
        response = await call_next(request)
    response.headers.setdefault("X-Trace-Id", trace_id)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    if (
        request.url.path.startswith("/v1/auth")
        or request.url.path.endswith("/join")
        or request.url.path.endswith("/tokens")
    ):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


app.include_router(observability.router)
app.include_router(auth.router)
app.include_router(projects.router)
app.include_router(rooms.router)
app.include_router(agents.router)
app.include_router(billing.router)
app.include_router(webhooks.router)
app.include_router(livekit_webhooks.router)
app.include_router(internal.router)
