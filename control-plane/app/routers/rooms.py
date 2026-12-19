from __future__ import annotations

import json
import logging
import uuid
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.audit import record_audit_log
from app.billing import (
    enforce_join_quota,
    enforce_room_creation_quota,
    get_or_create_subscription,
)
from app.config import get_settings
from app.db import get_db
from app.models import (
    AccessToken,
    AgentSession,
    MediaSession,
    Participant,
    Project,
    Room,
    RoomBan,
    RoomSession,
    User,
)
from app.reconciliation import finalize_media_session_and_usage
from app.redis_client import get_redis
from app.schemas import (
    ParticipantKickRequest,
    ParticipantPermissions,
    ParticipantResponse,
    RoomBanCreateRequest,
    RoomBanResponse,
    RoomCreateRequest,
    RoomJoinRequest,
    RoomJoinResponse,
    RoomLeaveRequest,
    RoomResponse,
    RoomUpdateRequest,
)
from app.security import (
    AuthContext,
    build_ice_servers,
    create_room_access_token,
    enforce_auth_rate_limit,
    enforce_rate_limit,
    get_auth_context,
    resolve_authorized_project,
    revoke_room_tokens,
)
from app.webhooks import enqueue_webhook_event

logger = logging.getLogger("yourvoice.rooms")
router = APIRouter(prefix="/v1/rooms", tags=["rooms"], dependencies=[Depends(enforce_rate_limit)])


def _select_signaling_url_for_room(room_id: uuid.UUID, fallback_url: str) -> str:
    try:
        r = get_redis()
        owner_raw = r.get(f"yv:room:{room_id}:owner")
        if owner_raw:
            owner = json.loads(owner_raw)
            node_id = owner.get("nodeId")
            ws_url = owner.get("wsUrl")
            if node_id and ws_url:
                node_info = r.hgetall(f"yv:node:{node_id}")
                if node_info and node_info.get("draining") != "1":
                    return str(ws_url)

        active_nodes = list(r.smembers("yv:nodes:active"))
        best_url: str | None = None
        best_load = 10**9
        for nid in active_nodes:
            info = r.hgetall(f"yv:node:{nid}")
            if not info or info.get("draining") == "1" or not info.get("wsUrl"):
                continue
            load = int(info.get("load", "0") or "0")
            if load < best_load:
                best_load = load
                best_url = info["wsUrl"]
        if best_url:
            return best_url
    except Exception:
        pass
    return fallback_url
def _refresh_room_expiration(db: Session, room: Room) -> None:
    now = datetime.now(timezone.utc)
    if room.status == "active" and room.expires_at <= now:
        room.status = "expired"
        room.closed_at = room.expires_at
        revoke_room_tokens(db, room.id)
        db.commit()


def _authorize_room_access(
    db: Session,
    ctx: AuthContext,
    room_id: uuid.UUID,
    *,
    for_update: bool = False,
) -> Room:
    stmt = select(Room).where(Room.id == room_id)
    if for_update:
        stmt = stmt.with_for_update()
    room = db.scalar(stmt)
    if not room:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Room not found")

    project = db.get(Project, room.project_id)
    if ctx.actor_type == "api_key":
        assert ctx.project is not None
        if room.project_id != ctx.project.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Room belongs to another project",
            )
    else:
        assert ctx.user is not None
        if not project or project.owner_id != ctx.user.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Room access denied",
            )

    if not project or project.status != "active":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Project is inactive",
        )
    owner = db.get(User, project.owner_id)
    if not owner or owner.status != "active":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Project owner is inactive",
        )

    _refresh_room_expiration(db, room)
    return room


def _to_room_response(db: Session, room: Room) -> RoomResponse:
    active_count = db.scalar(
        select(func.count(Participant.id)).where(
            Participant.room_id == room.id, Participant.status == "joined"
        )
    )
    return RoomResponse(
        id=room.id,
        project_id=room.project_id,
        external_name=room.external_name,
        max_participants=room.max_participants,
        audio_only=room.audio_only,
        default_permissions=ParticipantPermissions(**room.default_permissions),
        status=room.status,
        expires_at=room.expires_at,
        created_at=room.created_at,
        closed_at=room.closed_at,
        active_participants=int(active_count or 0),
    )


@router.post("", response_model=RoomResponse, status_code=status.HTTP_201_CREATED)
def create_room(
    payload: RoomCreateRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomResponse:
    project = resolve_authorized_project(db, ctx, payload.project_id)
    enforce_room_creation_quota(db, project.id, payload.max_participants)

    if payload.external_name:
        existing = db.scalar(
            select(Room).where(
                Room.project_id == project.id,
                Room.external_name == payload.external_name,
            )
        )
        if existing:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="A room with this external_name already exists in this project",
            )

    expires_at = datetime.now(timezone.utc) + timedelta(seconds=payload.ttl_seconds)
    room = Room(
        project_id=project.id,
        external_name=payload.external_name,
        max_participants=payload.max_participants,
        audio_only=True,
        default_permissions=payload.default_permissions.model_dump(),
        status="active",
        expires_at=expires_at,
    )
    db.add(room)
    db.flush()

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=project.id,
        action="room.created",
        resource_type="room",
        resource_id=str(room.id),
        details={"max_participants": room.max_participants, "audio_only": True},
        request=request,
    )
    db.commit()
    db.refresh(room)

    return _to_room_response(db, room)


@router.get("", response_model=list[RoomResponse])
def list_rooms(
    project_id: uuid.UUID | None = Query(default=None),
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[RoomResponse]:
    if ctx.actor_type == "api_key":
        project = resolve_authorized_project(db, ctx, project_id)
        rooms = list(
            db.scalars(
                select(Room).where(Room.project_id == project.id).order_by(Room.created_at.desc())
            )
        )
    else:
        assert ctx.user is not None
        if project_id is not None:
            project = resolve_authorized_project(db, ctx, project_id)
            rooms = list(
                db.scalars(
                    select(Room)
                    .where(Room.project_id == project.id)
                    .order_by(Room.created_at.desc())
                )
            )
        else:
            rooms = list(
                db.scalars(
                    select(Room)
                    .join(Project, Room.project_id == Project.id)
                    .where(Project.owner_id == ctx.user.id)
                    .order_by(Room.created_at.desc())
                )
            )

    for room in rooms:
        _refresh_room_expiration(db, room)

    return [_to_room_response(db, r) for r in rooms]


@router.get("/{room_id}", response_model=RoomResponse)
def get_room(
    room_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomResponse:
    room = _authorize_room_access(db, ctx, room_id)
    return _to_room_response(db, room)


@router.post(
    "/{room_id}/join",
    response_model=RoomJoinResponse,
    dependencies=[Depends(enforce_auth_rate_limit)],
)
def join_room(
    room_id: uuid.UUID,
    payload: RoomJoinRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomJoinResponse:
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    if room.status != "active":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Room is not active (status={room.status})",
        )

    effective_permissions = payload.permissions or ParticipantPermissions(**room.default_permissions)
    if not effective_permissions.join:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Participant does not have join permission",
        )

    ext_user_id = payload.participant_id.strip()
    now = datetime.now(timezone.utc)

    active_ban = db.scalar(
        select(RoomBan).where(
            RoomBan.room_id == room.id,
            RoomBan.external_user_id == ext_user_id,
            RoomBan.revoked_at.is_(None),
            (RoomBan.expires_at.is_(None)) | (RoomBan.expires_at > now),
        )
    )
    if active_ban is not None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Participant is banned from this room",
        )

    existing_participant = db.scalar(
        select(Participant).where(
            Participant.room_id == room.id,
            Participant.external_user_id == ext_user_id,
            Participant.status.in_(["invited", "joined"]),
        )
    )

    if existing_participant is not None:
        # Check capacity excluding existing participant if currently only invited
        joined_others = int(
            db.scalar(
                select(func.count(Participant.id)).where(
                    Participant.room_id == room.id,
                    Participant.status == "joined",
                    Participant.id != existing_participant.id,
                )
            )
            or 0
        )
        if joined_others >= room.max_participants:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Room has reached max_participants limit",
            )
        enforce_join_quota(db, room.project_id, joined_others)
        existing_participant.display_name = payload.display_name.strip()
        existing_participant.participant_type = payload.participant_type
        existing_participant.permissions = effective_permissions.model_dump()
        revoke_room_tokens(db, room.id, participant_id=existing_participant.id)
        participant = existing_participant
    else:
        joined_count = int(
            db.scalar(
                select(func.count(Participant.id)).where(
                    Participant.room_id == room.id, Participant.status == "joined"
                )
            )
            or 0
        )
        active_invited_count = int(
            db.scalar(
                select(func.count(func.distinct(Participant.id)))
                .select_from(Participant)
                .join(AccessToken, AccessToken.participant_id == Participant.id)
                .where(
                    Participant.room_id == room.id,
                    Participant.status == "invited",
                    AccessToken.revoked_at.is_(None),
                    AccessToken.expires_at > now,
                )
            )
            or 0
        )
        if (joined_count + active_invited_count) >= room.max_participants:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Room has reached max_participants limit",
            )
        enforce_join_quota(db, room.project_id, joined_count + active_invited_count)

        participant = Participant(
            project_id=room.project_id,
            room_id=room.id,
            external_user_id=ext_user_id,
            display_name=payload.display_name.strip(),
            participant_type=payload.participant_type,
            permissions=effective_permissions.model_dump(),
            status="invited",
        )
        db.add(participant)
        db.flush()

    max_ttl = max(1, int((room.expires_at - now).total_seconds()))
    ttl = min(payload.token_ttl_seconds, max_ttl)

    token, jti, token_hash, expires_at = create_room_access_token(
        project_id=room.project_id,
        room_id=room.id,
        participant_uuid=participant.id,
        external_user_id=participant.external_user_id,
        display_name=participant.display_name,
        permissions=effective_permissions,
        ttl_seconds=ttl,
    )

    db.add(
        AccessToken(
            project_id=room.project_id,
            room_id=room.id,
            participant_id=participant.id,
            jti=jti,
            token_hash=token_hash,
            permissions=effective_permissions.model_dump(),
            expires_at=expires_at,
        )
    )

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=room.project_id,
        action="room.token_issued",
        resource_type="participant",
        resource_id=str(participant.id),
        details={"room_id": str(room.id), "external_user_id": participant.external_user_id},
        request=request,
    )
    db.commit()

    settings = get_settings()
    signaling_url = _select_signaling_url_for_room(room.id, settings.public_signaling_url)
    return RoomJoinResponse(
        room_id=room.id,
        project_id=room.project_id,
        participant_uuid=participant.id,
        external_user_id=participant.external_user_id,
        display_name=participant.display_name,
        token=token,
        expires_at=expires_at,
        signaling_url=signaling_url,
        ice_servers=build_ice_servers(),
        permissions=effective_permissions,
    )


@router.post("/{room_id}/leave", response_model=RoomResponse)
def leave_room(
    room_id: uuid.UUID,
    payload: RoomLeaveRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomResponse:
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    now = datetime.now(timezone.utc)

    query = select(Participant).where(Participant.room_id == room.id)
    if payload.participant_id:
        query = query.where(Participant.id == payload.participant_id)
    elif payload.external_user_id:
        query = query.where(
            Participant.external_user_id == payload.external_user_id,
            Participant.status.in_(["invited", "joined"]),
        )
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Provide participant_id or external_user_id",
        )

    participants = list(db.scalars(query))
    for p in participants:
        revoke_room_tokens(db, room.id, participant_id=p.id)
        open_ms = db.scalar(
            select(MediaSession).where(
                MediaSession.room_id == room.id,
                MediaSession.participant_id == p.id,
                MediaSession.status.in_(["connecting", "active"]),
            )
        )
        if open_ms is not None:
            finalize_media_session_and_usage(
                db,
                media_session=open_ms,
                room=room,
                participant=p,
                ended_at=now,
                end_status="ended",
                disconnect_reason="api_leave",
            )
        else:
            p.status = "left"
            p.left_at = now

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=room.project_id,
        action="room.participant_left",
        resource_type="room",
        resource_id=str(room.id),
        details={"count": len(participants)},
        request=request,
    )
    db.commit()
    return _to_room_response(db, room)


def _notify_media_plane_room_close(room_id: uuid.UUID) -> None:
    redis_delivered = False
    try:
        r = get_redis()
        r.setex(f"yv:room_closed:{room_id}", 86400, "1")
        r.publish("yv:room_events", f"close:{room_id}")
        redis_delivered = True
    except Exception as exc:
        logger.error(
            "Failed to publish room close event to Redis (room_id=%s): %s",
            room_id,
            type(exc).__name__,
        )

    settings = get_settings()
    try:
        resp = httpx.post(
            f"{settings.media_internal_url}/internal/rooms/{room_id}/close",
            headers={"X-Internal-Secret": settings.internal_api_secret},
            timeout=1.5,
        )
        if resp.status_code >= 400 and not redis_delivered:
            logger.error(
                "Direct media-plane close failed with status %s (room_id=%s)",
                resp.status_code,
                room_id,
            )
    except Exception as exc:
        if not redis_delivered:
            logger.error(
                "Both Redis and direct media-plane room close failed (room_id=%s): %s",
                room_id,
                type(exc).__name__,
            )


@router.post("/{room_id}/close", response_model=RoomResponse)
def close_room(
    room_id: uuid.UUID,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomResponse:
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    now = datetime.now(timezone.utc)

    if room.status != "closed":
        room.status = "closed"
        room.closed_at = now
        revoke_room_tokens(db, room.id)

        active_participants = list(
            db.scalars(
                select(Participant).where(
                    Participant.room_id == room.id,
                    Participant.status.in_(["invited", "joined"]),
                )
            )
        )
        for p in active_participants:
            p.status = "left"
            p.left_at = now

        active_sessions = list(
            db.scalars(
                select(RoomSession).where(
                    RoomSession.room_id == room.id, RoomSession.status == "active"
                )
            )
        )
        for s in active_sessions:
            s.status = "ended"
            s.ended_at = now

        active_agents = list(
            db.scalars(
                select(AgentSession).where(
                    AgentSession.room_id == room.id,
                    AgentSession.status.in_(["starting", "active", "stopping"]),
                )
            )
        )
        for ag in active_agents:
            ag.status = "stopped"
            ag.ended_at = now
            enqueue_webhook_event(
                db,
                project_id=room.project_id,
                event_type="agent.stopped",
                event_id=f"agent_stopped_{ag.id}",
                data={
                    "agent_id": str(ag.id),
                    "room_id": str(room.id),
                    "participant_id": str(ag.participant_id),
                    "reason": "room_closed",
                },
            )

        actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
        record_audit_log(
            db,
            actor_type=ctx.actor_type,
            actor_id=actor_id,
            project_id=room.project_id,
            action="room.closed",
            resource_type="room",
            resource_id=str(room.id),
            request=request,
        )
        enqueue_webhook_event(
            db,
            project_id=room.project_id,
            event_type="room.closed",
            event_id=f"room_closed_{room.id}",
            data={"room_id": str(room.id), "reason": "closed_by_api"},
        )
        db.commit()
        db.refresh(room)

    _notify_media_plane_room_close(room.id)
    return _to_room_response(db, room)


def _notify_media_plane_kick(room_id: uuid.UUID, participant_id: uuid.UUID, reason: str) -> None:
    try:
        r = get_redis()
        r.publish("yv:room_events", f"kick:{room_id}:{participant_id}:{reason}")
    except Exception as exc:
        logger.warning("Failed to publish kick to Redis (room_id=%s): %s", room_id, type(exc).__name__)

    settings = get_settings()
    try:
        httpx.post(
            f"{settings.media_internal_url}/internal/rooms/{room_id}/participants/{participant_id}/kick",
            headers={"X-Internal-Secret": settings.internal_api_secret},
            json={"reason": reason},
            timeout=1.5,
        )
    except Exception as exc:
        logger.debug("Direct media-plane kick unreachable: %s", type(exc).__name__)


def _kick_participants_in_room(
    db: Session,
    *,
    room: Room,
    participants: list[Participant],
    reason: str,
    now: datetime,
) -> list[Participant]:
    kicked: list[Participant] = []
    for p in participants:
        revoke_room_tokens(db, room.id, participant_id=p.id)
        open_ms = db.scalar(
            select(MediaSession).where(
                MediaSession.room_id == room.id,
                MediaSession.participant_id == p.id,
                MediaSession.status.in_(["connecting", "active"]),
            )
        )
        if open_ms is not None:
            finalize_media_session_and_usage(
                db,
                media_session=open_ms,
                room=room,
                participant=p,
                ended_at=now,
                end_status="ended",
                disconnect_reason=reason,
            )
            enqueue_webhook_event(
                db,
                project_id=room.project_id,
                event_type="participant.left",
                event_id=f"p_left_{open_ms.id}",
                data={
                    "room_id": str(room.id),
                    "participant_id": str(p.id),
                    "external_user_id": p.external_user_id,
                    "reason": reason,
                },
            )
        else:
            p.status = "left"
            p.left_at = now
        kicked.append(p)
    return kicked


@router.patch("/{room_id}", response_model=RoomResponse)
def update_room(
    room_id: uuid.UUID,
    payload: RoomUpdateRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomResponse:
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    if room.status != "active":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Cannot update room with status={room.status}",
        )

    if payload.max_participants is not None:
        sub, plan = get_or_create_subscription(db, room.project_id)
        if sub.enforce_hard_limits and payload.max_participants > plan.max_participants_per_room:
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail=f"Plan '{plan.slug}' allows max {plan.max_participants_per_room} participants per room",
            )
        active_joined = int(
            db.scalar(
                select(func.count(Participant.id)).where(
                    Participant.room_id == room.id, Participant.status == "joined"
                )
            )
            or 0
        )
        if payload.max_participants < active_joined:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="max_participants cannot be lower than current joined participants",
            )
        room.max_participants = payload.max_participants

    if payload.external_name is not None and payload.external_name != room.external_name:
        if payload.external_name:
            dup = db.scalar(
                select(Room).where(
                    Room.project_id == room.project_id,
                    Room.external_name == payload.external_name,
                    Room.id != room.id,
                )
            )
            if dup is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="A room with this external_name already exists in this project",
                )
        room.external_name = payload.external_name

    if payload.ttl_seconds is not None:
        room.expires_at = datetime.now(timezone.utc) + timedelta(seconds=payload.ttl_seconds)

    if payload.default_permissions is not None:
        room.default_permissions = payload.default_permissions.model_dump()

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=room.project_id,
        action="room.updated",
        resource_type="room",
        resource_id=str(room.id),
        details={"max_participants": room.max_participants},
        request=request,
    )
    db.commit()
    db.refresh(room)
    return _to_room_response(db, room)


@router.get("/{room_id}/participants", response_model=list[ParticipantResponse])
def list_room_participants(
    room_id: uuid.UUID,
    participant_status: str | None = Query(default=None, alias="status"),
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[ParticipantResponse]:
    room = _authorize_room_access(db, ctx, room_id)
    stmt = select(Participant).where(Participant.room_id == room.id)
    if participant_status is not None:
        stmt = stmt.where(Participant.status == participant_status)
    rows = list(db.scalars(stmt.order_by(Participant.created_at.asc())))
    return [
        ParticipantResponse(
            id=p.id,
            project_id=p.project_id,
            room_id=p.room_id,
            external_user_id=p.external_user_id,
            display_name=p.display_name,
            participant_type=p.participant_type,
            permissions=ParticipantPermissions(**p.permissions),
            status=p.status,
            joined_at=p.joined_at,
            left_at=p.left_at,
            created_at=p.created_at,
        )
        for p in rows
    ]


@router.post("/{room_id}/participants/{participant_ref}/kick", response_model=RoomResponse)
def kick_participant(
    room_id: uuid.UUID,
    participant_ref: str,
    request: Request,
    payload: ParticipantKickRequest | None = None,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomResponse:
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    now = datetime.now(timezone.utc)
    reason = (payload.reason if payload and payload.reason else "kicked_by_moderator").strip()

    targets: list[Participant] = []
    try:
        pid = uuid.UUID(participant_ref)
        p = db.get(Participant, pid)
        if p and p.room_id == room.id:
            targets = [p]
    except ValueError:
        targets = list(
            db.scalars(
                select(Participant).where(
                    Participant.room_id == room.id,
                    Participant.external_user_id == participant_ref,
                    Participant.status.in_(["invited", "joined"]),
                )
            )
        )

    if not targets:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Participant not found")

    kicked = _kick_participants_in_room(db, room=room, participants=targets, reason=reason, now=now)
    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=room.project_id,
        action="room.participant_kicked",
        resource_type="room",
        resource_id=str(room.id),
        details={"participant_ids": [str(p.id) for p in kicked], "reason": reason},
        request=request,
    )
    db.commit()

    for p in kicked:
        _notify_media_plane_kick(room.id, p.id, reason)
    return _to_room_response(db, room)


@router.post("/{room_id}/bans", response_model=RoomBanResponse, status_code=status.HTTP_201_CREATED)
def create_room_ban(
    room_id: uuid.UUID,
    payload: RoomBanCreateRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomBanResponse:
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    now = datetime.now(timezone.utc)
    ext_user_id = payload.external_user_id.strip()
    expires_at = now + timedelta(seconds=payload.ttl_seconds) if payload.ttl_seconds else None
    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]

    ban = RoomBan(
        project_id=room.project_id,
        room_id=room.id,
        external_user_id=ext_user_id,
        reason=payload.reason.strip() if payload.reason else None,
        banned_by=actor_id,
        expires_at=expires_at,
    )
    db.add(ban)

    # Immediately kick any currently active/invited participant for this external_user_id
    active_matches = list(
        db.scalars(
            select(Participant).where(
                Participant.room_id == room.id,
                Participant.external_user_id == ext_user_id,
                Participant.status.in_(["invited", "joined"]),
            )
        )
    )
    kicked = _kick_participants_in_room(
        db, room=room, participants=active_matches, reason="banned_from_room", now=now
    )

    db.flush()
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=room.project_id,
        action="room.ban_created",
        resource_type="room_ban",
        resource_id=str(ban.id),
        details={"room_id": str(room.id), "external_user_id": ext_user_id},
        request=request,
    )
    db.commit()
    db.refresh(ban)

    for p in kicked:
        _notify_media_plane_kick(room.id, p.id, "banned_from_room")

    return RoomBanResponse(
        id=ban.id,
        project_id=ban.project_id,
        room_id=ban.room_id,
        external_user_id=ban.external_user_id,
        reason=ban.reason,
        banned_by=ban.banned_by,
        expires_at=ban.expires_at,
        revoked_at=ban.revoked_at,
        created_at=ban.created_at,
    )


@router.get("/{room_id}/bans", response_model=list[RoomBanResponse])
def list_room_bans(
    room_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[RoomBanResponse]:
    room = _authorize_room_access(db, ctx, room_id)
    bans = list(
        db.scalars(
            select(RoomBan)
            .where(RoomBan.room_id == room.id)
            .order_by(RoomBan.created_at.desc())
        )
    )
    return [
        RoomBanResponse(
            id=b.id,
            project_id=b.project_id,
            room_id=b.room_id,
            external_user_id=b.external_user_id,
            reason=b.reason,
            banned_by=b.banned_by,
            expires_at=b.expires_at,
            revoked_at=b.revoked_at,
            created_at=b.created_at,
        )
        for b in bans
    ]


@router.delete("/{room_id}/bans/{ban_id}", response_model=RoomBanResponse)
def revoke_room_ban(
    room_id: uuid.UUID,
    ban_id: uuid.UUID,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomBanResponse:
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    ban = db.get(RoomBan, ban_id)
    if not ban or ban.room_id != room.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Ban not found")

    if ban.revoked_at is None:
        ban.revoked_at = datetime.now(timezone.utc)
        actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
        record_audit_log(
            db,
            actor_type=ctx.actor_type,
            actor_id=actor_id,
            project_id=room.project_id,
            action="room.ban_revoked",
            resource_type="room_ban",
            resource_id=str(ban.id),
            details={"room_id": str(room.id), "external_user_id": ban.external_user_id},
            request=request,
        )
        db.commit()
        db.refresh(ban)

    return RoomBanResponse(
        id=ban.id,
        project_id=ban.project_id,
        room_id=ban.room_id,
        external_user_id=ban.external_user_id,
        reason=ban.reason,
        banned_by=ban.banned_by,
        expires_at=ban.expires_at,
        revoked_at=ban.revoked_at,
        created_at=ban.created_at,
    )
