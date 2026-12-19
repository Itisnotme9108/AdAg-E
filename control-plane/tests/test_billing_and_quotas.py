from __future__ import annotations

import csv
import io
import uuid

from fastapi.testclient import TestClient

from app.config import get_settings
from tests.conftest import register_user


def test_billing_plans_quotas_credits_and_invoice_export(client: TestClient) -> None:
    token_a, _ = register_user(client)
    headers_a = {"Authorization": f"Bearer {token_a}"}
    proj_a = client.post("/v1/projects", headers=headers_a, json={"name": "Billing Proj"}).json()
    project_id = proj_a["id"]
    api_key_a = client.post(
        f"/v1/projects/{project_id}/api-keys",
        headers=headers_a,
        json={"name": "bill-key"},
    ).json()["api_key"]
    api_a = {"X-API-Key": api_key_a}

    token_b, _ = register_user(client)
    headers_b = {"Authorization": f"Bearer {token_b}"}
    proj_b = client.post("/v1/projects", headers=headers_b, json={"name": "Other Proj"}).json()

    # List available billing plans
    plans = client.get("/v1/billing/plans", headers=api_a).json()
    slugs = {p["slug"] for p in plans}
    assert {"free", "pro", "enterprise"}.issubset(slugs)

    # New project auto-provisioned on 'free' plan with welcome credits
    overview = client.get(f"/v1/projects/{project_id}/billing", headers=api_a).json()
    assert overview["subscription"]["plan_slug"] == "free"
    assert overview["subscription"]["credit_balance_cents"] == 10000

    # Free plan rejects room with max_participants > 50 with HTTP 402
    too_large = client.post(
        "/v1/rooms",
        headers=api_a,
        json={"external_name": "big-room", "max_participants": 80},
    )
    assert too_large.status_code == 402

    # Upgrade to 'pro' allows max_participants=80
    up = client.post(
        f"/v1/projects/{project_id}/billing/plan",
        headers=api_a,
        json={"plan_slug": "pro"},
    )
    assert up.status_code == 200, up.text
    assert up.json()["plan_slug"] == "pro"

    room = client.post(
        "/v1/rooms",
        headers=api_a,
        json={"external_name": "pro-room", "max_participants": 80},
    )
    assert room.status_code == 201, room.text
    room_id = room.json()["id"]

    # Join participant, record RTC usage (90s -> 2 billable minutes @ 1c = 2c)
    join = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=api_a,
        json={"participant_id": "bill_user", "display_name": "Bill User"},
    ).json()
    settings = get_settings()
    internal_headers = {"X-Internal-Secret": settings.internal_api_secret}
    verify = client.post(
        "/internal/v1/tokens/verify",
        headers=internal_headers,
        json={"token": join["token"], "room_id": room_id},
    ).json()
    conn_id = str(uuid.uuid4())
    client.post(
        "/internal/v1/sessions/events",
        headers=internal_headers,
        json={
            "event": "participant_joined",
            "project_id": project_id,
            "room_id": room_id,
            "participant_id": join["participant_uuid"],
            "session_id": verify["session_id"],
            "connection_id": conn_id,
        },
    )
    client.post(
        "/internal/v1/sessions/events",
        headers=internal_headers,
        json={
            "event": "participant_left",
            "project_id": project_id,
            "room_id": room_id,
            "participant_id": join["participant_uuid"],
            "session_id": verify["session_id"],
            "connection_id": conn_id,
            "duration_seconds": 90,
            "audio_bytes_sent": 2048,
            "audio_bytes_received": 4096,
        },
    )

    # Start AI agent & report 65s telemetry (2 billable mins @ 4c/min on pro = 8c)
    ag = client.post(
        "/v1/agents/start",
        headers=api_a,
        json={"room_id": room_id, "config": {"language": "en"}},
    )
    assert ag.status_code == 201, ag.text
    agent_id = ag.json()["id"]
    client.post(
        f"/internal/v1/agents/{agent_id}/telemetry",
        headers=internal_headers,
        json={"stt_seconds_delta": 65, "tts_characters_delta": 30, "turn_latency_ms": 200},
    )
    client.post("/v1/agents/stop", headers=api_a, json={"agent_id": agent_id})

    overview_after = client.get(f"/v1/projects/{project_id}/billing", headers=api_a).json()
    # 10000 - 2 (audio) - 8 (ai) = 9990
    assert overview_after["subscription"]["credit_balance_cents"] == 9990

    # Invoice-ready exports (JSON + CSV)
    inv_json = client.get(
        f"/v1/projects/{project_id}/usage/export?format=json", headers=api_a
    )
    assert inv_json.status_code == 200
    body = inv_json.json()
    assert body["summary"]["rtc_audio_cents"] == 2
    assert body["summary"]["ai_agent_cents"] == 8
    assert body["summary"]["total_amount_cents"] == 10
    assert len(body["line_items"]) == 2

    inv_csv = client.get(
        f"/v1/projects/{project_id}/usage/export?format=csv", headers=api_a
    )
    assert inv_csv.status_code == 200
    assert "text/csv" in inv_csv.headers["content-type"]
    rows = list(csv.DictReader(io.StringIO(inv_csv.text)))
    assert len(rows) == 2

    # Tenant isolation on billing endpoints
    assert client.get(f"/v1/projects/{proj_b['id']}/billing", headers=api_a).status_code in (403, 404)

    # Idempotent credit exhaustion (reduce balance to 0) -> 402 on create, join, agent start
    deduct = client.post(
        f"/v1/projects/{project_id}/billing/credits",
        headers=api_a,
        json={
            "amount_cents": -9990,
            "description": "Exhaust credits for test",
            "reference_id": f"exhaust_{project_id}",
        },
    )
    assert deduct.status_code == 200
    assert deduct.json()["balance_after_cents"] == 0

    # Repeating with same reference_id is idempotent
    deduct_dup = client.post(
        f"/v1/projects/{project_id}/billing/credits",
        headers=api_a,
        json={
            "amount_cents": -9990,
            "description": "Exhaust credits for test",
            "reference_id": f"exhaust_{project_id}",
        },
    )
    assert deduct_dup.status_code == 200
    assert deduct_dup.json()["balance_after_cents"] == 0

    assert client.post("/v1/rooms", headers=api_a, json={"max_participants": 2}).status_code == 402
    assert (
        client.post(
            f"/v1/rooms/{room_id}/join",
            headers=api_a,
            json={"participant_id": "blocked_user", "display_name": "Blocked"},
        ).status_code
        == 402
    )
    assert (
        client.post(
            "/v1/agents/start",
            headers=api_a,
            json={"room_id": room_id, "config": {"language": "en"}},
        ).status_code
        == 402
    )

    # Top up credits restores access
    topup = client.post(
        f"/v1/projects/{project_id}/billing/credits",
        headers=api_a,
        json={"amount_cents": 500, "description": "Stripe top-up"},
    )
    assert topup.status_code == 200
    assert topup.json()["balance_after_cents"] == 500
    assert (
        client.post(
            f"/v1/rooms/{room_id}/join",
            headers=api_a,
            json={"participant_id": "restored_user", "display_name": "Restored"},
        ).status_code
        == 200
    )
