"""Phase 2.6 multi-participant identity, token refresh, and concurrency regression tests."""
from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor

import jwt
import pytest
from fastapi.testclient import TestClient

from app.adapters.livekit import MockMediaProvider
from app.config import get_settings
from app.db import SessionLocal, engine
from app.models import AccessToken, Participant
from tests.conftest import register_user


def _setup_room(client: TestClient, max_participants: int = 8) -> tuple[str, dict]:
    tok, _ = register_user(client)
    uh = {"Authorization": f"Bearer {tok}"}
    proj = client.post("/v1/projects", headers=uh, json={"name": "MultiPeer"}).json()
    key = client.post(
        f"/v1/projects/{proj['id']}/api-keys", headers=uh, json={"name": "mp"}
    ).json()["api_key"]
    headers = {"X-API-Key": key}
    room = client.post(
        "/v1/rooms",
        headers=headers,
        json={
            "external_name": f"mp-{uuid.uuid4().hex[:6]}",
            "max_participants": max_participants,
            "media_config": {"audio": True, "video": True, "screen_share": True},
        },
    )
    assert room.status_code == 201, room.text
    return room.json()["id"], headers


def _decode_sub(token: str) -> str:
    return jwt.decode(token, get_settings().token_signing_secret, algorithms=["HS256"])["sub"]


def test_four_participants_unique_identities_no_cross_revocation(
    client: TestClient, mock_provider: MockMediaProvider
) -> None:
    room_id, headers = _setup_room(client, max_participants=6)

    # Even if two users choose the same display_name, distinct participant_ids keep them separate.
    entries = []
    for idx, (ext_id, display) in enumerate(
        [
            ("user_a", "Shared Alias"),
            ("user_b", "Shared Alias"),
            ("user_c", "Participant C"),
            ("user_d", "Participant D"),
        ]
    ):
        resp = client.post(
            f"/v1/rooms/{room_id}/join",
            headers=headers,
            json={"participant_id": ext_id, "display_name": display},
        )
        assert resp.status_code == 200, f"join {idx} failed: {resp.text}"
        entries.append(resp.json())

    # All 4 have unique participant UUIDs, unique token IDs, and unique opaque LiveKit subs
    assert len({e["participant_uuid"] for e in entries}) == 4
    assert len({e["token_id"] for e in entries}) == 4
    subs = [_decode_sub(e["token"]) for e in entries]
    assert len(set(subs)) == 4
    assert all(s.startswith("p_") for s in subs)

    # Simulate all 4 marked joined in DB (as LiveKit webhooks do)
    with SessionLocal() as db:
        for e in entries:
            p = db.get(Participant, uuid.UUID(e["participant_uuid"]))
            assert p is not None
            p.status = "joined"
        db.commit()

        # Zero tokens should be revoked by other participants joining
        tok_rows = (
            db.query(AccessToken).filter(AccessToken.room_id == uuid.UUID(room_id)).all()
        )
        assert len(tok_rows) == 4
        assert all(t.revoked_at is None for t in tok_rows)

    # Admin participant list exposes distinct provider_participant_id per participant
    listed = client.get(f"/v1/rooms/{room_id}/participants", headers=headers).json()
    assert len(listed) == 4
    assert len({p["provider_participant_id"] for p in listed}) == 4

    # Leaving A must NOT affect B, C, or D
    leave_a = client.post(
        f"/v1/rooms/{room_id}/leave",
        headers=headers,
        json={"participant_id": entries[0]["participant_uuid"]},
    )
    assert leave_a.status_code == 200
    with SessionLocal() as db:
        tok_map = {
            str(t.id): t.revoked_at
            for t in db.query(AccessToken).filter(AccessToken.room_id == uuid.UUID(room_id)).all()
        }
        assert tok_map[entries[0]["token_id"]] is not None
        assert tok_map[entries[1]["token_id"]] is None
        assert tok_map[entries[2]["token_id"]] is None
        assert tok_map[entries[3]["token_id"]] is None

    # Kicking B disconnects only B (not C or D)
    mock_provider.removed_calls.clear()
    kick_b = client.post(
        f"/v1/rooms/{room_id}/participants/{entries[1]['participant_uuid']}/kick",
        headers=headers,
    )
    assert kick_b.status_code == 200
    assert len(mock_provider.removed_calls) == 1
    assert mock_provider.removed_calls[0][1] == subs[1]
    with SessionLocal() as db:
        tok_map = {
            str(t.id): t.revoked_at
            for t in db.query(AccessToken).filter(AccessToken.room_id == uuid.UUID(room_id)).all()
        }
        assert tok_map[entries[1]["token_id"]] is not None
        assert tok_map[entries[2]["token_id"]] is None
        assert tok_map[entries[3]["token_id"]] is None

    # Clean up room so later reconciliation tests see only their own room
    assert client.post(f"/v1/rooms/{room_id}/close", headers=headers).status_code == 200


def test_duplicate_active_identity_rejected_with_409_and_explicit_refresh_works(
    client: TestClient,
) -> None:
    room_id, headers = _setup_room(client, max_participants=6)

    # Whitespace-only participant_id is rejected
    bad = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "   ", "display_name": "Guest"},
    )
    assert bad.status_code == 422

    # Participant A and B join normally
    a = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "alice", "display_name": "Alice"},
    ).json()
    b = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "bob", "display_name": "Bob"},
    ).json()
    sub_a = _decode_sub(a["token"])

    # Accidental duplicate join while A is still "invited" MUST return 409 and NOT revoke A
    dup_invited = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "alice", "display_name": "Fake Bob"},
    )
    assert dup_invited.status_code == 409, dup_invited.text
    assert "unique participant_id" in dup_invited.json()["detail"]

    with SessionLocal() as db:
        pa = db.get(Participant, uuid.UUID(a["participant_uuid"]))
        assert pa is not None
        pa.status = "joined"
        db.commit()
        assert db.get(AccessToken, uuid.UUID(a["token_id"])).revoked_at is None
        assert db.get(AccessToken, uuid.UUID(b["token_id"])).revoked_at is None

    # Accidental duplicate join while A is "joined" MUST return 409 and NOT revoke A
    dup_joined = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "alice", "display_name": "Impostor"},
    )
    assert dup_joined.status_code == 409
    with SessionLocal() as db:
        assert db.get(AccessToken, uuid.UUID(a["token_id"])).revoked_at is None

    # Explicit refresh via POST /v1/rooms/{id}/tokens keeps A's logical identity & spares B
    refreshed = client.post(
        f"/v1/rooms/{room_id}/tokens",
        headers=headers,
        json={"participant_id": "alice", "display_name": "Alice"},
    )
    assert refreshed.status_code == 200, refreshed.text
    r_data = refreshed.json()
    assert r_data["participant_uuid"] == a["participant_uuid"]
    assert _decode_sub(r_data["token"]) == sub_a
    assert r_data["token_id"] != a["token_id"]

    with SessionLocal() as db:
        assert db.get(AccessToken, uuid.UUID(a["token_id"])).revoked_at is not None
        assert db.get(AccessToken, uuid.UUID(r_data["token_id"])).revoked_at is None
        assert db.get(AccessToken, uuid.UUID(b["token_id"])).revoked_at is None

    # Explicit reconnect=true via /join also keeps A's logical identity & spares B
    reconnected = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "alice", "display_name": "Alice", "reconnect": True},
    )
    assert reconnected.status_code == 200
    rc_data = reconnected.json()
    assert rc_data["participant_uuid"] == a["participant_uuid"]
    assert _decode_sub(rc_data["token"]) == sub_a
    with SessionLocal() as db:
        assert db.get(AccessToken, uuid.UUID(r_data["token_id"])).revoked_at is not None
        assert db.get(AccessToken, uuid.UUID(rc_data["token_id"])).revoked_at is None
        assert db.get(AccessToken, uuid.UUID(b["token_id"])).revoked_at is None

    assert client.post(f"/v1/rooms/{room_id}/close", headers=headers).status_code == 200


def test_participant_can_rejoin_after_leaving(client: TestClient) -> None:
    room_id, headers = _setup_room(client, max_participants=4)
    a1 = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "alice", "display_name": "Alice"},
    ).json()
    b = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "bob", "display_name": "Bob"},
    ).json()

    assert (
        client.post(
            f"/v1/rooms/{room_id}/leave",
            headers=headers,
            json={"participant_id": a1["participant_uuid"]},
        ).status_code
        == 200
    )

    a2 = client.post(
        f"/v1/rooms/{room_id}/join",
        headers=headers,
        json={"participant_id": "alice", "display_name": "Alice"},
    )
    assert a2.status_code == 200, a2.text
    assert a2.json()["participant_uuid"] != a1["participant_uuid"]
    with SessionLocal() as db:
        assert db.get(AccessToken, uuid.UUID(b["token_id"])).revoked_at is None

    assert client.post(f"/v1/rooms/{room_id}/close", headers=headers).status_code == 200


def test_concurrent_distinct_and_duplicate_joins_pg(client: TestClient) -> None:
    if engine.dialect.name == "sqlite":
        pytest.skip("Row-level SELECT ... FOR UPDATE concurrency requires PostgreSQL")

    room_id, headers = _setup_room(client, max_participants=10)

    # 4 distinct participants joining concurrently -> all 4 succeed with unique identities
    def join_distinct(i: int):
        return client.post(
            f"/v1/rooms/{room_id}/join",
            headers=headers,
            json={"participant_id": f"conc_u_{i}", "display_name": f"User {i}"},
        )

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(join_distinct, range(4)))

    assert all(r.status_code == 200 for r in results), [r.status_code for r in results]
    assert len({_decode_sub(r.json()["token"]) for r in results}) == 4

    # 5 concurrent duplicate joins using the SAME participant_id -> exactly 1 wins (200), 4 get 409
    def join_dup(_i: int) -> int:
        return client.post(
            f"/v1/rooms/{room_id}/join",
            headers=headers,
            json={"participant_id": "same_ext_id", "display_name": "Race User"},
        ).status_code

    with ThreadPoolExecutor(max_workers=5) as pool:
        statuses = list(pool.map(join_dup, range(5)))

    assert statuses.count(200) == 1, statuses
    assert statuses.count(409) == 4, statuses
