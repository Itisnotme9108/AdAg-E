from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.audit import record_audit_log
from app.config import get_settings
from app.db import get_db
from app.models import (
    AccessToken,
    AgentSession,
    AgentTranscript,
    MediaSession,
    Participant,
    Project,
    Room,
    RoomBan,
    RoomSession,
    UsageRecord,
    User,
)
from app.reconciliation import finalize_media_session_and_usage, reconcile_incomplete_sessions
from app.redis_client import get_redis
from app.schemas import (
    InternalActiveRoomsCheckRequest,
    InternalAgentTelemetryRequest,
    InternalSessionEventRequest,
    InternalVerifyTokenRequest,
    InternalVerifyTokenResponse,
    ParticipantPermissions,
)
from app.security import decode_room_access_token, revoke_room_tokens, verify_internal_secret
from app.webhooks import enqueue_webhook_event

logger = logging.getLogger("yourvoice.internal")

router = APIRouter(
    prefix="/internal/v1",
    tags=["internal"],
    dependencies=[Depends(verify_internal_secret)],
)


def _get_or_create_active_session(db: Session, room: Room) -> RoomSession:
    session = db.scalar(
        select(RoomSession).where(
            RoomSession.room_id == room.id, RoomSession.status == "active"
        )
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
            select(RoomSession).where(
                RoomSession.room_id == room.id, RoomSession.status == "active"
            )
        )
        if existing is not None:
            return existing
        raise


@router.post("/tokens/verify", response_model=InternalVerifyTokenResponse)
def verify_room_token(
    payload: InternalVerifyTokenRequest,
    db: Session = Depends(get_db),
) -> InternalVerifyTokenResponse:
    try:
        claims = decode_room_access_token(payload.token)
    except jwt.PyJWTError as exc:
        return InternalVerifyTokenResponse(valid=False, reason=f"Invalid token: {exc}")

    if claims.get("type") != "room_access":
        return InternalVerifyTokenResponse(valid=False, reason="Invalid token type")

    if claims.get("room_id") != payload.room_id:
        return InternalVerifyTokenResponse(valid=False, reason="Token room_id mismatch")

    jti = claims.get("jti")
    if not jti:
        return InternalVerifyTokenResponse(valid=False, reason="Token missing jti")

    try:
        if get_redis().get(f"yv:revoked_jti:{jti}"):
            return InternalVerifyTokenResponse(valid=False, reason="Token revoked")
    except Exception as exc:
        logger.error("Redis revocation check failed; failing closed: %s", type(exc).__name__)
        return InternalVerifyTokenResponse(
            valid=False, reason="Revocation service unavailable"
        )

    token_row = db.scalar(select(AccessToken).where(AccessToken.jti == jti))
    if not token_row or token_row.revoked_at is not None:
        return InternalVerifyTokenResponse(valid=False, reason="Token not found or revoked")

    if (
        claims.get("project_id") != str(token_row.project_id)
        or claims.get("participant_id") != str(token_row.participant_id)
    ):
        return InternalVerifyTokenResponse(valid=False, reason="Token claims mismatch")

    now = datetime.now(timezone.utc)
    if token_row.expires_at <= now:
        return InternalVerifyTokenResponse(valid=False, reason="Token expired")

    room = db.scalar(select(Room).where(Room.id == token_row.room_id).with_for_update())
    if not room:
        return InternalVerifyTokenResponse(valid=False, reason="Room not found")

    project = db.get(Project, room.project_id)
    owner = db.get(User, project.owner_id) if project else None
    if not project or project.status != "active" or not owner or owner.status != "active":
        return InternalVerifyTokenResponse(valid=False, reason="Project or owner is inactive")

    if room.expires_at <= now and room.status == "active":
        room.status = "expired"
        room.closed_at = room.expires_at
        revoke_room_tokens(db, room.id)
        db.commit()

    if room.status != "active":
        return InternalVerifyTokenResponse(
            valid=False, reason=f"Room is not active (status={room.status})"
        )

    participant = db.get(Participant, token_row.participant_id)
    if not participant or participant.room_id != room.id:
        return InternalVerifyTokenResponse(valid=False, reason="Participant record not found")
    if participant.status == "left":
        return InternalVerifyTokenResponse(valid=False, reason="Participant has already left")

    active_ban = db.scalar(
        select(RoomBan).where(
            RoomBan.room_id == room.id,
            RoomBan.external_user_id == participant.external_user_id,
            RoomBan.revoked_at.is_(None),
            (RoomBan.expires_at.is_(None)) | (RoomBan.expires_at > now),
        )
    )
    if active_ban is not None:
        return InternalVerifyTokenResponse(valid=False, reason="Participant is banned")

    joined_others = int(
        db.scalar(
            select(func.count(Participant.id)).where(
                Participant.room_id == room.id,
                Participant.status == "joined",
                Participant.id != participant.id,
            )
        )
        or 0
    )
    if joined_others >= room.max_participants:
        return InternalVerifyTokenResponse(valid=False, reason="Room has reached max_participants")

    session = _get_or_create_active_session(db, room)
    db.commit()

    perms = ParticipantPermissions(**token_row.permissions).to_camel()
    return InternalVerifyTokenResponse(
        valid=True,
        project_id=str(room.project_id),
        room_id=str(room.id),
        participant_id=str(participant.id),
        external_user_id=participant.external_user_id,
        display_name=participant.display_name,
        session_id=str(session.id),
        max_participants=room.max_participants,
        room_expires_at=room.expires_at.isoformat(),
        permissions=perms,
    )


@router.post("/sessions/events")
def record_session_event(
    payload: InternalSessionEventRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    room = db.scalar(select(Room).where(Room.id == payload.room_id).with_for_update())
    if not room:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Room not found")
    if room.project_id != payload.project_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Project mismatch")

    if payload.event == "participant_joined" and payload.participant_id:
        if payload.connection_id:
            existing_by_conn = db.scalar(
                select(MediaSession).where(MediaSession.connection_id == payload.connection_id)
            )
            if existing_by_conn is not None:
                return {"status": "ok", "persisted": True, "deduplicated": True}

        participant = db.get(Participant, payload.participant_id)
        if not participant or participant.room_id != room.id or participant.project_id != room.project_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid participant")

        if participant.status == "left" and not payload.connection_id:
            return {"status": "ok", "persisted": True, "ignored": "stale_join"}
        if room.status != "active":
            return {"status": "ok", "persisted": True, "ignored": "room_not_active"}

        joined_others = int(
            db.scalar(
                select(func.count(Participant.id)).where(
                    Participant.room_id == room.id,
                    Participant.status == "joined",
                    Participant.id != participant.id,
                )
            )
            or 0
        )
        if joined_others >= room.max_participants:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Room has reached max_participants limit",
            )

        session: RoomSession | None = None
        if payload.session_id:
            candidate = db.get(RoomSession, payload.session_id)
            if candidate and candidate.room_id == room.id and candidate.status == "active":
                session = candidate
        if session is None:
            session = _get_or_create_active_session(db, room)

        # Finalize any previously open media sessions for this participant before opening a new one
        prior_open = list(
            db.scalars(
                select(MediaSession).where(
                    MediaSession.room_id == room.id,
                    MediaSession.participant_id == participant.id,
                    MediaSession.status.in_(["connecting", "active"]),
                )
            )
        )
        for old_ms in prior_open:
            finalize_media_session_and_usage(
                db,
                media_session=old_ms,
                room=room,
                participant=None,
                ended_at=now,
                end_status="ended",
                disconnect_reason="replaced_by_reconnect",
            )

        participant.status = "joined"
        participant.joined_at = participant.joined_at or now
        participant.left_at = None

        media_session = MediaSession(
            project_id=room.project_id,
            room_id=room.id,
            participant_id=participant.id,
            session_id=session.id,
            connection_id=payload.connection_id,
            worker_pid=payload.worker_pid,
            ice_state=payload.ice_state or "new",
            dtls_state=payload.dtls_state or "new",
            status="active",
            started_at=now,
            last_heartbeat_at=now,
        )
        db.add(media_session)
        db.flush()

        active_count = int(
            db.scalar(
                select(func.count(Participant.id)).where(
                    Participant.room_id == room.id,
                    Participant.status == "joined",
                )
            )
            or 0
        )
        session.peak_participants = max(session.peak_participants, active_count)
        enqueue_webhook_event(
            db,
            project_id=room.project_id,
            event_type="participant.joined",
            event_id=f"p_joined_{media_session.id}",
            data={
                "room_id": str(room.id),
                "session_id": str(session.id),
                "participant_id": str(participant.id),
                "external_user_id": participant.external_user_id,
                "display_name": participant.display_name,
            },
        )

    elif payload.event == "transport_state" and payload.participant_id:
        stmt = select(MediaSession).where(
            MediaSession.room_id == room.id,
            MediaSession.participant_id == payload.participant_id,
            MediaSession.status.in_(["connecting", "active"]),
        )
        if payload.connection_id:
            stmt = stmt.where(MediaSession.connection_id == payload.connection_id)
        media_session = db.scalar(stmt.order_by(MediaSession.started_at.desc()))
        if media_session:
            if payload.ice_state:
                media_session.ice_state = payload.ice_state
            if payload.dtls_state:
                media_session.dtls_state = payload.dtls_state
            if payload.producer_count is not None:
                media_session.producer_count = payload.producer_count
            if payload.consumer_count is not None:
                media_session.consumer_count = payload.consumer_count
            media_session.last_heartbeat_at = now

    elif payload.event == "participant_left" and payload.participant_id:
        participant = db.get(Participant, payload.participant_id)
        if not participant or participant.room_id != room.id or participant.project_id != room.project_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid participant")

        media_session = None
        if payload.connection_id:
            media_session = db.scalar(
                select(MediaSession).where(MediaSession.connection_id == payload.connection_id)
            )
        if media_session is None:
            media_session = db.scalar(
                select(MediaSession)
                .where(
                    MediaSession.room_id == room.id,
                    MediaSession.participant_id == participant.id,
                    MediaSession.status.in_(["connecting", "active"]),
                )
                .order_by(MediaSession.started_at.desc())
            )
        if media_session is None and not payload.connection_id:
            latest_ms = db.scalar(
                select(MediaSession)
                .where(
                    MediaSession.room_id == room.id,
                    MediaSession.participant_id == participant.id,
                )
                .order_by(MediaSession.started_at.desc())
            )
            if latest_ms is not None and latest_ms.status in ("ended", "failed"):
                existing_usage = db.scalar(
                    select(UsageRecord).where(UsageRecord.media_session_id == latest_ms.id)
                )
                if existing_usage is not None:
                    return {"status": "ok", "persisted": True, "deduplicated": True}

        if media_session is not None and media_session.status in ("ended", "failed"):
            existing_usage = db.scalar(
                select(UsageRecord).where(UsageRecord.media_session_id == media_session.id)
            )
            if existing_usage is not None:
                return {"status": "ok", "persisted": True, "deduplicated": True}

        if media_session is None:
            # Out-of-order participant_left arrived before participant_joined
            session_id = payload.session_id
            if session_id is None:
                active_sess = db.scalar(
                    select(RoomSession)
                    .where(RoomSession.room_id == room.id)
                    .order_by(RoomSession.started_at.desc())
                )
                session_id = active_sess.id if active_sess else None

            approx_start = now - timedelta(seconds=min(max(0, payload.duration_seconds), 86400))
            if approx_start < room.created_at:
                approx_start = room.created_at
            media_session = MediaSession(
                project_id=room.project_id,
                room_id=room.id,
                participant_id=participant.id,
                session_id=session_id,
                connection_id=payload.connection_id,
                worker_pid=payload.worker_pid,
                status="active",
                started_at=approx_start,
                last_heartbeat_at=now,
            )
            db.add(media_session)
            db.flush()

        end_status = "failed" if payload.disconnect_reason == "media_worker_died" else "ended"
        created_usage = finalize_media_session_and_usage(
            db,
            media_session=media_session,
            room=room,
            participant=participant,
            ended_at=now,
            end_status=end_status,
            disconnect_reason=payload.disconnect_reason or "left",
            reported_duration_seconds=payload.duration_seconds,
            audio_bytes_sent=payload.audio_bytes_sent,
            audio_bytes_received=payload.audio_bytes_received,
        )
        if created_usage:
            enqueue_webhook_event(
                db,
                project_id=room.project_id,
                event_type="participant.left",
                event_id=f"p_left_{media_session.id}",
                data={
                    "room_id": str(room.id),
                    "session_id": str(media_session.session_id) if media_session.session_id else None,
                    "participant_id": str(participant.id),
                    "external_user_id": participant.external_user_id,
                    "reason": payload.disconnect_reason or "left",
                    "duration_seconds": payload.duration_seconds,
                },
            )

        remaining_joined = int(
            db.scalar(
                select(func.count(Participant.id)).where(
                    Participant.room_id == room.id,
                    Participant.status == "joined",
                )
            )
            or 0
        )
        remaining_open_ms = int(
            db.scalar(
                select(func.count(MediaSession.id)).where(
                    MediaSession.room_id == room.id,
                    MediaSession.status.in_(["connecting", "active"]),
                )
            )
            or 0
        )
        if remaining_joined == 0 and remaining_open_ms == 0:
            target_session_id = payload.session_id or media_session.session_id
            if target_session_id:
                session = db.get(RoomSession, target_session_id)
                if session and session.status == "active":
                    session.status = "failed" if end_status == "failed" else "ended"
                    session.ended_at = now

        db.commit()
        return {"status": "ok", "persisted": True, "deduplicated": not created_usage}

    elif payload.event == "room_closed":
        reason = str(payload.metadata.get("reason") or payload.disconnect_reason or "room_closed")
        is_worker_failure = reason == "media_worker_died"
        recoverable = bool(payload.metadata.get("recoverable", False))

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
                ended_at=now,
                end_status="failed" if is_worker_failure else "ended",
                disconnect_reason=reason,
            )

        active_sessions = list(
            db.scalars(
                select(RoomSession).where(
                    RoomSession.room_id == room.id, RoomSession.status == "active"
                )
            )
        )
        for rs in active_sessions:
            rs.status = "failed" if is_worker_failure else "ended"
            rs.ended_at = now

        if is_worker_failure:
            if not recoverable and room.status == "active":
                room.status = "failed"
                room.closed_at = now
                revoke_room_tokens(db, room.id)
        elif room.status == "active":
            room.status = "closed"
            room.closed_at = now
            revoke_room_tokens(db, room.id)

        if room.status in ("closed", "failed", "expired"):
            enqueue_webhook_event(
                db,
                project_id=room.project_id,
                event_type="room.closed",
                event_id=f"room_closed_{room.id}",
                data={"room_id": str(room.id), "reason": reason},
            )

        record_audit_log(
            db,
            actor_type="media_plane",
            actor_id=str(payload.worker_pid or "mediasoup"),
            project_id=room.project_id,
            action="media.room_failed" if is_worker_failure else "media.room_closed",
            resource_type="room",
            resource_id=str(room.id),
            details=payload.metadata,
        )

    db.commit()
    return {"status": "ok", "persisted": True}


@router.post("/rooms/active-check")
def check_active_rooms(
    payload: InternalActiveRoomsCheckRequest,
    db: Session = Depends(get_db),
) -> dict[str, list[str]]:
    if not payload.room_ids:
        return {"inactive_room_ids": []}
    now = datetime.now(timezone.utc)
    rooms = list(db.scalars(select(Room).where(Room.id.in_(payload.room_ids))))
    found_map = {r.id: r for r in rooms}
    inactive: list[str] = []
    for rid in payload.room_ids:
        r = found_map.get(rid)
        if r is None or r.status != "active" or r.expires_at <= now:
            inactive.append(str(rid))
    return {"inactive_room_ids": inactive}


@router.post("/reconcile")
def trigger_reconciliation(
    stale_after_seconds: int | None = None,
    db: Session = Depends(get_db),
) -> dict[str, int]:
    settings = get_settings()
    stale = stale_after_seconds if stale_after_seconds is not None else settings.reconcile_stale_seconds
    return reconcile_incomplete_sessions(db, stale_after_seconds=max(0, stale))


@router.post("/agents/{agent_id}/telemetry")
def record_agent_telemetry(
    agent_id: uuid.UUID,
    payload: InternalAgentTelemetryRequest,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    agent = db.get(AgentSession, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Agent session not found")

    now = datetime.now(timezone.utc)
    prev_stt = agent.stt_seconds
    agent.stt_seconds += payload.stt_seconds_delta
    if payload.stt_seconds_delta > 0:
        from app.billing import debit_agent_telemetry_credits

        debit_agent_telemetry_credits(
            db,
            agent,
            payload.stt_seconds_delta,
            f"stt:{prev_stt}:{agent.stt_seconds}",
        )
    agent.llm_prompt_tokens += payload.llm_prompt_tokens_delta
    agent.llm_completion_tokens += payload.llm_completion_tokens_delta
    agent.tts_characters += payload.tts_characters_delta

    if payload.turn_latency_ms is not None:
        prev_total = agent.avg_turn_latency_ms * agent.turn_count
        agent.turn_count += 1
        agent.avg_turn_latency_ms = int(round((prev_total + payload.turn_latency_ms) / agent.turn_count))

    for tr in payload.transcripts:
        db.add(
            AgentTranscript(
                project_id=agent.project_id,
                room_id=agent.room_id,
                agent_session_id=agent.id,
                speaker_type=str(tr.get("speaker_type", "human"))[:32],
                speaker_id=str(tr.get("speaker_id", "unknown"))[:128],
                language=str(tr.get("language", "en"))[:32],
                text=str(tr.get("text", ""))[:4000],
                latency_ms=tr.get("latency_ms"),
            )
        )

    if payload.status is not None and payload.status != agent.status:
        agent.status = payload.status
        if payload.error_message:
            agent.error_message = payload.error_message
        if payload.status in ("stopped", "failed"):
            agent.ended_at = now
            enqueue_webhook_event(
                db,
                project_id=agent.project_id,
                event_type="agent.stopped",
                event_id=f"agent_stopped_{agent.id}",
                data={
                    "agent_id": str(agent.id),
                    "room_id": str(agent.room_id),
                    "participant_id": str(agent.participant_id),
                    "reason": payload.error_message or payload.status,
                },
            )

    db.commit()
    return {"status": "ok", "agent_id": str(agent.id)}
