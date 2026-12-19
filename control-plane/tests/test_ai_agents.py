from __future__ import annotations

import uuid

from fastapi.testclient import TestClient
import pytest

from app.config import get_settings
from app.db import SessionLocal
from app.models import AuditLog, Participant, WebhookDelivery
from tests.conftest import register_user


def test_agent_lifecycle_telemetry_transcripts_and_isolation(client: TestClient) -> None:
    token_a, _ = register_user(client)
    headers_a = {"Authorization": f"Bearer {token_a}"}
    proj_a = client.post("/v1/projects", headers=headers_a, json={"name": "AI Project A"}).json()
    project_a = proj_a["id"]
    key_a = client.post(
        f"/v1/projects/{project_a}/api-keys",
        headers=headers_a,
        json={"name": "ai-key-a"},
    ).json()["api_key"]
    api_a = {"X-API-Key": key_a}

    token_b, _ = register_user(client)
    headers_b = {"Authorization": f"Bearer {token_b}"}
    proj_b = client.post("/v1/projects", headers=headers_b, json={"name": "AI Project B"}).json()
    key_b = client.post(
        f"/v1/projects/{proj_b['id']}/api-keys",
        headers=headers_b,
        json={"name": "ai-key-b"},
    ).json()["api_key"]
    api_b = {"X-API-Key": key_b}

    # Register webhook endpoint so agent.started / agent.stopped outbox rows are created
    wh_resp = client.post(
        f"/v1/projects/{project_a}/webhooks",
        headers=api_a,
        json={
            "url": "https://example.com/yourvoice-hook",
            "events": ["agent.started", "agent.stopped"],
        },
    )
    assert wh_resp.status_code == 201, wh_resp.text

    room = client.post(
        "/v1/rooms",
        headers=api_a,
        json={"external_name": "ai-room", "max_participants": 4},
    ).json()
    room_id = room["id"]

    # Start AI agent
    start_resp = client.post(
        "/v1/agents/start",
        headers=api_a,
        json={
            "room_id": room_id,
            "config": {
                "display_name": "Concierge AI",
                "language": "en",
                "auto_detect_language": True,
                "tools": ["book_appointment"],
            },
        },
    )
    assert start_resp.status_code == 201, start_resp.text
    agent = start_resp.json()
    agent_id = agent["id"]
    assert agent["status"] == "active"
    assert agent["config"]["language"] == "en"

    # Participant appears in DB as ai_agent
    with SessionLocal() as db:
        ai_part = (
            db.query(Participant)
            .filter(Participant.id == uuid.UUID(agent["participant_id"]))
            .one()
        )
        assert ai_part.participant_type == "ai_agent"
        assert ai_part.display_name == "Concierge AI"

    # Duplicate active agent in same room is rejected
    dup_resp = client.post(
        "/v1/agents/start",
        headers=api_a,
        json={"room_id": room_id, "config": {"language": "es"}},
    )
    assert dup_resp.status_code == 409

    # Cross-project isolation
    assert (
        client.patch(
            f"/v1/agents/{agent_id}",
            headers=api_b,
            json={"language": "es"},
        ).status_code
        in (403, 404)
    )
    assert (
        client.get(f"/v1/agents/{agent_id}/transcripts", headers=api_b).status_code
        in (403, 404)
    )
    assert (
        client.post(
            "/v1/agents/stop",
            headers=api_b,
            json={"agent_id": agent_id},
        ).status_code
        in (403, 404)
    )

    # Mid-conversation language switch
    patch_resp = client.patch(
        f"/v1/agents/{agent_id}",
        headers=api_a,
        json={"language": "es", "voice": "es_female"},
    )
    assert patch_resp.status_code == 200, patch_resp.text
    assert patch_resp.json()["config"]["language"] == "es"
    assert patch_resp.json()["config"]["voice"] == "es_female"

    # Internal telemetry + multilingual transcripts ingestion
    settings = get_settings()
    internal_headers = {"X-Internal-Secret": settings.internal_api_secret}
    tel_resp = client.post(
        f"/internal/v1/agents/{agent_id}/telemetry",
        headers=internal_headers,
        json={
            "stt_seconds_delta": 4,
            "llm_prompt_tokens_delta": 18,
            "llm_completion_tokens_delta": 24,
            "tts_characters_delta": 64,
            "turn_latency_ms": 310,
            "transcripts": [
                {
                    "speaker_type": "human",
                    "speaker_id": "alice",
                    "language": "es",
                    "text": "Hola, quiero reservar una cita.",
                    "latency_ms": 95,
                },
                {
                    "speaker_type": "agent",
                    "speaker_id": "ai_agent",
                    "language": "es",
                    "text": "Claro, con gusto te ayudo.",
                    "latency_ms": 310,
                },
            ],
        },
    )
    assert tel_resp.status_code == 200, tel_resp.text

    transcripts = client.get(f"/v1/agents/{agent_id}/transcripts", headers=api_a).json()
    assert len(transcripts) == 2
    assert transcripts[0]["language"] == "es"
    assert transcripts[1]["speaker_type"] == "agent"

    listed = client.get(f"/v1/agents?room_id={room_id}", headers=api_a).json()
    assert len(listed) == 1
    assert listed[0]["turn_count"] == 1
    assert listed[0]["avg_turn_latency_ms"] == 310
    assert listed[0]["tts_characters"] == 64

    # Stop agent explicitly
    stop_resp = client.post(
        "/v1/agents/stop",
        headers=api_a,
        json={"agent_id": agent_id, "reason": "test_done"},
    )
    assert stop_resp.status_code == 200, stop_resp.text
    assert stop_resp.json()["status"] == "stopped"

    # Verify webhooks & audit logs recorded
    with SessionLocal() as db:
        deliveries = (
            db.query(WebhookDelivery)
            .filter(WebhookDelivery.project_id == uuid.UUID(project_a))
            .all()
        )
        event_types = {d.event_type for d in deliveries}
        assert "agent.started" in event_types
        assert "agent.stopped" in event_types
        audits = (
            db.query(AuditLog)
            .filter(
                AuditLog.project_id == uuid.UUID(project_a),
                AuditLog.resource_id == agent_id,
            )
            .all()
        )
        assert len(audits) >= 3  # started, updated, stopped

    # Start second agent and verify closing the room stops it automatically
    start2 = client.post(
        "/v1/agents/start",
        headers=api_a,
        json={"room_id": room_id, "config": {"language": "hi"}},
    )
    assert start2.status_code == 201, start2.text
    agent2_id = start2.json()["id"]

    close_resp = client.post(f"/v1/rooms/{room_id}/close", headers=api_a)
    assert close_resp.status_code == 200

    listed_after_close = client.get(
        f"/v1/agents?room_id={room_id}", headers=api_a
    ).json()
    agent2_row = next(a for a in listed_after_close if a["id"] == agent2_id)
    assert agent2_row["status"] == "stopped"


def test_agent_providers_and_non_mock_runtime_failure(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app.routers.agents as agents_router

    token, _ = register_user(client)
    headers_user = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers_user, json={"name": "Prov Project"}).json()
    project_id = proj["id"]
    key = client.post(
        f"/v1/projects/{project_id}/api-keys",
        headers=headers_user,
        json={"name": "prov-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": key}

    room_resp = client.post(
        "/v1/rooms",
        headers=api_headers,
        json={"project_id": project_id, "name": "prov-room", "max_participants": 8},
    )
    assert room_resp.status_code == 201
    room_id = room_resp.json()["id"]

    # Force deterministic offline runtime check even if local :8010 is running
    monkeypatch.setattr(
        agents_router,
        "_notify_ai_runtime_detailed",
        lambda *args, **kwargs: (False, None, None, "AI runtime service unavailable"),
    )

    prov_offline = client.get("/v1/agents/providers", headers=headers_user)
    assert prov_offline.status_code == 200
    prov_data = prov_offline.json()
    assert prov_data["ai_runtime_reachable"] is False
    assert prov_data["llm_providers"] == []

    # Starting a non-mock (Gemini) agent when ai-runtime is offline must fail honestly (503)
    fail_start = client.post(
        "/v1/agents/start",
        headers=headers_user,
        json={
            "room_id": room_id,
            "config": {
                "display_name": "Gemini Assistant",
                "llm_provider": "gemini",
                "stt_provider": "gemini",
                "tts_provider": "local_speech",
                "model": "gemini-2.5-flash",
            },
        },
    )
    assert fail_start.status_code == 503

    # Mock ai-runtime reachable response for /providers
    def _fake_notify(method: str, path: str, payload=None, timeout: float = 10.0):
        if method == "GET" and path == "/internal/v1/providers":
            return True, 200, {
                "ai_runtime_reachable": True,
                "provider_mode": "live",
                "llm_providers": [
                    {"id": "gemini", "label": "Google Gemini", "configured": True, "models": []}
                ],
                "stt_providers": [],
                "tts_providers": [],
                "languages": [{"code": "en", "label": "English"}],
                "defaults": {"llm_provider": "gemini"},
            }, None
        return True, 200, {"status": "ok", "barge_in_count": 1}, None

    monkeypatch.setattr(agents_router, "_notify_ai_runtime_detailed", _fake_notify)
    prov_online = client.get("/v1/agents/providers", headers=headers_user)
    assert prov_online.status_code == 200
    assert prov_online.json()["ai_runtime_reachable"] is True
    assert prov_online.json()["llm_providers"][0]["id"] == "gemini"


def test_telugu_agent_config_and_unicode_transcript_persistence(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app.routers.agents as agents_router

    token, _ = register_user(client)
    headers_user = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers_user, json={"name": "Telugu Project"}).json()
    project_id = proj["id"]
    key = client.post(
        f"/v1/projects/{project_id}/api-keys",
        headers=headers_user,
        json={"name": "te-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": key}

    room_resp = client.post(
        "/v1/rooms",
        headers=api_headers,
        json={"project_id": project_id, "name": "telugu-room", "max_participants": 8},
    )
    assert room_resp.status_code == 201
    room_id = room_resp.json()["id"]

    monkeypatch.setattr(
        agents_router,
        "_notify_ai_runtime_detailed",
        lambda *args, **kwargs: (True, 200, {"status": "started", "runtime_state": "listening"}, None),
    )

    start_resp = client.post(
        "/v1/agents/start",
        headers=api_headers,
        json={
            "room_id": room_id,
            "config": {
                "display_name": "Telugu Agent",
                "language": "te",
                "auto_detect_language": True,
                "voice": "google-te-IN",
                "stt_provider": "gemini",
                "llm_provider": "gemini",
                "tts_provider": "google_tts",
                "model": "gemini-3.6-flash",
                "vad_silence_ms": 400,
            },
        },
    )
    assert start_resp.status_code == 201, start_resp.text
    agent_data = start_resp.json()
    agent_id = agent_data["id"]
    assert agent_data["config"]["language"] == "te"
    assert agent_data["config"]["tts_provider"] == "google_tts"
    assert agent_data["config"]["vad_silence_ms"] == 400

    settings = get_settings()
    tel_human = "నమస్కారం! మీరు ఎలా ఉన్నారు?"
    tel_agent = "నమస్కారం! నేను చాలా బాగున్నాను, మీకు ఎలా సహాయపడగలను?"
    telem = client.post(
        f"/internal/v1/agents/{agent_id}/telemetry",
        headers={"X-Internal-Secret": settings.internal_api_secret},
        json={
            "stt_seconds_delta": 2,
            "llm_prompt_tokens_delta": 18,
            "llm_completion_tokens_delta": 14,
            "tts_characters_delta": len(tel_agent),
            "turn_latency_ms": 920,
            "transcripts": [
                {
                    "speaker_type": "human",
                    "speaker_id": "user_te",
                    "language": "te",
                    "text": tel_human,
                    "latency_ms": 410,
                },
                {
                    "speaker_type": "agent",
                    "speaker_id": "ai_te",
                    "language": "te",
                    "text": tel_agent,
                    "latency_ms": 920,
                },
            ],
        },
    )
    assert telem.status_code == 200, telem.text

    tr_resp = client.get(f"/v1/agents/{agent_id}/transcripts", headers=api_headers)
    assert tr_resp.status_code == 200
    rows = tr_resp.json()
    assert len(rows) == 2
    assert rows[0]["language"] == "te"
    assert rows[0]["text"] == tel_human
    assert rows[1]["text"] == tel_agent
