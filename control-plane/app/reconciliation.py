from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.billing import debit_usage_record_credits
from app.models import AgentSession, MediaSession, Participant, Room, RoomSession, UsageRecord
from app.security import revoke_room_tokens
from app.webhooks import enqueue_webhook_event


def compute_bounded_duration(
    *,
    started_at: datetime,
    ended_at: datetime,
    room: Room,
    reported_duration_seconds: int = 0,
) -> int:
    elapsed = max(0, int(round((ended_at - started_at).total_seconds())))
    max_allowed = max(300, int((room.expires_at - room.created_at).total_seconds()) + 300)
    reported = max(0, min(int(reported_duration_seconds), max_allowed))
    return min(max(elapsed, reported), max_allowed)


def finalize_media_session_and_usage(
    db: Session,
    *,
    media_session: MediaSession,
    room: Room,
    participant: Participant | None = None,
    ended_at: datetime | None = None,
    end_status: str = "ended",
    disconnect_reason: str = "left",
    reported_duration_seconds: int = 0,
    audio_bytes_sent: int = 0,
    audio_bytes_received: int = 0,
) -> bool:
    """Idempotently finalizes a MediaSession, updates Participant, and inserts UsageRecord.

    Returns True if a new UsageRecord was created, False if already finalized/recorded.
    """
    final_time = ended_at or datetime.now(timezone.utc)
    if final_time < media_session.started_at:
        final_time = media_session.started_at

    if media_session.status in ("connecting", "active"):
        media_session.status = end_status
        media_session.ended_at = final_time
        media_session.last_heartbeat_at = final_time
        if not media_session.disconnect_reason:
            media_session.disconnect_reason = disconnect_reason

    if participant is not None and participant.status != "left":
        participant.status = "left"
        participant.left_at = final_time
        participant.joined_at = participant.joined_at or media_session.started_at

    existing_usage = db.scalar(
        select(UsageRecord).where(UsageRecord.media_session_id == media_session.id)
    )
    if existing_usage is not None:
        return False

    # AI participants are billed via AgentSession AI telemetry (ai_agent minutes),
    # so avoid double-billing them as human rtc_audio minutes when PlainTransport detaches.
    if participant is not None and participant.participant_type == "ai_agent":
        return False

    effective_end = media_session.ended_at or final_time
    duration = compute_bounded_duration(
        started_at=media_session.started_at,
        ended_at=effective_end,
        room=room,
        reported_duration_seconds=reported_duration_seconds,
    )
    usage_row = UsageRecord(
        project_id=room.project_id,
        room_id=room.id,
        session_id=media_session.session_id,
        participant_id=media_session.participant_id,
        media_session_id=media_session.id,
        duration_seconds=duration,
        audio_bytes_sent=max(0, audio_bytes_sent),
        audio_bytes_received=max(0, audio_bytes_received),
    )
    db.add(usage_row)
    db.flush()
    debit_usage_record_credits(db, usage_row)
    enqueue_webhook_event(
        db,
        project_id=room.project_id,
        event_type="usage.recorded",
        event_id=f"usage_{media_session.id}",
        data={
            "usage_record_id": str(usage_row.id),
            "room_id": str(room.id),
            "session_id": str(media_session.session_id) if media_session.session_id else None,
            "participant_id": str(media_session.participant_id),
            "duration_seconds": duration,
            "audio_bytes_sent": max(0, audio_bytes_sent),
            "audio_bytes_received": max(0, audio_bytes_received),
        },
    )
    return True


def reconcile_incomplete_sessions(
    db: Session, *, stale_after_seconds: int = 120
) -> dict[str, int]:
    """Reconciles expired rooms and orphaned sessions/participants after crashes."""
    now = datetime.now(timezone.utc)
    stale_cutoff = now - timedelta(seconds=stale_after_seconds)
    counts = {
        "expired_rooms": 0,
        "reconciled_media_sessions": 0,
        "reconciled_participants": 0,
        "closed_room_sessions": 0,
    }

    expired_rooms = list(
        db.scalars(
            select(Room)
            .where(Room.status == "active", Room.expires_at <= now)
            .with_for_update(skip_locked=True)
        )
    )
    for room in expired_rooms:
        room.status = "expired"
        room.closed_at = room.expires_at
        revoke_room_tokens(db, room.id)
        counts["expired_rooms"] += 1

    open_media_sessions = list(
        db.scalars(
            select(MediaSession)
            .where(MediaSession.status.in_(["connecting", "active"]))
            .with_for_update(skip_locked=True)
        )
    )
    for ms in open_media_sessions:
        room = db.get(Room, ms.room_id)
        if room is None:
            continue
        last_seen = ms.last_heartbeat_at or ms.started_at
        is_orphaned = (
            room.status != "active"
            or room.expires_at <= now
            or last_seen <= stale_cutoff
        )
        if not is_orphaned:
            continue

        if room.status == "closed":
            end_time = max(ms.started_at, min(now, room.closed_at or now))
            end_status = "ended"
            reason = "room_closed"
        elif room.status == "expired" or room.expires_at <= now:
            end_time = max(ms.started_at, min(now, room.expires_at))
            end_status = "ended"
            reason = "room_expired"
        else:
            end_time = max(ms.started_at, min(now, last_seen))
            end_status = "failed"
            reason = "reconciled_after_crash"

        participant = db.get(Participant, ms.participant_id)
        finalize_media_session_and_usage(
            db,
            media_session=ms,
            room=room,
            participant=participant,
            ended_at=end_time,
            end_status=end_status,
            disconnect_reason=reason,
        )
        counts["reconciled_media_sessions"] += 1

    stale_participants = list(
        db.scalars(
            select(Participant)
            .join(Room, Participant.room_id == Room.id)
            .where(
                Participant.status.in_(["invited", "joined"]),
                (Room.status != "active") | (Room.expires_at <= now),
            )
            .with_for_update(skip_locked=True)
        )
    )
    for p in stale_participants:
        room = db.get(Room, p.room_id)
        p.status = "left"
        p.left_at = (room.closed_at if room and room.closed_at else now)
        counts["reconciled_participants"] += 1

    db.flush()

    active_room_sessions = list(
        db.scalars(
            select(RoomSession)
            .where(RoomSession.status == "active")
            .with_for_update(skip_locked=True)
        )
    )
    for rs in active_room_sessions:
        room = db.get(Room, rs.room_id)
        if room is None:
            continue
        open_ms_count = int(
            db.scalar(
                select(func.count(MediaSession.id)).where(
                    MediaSession.room_id == rs.room_id,
                    MediaSession.status.in_(["connecting", "active"]),
                )
            )
            or 0
        )
        joined_count = int(
            db.scalar(
                select(func.count(Participant.id)).where(
                    Participant.room_id == rs.room_id,
                    Participant.status == "joined",
                )
            )
            or 0
        )
        should_close = room.status != "active" or (
            open_ms_count == 0 and joined_count == 0 and rs.started_at <= stale_cutoff
        )
        if should_close:
            failed_ms = db.scalar(
                select(func.count(MediaSession.id)).where(
                    MediaSession.session_id == rs.id,
                    MediaSession.status == "failed",
                )
            )
            rs.status = "failed" if (room.status == "failed" or int(failed_ms or 0) > 0) else "ended"
            rs.ended_at = room.closed_at or now
            counts["closed_room_sessions"] += 1

    stale_agents = list(
        db.scalars(
            select(AgentSession)
            .join(Room, AgentSession.room_id == Room.id)
            .where(
                AgentSession.status.in_(["starting", "active", "stopping"]),
                (Room.status != "active") | (Room.expires_at <= now),
            )
            .with_for_update(skip_locked=True)
        )
    )
    for ag in stale_agents:
        ag.status = "stopped"
        ag.ended_at = now
        ag.error_message = ag.error_message or "reconciled_after_room_end"
        enqueue_webhook_event(
            db,
            project_id=ag.project_id,
            event_type="agent.stopped",
            event_id=f"agent_stopped_{ag.id}",
            data={
                "agent_id": str(ag.id),
                "room_id": str(ag.room_id),
                "participant_id": str(ag.participant_id),
                "reason": "reconciled",
            },
        )

    db.commit()
    return counts
