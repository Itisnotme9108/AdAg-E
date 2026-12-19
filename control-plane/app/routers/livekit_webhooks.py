"""Inbound LiveKit webhook ingestion with signature verification & idempotency."""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.adapters.livekit import get_media_provider
from app.adapters.media_provider import (
    MediaProviderAuthError,
    MediaProviderConfigError,
    ProviderWebhookEvent,
)
from app.audit import record_audit_log
from app.db import get_db
from app.models import MediaSession, Participant, ProviderWebhookEvent as WebhookEventRow, Room, RoomSession
from app.reconciliation import finalize_media_session_and_usage
from app.routers.observability import record_webhook_failure
from app.security import revoke_room_tokens
from app.webhooks import enqueue_webhook_event

logger = logging.getLogger("yourvideo.livekit_webhooks")
router = APIRouter(prefix="/v1/webhooks", tags=["provider-webhooks"])


def _get_or_create_active_session(db: Session, room: Room) -> RoomSession:
    session = db.scalar(
        select(RoomSession).where(RoomSession.room_id == room.id, RoomSession.status == "active")
    )
    if session is not None:
        return session

    session = RoomSession(
        project_id=room.project_id,
        room_id=room.id,
        status="active",
        peak_participants=0,
    )
    try:
        with db.begin_nested():
            db.add(session)
            db.flush()
            enqueue_webhook_event(
                db,
                project_id=room.project_id,
                event_type="room.started",
                event_id=f"room_started_{session.id}",
                data={
                    "room_id": str(room.id),
                    "session_id": str(session.id),
                    "external_name": room.external_name,
                },
            )
        return session
    except IntegrityError:
        existing = db.scalar(
            select(RoomSession).where(RoomSession.room_id == room.id, RoomSession.status == "active")
        )
        if existing is not None:
            return existing
        raise


def process_provider_webhook_event(
    db: Session,
    *,
    provider_name: str,
    event: ProviderWebhookEvent,
) -> dict[str, Any]:
    """Idempotently processes a verified provider webhook into YourVideo state & events."""
    now = datetime.now(timezone.utc)
    event_time = event.created_at or now

    duplicate = db.scalar(
        select(WebhookEventRow.id).where(
            WebhookEventRow.provider_name == provider_name,
            WebhookEventRow.provider_event_id == event.event_id,
        )
    )
    if duplicate is not None:
        return {"status": "ok", "deduplicated": True, "event_id": event.event_id}

    room = (
        db.scalar(select(Room).where(Room.provider_room_name == event.room_name).with_for_update())
        if event.room_name
        else None
    )

    ledger = WebhookEventRow(
        provider_name=provider_name,
        provider_event_id=event.event_id,
        event_type=event.provider_event,
        provider_room_name=event.room_name,
        room_id=room.id if room is not None else None,
        status="processed" if room is not None else "ignored",
        received_at=now,
        processed_at=now,
    )
    db.add(ledger)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        return {"status": "ok", "deduplicated": True, "event_id": event.event_id}

    if room is None:
        db.commit()
        return {"status": "ignored", "reason": "unknown_room", "event_id": event.event_id}

    canonical = event.canonical_event
    if canonical is None:
        ledger.status = "ignored"
        db.commit()
        return {"status": "ignored", "reason": "unmapped_event", "event": event.provider_event}

    participant: Participant | None = None
    if event.participant_identity:
        participant = db.scalar(
            select(Participant)
            .where(
                Participant.room_id == room.id,
                Participant.provider_participant_id == event.participant_identity,
            )
            .order_by(Participant.created_at.desc())
        )

    if canonical == "room.started":
        _get_or_create_active_session(db, room)
        record_audit_log(
            db,
            actor_type="media_provider",
            actor_id=provider_name,
            project_id=room.project_id,
            action="provider.room_started",
            resource_type="room",
            resource_id=str(room.id),
            details={"event_id": event.event_id},
        )

    elif canonical == "room.closed":
        open_ms_list = list(
            db.scalars(
                select(MediaSession).where(
                    MediaSession.room_id == room.id,
                    MediaSession.status.in_(["connecting", "active"]),
                )
            )
        )
        for ms in open_ms_list:
            p = db.get(Participant, ms.participant_id)
            finalize_media_session_and_usage(
                db,
                media_session=ms,
                room=room,
                participant=p,
                ended_at=event_time,
                end_status="ended",
                disconnect_reason="provider_room_finished",
            )
        active_sessions = list(
            db.scalars(
                select(RoomSession).where(RoomSession.room_id == room.id, RoomSession.status == "active")
            )
        )
        for rs in active_sessions:
            rs.status = "ended"
            rs.ended_at = event_time
        if room.status == "active":
            room.status = "closed"
            room.closed_at = event_time
            revoke_room_tokens(db, room.id)
        enqueue_webhook_event(
            db,
            project_id=room.project_id,
            event_type="room.closed",
            event_id=f"room_closed_{room.id}",
            data={"room_id": str(room.id), "reason": "provider_room_finished"},
        )
        record_audit_log(
            db,
            actor_type="media_provider",
            actor_id=provider_name,
            project_id=room.project_id,
            action="provider.room_closed",
            resource_type="room",
            resource_id=str(room.id),
            details={"event_id": event.event_id},
        )

    elif canonical == "participant.joined" and participant is not None:
        existing_ms = (
            db.scalar(
                select(MediaSession).where(
                    MediaSession.room_id == room.id,
                    MediaSession.provider_participant_sid == event.participant_sid,
                )
            )
            if event.participant_sid
            else None
        )
        if existing_ms is None:
            session = _get_or_create_active_session(db, room)
            # Only transition to joined if not already explicitly left after this event
            if participant.status != "left":
                participant.status = "joined"
                participant.joined_at = participant.joined_at or event_time
                participant.left_at = None
            if event.participant_sid:
                participant.provider_sid = event.participant_sid

            ms = MediaSession(
                project_id=room.project_id,
                room_id=room.id,
                participant_id=participant.id,
                session_id=session.id,
                provider_name=provider_name,
                provider_room_name=room.provider_room_name,
                provider_participant_sid=event.participant_sid,
                published_media_types=list(participant.published_media_types or []),
                connection_id=event.participant_sid[:64] if event.participant_sid else None,
                status="active",
                started_at=event_time,
                last_heartbeat_at=event_time,
            )
            db.add(ms)
            db.flush()

            active_count = int(
                db.scalar(
                    select(func.count(Participant.id)).where(
                        Participant.room_id == room.id, Participant.status == "joined"
                    )
                )
                or 0
            )
            session.peak_participants = max(session.peak_participants, active_count)
            enqueue_webhook_event(
                db,
                project_id=room.project_id,
                event_type="participant.joined",
                event_id=f"p_joined_{ms.id}",
                data={
                    "room_id": str(room.id),
                    "session_id": str(session.id),
                    "participant_id": str(participant.id),
                    "external_user_id": participant.external_user_id,
                    "display_name": participant.display_name,
                },
            )

    elif canonical == "participant.left" and participant is not None:
        ms = None
        if event.participant_sid:
            ms = db.scalar(
                select(MediaSession).where(
                    MediaSession.room_id == room.id,
                    MediaSession.provider_participant_sid == event.participant_sid,
                )
            )
        if ms is None:
            ms = db.scalar(
                select(MediaSession)
                .where(
                    MediaSession.room_id == room.id,
                    MediaSession.participant_id == participant.id,
                    MediaSession.status.in_(["connecting", "active"]),
                )
                .order_by(MediaSession.started_at.desc())
            )
        if ms is None:
            # Handle out-of-order participant_left arriving before participant_joined
            session = db.scalar(
                select(RoomSession)
                .where(RoomSession.room_id == room.id)
                .order_by(RoomSession.started_at.desc())
            )
            ms = MediaSession(
                project_id=room.project_id,
                room_id=room.id,
                participant_id=participant.id,
                session_id=session.id if session else None,
                provider_name=provider_name,
                provider_room_name=room.provider_room_name,
                provider_participant_sid=event.participant_sid,
                connection_id=event.participant_sid[:64] if event.participant_sid else None,
                status="active",
                started_at=event_time,
                last_heartbeat_at=event_time,
            )
            db.add(ms)
            db.flush()

        created_usage = finalize_media_session_and_usage(
            db,
            media_session=ms,
            room=room,
            participant=participant,
            ended_at=event_time,
            end_status="ended",
            disconnect_reason=event.disconnect_reason or "left",
        )
        if created_usage:
            enqueue_webhook_event(
                db,
                project_id=room.project_id,
                event_type="participant.left",
                event_id=f"p_left_{ms.id}",
                data={
                    "room_id": str(room.id),
                    "session_id": str(ms.session_id) if ms.session_id else None,
                    "participant_id": str(participant.id),
                    "external_user_id": participant.external_user_id,
                    "reason": event.disconnect_reason or "left",
                },
            )

    elif canonical in ("track.published", "track.unpublished") and participant is not None:
        source = event.track_source or "unknown"
        if canonical == "track.published":
            existing_sources = list(participant.published_media_types or [])
            if source not in existing_sources and source != "unknown":
                existing_sources.append(source)
                participant.published_media_types = existing_sources
            open_ms = db.scalar(
                select(MediaSession)
                .where(
                    MediaSession.room_id == room.id,
                    MediaSession.participant_id == participant.id,
                    MediaSession.status.in_(["connecting", "active"]),
                )
                .order_by(MediaSession.started_at.desc())
            )
            if open_ms is not None and source != "unknown":
                ms_sources = list(open_ms.published_media_types or [])
                if source not in ms_sources:
                    ms_sources.append(source)
                    open_ms.published_media_types = ms_sources
                open_ms.last_heartbeat_at = event_time

        enqueue_webhook_event(
            db,
            project_id=room.project_id,
            event_type=canonical,
            event_id=f"trk_{event.event_id}"[:64],
            data={
                "room_id": str(room.id),
                "participant_id": str(participant.id),
                "external_user_id": participant.external_user_id,
                "track_source": source,
                "track_type": event.track_type,
                "track_sid": event.track_sid,
            },
        )

    db.commit()
    return {
        "status": "ok",
        "deduplicated": False,
        "event_id": event.event_id,
        "canonical_event": canonical,
    }


@router.post("/livekit")
async def ingest_livekit_webhook(
    request: Request,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    raw_bytes = await request.body()
    raw_body = raw_bytes.decode("utf-8")
    provider = get_media_provider()

    try:
        event = provider.verify_webhook(raw_body=raw_body, auth_header=authorization or "")
    except MediaProviderConfigError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    except MediaProviderAuthError as exc:
        record_webhook_failure()
        logger.warning("Rejected invalid LiveKit webhook signature")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=str(exc),
        ) from exc

    return process_provider_webhook_event(db, provider_name=provider.provider_name, event=event)
