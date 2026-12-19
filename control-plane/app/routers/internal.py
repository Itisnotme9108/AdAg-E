"""Internal service endpoints (reconciliation trigger, AI telemetry, internal events)."""
from __future__ import annotations

import logging
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.adapters.livekit import get_media_provider
from app.config import get_settings
from app.db import get_db
from app.models import AgentSession, AgentTranscript
from app.reconciliation import reconcile_incomplete_sessions
from app.schemas import InternalAgentTelemetryRequest
from app.security import verify_internal_secret
from app.webhooks import enqueue_webhook_event

logger = logging.getLogger("yourvideo.internal")

router = APIRouter(
    prefix="/internal/v1",
    tags=["internal"],
    dependencies=[Depends(verify_internal_secret)],
)


@router.post("/reconcile")
def trigger_reconciliation(
    stale_after_seconds: int | None = None,
    check_provider: bool = True,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Triggers LiveKit-aware reconciliation of expired rooms, stale sessions, and drift."""
    settings = get_settings()
    stale = (
        stale_after_seconds
        if stale_after_seconds is not None
        else settings.reconcile_stale_seconds
    )
    provider = get_media_provider() if check_provider else None
    return reconcile_incomplete_sessions(
        db,
        stale_after_seconds=max(0, stale),
        provider=provider,
    )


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
        agent.avg_turn_latency_ms = int(
            round((prev_total + payload.turn_latency_ms) / agent.turn_count)
        )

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
