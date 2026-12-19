from __future__ import annotations

import asyncio
import contextlib
import logging
import time
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from opentelemetry import trace

from app.adapters.livekit import get_media_provider
from app.config import get_settings
from app.db import SessionLocal, engine
from app.logging_utils import configure_logging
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
from app.routers.observability import record_http_request
from app.webhooks import process_pending_webhooks

settings = get_settings()

configure_logging(
    service=settings.otel_service_name,
    env=settings.yourvideo_env,
    level=settings.log_level,
    structured=settings.structured_logs,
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


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    trace_id = getattr(request.state, "trace_id", None) or uuid.uuid4().hex
    logger.error(
        "Unhandled server exception",
        extra={
            "request_id": trace_id,
            "operation": f"{request.method} {request.url.path}",
            "result": "error",
            "error_category": type(exc).__name__,
            "status_code": 500,
        },
    )
    return JSONResponse(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        content={"detail": "Internal server error", "trace_id": trace_id},
        headers={"X-Trace-Id": trace_id},
    )


@app.middleware("http")
async def add_security_and_trace_headers(request: Request, call_next):
    started = time.perf_counter()
    trace_id = request.headers.get("X-Trace-Id") or uuid.uuid4().hex
    request.state.trace_id = trace_id

    # Request size limit guard (protects backend from oversized JSON/webhook bodies)
    content_length = request.headers.get("content-length")
    max_bytes = settings.max_request_body_bytes
    if content_length:
        try:
            if int(content_length) > max_bytes:
                duration_ms = round((time.perf_counter() - started) * 1000, 2)
                record_http_request(status_code=413, duration_ms=duration_ms)
                return JSONResponse(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    content={"detail": f"Request body exceeds limit of {max_bytes} bytes"},
                    headers={"X-Trace-Id": trace_id},
                )
        except ValueError:
            return JSONResponse(
                status_code=status.HTTP_400_BAD_REQUEST,
                content={"detail": "Invalid Content-Length header"},
                headers={"X-Trace-Id": trace_id},
            )

    tracer = trace.get_tracer(settings.otel_service_name)
    with tracer.start_as_current_span(f"{request.method} {request.url.path}") as span:
        span.set_attribute("http.method", request.method)
        span.set_attribute("http.target", request.url.path)
        span.set_attribute("yourvideo.trace_id", trace_id)
        response = await call_next(request)

    duration_ms = round((time.perf_counter() - started) * 1000, 2)
    record_http_request(status_code=response.status_code, duration_ms=duration_ms)

    response.headers.setdefault("X-Trace-Id", trace_id)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    if settings.is_production:
        response.headers.setdefault(
            "Strict-Transport-Security", "max-age=31536000; includeSubDomains"
        )
    if (
        request.url.path.startswith("/v1/auth")
        or request.url.path.endswith("/join")
        or request.url.path.endswith("/tokens")
        or request.url.path.endswith("/api-keys")
    ):
        response.headers.setdefault("Cache-Control", "no-store")

    logger.info(
        "http_request",
        extra={
            "request_id": trace_id,
            "operation": f"{request.method} {request.url.path}",
            "status_code": response.status_code,
            "result": "ok" if response.status_code < 400 else "error",
            "duration_ms": duration_ms,
        },
    )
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
