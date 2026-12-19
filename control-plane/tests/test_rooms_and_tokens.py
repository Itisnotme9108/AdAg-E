from __future__ import annotations

import uuid
from fastapi.testclient import TestClient

from app.config import get_settings
from tests.conftest import register_user


def test_room_lifecycle_tokens_and_internal_verification(client: TestClient) -> None:
    token, _ = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}

    proj = client.post("/v1/projects", headers=headers, json={"name": "Rooms Test"}).json()
    project_id = proj["id"]
    api_key = client.post(
        f"/v1/projects/{project_id}/api-keys",
        headers=headers,
        json={"name": "rooms-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": api_key}

    # Audio-only enforcement
    bad_room = client.post(
        "/v1/rooms",
        headers=api_headers,
        json={"audio_only": False, "max_participants": 4},
    )
    assert bad_room.status_code == 422

    # Create room
    room_resp = client.post(
        "/v1/rooms",
        headers=api_headers,
        json={
            "external_name": f"standup-{uuid.uuid4().hex[:6]}",
            "max_participants": 3,
            "ttl_seconds": 600,
        },
    )
    assert room_resp.status_code == 201, room_resp.text
    room = room_resp.json()
    room_id = room["id"]
    assert room["audio_only"] is True
    assert room["status"] == "active"

    # Get & list rooms
    assert client.get(f"/v1/rooms/{room_id}", headers=api_headers).status_code == 200
    assert any(r["id"] == room_id for r in client.get("/v1/rooms", headers=api_headers).json())

    # Join room -> signed token
    join_resp = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=api_headers,
        json={"participant_id": "user_alice", "display_name": "Alice"},
    )
    assert join_resp.status_code == 200, join_resp.text
    join_data = join_resp.json()
    room_token = join_data["token"]
    participant_uuid = join_data["participant_uuid"]
    assert join_data["signaling_url"].startswith("ws://")
    assert len(join_data["ice_servers"]) >= 1

    # Internal token verification
    settings = get_settings()
    internal_headers = {"X-Internal-Secret": settings.internal_api_secret}
    verify_ok = client.post(
        "/internal/v1/tokens/verify",
        headers=internal_headers,
        json={"token": room_token, "room_id": room_id},
    )
    assert verify_ok.status_code == 200
    v_data = verify_ok.json()
    assert v_data["valid"] is True
    assert v_data["participant_id"] == participant_uuid
    assert v_data["permissions"]["publishAudio"] is True

    # Token bound to wrong room is rejected
    wrong_room_id = str(uuid.uuid4())
    verify_wrong = client.post(
        "/internal/v1/tokens/verify",
        headers=internal_headers,
        json={"token": room_token, "room_id": wrong_room_id},
    )
    assert verify_wrong.status_code == 200
    assert verify_wrong.json()["valid"] is False

    # Simulated media lifecycle events & usage metering
    session_id = v_data["session_id"]
    assert (
        client.post(
            "/internal/v1/sessions/events",
            headers=internal_headers,
            json={
                "event": "participant_joined",
                "project_id": project_id,
                "room_id": room_id,
                "participant_id": participant_uuid,
                "session_id": session_id,
                "worker_pid": 12345,
            },
        ).status_code
        == 200
    )

    assert (
        client.post(
            "/internal/v1/sessions/events",
            headers=internal_headers,
            json={
                "event": "participant_left",
                "project_id": project_id,
                "room_id": room_id,
                "participant_id": participant_uuid,
                "session_id": session_id,
                "duration_seconds": 42,
                "audio_bytes_sent": 10240,
                "audio_bytes_received": 20480,
            },
        ).status_code
        == 200
    )

    usage = client.get(f"/v1/projects/{project_id}/usage", headers=api_headers).json()
    assert usage["total_duration_seconds"] >= 42

    # Close room -> revokes tokens
    close_resp = client.post(f"/v1/rooms/{room_id}/close", headers=api_headers)
    assert close_resp.status_code == 200
    assert close_resp.json()["status"] == "closed"

    verify_after_close = client.post(
        "/internal/v1/tokens/verify",
        headers=internal_headers,
        json={"token": room_token, "room_id": room_id},
    )
    assert verify_after_close.json()["valid"] is False

    # Authenticated health endpoint verifies Postgres + Redis
    health = client.get("/v1/health", headers=api_headers)
    assert health.status_code == 200
    h_data = health.json()
    assert h_data["postgres"]["ok"] is True
    assert h_data["redis"]["ok"] is True


def test_room_expiration_and_max_participants(client: TestClient) -> None:
    from datetime import datetime, timedelta, timezone
    from app.db import SessionLocal
    from app.models import Room

    token, _ = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Expiry Test"}).json()
    project_id = proj["id"]
    api_key = client.post(
        f"/v1/projects/{project_id}/api-keys",
        headers=headers,
        json={"name": "exp-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": api_key}

    room = client.post(
        "/v1/rooms",
        headers=api_headers,
        json={"max_participants": 2, "ttl_seconds": 300},
    ).json()
    room_id = room["id"]

    # Join 2 participants & mark them joined via internal API
    settings = get_settings()
    internal_headers = {"X-Internal-Secret": settings.internal_api_secret}
    for idx in range(2):
        j = client.post(
            f"/v1/rooms/{room_id}/join",
            headers=api_headers,
            json={"participant_id": f"u{idx}", "display_name": f"User {idx}"},
        ).json()
        v = client.post(
            "/internal/v1/tokens/verify",
            headers=internal_headers,
            json={"token": j["token"], "room_id": room_id},
        ).json()
        client.post(
            "/internal/v1/sessions/events",
            headers=internal_headers,
            json={
                "event": "participant_joined",
                "project_id": project_id,
                "room_id": room_id,
                "participant_id": j["participant_uuid"],
                "session_id": v["session_id"],
            },
        )

    # 3rd join rejected due to max_participants=2
    full_resp = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=api_headers,
        json={"participant_id": "u3", "display_name": "User 3"},
    )
    assert full_resp.status_code == 409

    # Force room expiration in DB and verify subsequent join & verify are rejected
    with SessionLocal() as db:
        db_room = db.get(Room, uuid.UUID(room_id))
        assert db_room is not None
        db_room.expires_at = datetime.now(timezone.utc) - timedelta(seconds=5)
        db.commit()

    expired_resp = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=api_headers,
        json={"participant_id": "u4", "display_name": "User 4"},
    )
    assert expired_resp.status_code == 409
    assert "expired" in expired_resp.json()["detail"].lower()


def test_idempotent_usage_events_and_out_of_order_safety(client: TestClient) -> None:
    token, _ = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Idempotency"}).json()
    project_id = proj["id"]
    api_key = client.post(
        f"/v1/projects/{project_id}/api-keys",
        headers=headers,
        json={"name": "idem-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": api_key}
    room = client.post("/v1/rooms", headers=api_headers, json={"max_participants": 4}).json()
    room_id = room["id"]

    join = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=api_headers,
        json={"participant_id": "alice", "display_name": "Alice"},
    ).json()
    settings = get_settings()
    internal_headers = {"X-Internal-Secret": settings.internal_api_secret}
    verify = client.post(
        "/internal/v1/tokens/verify",
        headers=internal_headers,
        json={"token": join["token"], "room_id": room_id},
    ).json()
    session_id = verify["session_id"]
    conn_id = str(uuid.uuid4())

    # Duplicate participant_joined is idempotent
    for _ in range(2):
        r = client.post(
            "/internal/v1/sessions/events",
            headers=internal_headers,
            json={
                "event": "participant_joined",
                "project_id": project_id,
                "room_id": room_id,
                "participant_id": join["participant_uuid"],
                "session_id": session_id,
                "connection_id": conn_id,
            },
        )
        assert r.status_code == 200

    # Duplicate participant_left does NOT duplicate usage
    for _ in range(3):
        r = client.post(
            "/internal/v1/sessions/events",
            headers=internal_headers,
            json={
                "event": "participant_left",
                "project_id": project_id,
                "room_id": room_id,
                "participant_id": join["participant_uuid"],
                "session_id": session_id,
                "connection_id": conn_id,
                "duration_seconds": 30,
                "audio_bytes_sent": 5000,
                "audio_bytes_received": 8000,
            },
        )
        assert r.status_code == 200

    usage = client.get(f"/v1/projects/{project_id}/usage", headers=api_headers).json()
    assert usage["record_count"] == 1
    assert usage["total_duration_seconds"] == 30

    # Out-of-order: participant_left before participant_joined, followed by delayed participant_joined
    join_bob = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=api_headers,
        json={"participant_id": "bob", "display_name": "Bob"},
    ).json()
    conn_bob = str(uuid.uuid4())
    assert (
        client.post(
            "/internal/v1/sessions/events",
            headers=internal_headers,
            json={
                "event": "participant_left",
                "project_id": project_id,
                "room_id": room_id,
                "participant_id": join_bob["participant_uuid"],
                "session_id": session_id,
                "connection_id": conn_bob,
                "duration_seconds": 15,
            },
        ).status_code
        == 200
    )
    # Delayed participant_joined must not reopen Bob or duplicate usage
    delayed = client.post(
        "/internal/v1/sessions/events",
        headers=internal_headers,
        json={
            "event": "participant_joined",
            "project_id": project_id,
            "room_id": room_id,
            "participant_id": join_bob["participant_uuid"],
            "session_id": session_id,
            "connection_id": conn_bob,
        },
    )
    assert delayed.status_code == 200
    assert delayed.json().get("deduplicated") is True

    usage2 = client.get(f"/v1/projects/{project_id}/usage", headers=api_headers).json()
    assert usage2["record_count"] == 2
    assert usage2["total_duration_seconds"] == 45


def test_concurrent_joins_respect_room_capacity(client: TestClient) -> None:
    from concurrent.futures import ThreadPoolExecutor

    token, _ = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Concurrency"}).json()
    api_key = client.post(
        f"/v1/projects/{proj['id']}/api-keys",
        headers=headers,
        json={"name": "conc-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": api_key}
    room = client.post("/v1/rooms", headers=api_headers, json={"max_participants": 2}).json()
    room_id = room["id"]

    def try_join(idx: int) -> int:
        resp = client.post(
            f"/v1/rooms/{room_id}/join",
            headers=api_headers,
            json={"participant_id": f"conc_user_{idx}", "display_name": f"User {idx}"},
        )
        return resp.status_code

    with ThreadPoolExecutor(max_workers=6) as pool:
        statuses = list(pool.map(try_join, range(6)))

    assert statuses.count(200) == 2
    assert statuses.count(409) == 4


def test_reconciliation_and_database_constraints(client: TestClient) -> None:
    from datetime import datetime, timedelta, timezone
    import pytest
    from sqlalchemy.exc import IntegrityError
    from app.db import SessionLocal
    from app.models import MediaSession, Participant, Room, RoomSession, UsageRecord

    token, _ = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Reconcile"}).json()
    project_id = proj["id"]
    api_key = client.post(
        f"/v1/projects/{project_id}/api-keys",
        headers=headers,
        json={"name": "rec-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": api_key}
    room = client.post("/v1/rooms", headers=api_headers, json={"max_participants": 3}).json()
    room_id = room["id"]

    join = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=api_headers,
        json={"participant_id": "crash_user", "display_name": "Crash User"},
    ).json()

    settings = get_settings()
    internal_headers = {"X-Internal-Secret": settings.internal_api_secret}
    verify = client.post(
        "/internal/v1/tokens/verify",
        headers=internal_headers,
        json={"token": join["token"], "room_id": room_id},
    ).json()
    session_id = verify["session_id"]

    client.post(
        "/internal/v1/sessions/events",
        headers=internal_headers,
        json={
            "event": "participant_joined",
            "project_id": project_id,
            "room_id": room_id,
            "participant_id": join["participant_uuid"],
            "session_id": session_id,
            "connection_id": str(uuid.uuid4()),
        },
    )

    # Simulate service crash by aging started_at / last_heartbeat_at
    with SessionLocal() as db:
        ms = db.query(MediaSession).filter(MediaSession.room_id == uuid.UUID(room_id)).one()
        old_start = datetime.now(timezone.utc) - timedelta(minutes=10)
        old_hb = old_start + timedelta(seconds=25)
        ms.started_at = old_start
        ms.last_heartbeat_at = old_hb
        rs = db.get(RoomSession, uuid.UUID(session_id))
        assert rs is not None
        rs.started_at = old_start
        db.commit()

    rec = client.post(
        "/internal/v1/reconcile?stale_after_seconds=60",
        headers=internal_headers,
    )
    assert rec.status_code == 200
    assert rec.json()["reconciled_media_sessions"] >= 1
    assert rec.json()["closed_room_sessions"] >= 1

    usage = client.get(f"/v1/projects/{project_id}/usage", headers=api_headers).json()
    assert usage["record_count"] == 1
    assert usage["total_duration_seconds"] == 25

    # Database constraints prevent negative usage & duplicate active room sessions
    with SessionLocal() as db:
        db.add(
            UsageRecord(
                project_id=uuid.UUID(project_id),
                room_id=uuid.UUID(room_id),
                duration_seconds=-5,
            )
        )
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()

        # Cannot create a duplicate active Participant for the same external_user_id in same room
        p1 = Participant(
            project_id=uuid.UUID(project_id),
            room_id=uuid.UUID(room_id),
            external_user_id="dup_ext",
            display_name="Dup 1",
            permissions={},
            status="invited",
        )
        p2 = Participant(
            project_id=uuid.UUID(project_id),
            room_id=uuid.UUID(room_id),
            external_user_id="dup_ext",
            display_name="Dup 2",
            permissions={},
            status="joined",
        )
        db.add_all([p1, p2])
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()

        # Cannot create room with invalid status
        bad_room = Room(
            project_id=uuid.UUID(project_id),
            max_participants=4,
            audio_only=True,
            default_permissions={},
            status="invalid_status",
            expires_at=datetime.now(timezone.utc) + timedelta(minutes=10),
        )
        db.add(bad_room)
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()


def test_stage2_room_update_participants_kick_ban_and_webhooks(client: TestClient) -> None:
    import hashlib
    import hmac
    import json
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import threading
    from app.db import SessionLocal
    from app.webhooks import process_pending_webhooks

    received: list[dict] = []
    fail_first = {"should_fail": True}

    class WebhookHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            if fail_first["should_fail"]:
                fail_first["should_fail"] = False
                self.send_response(500)
                self.end_headers()
                return
            received.append(
                {
                    "event": self.headers.get("X-YourVoice-Event"),
                    "sig": self.headers.get("X-YourVoice-Signature"),
                    "body": raw,
                }
            )
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *_args):
            return

    server = HTTPServer(("127.0.0.1", 0), WebhookHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        token, _ = register_user(client)
        headers = {"Authorization": f"Bearer {token}"}
        proj = client.post("/v1/projects", headers=headers, json={"name": "Stage2 Parity"}).json()
        project_id = proj["id"]
        api_key = client.post(
            f"/v1/projects/{project_id}/api-keys",
            headers=headers,
            json={"name": "s2-key"},
        ).json()["api_key"]
        api_headers = {"X-API-Key": api_key}

        # Register webhook endpoint
        wh_resp = client.post(
            f"/v1/projects/{project_id}/webhooks",
            headers=api_headers,
            json={
                "url": f"http://127.0.0.1:{port}/hook",
                "events": ["room.started", "participant.joined", "participant.left", "room.closed"],
            },
        )
        assert wh_resp.status_code == 201, wh_resp.text
        wh_data = wh_resp.json()
        wh_secret = wh_data["signing_secret"]
        assert wh_secret.startswith("whsec_")

        # Create & PATCH room
        room = client.post("/v1/rooms", headers=api_headers, json={"max_participants": 3}).json()
        room_id = room["id"]
        patched = client.patch(
            f"/v1/rooms/{room_id}",
            headers=api_headers,
            json={"max_participants": 8, "ttl_seconds": 3600},
        )
        assert patched.status_code == 200
        assert patched.json()["max_participants"] == 8

        # Join Alice & Bob
        j_alice = client.post(
            f"/v1/rooms/{room_id}/join",
            headers=api_headers,
            json={"participant_id": "alice_s2", "display_name": "Alice"},
        ).json()
        j_bob = client.post(
            f"/v1/rooms/{room_id}/join",
            headers=api_headers,
            json={"participant_id": "bob_s2", "display_name": "Bob"},
        ).json()

        # List participants
        plist = client.get(f"/v1/rooms/{room_id}/participants", headers=api_headers)
        assert plist.status_code == 200
        assert len(plist.json()) == 2

        # Verify token triggers room.started webhook outbox
        settings = get_settings()
        internal_headers = {"X-Internal-Secret": settings.internal_api_secret}
        v_alice = client.post(
            "/internal/v1/tokens/verify",
            headers=internal_headers,
            json={"token": j_alice["token"], "room_id": room_id},
        ).json()
        assert v_alice["valid"] is True

        # Kick Alice
        kick = client.post(
            f"/v1/rooms/{room_id}/participants/{j_alice['participant_uuid']}/kick",
            headers=api_headers,
            json={"reason": "disruptive"},
        )
        assert kick.status_code == 200

        # Ban Bob (with expiry) -> kicks Bob and rejects re-join
        ban_resp = client.post(
            f"/v1/rooms/{room_id}/bans",
            headers=api_headers,
            json={"external_user_id": "bob_s2", "reason": "spam", "ttl_seconds": 300},
        )
        assert ban_resp.status_code == 201
        ban_id = ban_resp.json()["id"]

        banned_join = client.post(
            f"/v1/rooms/{room_id}/join",
            headers=api_headers,
            json={"participant_id": "bob_s2", "display_name": "Bob"},
        )
        assert banned_join.status_code == 403

        # Revoke ban -> Bob can join again
        assert (
            client.delete(f"/v1/rooms/{room_id}/bans/{ban_id}", headers=api_headers).status_code
            == 200
        )
        unbanned_join = client.post(
            f"/v1/rooms/{room_id}/join",
            headers=api_headers,
            json={"participant_id": "bob_s2", "display_name": "Bob"},
        )
        assert unbanned_join.status_code == 200

        # Process webhook outbox (first attempt fails with 500 -> becomes 'failed')
        with SessionLocal() as db:
            process_pending_webhooks(db, limit=10)

        deliveries = client.get(
            f"/v1/projects/{project_id}/webhooks/deliveries", headers=api_headers
        ).json()
        assert len(deliveries) >= 1
        failed_del = next((d for d in deliveries if d["status"] == "failed"), None)
        assert failed_del is not None

        # Manual redeliver succeeds and delivers HMAC-signed payload
        redel = client.post(
            f"/v1/projects/{project_id}/webhooks/deliveries/{failed_del['id']}/redeliver",
            headers=api_headers,
        )
        assert redel.status_code == 200
        assert redel.json()["status"] == "delivered"
        assert len(received) == 1

        # Verify HMAC signature
        sig_parts = dict(part.split("=", 1) for part in received[0]["sig"].split(","))
        expected = hmac.new(
            wh_secret.encode("utf-8"),
            f"{sig_parts['t']}.{received[0]['body']}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        assert hmac.compare_digest(sig_parts["v1"], expected)
        assert json.loads(received[0]["body"])["type"] == "room.started"
    finally:
        server.shutdown()


def test_stage3_prometheus_metrics_tracing_and_redis_routing(client: TestClient) -> None:
    import json
    from app.redis_client import get_redis

    settings = get_settings()
    internal_headers = {"X-Internal-Secret": settings.internal_api_secret}

    # Trace ID propagation
    health_resp = client.get("/health", headers={"X-Trace-Id": "trace1234567890"})
    assert health_resp.status_code == 200
    assert health_resp.headers.get("X-Trace-Id") == "trace1234567890"

    # Prometheus metrics require internal secret and export expected series
    assert client.get("/metrics").status_code == 401
    prom_resp = client.get("/metrics", headers=internal_headers)
    assert prom_resp.status_code == 200
    assert "yourvoice_http_requests_total" in prom_resp.text
    assert "yourvoice_active_rooms" in prom_resp.text

    # Multi-node Redis room routing
    token, _ = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Routing"}).json()
    api_key = client.post(
        f"/v1/projects/{proj['id']}/api-keys",
        headers=headers,
        json={"name": "rt-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": api_key}
    room = client.post("/v1/rooms", headers=api_headers, json={"max_participants": 4}).json()

    r = get_redis()
    r.hset("yv:node:node-eu-1", mapping={"nodeId": "node-eu-1", "wsUrl": "wss://eu1.rtc.test/ws", "load": "2", "draining": "0"})
    r.sadd("yv:nodes:active", "node-eu-1")
    r.set(
        f"yv:room:{room['id']}:owner",
        json.dumps({"nodeId": "node-eu-1", "wsUrl": "wss://eu1.rtc.test/ws"}),
        ex=60,
    )
    try:
        join_resp = client.post(
            f"/v1/rooms/{room['id']}/join",
            headers=api_headers,
            json={"participant_id": "routed_user", "display_name": "Routed"},
        )
        assert join_resp.status_code == 200
        assert join_resp.json()["signaling_url"] == "wss://eu1.rtc.test/ws"
    finally:
        r.delete("yv:node:node-eu-1", f"yv:room:{room['id']}:owner")
        r.srem("yv:nodes:active", "node-eu-1")

