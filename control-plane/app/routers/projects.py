from __future__ import annotations

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.audit import record_audit_log
from app.billing import get_or_create_subscription
from app.db import get_db
from app.models import (
    Participant,
    Project,
    ProjectApiKey,
    Room,
    RoomSession,
    UsageRecord,
    User,
)
from app.schemas import (
    ApiKeyCreateRequest,
    ApiKeyCreatedResponse,
    ApiKeyResponse,
    MediaConfig,
    ParticipantPermissions,
    ProjectCreateRequest,
    ProjectCredentialsResponse,
    ProjectResponse,
    ProjectUsageResponse,
    RoomResponse,
    RoomSessionResponse,
)
from app.security import (
    AuthContext,
    enforce_auth_rate_limit,
    enforce_rate_limit,
    generate_api_key,
    generate_app_credentials,
    get_auth_context,
    require_user_auth,
    resolve_authorized_project,
)

router = APIRouter(prefix="/v1/projects", tags=["projects"], dependencies=[Depends(enforce_rate_limit)])


@router.post("", response_model=ProjectResponse, status_code=status.HTTP_201_CREATED)
def create_project(
    payload: ProjectCreateRequest,
    request: Request,
    user: User = Depends(require_user_auth),
    db: Session = Depends(get_db),
) -> ProjectResponse:
    app_id, _app_secret, app_secret_hash = generate_app_credentials()
    project = Project(
        owner_id=user.id,
        name=payload.name.strip(),
        app_id=app_id,
        app_secret_hash=app_secret_hash,
        status="active",
    )
    db.add(project)
    db.flush()
    get_or_create_subscription(db, project.id)

    record_audit_log(
        db,
        actor_type="user",
        actor_id=str(user.id),
        project_id=project.id,
        action="project.created",
        resource_type="project",
        resource_id=str(project.id),
        details={"name": project.name, "app_id": app_id},
        request=request,
    )
    db.commit()
    db.refresh(project)

    return ProjectResponse(
        id=project.id,
        name=project.name,
        app_id=project.app_id,
        status=project.status,
        created_at=project.created_at,
    )


@router.get("", response_model=list[ProjectResponse])
def list_projects(
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[ProjectResponse]:
    if ctx.actor_type == "api_key":
        assert ctx.project is not None
        projects = [ctx.project]
    else:
        assert ctx.user is not None
        projects = list(
            db.scalars(
                select(Project)
                .where(Project.owner_id == ctx.user.id)
                .order_by(Project.created_at.desc())
            )
        )

    return [
        ProjectResponse(
            id=p.id,
            name=p.name,
            app_id=p.app_id,
            status=p.status,
            created_at=p.created_at,
        )
        for p in projects
    ]


@router.get("/{project_id}", response_model=ProjectResponse)
def get_project(
    project_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> ProjectResponse:
    project = resolve_authorized_project(db, ctx, project_id)
    return ProjectResponse(
        id=project.id,
        name=project.name,
        app_id=project.app_id,
        status=project.status,
        created_at=project.created_at,
    )


@router.post(
    "/{project_id}/credentials/rotate",
    response_model=ProjectCredentialsResponse,
    dependencies=[Depends(enforce_auth_rate_limit)],
)
def rotate_project_credentials(
    project_id: uuid.UUID,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> ProjectCredentialsResponse:
    if ctx.actor_type != "user":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Developer user JWT required to rotate application credentials",
        )
    project = resolve_authorized_project(db, ctx, project_id)
    _new_app_id, app_secret, app_secret_hash = generate_app_credentials()
    project.app_secret_hash = app_secret_hash

    record_audit_log(
        db,
        actor_type="user",
        actor_id=str(ctx.user.id),  # type: ignore[union-attr]
        project_id=project.id,
        action="project.credentials_rotated",
        resource_type="project",
        resource_id=str(project.id),
        request=request,
    )
    db.commit()

    return ProjectCredentialsResponse(
        project_id=project.id,
        app_id=project.app_id,
        app_secret=app_secret,
    )


@router.post(
    "/{project_id}/api-keys",
    response_model=ApiKeyCreatedResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(enforce_auth_rate_limit)],
)
def create_api_key(
    project_id: uuid.UUID,
    payload: ApiKeyCreateRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> ApiKeyCreatedResponse:
    if ctx.actor_type != "user":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Developer user JWT required to create API keys",
        )
    project = resolve_authorized_project(db, ctx, project_id)
    plaintext, prefix, key_hash = generate_api_key()
    api_key = ProjectApiKey(
        project_id=project.id,
        name=payload.name.strip(),
        key_prefix=prefix,
        key_hash=key_hash,
        status="active",
    )
    db.add(api_key)
    db.flush()

    record_audit_log(
        db,
        actor_type="user",
        actor_id=str(ctx.user.id),  # type: ignore[union-attr]
        project_id=project.id,
        action="api_key.created",
        resource_type="project_api_key",
        resource_id=str(api_key.id),
        details={"key_prefix": prefix, "name": api_key.name},
        request=request,
    )
    db.commit()
    db.refresh(api_key)

    return ApiKeyCreatedResponse(
        id=api_key.id,
        project_id=api_key.project_id,
        name=api_key.name,
        key_prefix=api_key.key_prefix,
        status=api_key.status,
        last_used_at=api_key.last_used_at,
        revoked_at=api_key.revoked_at,
        created_at=api_key.created_at,
        api_key=plaintext,
    )


@router.get("/{project_id}/api-keys", response_model=list[ApiKeyResponse])
def list_api_keys(
    project_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[ApiKeyResponse]:
    project = resolve_authorized_project(db, ctx, project_id)
    keys = list(
        db.scalars(
            select(ProjectApiKey)
            .where(ProjectApiKey.project_id == project.id)
            .order_by(ProjectApiKey.created_at.desc())
        )
    )
    return [
        ApiKeyResponse(
            id=k.id,
            project_id=k.project_id,
            name=k.name,
            key_prefix=k.key_prefix,
            status=k.status,
            last_used_at=k.last_used_at,
            revoked_at=k.revoked_at,
            created_at=k.created_at,
        )
        for k in keys
    ]


@router.delete("/{project_id}/api-keys/{key_id}", response_model=ApiKeyResponse)
def revoke_api_key(
    project_id: uuid.UUID,
    key_id: uuid.UUID,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> ApiKeyResponse:
    if ctx.actor_type != "user":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Developer user JWT required to revoke API keys",
        )
    project = resolve_authorized_project(db, ctx, project_id)
    key = db.get(ProjectApiKey, key_id)
    if not key or key.project_id != project.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="API key not found")

    if key.status != "revoked":
        key.status = "revoked"
        key.revoked_at = datetime.now(timezone.utc)
        record_audit_log(
            db,
            actor_type="user",
            actor_id=str(ctx.user.id),  # type: ignore[union-attr]
            project_id=project.id,
            action="api_key.revoked",
            resource_type="project_api_key",
            resource_id=str(key.id),
            request=request,
        )
        db.commit()
        db.refresh(key)

    return ApiKeyResponse(
        id=key.id,
        project_id=key.project_id,
        name=key.name,
        key_prefix=key.key_prefix,
        status=key.status,
        last_used_at=key.last_used_at,
        revoked_at=key.revoked_at,
        created_at=key.created_at,
    )


@router.get("/{project_id}/usage", response_model=ProjectUsageResponse)
def get_project_usage(
    project_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> ProjectUsageResponse:
    project = resolve_authorized_project(db, ctx, project_id)
    row = db.execute(
        select(
            func.coalesce(func.sum(UsageRecord.duration_seconds), 0),
            func.coalesce(func.sum(UsageRecord.audio_bytes_sent), 0),
            func.coalesce(func.sum(UsageRecord.audio_bytes_received), 0),
            func.count(UsageRecord.id),
        ).where(UsageRecord.project_id == project.id)
    ).one()

    return ProjectUsageResponse(
        project_id=project.id,
        total_duration_seconds=int(row[0]),
        total_audio_bytes_sent=int(row[1]),
        total_audio_bytes_received=int(row[2]),
        record_count=int(row[3]),
    )


@router.get("/{project_id}/rooms", response_model=list[RoomResponse])
def list_project_rooms(
    project_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[RoomResponse]:
    project = resolve_authorized_project(db, ctx, project_id)
    rooms = list(
        db.scalars(
            select(Room).where(Room.project_id == project.id).order_by(Room.created_at.desc())
        )
    )
    results: list[RoomResponse] = []
    for room in rooms:
        active_count = db.scalar(
            select(func.count(Participant.id)).where(
                Participant.room_id == room.id, Participant.status == "joined"
            )
        )
        media_cfg = (
            MediaConfig(**room.media_config)
            if room.media_config
            else MediaConfig(audio=True, video=not room.audio_only, screen_share=not room.audio_only)
        )
        results.append(
            RoomResponse(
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
        )
    return results


@router.get("/{project_id}/sessions", response_model=list[RoomSessionResponse])
def list_project_sessions(
    project_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[RoomSessionResponse]:
    project = resolve_authorized_project(db, ctx, project_id)
    sessions = list(
        db.scalars(
            select(RoomSession)
            .where(RoomSession.project_id == project.id)
            .order_by(RoomSession.started_at.desc())
        )
    )
    return [
        RoomSessionResponse(
            id=s.id,
            project_id=s.project_id,
            room_id=s.room_id,
            status=s.status,
            peak_participants=s.peak_participants,
            started_at=s.started_at,
            ended_at=s.ended_at,
        )
        for s in sessions
    ]
