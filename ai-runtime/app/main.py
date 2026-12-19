from __future__ import annotations

import base64
import hmac
from contextlib import asynccontextmanager
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, status
from pydantic import BaseModel, Field

from app.config import get_settings
from app.http_pool import close_http_clients
from app.pipeline import AgentRuntimeSession
from app.providers import AudioFrame, get_provider_catalog


def verify_internal_secret(
    x_internal_secret: str | None = Header(default=None, alias="X-Internal-Secret"),
) -> None:
    expected = get_settings().internal_api_secret
    if not expected or not x_internal_secret or not hmac.compare_digest(x_internal_secret, expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized internal service request",
        )


_sessions: dict[str, AgentRuntimeSession] = {}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        yield
    finally:
        for sess in list(_sessions.values()):
            await sess.stop(reason="runtime_shutdown")
        _sessions.clear()
        await close_http_clients()


app = FastAPI(title="YourVideo AI Runtime", version="0.1.0", lifespan=lifespan)


class StartSessionRequest(BaseModel):
    agent_id: str
    project_id: str
    room_id: str
    session_id: str
    participant_id: str
    external_user_id: str
    max_participants: int = 16
    room_expires_at: str
    token: str
    config: dict[str, Any] = Field(default_factory=dict)


class TurnRequest(BaseModel):
    text: str = Field(min_length=1, max_length=2000)
    speaker_id: str = "human_user"
    language: str | None = None


class AudioTurnRequest(BaseModel):
    audio_wav_base64: str = Field(min_length=16, max_length=8_000_000)
    speaker_id: str = "human_user"
    language: str | None = None


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "service": "yourvideo-ai-runtime",
        "active_sessions": len(_sessions),
    }


@app.get("/ready")
def ready() -> dict[str, str]:
    return {"status": "ready"}


@app.get("/internal/v1/providers", dependencies=[Depends(verify_internal_secret)])
def list_providers() -> dict[str, Any]:
    return get_provider_catalog()


@app.post("/internal/v1/sessions/start", dependencies=[Depends(verify_internal_secret)])
async def start_session(payload: StartSessionRequest) -> dict[str, Any]:
    if payload.agent_id in _sessions:
        return {"status": "already_running", "agent_id": payload.agent_id}
    try:
        sess = AgentRuntimeSession(
            agent_id=payload.agent_id,
            project_id=payload.project_id,
            room_id=payload.room_id,
            session_id=payload.session_id,
            participant_id=payload.participant_id,
            external_user_id=payload.external_user_id,
            max_participants=payload.max_participants,
            room_expires_at=payload.room_expires_at,
            config=payload.config,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc

    _sessions[payload.agent_id] = sess
    await sess.start()
    return {
        "status": "started",
        "agent_id": payload.agent_id,
        "rtp_port": sess.rtp.local_port,
        "runtime_state": sess.state.runtime_state,
        "bridge_attached": sess.state.bridge_attached,
    }


@app.get("/internal/v1/sessions/{agent_id}", dependencies=[Depends(verify_internal_secret)])
def get_session_status(agent_id: str) -> dict[str, Any]:
    sess = _sessions.get(agent_id)
    if not sess:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    return sess.snapshot_status()


@app.post("/internal/v1/sessions/{agent_id}/stop", dependencies=[Depends(verify_internal_secret)])
async def stop_session(agent_id: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    sess = _sessions.pop(agent_id, None)
    if sess:
        await sess.stop(reason=str((body or {}).get("reason", "stopped_by_api")))
    return {"status": "stopped", "agent_id": agent_id}


@app.patch("/internal/v1/sessions/{agent_id}/config", dependencies=[Depends(verify_internal_secret)])
async def update_session_config(agent_id: str, updates: dict[str, Any]) -> dict[str, Any]:
    sess = _sessions.get(agent_id)
    if not sess:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    try:
        sess.update_config(updates)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    return {"status": "updated", "agent_id": agent_id, "language": sess.state.active_language}


@app.post("/internal/v1/sessions/{agent_id}/turn", dependencies=[Depends(verify_internal_secret)])
async def run_turn(agent_id: str, payload: TurnRequest) -> dict[str, Any]:
    sess = _sessions.get(agent_id)
    if not sess:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    return await sess.process_turn(
        text=payload.text, speaker_id=payload.speaker_id, language_hint=payload.language
    )


@app.post("/internal/v1/sessions/{agent_id}/audio-turn", dependencies=[Depends(verify_internal_secret)])
async def run_audio_turn(agent_id: str, payload: AudioTurnRequest) -> dict[str, Any]:
    sess = _sessions.get(agent_id)
    if not sess:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    wav_bytes = base64.b64decode(payload.audio_wav_base64)
    frame = AudioFrame(sample_rate=16000, channels=1, payload=wav_bytes, codec="wav")
    return await sess.process_turn(
        audio_frames=[frame], speaker_id=payload.speaker_id, language_hint=payload.language
    )


@app.post("/internal/v1/sessions/{agent_id}/barge-in", dependencies=[Depends(verify_internal_secret)])
async def trigger_barge_in(agent_id: str) -> dict[str, Any]:
    sess = _sessions.get(agent_id)
    if not sess:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    sess.trigger_barge_in()
    await sess._set_state("interrupted")
    return {"status": "ok", "barge_in_count": sess.state.barge_in_count}
