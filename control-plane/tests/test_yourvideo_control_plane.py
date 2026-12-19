from __future__ import annotations

import csv
import io
import json
import time
import uuid
from datetime import datetime, timedelta, timezone

import jwt
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.adapters.livekit import MockMediaProvider
from app.adapters.media_provider import MediaProviderUnavailableError
from app.config import Settings, get_settings
from app.db import SessionLocal
from app.models import MediaSession, Participant, Room, UsageRecord, WebhookDelivery
from app.reconciliation import reconcile_incomplete_sessions
from tests.conftest import register_user


def _create_project_and_key(client: TestClient, name: str = "Test App") -> tuple[str, str, str, dict]:
    token, _ = register_user(client)
    user_headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=user_headers, json={"name": name}).json()
    key = client.post(
        f"/v1/projects/{proj['id']}/api-keys",
        headers=user_headers,
        json={"name": "primary"},
    ).json()["api_key"]
    assert key.startswith("yvid_live_")
    return token, proj["id"], key, {"X-API-Key": key}


def test_room_video_lifecycle_permissions_and_opaque_identity(
    client: TestClient, mock_provider: MockMediaProvider
) -> None:
    _tok, proj_id, _key, headers = _create_project_and_key(client, "Video Platform")

    # Create audio+video+screen_share room (no audio_only=true restriction!)
    room_resp = client.post(
        "/v1/rooms",
        headers=headers,
        json={
            "external_name": "video-standup",
            "max_participants": 6,
            "media_config": {"audio": True, "video": True, "screen_share": False},
            "ttl_seconds": 600,
        },
    )
    assert room_resp.status_code == 201, room_resp.text
    room = room_resp.json()
    room_id = room["id"]
    assert room["audio_only"] is False
    assert room["media_config"] == {"audio": True, "video": True, "screen_share": False}
    assert room["provider"] == "mock"

    # Reject email/phone PII inside display_name
    pii_resp = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "opaque_1", "display_name": "alice@example.com"},
    )
    assert pii_resp.status_code == 422

    phone_resp = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "opaque_1", "display_name": "+1-555-123-4567"},
    )
    assert phone_resp.status_code == 422

    # Join clamps requested screen_share to room media_config.screen_share=False
    join_resp = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={
            "participant_id": "private_app_user_999",
            "display_name": "Guest Fox",
            "permissions": {
                "can_join": True,
                "can_publish": True,
                "can_publish_audio": True,
                "can_publish_video": True,
                "can_share_screen": True,  # disallowed by room.media_config
                "can_subscribe": True,
            },
        },
    )
    assert join_resp.status_code == 200, join_resp.text
    jdata = join_resp.json()
    assert jdata["simulated"] is True
    assert jdata["permissions"]["can_share_screen"] is False
    assert jdata["permissions"]["can_publish_video"] is True

    # Verify opaque identity inside token — NEVER leaks raw external_user_id or email
    claims = jwt.decode(jdata["token"], get_settings().token_signing_secret, algorithms=["HS256"])
    assert claims["sub"].startswith("p_")
    assert "private_app_user_999" not in claims["sub"]
    assert claims["name"] == "Guest Fox"
    assert claims["video"]["roomAdmin"] is False
    assert "screen_share" not in claims["video"]["canPublishSources"]
    assert "camera" in claims["video"]["canPublishSources"]
    assert "microphone" in claims["video"]["canPublishSources"]

    # Update participant permissions dynamically
    perm_resp = client.patch(
        f"/v1/rooms/{room_id}/participants/{jdata['participant_uuid']}/permissions",
        headers=headers,
        json={
            "permissions": {
                "can_join": True,
                "can_publish": False,
                "can_publish_audio": False,
                "can_publish_video": False,
                "can_share_screen": False,
                "can_subscribe": True,
            }
        },
    )
    assert perm_resp.status_code == 200
    assert perm_resp.json()["permissions"]["can_publish"] is False

    # Token revocation actively calls provider.remove_participant
    revoke_resp = client.post(
        f"/v1/rooms/{room_id}/tokens/{jdata['token_id']}/revoke",
        headers=headers,
    )
    assert revoke_resp.status_code == 200
    assert any(identity == claims["sub"] for _r, identity in mock_provider.removed_calls)

    # Close room calls provider.close_room
    close_resp = client.post(f"/v1/rooms/{room_id}/close", headers=headers)
    assert close_resp.status_code == 200
    assert close_resp.json()["status"] == "closed"
    assert len(mock_provider.closed_calls) >= 1


def test_webhook_signature_idempotency_out_of_order_and_billing(
    client: TestClient, mock_provider: MockMediaProvider
) -> None:
    _tok, proj_id, _key, headers = _create_project_and_key(client, "Webhook Billing")

    # Register outbound webhook endpoint
    wh_resp = client.post(
        f"/v1/projects/{proj_id}/webhooks",
        headers=headers,
        json={
            "url": "https://example.com/yourvideo-hook",
            "events": [
                "room.started",
                "participant.joined",
                "track.published",
                "participant.left",
                "usage.recorded",
                "room.closed",
            ],
        },
    )
    assert wh_resp.status_code == 201, wh_resp.text
    assert "X-YourVideo-Signature" in wh_resp.json()["note"]

    room = client.post(
        "/v1/rooms",
        headers=headers,
        json={"max_participants": 4, "media_config": {"audio": True, "video": True, "screen_share": True}},
    ).json()
    room_id = room["id"]
    join = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "alice_1", "display_name": "Alice"},
    ).json()

    with SessionLocal() as db:
        room_row = db.get(Room, uuid.UUID(room_id))
        part_row = db.get(Participant, uuid.UUID(join["participant_uuid"]))
        assert room_row and part_row
        prov_room = room_row.provider_room_name
        prov_id = part_row.provider_participant_id

    # Invalid webhook signature rejected with 401
    bad_body = json.dumps({"event": "room_started", "id": "EV_bad", "room": {"name": prov_room}})
    assert (
        client.post(
            "/v1/webhooks/livekit",
            content=bad_body,
            headers={"Authorization": "Bearer invalid.jwt", "Content-Type": "application/json"},
        ).status_code
        == 401
    )

    def _send(payload: dict) -> dict:
        raw = json.dumps(payload)
        sig = mock_provider.sign_mock_webhook(raw)
        r = client.post(
            "/v1/webhooks/livekit",
            content=raw,
            headers={"Authorization": f"Bearer {sig}", "Content-Type": "application/json"},
        )
        assert r.status_code == 200, r.text
        return r.json()

    now_ts = int(time.time())
    joined_payload = {
        "event": "participant_joined",
        "id": "EV_join_1",
        "createdAt": now_ts - 90,
        "room": {"sid": "RM_wh_1", "name": prov_room},
        "participant": {"sid": "PA_wh_1", "identity": prov_id, "name": "Alice"},
    }
    assert _send(joined_payload)["deduplicated"] is False
    # Duplicate delivery is safely deduplicated
    assert _send(joined_payload)["deduplicated"] is True

    # Track published records video/camera media type
    _send(
        {
            "event": "track_published",
            "id": "EV_trk_1",
            "createdAt": now_ts - 80,
            "room": {"sid": "RM_wh_1", "name": prov_room},
            "participant": {"sid": "PA_wh_1", "identity": prov_id},
            "track": {"sid": "TR_1", "type": "VIDEO", "source": "camera"},
        }
    )

    # Participant left finalizes usage idempotently & debits credits once
    left_payload = {
        "event": "participant_left",
        "id": "EV_left_1",
        "createdAt": now_ts,
        "room": {"sid": "RM_wh_1", "name": prov_room},
        "participant": {"sid": "PA_wh_1", "identity": prov_id, "disconnectReason": "CLIENT_INITIATED"},
    }
    assert _send(left_payload)["deduplicated"] is False
    assert _send(left_payload)["deduplicated"] is True

    with SessionLocal() as db:
        usage_rows = db.query(UsageRecord).filter(UsageRecord.room_id == uuid.UUID(room_id)).all()
        assert len(usage_rows) == 1
        assert usage_rows[0].duration_seconds >= 85
        assert "camera" in usage_rows[0].published_media_types
        # No fabricated byte metrics
        assert usage_rows[0].audio_bytes_sent == 0
        assert usage_rows[0].audio_bytes_received == 0
        events = {d.event_type for d in db.query(WebhookDelivery).filter(WebhookDelivery.project_id == uuid.UUID(proj_id)).all()}
        assert {"room.started", "participant.joined", "track.published", "participant.left", "usage.recorded"}.issubset(events)

    # Invoice export CSV + JSON reflect real recorded usage
    inv = client.get(f"/v1/projects/{proj_id}/usage/export?format=json", headers=headers).json()
    assert inv["summary"]["line_item_count"] == 1
    inv_csv = client.get(f"/v1/projects/{proj_id}/usage/export?format=csv", headers=headers)
    assert "yourvideo-invoice-" in inv_csv.headers["content-disposition"]
    assert len(list(csv.DictReader(io.StringIO(inv_csv.text)))) == 1


def test_reconciliation_is_non_destructive_on_provider_error(
    client: TestClient, mock_provider: MockMediaProvider
) -> None:
    _tok, _proj_id, _key, headers = _create_project_and_key(client, "Reconcile App")
    room = client.post("/v1/rooms", headers=headers, json={"max_participants": 4}).json()
    join = client.post(
        f"/v1/rooms/{room['id']}/join",
        headers=headers,
        json={"participant_id": "bob", "display_name": "Bob"},
    ).json()

    past = datetime.now(timezone.utc) - timedelta(minutes=10)
    with SessionLocal() as db:
        p = db.get(Participant, uuid.UUID(join["participant_uuid"]))
        p.status = "joined"
        p.joined_at = past
        ms = MediaSession(
            project_id=p.project_id,
            room_id=p.room_id,
            participant_id=p.id,
            provider_name="mock",
            provider_room_name=db.get(Room, p.room_id).provider_room_name,
            provider_participant_sid="PA_rec_1",
            status="active",
            started_at=past,
            last_heartbeat_at=past,
        )
        db.add(ms)
        db.commit()
        ms_id = ms.id

    # Simulate provider outage: reconciliation must NOT close the session destructively
    async def _boom(**_kw):
        raise MediaProviderUnavailableError("timeout")

    orig = mock_provider.list_participants
    mock_provider.list_participants = _boom  # type: ignore[method-assign]
    with SessionLocal() as db:
        res = reconcile_incomplete_sessions(db, stale_after_seconds=60, provider=mock_provider)
        assert res["provider_errors"] == 1
        assert res["reconciled_media_sessions"] == 0
        assert db.get(MediaSession, ms_id).status == "active"

    # Once provider returns empty list (confirmed absent), reconciliation closes drift safely
    mock_provider.list_participants = orig  # type: ignore[method-assign]
    with SessionLocal() as db:
        res2 = reconcile_incomplete_sessions(db, stale_after_seconds=60, provider=mock_provider)
        assert res2["provider_drift_participants"] == 1
        assert res2["reconciled_media_sessions"] == 1
        ms_after = db.get(MediaSession, ms_id)
        assert ms_after.status == "ended"
        assert ms_after.reconcile_status == "reconciled_drift"


def test_cross_project_isolation_and_bans(
    client: TestClient, mock_provider: MockMediaProvider
) -> None:
    _ta, _pa, _ka, ha = _create_project_and_key(client, "Tenant A")
    _tb, pb, _kb, hb = _create_project_and_key(client, "Tenant B")

    room_a = client.post("/v1/rooms", headers=ha, json={"max_participants": 4}).json()
    assert client.get(f"/v1/rooms/{room_a['id']}", headers=hb).status_code == 403
    assert client.post(f"/v1/rooms/{room_a['id']}/close", headers=hb).status_code == 403
    assert client.get(f"/v1/projects/{pb}/usage", headers=ha).status_code == 403

    # Join then ban disconnects participant & blocks rejoin
    j = client.post(
        f"/v1/rooms/{room_a['id']}/join",
        headers=ha,
        json={"participant_id": "bad_actor", "display_name": "Guest"},
    ).json()
    assert j["participant_uuid"]
    ban = client.post(
        f"/v1/rooms/{room_a['id']}/bans",
        headers=ha,
        json={"external_user_id": "bad_actor", "reason": "abuse"},
    )
    assert ban.status_code == 201
    rejoin = client.post(
        f"/v1/rooms/{room_a['id']}/join",
        headers=ha,
        json={"participant_id": "bad_actor", "display_name": "Guest"},
    )
    assert rejoin.status_code == 403


def test_production_config_validation() -> None:
    valid_prod = {
        "yourvideo_env": "production",
        "database_url": "postgresql+psycopg://yourvideo:sTr0ngProdPass99@db.internal:5432/yourvideo",
        "redis_url": "redis://redis.internal:6379/0",
        "jwt_secret_key": "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
        "token_signing_secret": "z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4",
        "api_key_pepper": "p1e2p3p4e5r6s7e8c9r0e1t2k3e4y5z6",
        "internal_api_secret": "i1n2t3e4r5n6a7l8s9e0c1r2e3t4k5e6",
        "media_provider": "livekit",
        "livekit_url": "wss://my-app.livekit.cloud",
        "livekit_api_key": "APIProdKey998877",
        "livekit_api_secret": "prodLiveKitSecretKeyAtLeast32CharsLong",
        "cors_origins": "https://console.yourvideo.example",
    }
    cfg = Settings(**valid_prod)
    assert cfg.is_production is True

    # Reject mock provider in production
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod, "media_provider": "mock"})

    # Reject missing LiveKit credentials in production
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod, "livekit_url": ""})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod, "livekit_api_key": ""})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod, "livekit_api_secret": "short"})

    # Reject non-wss LiveKit URL in production
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod, "livekit_url": "ws://localhost:7880"})

    # Reject YourVoice database reuse in production
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod, "database_url": "postgresql+psycopg://u:sTr0ngProdPass99@db.internal:5432/yourvoice"})

    # Reject wildcard CORS
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod, "cors_origins": "*"})


def test_health_ready_and_metrics_endpoints(client: TestClient) -> None:
    _tok, _proj_id, _key, headers = _create_project_and_key(client, "Obs App")
    live = client.get("/health")
    assert live.status_code == 200
    assert live.json()["service"] == "yourvideo-control-plane"

    ready = client.get("/ready")
    assert ready.status_code == 200
    assert ready.json()["media_provider"]["provider"] == "mock"
    assert ready.json()["media_provider"]["simulated"] is True

    v1h = client.get("/v1/health", headers=headers)
    assert v1h.status_code == 200
    assert v1h.json()["media_provider"]["ok"] is True

    metrics = client.get("/metrics", headers={"X-Internal-Secret": get_settings().internal_api_secret})
    assert metrics.status_code == 200
    assert "yourvideo_http_requests_total" in metrics.text


def test_concurrent_joins_respect_room_capacity_pg(client: TestClient) -> None:
    from concurrent.futures import ThreadPoolExecutor

    from app.db import engine

    if engine.dialect.name == "sqlite":
        pytest.skip("Row-level SELECT ... FOR UPDATE locking requires PostgreSQL")

    _tok, _proj_id, _key, headers = _create_project_and_key(client, "Concurrency PG")
    room = client.post("/v1/rooms", headers=headers, json={"max_participants": 2}).json()
    room_id = room["id"]

    def try_join(idx: int) -> int:
        resp = client.post(
            f"/v1/rooms/{room_id}/join",
            headers=headers,
            json={"participant_id": f"conc_user_{idx}", "display_name": f"User {idx}"},
        )
        return resp.status_code

    with ThreadPoolExecutor(max_workers=6) as pool:
        statuses = list(pool.map(try_join, range(6)))

    assert statuses.count(200) == 2, statuses
    assert statuses.count(409) == 4, statuses
