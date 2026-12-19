from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.adapters.media_provider import MediaProvider, MediaProviderError, run_provider_async
from app.billing import debit_usage_record_credits
from app.models import AgentSession, MediaSession, Participant, Room, RoomSession, UsageRecord
from app.security import revoke_room_tokens
from app.webhooks import enqueue_webhook_event

logger = logging.getLogger("yourvideo.reconciliation")


def _ensure_utc(dt: datetime) -> datetime:
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def compute_bounded_duration(
    *,
    started_at: datetime,
    ended_at: datetime,
    room: Room,
    reported_duration_seconds: int = 0,
) -> int:
    start = _ensure_utc(started_at)
    end = _ensure_utc(ended_at)
    created = _ensure_utc(room.created_at)
    expires = _ensure_utc(room.expires_at)
    elapsed = max(0, int(round((end - start).total_seconds())))
    max_allowed = max(300, int((expires - created).total_seconds()) + 300)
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
    Note: Byte counters remain 0 when the media provider (e.g., LiveKit Cloud) does not
    report per-participant media byte totals — no values are fabricated.
    """
    final_time = _ensure_utc(ended_at or datetime.now(timezone.utc))
    ms_started = _ensure_utc(media_session.started_at)
    if final_time < ms_started:
        final_time = ms_started

    if media_session.status in ("connecting", "active"):
        media_session.status = end_status
        media_session.ended_at = final_time
        media_session.last_heartbeat_at = final_time
        if not media_session.disconnect_reason:
            media_session.disconnect_reason = disconnect_reason

    if participant is not None and participant.status != "left":
        participant.status = "left"
        participant.left_at = final_time
        participant.joined_at = participant.joined_at or ms_started

    existing_usage = db.scalar(
        select(UsageRecord).where(UsageRecord.media_session_id == media_session.id)
    )
    if existing_usage is not None:
        return False

    # AI participants are billed via AgentSession AI telemetry
    if participant is not None and participant.participant_type == "ai_agent":
        return False

    effective_end = _ensure_utc(media_session.ended_at or final_time)
    duration = compute_bounded_duration(
        started_at=ms_started,
        ended_at=effective_end,
        room=room,
        reported_duration_seconds=reported_duration_seconds,
    )
    media_types = sorted(
        set(media_session.published_media_types or [])
        | set((participant.published_media_types if participant else None) or [])
    )
    provider_participant_id = (
        participant.provider_participant_id if participant is not None else None
    )
    usage_row = UsageRecord(
        project_id=room.project_id,
        room_id=room.id,
        session_id=media_session.session_id,
        participant_id=media_session.participant_id,
        media_session_id=media_session.id,
        provider_name=media_session.provider_name or room.provider_name,
        provider_room_name=media_session.provider_room_name or room.provider_room_name,
        provider_participant_id=provider_participant_id,
        published_media_types=media_types,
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
            "published_media_types": media_types,
        },
    )
    return True


def reconcile_incomplete_sessions(
    db: Session,
    *,
    stale_after_seconds: int = 120,
    provider: MediaProvider | None = None,
) -> dict[str, Any]:
    """LiveKit-aware reconciliation of expired rooms, stale sessions, and provider drift.

    Safety rule: If a provider lookup fails transiently, reconciliation skips that room
    instead of destructively closing active sessions based on uncertain state.
    """
    now = datetime.now(timezone.utc)
    stale_cutoff = now - timedelta(seconds=stale_after_seconds)
    counts: dict[str, Any] = {
        "expired_rooms": 0,
        "reconciled_media_sessions": 0,
        "reconciled_participants": 0,
        "closed_room_sessions": 0,
        "provider_checked_rooms": 0,
        "provider_errors": 0,
        "provider_drift_participants": 0,
        "provider_orphan_rooms": [],
        "provider_missing_active_rooms": [],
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
        if provider is not None and room.provider_room_name:
            try:
                run_provider_async(provider.close_room(room_name=room.provider_room_name))
            except MediaProviderError as exc:
                counts["provider_errors"] += 1
                logger.warning(
                    "Failed to close expired room on provider (room_id=%s): %s",
                    room.id,
                    exc.code,
                )

    # Provider state drift check for active rooms with joined participants
    provider_live_identities: dict[str, set[str]] = {}
    if provider is not None:
        active_rooms = list(
            db.scalars(select(Room).where(Room.status == "active", Room.expires_at > now))
        )
        local_room_names = {r.provider_room_name for r in active_rooms if r.provider_room_name}
        provider_room_names: set[str] | None = None
        try:
            all_provider_rooms = run_provider_async(provider.list_rooms())
            provider_room_names = {pr.name for pr in all_provider_rooms}
            # Non-destructive: report rooms present on provider but absent locally
            counts["provider_orphan_rooms"] = sorted(
                name for name in provider_room_names if name not in local_room_names
            )
        except MediaProviderError as exc:
            counts["provider_errors"] += 1
            logger.warning("Skipping provider room inventory check due to error: %s", exc.code)

        for room in active_rooms:
            if not room.provider_room_name:
                continue
            if provider_room_names is not None and room.provider_room_name not in provider_room_names:
                counts["provider_missing_active_rooms"].append(str(room.id))
            has_joined = db.scalar(
                select(Participant.id).where(
                    Participant.room_id == room.id,
                    Participant.status == "joined",
                ).limit(1)
            )
            if has_joined is None:
                continue
            counts["provider_checked_rooms"] += 1
            try:
                live_list = run_provider_async(
                    provider.list_participants(room_name=room.provider_room_name)
                )
                provider_live_identities[str(room.id)] = {p.identity for p in live_list}
            except MediaProviderError as exc:
                # Non-destructive: do NOT finalize sessions on uncertain provider response
                counts["provider_errors"] += 1
                logger.warning(
                    "Skipping provider reconciliation for room_id=%s due to error: %s",
                    room.id,
                    exc.code,
                )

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
        participant = db.get(Participant, ms.participant_id)
        last_seen = _ensure_utc(ms.last_heartbeat_at or ms.started_at)
        room_expires = _ensure_utc(room.expires_at)
        ms_started = _ensure_utc(ms.started_at)

        provider_missing = False
        if (
            str(room.id) in provider_live_identities
            and participant is not None
            and participant.provider_participant_id
        ):
            if (
                participant.provider_participant_id not in provider_live_identities[str(room.id)]
                and last_seen <= stale_cutoff
            ):
                provider_missing = True
                counts["provider_drift_participants"] += 1

        is_orphaned = (
            room.status != "active"
            or room_expires <= now
            or provider_missing
            or (provider is None and last_seen <= stale_cutoff)
        )
        if not is_orphaned:
            continue

        if room.status == "closed":
            closed_ref = _ensure_utc(room.closed_at or now)
            end_time = max(ms_started, min(now, closed_ref))
            end_status = "ended"
            reason = "room_closed"
        elif room.status == "expired" or room_expires <= now:
            end_time = max(ms_started, min(now, room_expires))
            end_status = "ended"
            reason = "room_expired"
        elif provider_missing:
            end_time = max(ms_started, min(now, last_seen))
            end_status = "ended"
            reason = "reconciled_missing_on_provider"
            ms.reconcile_status = "reconciled_drift"
        else:
            end_time = max(ms_started, min(now, last_seen))
            end_status = "failed"
            reason = "reconciled_stale_session"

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
        p.left_at = room.closed_at if (room and room.closed_at) else now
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
        rs_started = _ensure_utc(rs.started_at)
        should_close = room.status != "active" or (
            open_ms_count == 0 and joined_count == 0 and rs_started <= stale_cutoff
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
