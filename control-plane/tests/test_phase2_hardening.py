"""Phase 2 security, reliability, observability, and contract hardening tests."""
from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from app.adapters.livekit import MockMediaProvider
from app.adapters.media_provider import MediaProviderUnavailableError
from app.config import get_settings
from app.db import SessionLocal
from app.logging_utils import redact_sensitive_text
from app.models import MediaSession, Participant, Room
from app.reconciliation import reconcile_incomplete_sessions
from tests.conftest import register_user


def _setup_tenant(client: TestClient, name: str) -> tuple[str, str, dict]:
    jwt_tok, _ = register_user(client)
    uh = {"Authorization": f"Bearer {jwt_tok}"}
    proj = client.post("/v1/projects", headers=uh, json={"name": name}).json()
    key = client.post(
        f"/v1/projects/{proj['id']}/api-keys", headers=uh, json={"name": "k"}
    ).json()["api_key"]
    return jwt_tok, proj["id"], {"X-API-Key": key}


def test_security_headers_trace_id_and_no_store(client: TestClient) -> None:
    _jwt, pid, headers = _setup_tenant(client, "Headers")
    r_health = client.get("/health")
    assert r_health.status_code == 200
    assert r_health.headers.get("X-Content-Type-Options") == "nosniff"
    assert r_health.headers.get("X-Frame-Options") == "DENY"
    assert r_health.headers.get("Referrer-Policy") == "no-referrer"
    assert "camera=()" in (r_health.headers.get("Permissions-Policy") or "")
    assert r_health.headers.get("X-Trace-Id")

    room = client.post("/v1/rooms", headers=headers, json={"max_participants": 4}).json()
    join = client.post(
        f"/v1/rooms/{room['id']}/join",
        headers=headers,
        json={"participant_id": "p1", "display_name": "Guest"},
    )
    assert join.status_code == 200
    assert join.headers.get("Cache-Control") == "no-store"

    keys_resp = client.get(
        f"/v1/projects/{pid}/api-keys", headers={"Authorization": f"Bearer {_jwt}"}
    )
    assert keys_resp.status_code == 200
    assert keys_resp.headers.get("Cache-Control") == "no-store"


def test_oversized_request_body_rejected_with_413(client: TestClient) -> None:
    limit = get_settings().max_request_body_bytes
    big_payload = "x" * (limit + 1024)
    resp = client.post(
        "/v1/auth/login",
        content=big_payload,
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code == 413


def test_brute_force_invalid_api_key_rate_limited(client: TestClient) -> None:
    limit = get_settings().auth_failure_limit_per_minute
    statuses = []
    for i in range(limit + 2):
        r = client.get("/v1/rooms", headers={"X-API-Key": f"yvid_live_invalid_{i}"})
        statuses.append(r.status_code)
    assert 401 in statuses
    assert statuses[-1] == 429


def test_structured_log_redaction() -> None:
    sample = (
        "api_key=yvid_live_supersecret12345 "
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature "
        "LIVEKIT_API_SECRET=mysecretvalue123"
    )
    redacted = redact_sensitive_text(sample)
    assert "supersecret12345" not in redacted
    assert "eyJhbGciOiJIUzI1NiJ9" not in redacted
    assert "mysecretvalue123" not in redacted
    assert "***REDACTED***" in redacted


def test_provider_outage_separates_liveness_readiness_and_provider_probe(
    client: TestClient, mock_provider: MockMediaProvider
) -> None:
    async def _down():
        from app.adapters.media_provider import ProviderHealthStatus

        return ProviderHealthStatus(
            provider_name="mock",
            configured=True,
            ok=False,
            simulated=True,
            latency_ms=5,
            detail="simulated outage",
        )

    orig = mock_provider.health_check
    mock_provider.health_check = _down  # type: ignore[method-assign]
    try:
        # Process liveness MUST remain 200
        assert client.get("/health").status_code == 200
        # Core DB+Redis readiness stays 200 degraded rather than crashing container
        ready = client.get("/ready")
        assert ready.status_code == 200
        body = ready.json()
        assert body["status"] == "degraded"
        assert body["core_ready"] is True
        assert body["media_provider"]["ok"] is False
        # Dedicated provider probe returns 503
        prov = client.get("/health/provider")
        assert prov.status_code == 503
        assert prov.json()["ok"] is False
    finally:
        mock_provider.health_check = orig  # type: ignore[method-assign]


def test_prometheus_metrics_include_phase2_counters(client: TestClient) -> None:
    resp = client.get(
        "/metrics", headers={"X-Internal-Secret": get_settings().internal_api_secret}
    )
    assert resp.status_code == 200
    for metric in (
        "yourvideo_http_requests_total",
        "yourvideo_http_errors_total",
        "yourvideo_http_request_duration_ms_sum",
        "yourvideo_http_request_duration_ms_count",
        "yourvideo_room_create_failures_total",
        "yourvideo_token_issue_failures_total",
        "yourvideo_provider_errors_total",
        "yourvideo_webhook_failures_total",
        "yourvideo_db_up",
        "yourvideo_redis_up",
        "yourvideo_active_rooms",
        "yourvideo_joined_participants",
    ):
        assert metric in resp.text, f"Missing metric {metric}"


def test_reconciliation_reports_orphan_and_missing_rooms_non_destructively(
    client: TestClient, mock_provider: MockMediaProvider
) -> None:
    _jwt, _pid, headers = _setup_tenant(client, "Drift")
    room = client.post("/v1/rooms", headers=headers, json={"max_participants": 4}).json()

    # Add an unknown room on provider only (orphan)
    import asyncio

    asyncio.run(
        mock_provider.create_or_ensure_room(room_name="yv_orphan_external_999", max_participants=4)
    )
    # Remove local active room from provider (simulate ended externally)
    with SessionLocal() as db:
        r_row = db.get(Room, uuid.UUID(room["id"]))
        assert r_row and r_row.provider_room_name
        asyncio.run(mock_provider.close_room(room_name=r_row.provider_room_name))

        res = reconcile_incomplete_sessions(db, stale_after_seconds=60, provider=mock_provider)
        assert "yv_orphan_external_999" in res["provider_orphan_rooms"]
        assert room["id"] in res["provider_missing_active_rooms"]
        # Non-destructive: orphan room NOT deleted & active local room NOT killed blindly
        assert db.get(Room, uuid.UUID(room["id"])).status == "active"


def test_pagination_and_extended_cross_project_isolation(client: TestClient) -> None:
    _ta, pa, ha = _setup_tenant(client, "Iso A")
    _tb, pb, hb = _setup_tenant(client, "Iso B")

    created_ids = []
    for i in range(3):
        r = client.post(
            "/v1/rooms", headers=ha, json={"external_name": f"pg-room-{i}", "max_participants": 4}
        )
        assert r.status_code == 201
        created_ids.append(r.json()["id"])

    page1 = client.get("/v1/rooms?limit=2&offset=0", headers=ha).json()
    page2 = client.get("/v1/rooms?limit=2&offset=2", headers=ha).json()
    assert len(page1) == 2
    assert len(page2) == 1

    room_id = created_ids[0]
    tok_a = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=ha,
        json={"participant_id": "alice", "display_name": "Alice"},
    ).json()

    # Cross-project isolation across mutations
    assert client.patch(f"/v1/rooms/{room_id}", headers=hb, json={"max_participants": 8}).status_code == 403
    assert client.post(f"/v1/rooms/{room_id}/join", headers=hb, json={"participant_id": "x", "display_name": "X"}).status_code == 403
    assert client.post(f"/v1/rooms/{room_id}/tokens/{tok_a['token_id']}/revoke", headers=hb).status_code == 403
    assert client.post(f"/v1/rooms/{room_id}/participants/alice/kick", headers=hb).status_code == 403
    assert client.post(f"/v1/rooms/{room_id}/bans", headers=hb, json={"external_user_id": "alice"}).status_code == 403
    assert client.get(f"/v1/projects/{pa}/webhooks", headers=hb).status_code == 403
    assert client.get(f"/v1/projects/{pb}/usage/export", headers=ha).status_code == 403
    assert client.get(f"/v1/rooms/{room_id}/participants?limit=1&offset=0", headers=ha).status_code == 200
    assert len(client.get(f"/v1/rooms/{room_id}/participants?limit=1&offset=0", headers=ha).json()) == 1
