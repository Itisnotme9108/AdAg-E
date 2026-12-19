from __future__ import annotations

import csv
import io
import json
import time

from fastapi.testclient import TestClient

from app.adapters.livekit import MockMediaProvider
from app.config import get_settings
from app.db import SessionLocal
from app.models import Participant, Room
from tests.conftest import register_user


def test_billing_plans_quotas_credits_and_invoice_export(
    client: TestClient, mock_provider: MockMediaProvider
) -> None:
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

    plans = client.get("/v1/billing/plans", headers=api_a).json()
    assert {"free", "pro", "enterprise"}.issubset({p["slug"] for p in plans})

    overview = client.get(f"/v1/projects/{project_id}/billing", headers=api_a).json()
    assert overview["subscription"]["plan_slug"] == "free"
    assert overview["subscription"]["credit_balance_cents"] == 10000

    # Free plan rejects room with max_participants > 50 with HTTP 402
    assert (
        client.post(
            "/v1/rooms",
            headers=api_a,
            json={"external_name": "big-room", "max_participants": 80},
        ).status_code
        == 402
    )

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

    join = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=api_a,
        json={"participant_id": "bill_user", "display_name": "Bill User"},
    ).json()

    import uuid

    with SessionLocal() as db:
        prov_room = db.get(Room, uuid.UUID(room_id)).provider_room_name
        prov_id = db.get(Participant, uuid.UUID(join["participant_uuid"])).provider_participant_id

    def _send_wh(payload: dict) -> None:
        raw = json.dumps(payload)
        sig = mock_provider.sign_mock_webhook(raw)
        resp = client.post(
            "/v1/webhooks/livekit",
            content=raw,
            headers={"Authorization": f"Bearer {sig}", "Content-Type": "application/json"},
        )
        assert resp.status_code == 200, resp.text

    now_ts = int(time.time())
    _send_wh(
        {
            "event": "participant_joined",
            "id": f"ev_j_{uuid.uuid4().hex[:8]}",
            "createdAt": now_ts - 90,
            "room": {"sid": "RM_bill", "name": prov_room},
            "participant": {"sid": "PA_bill", "identity": prov_id, "name": "Bill User"},
        }
    )
    _send_wh(
        {
            "event": "participant_left",
            "id": f"ev_l_{uuid.uuid4().hex[:8]}",
            "createdAt": now_ts,
            "room": {"sid": "RM_bill", "name": prov_room},
            "participant": {"sid": "PA_bill", "identity": prov_id},
        }
    )

    # Start AI agent & report 65s telemetry (2 billable mins @ 4c/min on pro = 8c)
    ag = client.post(
        "/v1/agents/start",
        headers=api_a,
        json={"room_id": room_id, "config": {"language": "en"}},
    )
    assert ag.status_code == 201, ag.text
    agent_id = ag.json()["id"]
    internal_headers = {"X-Internal-Secret": get_settings().internal_api_secret}
    client.post(
        f"/internal/v1/agents/{agent_id}/telemetry",
        headers=internal_headers,
        json={"stt_seconds_delta": 65, "tts_characters_delta": 30, "turn_latency_ms": 200},
    )
    client.post("/v1/agents/stop", headers=api_a, json={"agent_id": agent_id})

    overview_after = client.get(f"/v1/projects/{project_id}/billing", headers=api_a).json()
    # 10000 - 2 (rtc 90s -> 2 min @ 1c) - 8 (ai 65s -> 2 min @ 4c) = 9990
    assert overview_after["subscription"]["credit_balance_cents"] == 9990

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
    assert len(list(csv.DictReader(io.StringIO(inv_csv.text)))) == 2

    # Tenant isolation
    assert client.get(f"/v1/projects/{proj_b['id']}/billing", headers=api_a).status_code in (403, 404)

    # Idempotent credit exhaustion -> 402 on create, join, agent start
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

    topup = client.post(
        f"/v1/projects/{project_id}/billing/credits",
        headers=api_a,
        json={"amount_cents": 500, "description": "Top-up"},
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
