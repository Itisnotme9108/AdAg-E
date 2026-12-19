from __future__ import annotations

import logging
import uuid
from datetime import datetime, timezone
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.adapters.livekit import get_media_provider
from app.adapters.media_provider import MediaProviderError, run_provider_async
from app.audit import record_audit_log
from app.billing import enforce_agent_start_quota
from app.config import get_settings
from app.db import get_db
from app.models import AccessToken, AgentSession, AgentTranscript, Participant, Room, RoomSession
from app.routers.rooms import _authorize_room_access, _ensure_utc
from app.schemas import (
    AgentSessionResponse,
    AgentStartRequest,
    AgentStopRequest,
    AgentTranscriptResponse,
    AgentTurnSimulateRequest,
    AgentUpdateRequest,
    ParticipantPermissions,
)
from app.security import (
    AuthContext,
    enforce_rate_limit,
    generate_opaque_provider_identity,
    generate_provider_room_name,
    get_auth_context,
    hmac_hash,
    resolve_authorized_project,
    revoke_room_tokens,
)
from app.webhooks import enqueue_webhook_event

logger = logging.getLogger("yourvideo.agents")

router = APIRouter(
    prefix="/v1/agents",
    tags=["agents"],
    dependencies=[Depends(enforce_rate_limit)],
)


def _to_agent_response(
    a: AgentSession, runtime_status: dict[str, Any] | None = None
) -> AgentSessionResponse:
    derived_state = (
        str(runtime_status.get("state"))
        if runtime_status and runtime_status.get("state")
        else (
            "disconnected"
            if a.status == "stopped"
            else ("failed" if a.status == "failed" else None)
        )
    )
    return AgentSessionResponse(
        id=a.id,
        project_id=a.project_id,
        room_id=a.room_id,
        participant_id=a.participant_id,
        status=a.status,
        runtime_state=derived_state,
        config=dict(a.config or {}),
        stt_seconds=a.stt_seconds,
        llm_prompt_tokens=a.llm_prompt_tokens,
        llm_completion_tokens=a.llm_completion_tokens,
        tts_characters=a.tts_characters,
        turn_count=a.turn_count,
        avg_turn_latency_ms=a.avg_turn_latency_ms,
        error_message=a.error_message,
        started_at=a.started_at,
        ended_at=a.ended_at,
    )


def _notify_ai_runtime_detailed(
    method: str,
    path: str,
    payload: dict[str, Any] | None = None,
    timeout: float = 10.0,
) -> tuple[bool, int | None, dict[str, Any] | None, str | None]:
    settings = get_settings()
    try:
        resp = httpx.request(
            method,
            f"{settings.ai_runtime_url}{path}",
            headers={"X-Internal-Secret": settings.internal_api_secret},
            json=payload,
            timeout=timeout,
        )
        if resp.status_code < 300:
            data = resp.json() if resp.content else {}
            return True, resp.status_code, data, None
        detail = None
        try:
            detail = (resp.json() or {}).get("detail")
        except Exception:
            detail = resp.text[:250] if resp.text else None
        logger.warning("AI runtime returned %s for %s %s", resp.status_code, method, path)
        return False, resp.status_code, None, str(detail or f"AI runtime HTTP {resp.status_code}")
    except Exception as exc:
        logger.debug("AI runtime unreachable (%s %s): %s", method, path, type(exc).__name__)
        return False, None, None, "AI runtime service unavailable"


def _notify_ai_runtime(
    method: str,
    path: str,
    payload: dict[str, Any] | None = None,
    timeout: float = 10.0,
) -> dict[str, Any] | None:
    ok, _code, data, _err = _notify_ai_runtime_detailed(method, path, payload, timeout=timeout)
    return data if ok else None


def stop_room_agents(db: Session, room_id: uuid.UUID, reason: str) -> int:
    now = datetime.now(timezone.utc)
    active = list(
        db.scalars(
            select(AgentSession).where(
                AgentSession.room_id == room_id,
                AgentSession.status.in_(["starting", "active", "stopping"]),
            )
        )
    )
    for ag in active:
        ag.status = "stopped"
        ag.ended_at = now
        ag.error_message = ag.error_message or reason
        enqueue_webhook_event(
            db,
            project_id=ag.project_id,
            event_type="agent.stopped",
            event_id=f"agent_stopped_{ag.id}",
            data={
                "agent_id": str(ag.id),
                "room_id": str(ag.room_id),
                "participant_id": str(ag.participant_id),
                "reason": reason,
            },
        )
        _notify_ai_runtime("POST", f"/internal/v1/sessions/{ag.id}/stop", {"reason": reason})
    return len(active)


@router.post("/start", response_model=AgentSessionResponse, status_code=status.HTTP_201_CREATED)
def start_agent(
    payload: AgentStartRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> AgentSessionResponse:
    room = _authorize_room_access(db, ctx, payload.room_id, for_update=True)
    if room.status != "active":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Room is not active (status={room.status})",
        )
    enforce_agent_start_quota(db, room.project_id)

    existing_agent = db.scalar(
        select(AgentSession).where(
            AgentSession.room_id == room.id,
            AgentSession.status.in_(["starting", "active"]),
        )
    )
    if existing_agent is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An active AI agent is already running in this room",
        )

    joined_count = int(
        db.scalar(
            select(func.count(Participant.id)).where(
                Participant.room_id == room.id, Participant.status == "joined"
            )
        )
        or 0
    )
    if joined_count >= room.max_participants:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Room has reached max_participants limit",
        )

    now = datetime.now(timezone.utc)
    agent_id = uuid.uuid4()
    participant_id = uuid.uuid4()
    ext_user_id = f"ai_agent_{agent_id.hex[:10]}"
    provider_identity = generate_opaque_provider_identity(participant_id)
    perms = ParticipantPermissions(
        can_join=True,
        can_publish=True,
        can_publish_audio=True,
        can_publish_video=False,
        can_share_screen=False,
        can_subscribe=True,
        can_mute_self=True,
        can_disconnect_participants=False,
        can_manage_room=False,
    )

    participant = Participant(
        id=participant_id,
        project_id=room.project_id,
        room_id=room.id,
        external_user_id=ext_user_id,
        provider_participant_id=provider_identity,
        display_name=payload.config.display_name.strip(),
        participant_type="ai_agent",
        permissions=perms.model_dump(),
        published_media_types=[],
        status="invited",
    )
    db.add(participant)
    db.flush()

    settings = get_settings()
    provider_room_name = room.provider_room_name or generate_provider_room_name(room.project_id, room.id)
    ttl = max(60, min(settings.room_token_max_ttl_seconds, int((_ensure_utc(room.expires_at) - now).total_seconds())))
    provider = get_media_provider()
    try:
        token_result = provider.create_participant_token(
            room_name=provider_room_name,
            identity=provider_identity,
            display_name=participant.display_name,
            permissions=perms.to_provider_permissions(),
            ttl_seconds=ttl,
        )
    except MediaProviderError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Unable to mint media provider token for AI agent: {exc.code}",
        ) from exc

    jti = uuid.uuid4().hex
    db.add(
        AccessToken(
            project_id=room.project_id,
            room_id=room.id,
            participant_id=participant.id,
            provider_name=token_result.provider_name,
            provider_identity=provider_identity,
            jti=jti,
            token_hash=hmac_hash(token_result.token, settings.token_signing_secret),
            permissions=perms.model_dump(),
            expires_at=token_result.expires_at,
        )
    )

    room_session = db.scalar(
        select(RoomSession).where(RoomSession.room_id == room.id, RoomSession.status == "active")
    )
    if room_session is None:
        room_session = RoomSession(
            project_id=room.project_id,
            room_id=room.id,
            status="active",
            peak_participants=1,
        )
        db.add(room_session)
        db.flush()

    agent = AgentSession(
        id=agent_id,
        project_id=room.project_id,
        room_id=room.id,
        participant_id=participant.id,
        status="active",
        config=payload.config.model_dump(),
        started_at=now,
    )
    db.add(agent)
    db.flush()

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=room.project_id,
        action="agent.started",
        resource_type="agent_session",
        resource_id=str(agent.id),
        details={"room_id": str(room.id), "language": payload.config.language, "provider": token_result.provider_name},
        request=request,
    )
    enqueue_webhook_event(
        db,
        project_id=room.project_id,
        event_type="agent.started",
        event_id=f"agent_started_{agent.id}",
        data={
            "agent_id": str(agent.id),
            "room_id": str(room.id),
            "participant_id": str(participant.id),
            "language": payload.config.language,
        },
    )
    db.commit()
    db.refresh(agent)

    ok, err_status, runtime_data, err_detail = _notify_ai_runtime_detailed(
        "POST",
        "/internal/v1/sessions/start",
        {
            "agent_id": str(agent.id),
            "project_id": str(room.project_id),
            "room_id": str(room.id),
            "session_id": str(room_session.id),
            "participant_id": str(participant.id),
            "external_user_id": ext_user_id,
            "max_participants": room.max_participants,
            "room_expires_at": _ensure_utc(room.expires_at).isoformat(),
            "token": token_result.token,
            "provider_url": token_result.provider_url,
            "provider_room_name": provider_room_name,
            "provider_identity": provider_identity,
            "config": payload.config.model_dump(),
        },
        timeout=10.0,
    )

    requires_runtime = any(
        p != "mock"
        for p in (
            payload.config.stt_provider,
            payload.config.llm_provider,
            payload.config.tts_provider,
        )
    )
    if not ok and requires_runtime:
        fail_now = datetime.now(timezone.utc)
        agent.status = "failed"
        agent.ended_at = fail_now
        agent.error_message = err_detail or "AI runtime unavailable"
        participant.status = "left"
        participant.left_at = fail_now
        revoke_room_tokens(db, agent.room_id, participant_id=agent.participant_id)
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE if err_status is None else err_status,
            detail=agent.error_message,
        )

    runtime_snapshot = (
        {"state": runtime_data.get("runtime_state")}
        if runtime_data and runtime_data.get("runtime_state")
        else None
    )
    return _to_agent_response(agent, runtime_status=runtime_snapshot)


@router.post("/stop", response_model=AgentSessionResponse)
def stop_agent(
    payload: AgentStopRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> AgentSessionResponse:
    if payload.agent_id is not None:
        agent = db.get(AgentSession, payload.agent_id)
        if not agent:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Agent session not found")
        room = _authorize_room_access(db, ctx, agent.room_id, for_update=True)
    elif payload.room_id is not None:
        room = _authorize_room_access(db, ctx, payload.room_id, for_update=True)
        agent = db.scalar(
            select(AgentSession)
            .where(
                AgentSession.room_id == payload.room_id,
                AgentSession.status.in_(["starting", "active"]),
            )
            .order_by(AgentSession.started_at.desc())
        )
        if not agent:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No active agent in room")
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Provide agent_id or room_id",
        )

    now = datetime.now(timezone.utc)
    participant = db.get(Participant, agent.participant_id)
    if agent.status not in ("stopped", "failed"):
        agent.status = "stopped"
        agent.ended_at = now
        revoke_room_tokens(db, agent.room_id, participant_id=agent.participant_id)
        if participant and participant.status != "left":
            participant.status = "left"
            participant.left_at = now

        actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
        record_audit_log(
            db,
            actor_type=ctx.actor_type,
            actor_id=actor_id,
            project_id=agent.project_id,
            action="agent.stopped",
            resource_type="agent_session",
            resource_id=str(agent.id),
            details={"room_id": str(agent.room_id), "reason": payload.reason},
            request=request,
        )
        enqueue_webhook_event(
            db,
            project_id=agent.project_id,
            event_type="agent.stopped",
            event_id=f"agent_stopped_{agent.id}",
            data={
                "agent_id": str(agent.id),
                "room_id": str(agent.room_id),
                "participant_id": str(agent.participant_id),
                "reason": payload.reason,
            },
        )
        db.commit()
        db.refresh(agent)

    _notify_ai_runtime("POST", f"/internal/v1/sessions/{agent.id}/stop", {"reason": payload.reason})
    if room.provider_room_name and participant and participant.provider_participant_id:
        try:
            run_provider_async(
                get_media_provider().remove_participant(
                    room_name=room.provider_room_name,
                    identity=participant.provider_participant_id,
                )
            )
        except MediaProviderError:
            pass

    return _to_agent_response(agent)


@router.get("/providers")
def get_agent_providers(
    _ctx: AuthContext = Depends(get_auth_context),
) -> dict[str, Any]:
    data = _notify_ai_runtime("GET", "/internal/v1/providers", timeout=3.0)
    if data is not None:
        return data
    return {
        "ai_runtime_reachable": False,
        "provider_mode": "unavailable",
        "llm_providers": [],
        "stt_providers": [],
        "tts_providers": [],
        "languages": [
            {"code": "en", "bcp47": "en-US", "label": "English (en-US)"},
            {"code": "te", "bcp47": "te-IN", "label": "Telugu — తెలుగు (te-IN)"},
            {"code": "hi", "bcp47": "hi-IN", "label": "Hindi — हिन्दी (hi-IN)"},
            {"code": "es", "bcp47": "es-ES", "label": "Spanish (es-ES)"},
            {"code": "fr", "bcp47": "fr-FR", "label": "French (fr-FR)"},
        ],
        "defaults": None,
        "detail": "AI runtime service is currently unreachable",
    }


@router.get("", response_model=list[AgentSessionResponse])
def list_agents(
    project_id: uuid.UUID | None = Query(default=None),
    room_id: uuid.UUID | None = Query(default=None),
    agent_status: str | None = Query(default=None, alias="status"),
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[AgentSessionResponse]:
    project = resolve_authorized_project(db, ctx, project_id)
    stmt = select(AgentSession).where(AgentSession.project_id == project.id)
    if room_id is not None:
        stmt = stmt.where(AgentSession.room_id == room_id)
    if agent_status is not None:
        stmt = stmt.where(AgentSession.status == agent_status)
    rows = list(db.scalars(stmt.order_by(AgentSession.created_at.desc())))
    results: list[AgentSessionResponse] = []
    for a in rows:
        rt = (
            _notify_ai_runtime("GET", f"/internal/v1/sessions/{a.id}", timeout=1.5)
            if a.status in ("starting", "active")
            else None
        )
        results.append(_to_agent_response(a, runtime_status=rt))
    return results


@router.get("/{agent_id}/status")
def get_agent_live_status(
    agent_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    agent = db.get(AgentSession, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Agent session not found")
    _authorize_room_access(db, ctx, agent.room_id)
    rt = (
        _notify_ai_runtime("GET", f"/internal/v1/sessions/{agent.id}", timeout=2.0)
        if agent.status in ("starting", "active")
        else None
    )
    resp = _to_agent_response(agent, runtime_status=rt).model_dump(mode="json")
    resp["runtime"] = rt
    return resp


@router.patch("/{agent_id}", response_model=AgentSessionResponse)
def update_agent_config(
    agent_id: uuid.UUID,
    payload: AgentUpdateRequest,
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> AgentSessionResponse:
    agent = db.get(AgentSession, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Agent session not found")
    _authorize_room_access(db, ctx, agent.room_id, for_update=True)

    cfg = dict(agent.config or {})
    updates = payload.model_dump(exclude_none=True)
    cfg.update(updates)
    agent.config = cfg

    actor_id = str(ctx.api_key.id) if ctx.api_key else str(ctx.user.id)  # type: ignore[union-attr]
    record_audit_log(
        db,
        actor_type=ctx.actor_type,
        actor_id=actor_id,
        project_id=agent.project_id,
        action="agent.updated",
        resource_type="agent_session",
        resource_id=str(agent.id),
        details=updates,
        request=request,
    )
    db.commit()
    db.refresh(agent)

    _notify_ai_runtime("PATCH", f"/internal/v1/sessions/{agent.id}/config", updates)
    return _to_agent_response(agent)


@router.post("/{agent_id}/interrupt")
def interrupt_agent(
    agent_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    agent = db.get(AgentSession, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Agent session not found")
    _authorize_room_access(db, ctx, agent.room_id)
    if agent.status not in ("starting", "active"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Agent is not active (status={agent.status})",
        )
    res = _notify_ai_runtime("POST", f"/internal/v1/sessions/{agent.id}/barge-in", timeout=3.0)
    if res is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="AI runtime service unavailable",
        )
    return res


@router.get("/{agent_id}/transcripts", response_model=list[AgentTranscriptResponse])
def get_agent_transcripts(
    agent_id: uuid.UUID,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> list[AgentTranscriptResponse]:
    agent = db.get(AgentSession, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Agent session not found")
    _authorize_room_access(db, ctx, agent.room_id)
    rows = list(
        db.scalars(
            select(AgentTranscript)
            .where(AgentTranscript.agent_session_id == agent.id)
            .order_by(AgentTranscript.created_at.asc())
        )
    )
    return [
        AgentTranscriptResponse(
            id=t.id,
            agent_session_id=t.agent_session_id,
            speaker_type=t.speaker_type,
            speaker_id=t.speaker_id,
            language=t.language,
            text=t.text,
            latency_ms=t.latency_ms,
            created_at=t.created_at,
        )
        for t in rows
    ]


@router.post("/{agent_id}/turn")
def send_agent_turn(
    agent_id: uuid.UUID,
    payload: AgentTurnSimulateRequest,
    ctx: AuthContext = Depends(get_auth_context),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    agent = db.get(AgentSession, agent_id)
    if not agent:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Agent session not found")
    _authorize_room_access(db, ctx, agent.room_id)
    if agent.status not in ("starting", "active"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Agent is not active (status={agent.status})",
        )
    res = _notify_ai_runtime(
        "POST",
        f"/internal/v1/sessions/{agent.id}/turn",
        payload.model_dump(),
        timeout=25.0,
    )
    if res is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="AI runtime service unavailable",
        )
    return res
