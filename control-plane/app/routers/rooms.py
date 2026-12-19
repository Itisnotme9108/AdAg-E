from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.audit import record_audit_log
from app.adapters.media_provider import (
    MediaProviderConfigError,
    MediaProviderError,
    MediaProviderUnavailableError,
    run_provider_async,
)
from app.adapters.livekit import get_media_provider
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
from app.schemas import (
    MediaConfig,
    ParticipantKickRequest,
    ParticipantPermissions,
    ParticipantPermissionsUpdateRequest,
    ParticipantResponse,
    RoomBanCreateRequest,
    RoomBanResponse,
    RoomCreateRequest,
    RoomJoinRequest,
    RoomJoinResponse,
    RoomLeaveRequest,
    RoomResponse,
    RoomUpdateRequest,
    TokenRevokeResponse,
)
from app.security import (
    AuthContext,
    enforce_auth_rate_limit,
    enforce_rate_limit,
    generate_opaque_provider_identity,
    generate_provider_room_name,
    get_auth_context,
    hmac_hash,
    resolve_authorized_project,
    resolve_effective_permissions,
    revoke_room_tokens,
    sanitize_display_name,
)
from app.webhooks import enqueue_webhook_event
from app.routers.observability import (
    record_provider_error,
    record_room_create_failure,
    record_token_issue_failure,
)

logger = logging.getLogger("yourvideo.rooms")
router = APIRouter(prefix="/v1/rooms", tags=["rooms"], dependencies=[Depends(enforce_rate_limit)])


def _ensure_utc(dt: datetime) -> datetime:
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _refresh_room_expiration(db: Session, room: Room) -> None:
    now = datetime.now(timezone.utc)
    if room.status == "active" and _ensure_utc(room.expires_at) <= now:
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


def _room_media_config(room: Room) -> MediaConfig:
    if room.media_config:
        return MediaConfig(**room.media_config)
    return MediaConfig(audio=True, video=not room.audio_only, screen_share=not room.audio_only)


def _to_room_response(db: Session, room: Room) -> RoomResponse:
    active_count = db.scalar(
        select(func.count(Participant.id)).where(
            Participant.room_id == room.id, Participant.status == "joined"
        )
    )
    media_cfg = _room_media_config(room)
    return RoomResponse(
        id=room.id,
        project_id=room.project_id,
        external_name=room.external_name,
        max_participants=room.max_participants,
        audio_only=(media_cfg.audio and not media_cfg.video and not media_cfg.screen_share),
        media_config=media_cfg,
        default_permissions=ParticipantPermissions.from_stored(room.default_permissions),
        status=room.status,
        provider=room.provider_name or "livekit",
        expires_at=room.expires_at,
        created_at=room.created_at,
        closed_at=room.closed_at,
        active_participants=int(active_count or 0),
    )


def _to_participant_response(p: Participant) -> ParticipantResponse:
    return ParticipantResponse(
        id=p.id,
        project_id=p.project_id,
        room_id=p.room_id,
        external_user_id=p.external_user_id,
        provider_participant_id=p.provider_participant_id,
        display_name=p.display_name,
        participant_type=p.participant_type,
        permissions=ParticipantPermissions.from_stored(p.permissions),
        published_media_types=list(p.published_media_types or []),
        status=p.status,
        joined_at=p.joined_at,
        left_at=p.left_at,
        created_at=p.created_at,
    )


def _actor_id(ctx: AuthContext) -> str:
    return str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]


def _translate_provider_http_error(exc: MediaProviderError) -> HTTPException:
    if isinstance(exc, MediaProviderConfigError):
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Media provider is not configured: {exc}",
        )
    if isinstance(exc, MediaProviderUnavailableError):
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Media provider temporarily unavailable",
        )
    return HTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY,
        detail=f"Media provider error ({exc.code})",
    )


def _disconnect_on_provider(room: Room, identity: str | None) -> bool:
    if not room.provider_room_name or not identity:
        return False
    provider = get_media_provider()
    try:
        return run_provider_async(
            provider.remove_participant(room_name=room.provider_room_name, identity=identity)
        )
    except MediaProviderError as exc:
        logger.warning(
            "Provider remove_participant failed (room_id=%s, code=%s) — reconciliation required",
            room.id,
            exc.code,
        )
        return False


def _close_on_provider(room: Room) -> bool:
    if not room.provider_room_name:
        return False
    provider = get_media_provider()
    try:
        return run_provider_async(provider.close_room(room_name=room.provider_room_name))
    except MediaProviderError as exc:
        logger.warning(
            "Provider close_room failed (room_id=%s, code=%s) — reconciliation required",
            room.id,
            exc.code,
        )
        return False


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

    if payload.media_config is not None:
        media_cfg = payload.media_config
    elif payload.audio_only is True:
        media_cfg = MediaConfig(audio=True, video=False, screen_share=False)
    else:
        media_cfg = MediaConfig(audio=True, video=True, screen_share=True)

    # Clamp default room permissions to media_config
    clamped_defaults = resolve_effective_permissions(
        room_defaults=payload.default_permissions,
        requested=None,
        media_config=media_cfg,
        allow_elevate=False,
    )

    settings = get_settings()
    provider = get_media_provider()
    room_id = uuid.uuid4()
    provider_room_name = generate_provider_room_name(project.id, room_id)

    try:
        run_provider_async(
            provider.create_or_ensure_room(
                room_name=provider_room_name,
                max_participants=payload.max_participants,
                empty_timeout_seconds=settings.livekit_empty_timeout_seconds,
                metadata="",
            )
        )
    except MediaProviderError as exc:
        record_room_create_failure()
        record_provider_error()
        raise _translate_provider_http_error(exc) from exc

    expires_at = datetime.now(timezone.utc) + timedelta(seconds=payload.ttl_seconds)
    room = Room(
        id=room_id,
        project_id=project.id,
        external_name=payload.external_name,
        provider_name=provider.provider_name,
        provider_room_name=provider_room_name,
        max_participants=payload.max_participants,
        audio_only=(media_cfg.audio and not media_cfg.video and not media_cfg.screen_share),
        media_config=media_cfg.model_dump(),
        default_permissions=clamped_defaults.model_dump(),
        status="active",
        expires_at=expires_at,
    )
    db.add(room)
    db.flush()

    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=_actor_id(ctx),
        project_id=project.id,
        action="room.created",
        resource_type="room",
        resource_id=str(room.id),
        details={
            "max_participants": room.max_participants,
            "media_config": media_cfg.model_dump(),
            "provider": provider.provider_name,
            "simulated": provider.simulated,
        },
        request=request,
    )
    db.commit()
    db.refresh(room)

    return _to_room_response(db, room)


@router.get("", response_model=list[RoomResponse])
def list_rooms(
    project_id: uuid.UUID | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[RoomResponse]:
    if ctx.actor_type == "api_key":
        project = resolve_authorized_project(db, ctx, project_id)
        rooms = list(
            db.scalars(
                select(Room)
                .where(Room.project_id == project.id)
                .order_by(Room.created_at.desc())
                .limit(limit)
                .offset(offset)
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
                    .limit(limit)
                    .offset(offset)
                )
            )
        else:
            rooms = list(
                db.scalars(
                    select(Room)
                    .join(Project, Room.project_id == Project.id)
                    .where(Project.owner_id == ctx.user.id)
                    .order_by(Room.created_at.desc())
                    .limit(limit)
                    .offset(offset)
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


def _issue_participant_token(
    *,
    db: Session,
    room: Room,
    payload: RoomJoinRequest,
    ctx: AuthContext,
    request: Request,
    allow_existing: bool = False,
) -> RoomJoinResponse:
    if room.status != "active":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Room is not active (status={room.status})",
        )

    media_cfg = _room_media_config(room)
    room_defaults = ParticipantPermissions.from_stored(room.default_permissions)

    # Anti-elevation: only authenticated project backends (API key / owner JWT)
    # may specify role overrides beyond room_defaults; even then, room media_config
    # clamps publishing capabilities. Clients never mint tokens directly.
    effective_permissions = resolve_effective_permissions(
        room_defaults=room_defaults,
        requested=payload.permissions,
        media_config=media_cfg,
        allow_elevate=(ctx.actor_type in {"api_key", "user"}),
    )
    if not effective_permissions.can_join:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Participant does not have can_join permission",
        )

    ext_user_id = payload.participant_id.strip()
    display_alias = sanitize_display_name(payload.display_name)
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

    is_refresh = False
    if existing_participant is not None:
        if not allow_existing:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"Participant ID '{ext_user_id}' already has an {existing_participant.status} "
                    f"session in this room. Use a unique participant_id for each independent user, "
                    f"or pass reconnect=true / call POST /v1/rooms/{room.id}/tokens to refresh this "
                    f"participant's token."
                ),
            )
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
        existing_participant.display_name = display_alias
        existing_participant.participant_type = payload.participant_type
        existing_participant.permissions = effective_permissions.model_dump()
        if not existing_participant.provider_participant_id:
            existing_participant.provider_participant_id = generate_opaque_provider_identity(
                existing_participant.id
            )
        # Only revoke tokens belonging to this exact participant — never other participants.
        revoke_room_tokens(db, room.id, participant_id=existing_participant.id)
        participant = existing_participant
        is_refresh = True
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

        participant_id = uuid.uuid4()
        participant = Participant(
            id=participant_id,
            project_id=room.project_id,
            room_id=room.id,
            external_user_id=ext_user_id,
            provider_participant_id=generate_opaque_provider_identity(participant_id),
            display_name=display_alias,
            participant_type=payload.participant_type,
            permissions=effective_permissions.model_dump(),
            published_media_types=[],
            status="invited",
        )
        db.add(participant)
        try:
            db.flush()
        except IntegrityError as exc:
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"Participant ID '{ext_user_id}' was just registered concurrently in this room. "
                    f"Use a unique participant_id for each independent user."
                ),
            ) from exc

    settings = get_settings()
    provider_room_name = room.provider_room_name or generate_provider_room_name(room.project_id, room.id)
    room.provider_room_name = provider_room_name
    provider_identity = participant.provider_participant_id or generate_opaque_provider_identity(participant.id)
    participant.provider_participant_id = provider_identity

    max_room_ttl = max(60, int((_ensure_utc(room.expires_at) - now).total_seconds()))
    ttl = min(payload.token_ttl_seconds, settings.room_token_max_ttl_seconds, max_room_ttl)

    provider = get_media_provider()
    try:
        # Ensure room exists on provider (idempotent on LiveKit)
        run_provider_async(
            provider.create_or_ensure_room(
                room_name=provider_room_name,
                max_participants=room.max_participants,
                empty_timeout_seconds=settings.livekit_empty_timeout_seconds,
                metadata="",
            )
        )
        token_result = provider.create_participant_token(
            room_name=provider_room_name,
            identity=provider_identity,
            display_name=display_alias,
            permissions=effective_permissions.to_provider_permissions(),
            ttl_seconds=ttl,
        )
    except MediaProviderError as exc:
        record_token_issue_failure()
        record_provider_error()
        raise _translate_provider_http_error(exc) from exc

    jti = uuid.uuid4().hex
    token_hash = hmac_hash(token_result.token, settings.token_signing_secret)
    token_row = AccessToken(
        project_id=room.project_id,
        room_id=room.id,
        participant_id=participant.id,
        provider_name=token_result.provider_name,
        provider_identity=provider_identity,
        jti=jti,
        token_hash=token_hash,
        permissions=effective_permissions.model_dump(),
        expires_at=token_result.expires_at,
    )
    db.add(token_row)
    db.flush()

    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=_actor_id(ctx),
        project_id=room.project_id,
        action="room.token_issued",
        resource_type="participant",
        resource_id=str(participant.id),
        details={
            "room_id": str(room.id),
            "token_id": str(token_row.id),
            "provider": token_result.provider_name,
            "simulated": token_result.simulated,
            "is_refresh": is_refresh,
            "can_publish_audio": effective_permissions.can_publish_audio,
            "can_publish_video": effective_permissions.can_publish_video,
            "can_share_screen": effective_permissions.can_share_screen,
        },
        request=request,
    )
    db.commit()

    return RoomJoinResponse(
        room_id=room.id,
        project_id=room.project_id,
        participant_uuid=participant.id,
        external_user_id=participant.external_user_id,
        display_name=participant.display_name,
        token=token_result.token,
        token_id=token_row.id,
        expires_at=token_result.expires_at,
        provider_url=token_result.provider_url,
        provider=token_result.provider_name,
        simulated=token_result.simulated,
        media_config=media_cfg,
        permissions=effective_permissions,
    )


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
    return _issue_participant_token(
        db=db,
        room=room,
        payload=payload,
        ctx=ctx,
        request=request,
        allow_existing=payload.reconnect,
    )


@router.post(
    "/{room_id}/tokens",
    response_model=RoomJoinResponse,
    dependencies=[Depends(enforce_auth_rate_limit)],
)
def mint_room_token(
    room_id: uuid.UUID,
    payload: RoomJoinRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> RoomJoinResponse:
    """Issues or refreshes a short-lived least-privilege participant token for a room."""
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    return _issue_participant_token(
        db=db,
        room=room,
        payload=payload,
        ctx=ctx,
        request=request,
        allow_existing=True,
    )


@router.post("/{room_id}/tokens/{token_id}/revoke", response_model=TokenRevokeResponse)
def revoke_token(
    room_id: uuid.UUID,
    token_id: uuid.UUID,
    request: Request,
    disconnect: bool = Query(default=True),
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> TokenRevokeResponse:
    """Revokes a participant access token and optionally disconnects the active LiveKit participant."""
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    token_row = db.get(AccessToken, token_id)
    if not token_row or token_row.room_id != room.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Access token not found")

    now = datetime.now(timezone.utc)
    if token_row.revoked_at is None:
        revoke_room_tokens(db, room.id, participant_id=token_row.participant_id)
        db.flush()

    participant = db.get(Participant, token_row.participant_id)
    disconnected = False
    if disconnect and participant is not None:
        disconnected = _disconnect_on_provider(room, participant.provider_participant_id)
        open_ms = db.scalar(
            select(MediaSession).where(
                MediaSession.room_id == room.id,
                MediaSession.participant_id == participant.id,
                MediaSession.status.in_(["connecting", "active"]),
            )
        )
        if open_ms is not None:
            finalize_media_session_and_usage(
                db,
                media_session=open_ms,
                room=room,
                participant=participant,
                ended_at=now,
                end_status="ended",
                disconnect_reason="token_revoked",
            )
        elif participant.status != "left":
            participant.status = "left"
            participant.left_at = now

    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=_actor_id(ctx),
        project_id=room.project_id,
        action="room.token_revoked",
        resource_type="access_token",
        resource_id=str(token_row.id),
        details={
            "room_id": str(room.id),
            "participant_id": str(token_row.participant_id),
            "provider_disconnected": disconnected,
        },
        request=request,
    )
    db.commit()

    return TokenRevokeResponse(
        token_id=token_row.id,
        room_id=room.id,
        participant_id=token_row.participant_id,
        revoked_at=token_row.revoked_at or now,
        provider_disconnected=disconnected,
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

    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=_actor_id(ctx),
        project_id=room.project_id,
        action="room.participant_left",
        resource_type="room",
        resource_id=str(room.id),
        details={"count": len(participants)},
        request=request,
    )
    db.commit()

    for p in participants:
        _disconnect_on_provider(room, p.provider_participant_id)

    return _to_room_response(db, room)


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
                end_status="ended",
                disconnect_reason="room_closed",
            )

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

        record_audit_log(
            db,
            actor_type=ctx.actor_type,
            actor_id=_actor_id(ctx),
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

    _close_on_provider(room)
    return _to_room_response(db, room)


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
        enqueue_webhook_event(
            db,
            project_id=room.project_id,
            event_type="participant.kicked",
            event_id=f"p_kicked_{p.id}_{int(now.timestamp())}",
            data={
                "room_id": str(room.id),
                "participant_id": str(p.id),
                "external_user_id": p.external_user_id,
                "reason": reason,
            },
        )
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

    if payload.media_config is not None:
        room.media_config = payload.media_config.model_dump()
        room.audio_only = (
            payload.media_config.audio
            and not payload.media_config.video
            and not payload.media_config.screen_share
        )

    if payload.ttl_seconds is not None:
        room.expires_at = datetime.now(timezone.utc) + timedelta(seconds=payload.ttl_seconds)

    if payload.default_permissions is not None:
        clamped = resolve_effective_permissions(
            room_defaults=payload.default_permissions,
            requested=None,
            media_config=_room_media_config(room),
            allow_elevate=False,
        )
        room.default_permissions = clamped.model_dump()

    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=_actor_id(ctx),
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
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[ParticipantResponse]:
    room = _authorize_room_access(db, ctx, room_id)
    stmt = select(Participant).where(Participant.room_id == room.id)
    if participant_status is not None:
        stmt = stmt.where(Participant.status == participant_status)
    rows = list(db.scalars(stmt.order_by(Participant.created_at.asc()).limit(limit).offset(offset)))
    return [_to_participant_response(p) for p in rows]


@router.patch(
    "/{room_id}/participants/{participant_ref}/permissions",
    response_model=ParticipantResponse,
)
def update_participant_permissions(
    room_id: uuid.UUID,
    participant_ref: str,
    payload: ParticipantPermissionsUpdateRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> ParticipantResponse:
    room = _authorize_room_access(db, ctx, room_id, for_update=True)
    target: Participant | None = None
    try:
        pid = uuid.UUID(participant_ref)
        cand = db.get(Participant, pid)
        if cand and cand.room_id == room.id:
            target = cand
    except ValueError:
        target = db.scalar(
            select(Participant).where(
                Participant.room_id == room.id,
                (Participant.external_user_id == participant_ref)
                | (Participant.provider_participant_id == participant_ref),
                Participant.status.in_(["invited", "joined"]),
            )
        )
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Participant not found")

    effective = resolve_effective_permissions(
        room_defaults=ParticipantPermissions.from_stored(room.default_permissions),
        requested=payload.permissions,
        media_config=_room_media_config(room),
        allow_elevate=True,
    )
    target.permissions = effective.model_dump()

    if room.provider_room_name and target.provider_participant_id:
        provider = get_media_provider()
        try:
            run_provider_async(
                provider.update_participant_permissions(
                    room_name=room.provider_room_name,
                    identity=target.provider_participant_id,
                    permissions=effective.to_provider_permissions(),
                )
            )
        except MediaProviderError as exc:
            logger.warning(
                "Provider permission update failed (room_id=%s, participant_id=%s, code=%s)",
                room.id,
                target.id,
                exc.code,
            )

    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=_actor_id(ctx),
        project_id=room.project_id,
        action="room.participant_permissions_updated",
        resource_type="participant",
        resource_id=str(target.id),
        details=effective.model_dump(),
        request=request,
    )
    db.commit()
    db.refresh(target)
    return _to_participant_response(target)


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
                    (Participant.external_user_id == participant_ref)
                    | (Participant.provider_participant_id == participant_ref),
                    Participant.status.in_(["invited", "joined"]),
                )
            )
        )

    if not targets:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Participant not found")

    kicked = _kick_participants_in_room(db, room=room, participants=targets, reason=reason, now=now)
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=_actor_id(ctx),
        project_id=room.project_id,
        action="room.participant_kicked",
        resource_type="room",
        resource_id=str(room.id),
        details={"participant_ids": [str(p.id) for p in kicked], "reason": reason},
        request=request,
    )
    db.commit()

    # Actively remove participant from LiveKit so revoked access disconnects immediately
    for p in kicked:
        _disconnect_on_provider(room, p.provider_participant_id)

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
    actor = _actor_id(ctx)

    ban = RoomBan(
        project_id=room.project_id,
        room_id=room.id,
        external_user_id=ext_user_id,
        reason=payload.reason.strip() if payload.reason else None,
        banned_by=actor,
        expires_at=expires_at,
    )
    db.add(ban)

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
        actor_id=actor,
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
        _disconnect_on_provider(room, p.provider_participant_id)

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
        record_audit_log(
            db,
            actor_type=ctx.actor_type,
            actor_id=_actor_id(ctx),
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
