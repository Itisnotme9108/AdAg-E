from __future__ import annotations

import uuid
from fastapi.testclient import TestClient

from app.config import get_settings
from tests.conftest import register_user


def test_project_isolation_between_tenants(client: TestClient) -> None:
    token_a, _ = register_user(client)
    token_b, _ = register_user(client)

    proj_a = client.post(
        "/v1/projects",
        headers={"Authorization": f"Bearer {token_a}"},
        json={"name": "Tenant A"},
    ).json()
    key_a = client.post(
        f"/v1/projects/{proj_a['id']}/api-keys",
        headers={"Authorization": f"Bearer {token_a}"},
        json={"name": "key-a"},
    ).json()["api_key"]

    proj_b = client.post(
        "/v1/projects",
        headers={"Authorization": f"Bearer {token_b}"},
        json={"name": "Tenant B"},
    ).json()
    key_b = client.post(
        f"/v1/projects/{proj_b['id']}/api-keys",
        headers={"Authorization": f"Bearer {token_b}"},
        json={"name": "key-b"},
    ).json()["api_key"]

    room_a = client.post(
        "/v1/rooms",
        headers={"X-API-Key": key_a},
        json={"max_participants": 5},
    ).json()

    # Tenant B cannot read, join, or close Tenant A's room via API key or User JWT
    assert (
        client.get(f"/v1/rooms/{room_a['id']}", headers={"X-API-Key": key_b}).status_code == 403
    )
    assert (
        client.post(
            f"/v1/rooms/{room_a['id']}/join",
            headers={"X-API-Key": key_b},
            json={"participant_id": "intruder", "display_name": "Intruder"},
        ).status_code
        == 403
    )
    assert (
        client.post(f"/v1/rooms/{room_a['id']}/close", headers={"X-API-Key": key_b}).status_code
        == 403
    )
    assert (
        client.get(
            f"/v1/projects/{proj_a['id']}/usage",
            headers={"Authorization": f"Bearer {token_b}"},
        ).status_code
        == 403
    )


def test_invalid_tokens_and_unauthorized_internal_calls(client: TestClient) -> None:
    # Unauthenticated health endpoint rejected
    assert client.get("/v1/health").status_code == 401

    # Internal endpoint without secret rejected
    assert (
        client.post(
            "/internal/v1/tokens/verify",
            json={"token": "bad", "room_id": str(uuid.uuid4())},
        ).status_code
        == 401
    )

    # Forged JWT rejected by verify endpoint
    settings = get_settings()
    resp = client.post(
        "/internal/v1/tokens/verify",
        headers={"X-Internal-Secret": settings.internal_api_secret},
        json={"token": "not.a.valid.jwt", "room_id": str(uuid.uuid4())},
    )
    assert resp.status_code == 200
    assert resp.json()["valid"] is False


def test_production_config_rejects_dev_secrets_and_localhost() -> None:
    import pytest
    from pydantic import ValidationError
    from app.config import Settings

    valid_prod_kwargs = {
        "yourvoice_env": "production",
        "database_url": "postgresql+psycopg://yourvoice:prod_secret_pass_99@db.internal:5432/yourvoice",
        "redis_url": "redis://redis.internal:6379/0",
        "jwt_secret_key": "prod-jwt-secret-key-at-least-32-chars-long-1111",
        "token_signing_secret": "prod-token-signing-secret-32-chars-long-2222",
        "api_key_pepper": "prod-api-key-pepper-at-least-32-chars-long-3333",
        "internal_api_secret": "prod-internal-api-secret-at-least-32-chars-4444",
        "media_host": "media.internal",
        "public_signaling_url": "wss://rtc.example.com/ws",
        "stun_urls": "stun:turn.example.com:3478",
        "turn_urls": "turn:turn.example.com:3478?transport=udp",
        "turn_shared_secret": "prod-turn-shared-secret-24plus-chars",
        "cors_origins": "https://app.example.com",
    }
    # Normalize without dev- prefix
    valid_prod_kwargs["jwt_secret_key"] = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6"
    valid_prod_kwargs["token_signing_secret"] = "z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4"
    valid_prod_kwargs["api_key_pepper"] = "p1e2p3p4e5r6s7e8c9r0e1t2k3e4y5z6"
    valid_prod_kwargs["internal_api_secret"] = "i1n2t3e4r5n6a7l8s9e0c1r2e3t4k5e6"
    valid_prod_kwargs["turn_shared_secret"] = "t1u2r3n4s5h6a7r8e9d0s1e2c3r4"

    cfg = Settings(**valid_prod_kwargs)
    assert cfg.is_production is True

    # Rejects default dev secrets
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "jwt_secret_key": "dev-jwt-secret-change-me-in-production-32bytes"})

    # Rejects short secret
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "internal_api_secret": "short-secret"})

    # Rejects localhost DB / Redis / signaling / TURN / CORS
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "database_url": "postgresql+psycopg://yourvoice:strongpass@127.0.0.1:5432/yourvoice"})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "redis_url": "redis://localhost:6379/0"})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "public_signaling_url": "ws://127.0.0.1:3001/ws"})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "turn_urls": ""})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "cors_origins": "*"})


def test_redis_outage_security_policies(client: TestClient, monkeypatch) -> None:
    import app.routers.observability as obs_mod
    import app.routers.internal as internal_mod
    import app.security as sec_mod
    from redis.exceptions import ConnectionError as RedisConnectionError

    token, _ = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Redis Outage"}).json()
    api_key = client.post(
        f"/v1/projects/{proj['id']}/api-keys",
        headers=headers,
        json={"name": "ro-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": api_key}
    room = client.post("/v1/rooms", headers=api_headers, json={"max_participants": 3}).json()
    room_token = client.post(
        f"/v1/rooms/{room['id']}/join",
        headers=api_headers,
        json={"participant_id": "ro_user", "display_name": "RO User"},
    ).json()["token"]

    class BrokenRedis:
        def incr(self, *_a, **_kw):
            raise RedisConnectionError("redis down")

        def get(self, *_a, **_kw):
            raise RedisConnectionError("redis down")

        def ping(self):
            raise RedisConnectionError("redis down")

    broken = BrokenRedis()
    monkeypatch.setattr(sec_mod, "get_redis", lambda: broken)
    monkeypatch.setattr(internal_mod, "get_redis", lambda: broken)
    monkeypatch.setattr(obs_mod, "get_redis", lambda: broken)

    # 1. Health & readiness report degraded/503
    health = client.get("/v1/health", headers=api_headers)
    assert health.status_code == 200
    assert health.json()["status"] == "degraded"
    assert health.json()["redis"]["ok"] is False
    assert client.get("/ready").status_code == 503

    # 2. Revocation check fails securely (valid=False)
    settings = get_settings()
    verify = client.post(
        "/internal/v1/tokens/verify",
        headers={"X-Internal-Secret": settings.internal_api_secret},
        json={"token": room_token, "room_id": room["id"]},
    )
    assert verify.status_code == 200
    assert verify.json()["valid"] is False
    assert "unavailable" in verify.json()["reason"].lower()

    # 3. Rate limiting falls back in-process and does not become unrestricted
    sec_mod._fallback_rl_counts.clear()
    monkeypatch.setattr(settings, "rate_limit_requests_per_minute", 2)
    assert client.get("/v1/rooms", headers=api_headers).status_code == 200
    assert client.get("/v1/rooms", headers=api_headers).status_code == 200
    assert client.get("/v1/rooms", headers=api_headers).status_code == 429


def test_jwt_validation_and_inactive_project_or_user(client: TestClient) -> None:
    import jwt
    from datetime import datetime, timedelta, timezone
    from app.db import SessionLocal
    from app.models import Project

    settings = get_settings()
    token, user = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Status Check"}).json()
    api_key = client.post(
        f"/v1/projects/{proj['id']}/api-keys",
        headers=headers,
        json={"name": "status-key"},
    ).json()["api_key"]

    # JWT missing required exp/type claims or wrong type rejected with 401 (never 500)
    no_exp = jwt.encode(
        {"sub": user["id"], "type": "user_auth", "iat": int(datetime.now(timezone.utc).timestamp())},
        settings.jwt_secret_key,
        algorithm="HS256",
    )
    assert client.get("/v1/auth/me", headers={"Authorization": f"Bearer {no_exp}"}).status_code == 401

    bad_sub = jwt.encode(
        {
            "sub": "not-a-uuid",
            "type": "user_auth",
            "iat": int(datetime.now(timezone.utc).timestamp()),
            "exp": int((datetime.now(timezone.utc) + timedelta(minutes=5)).timestamp()),
        },
        settings.jwt_secret_key,
        algorithm="HS256",
    )
    assert client.get("/v1/auth/me", headers={"Authorization": f"Bearer {bad_sub}"}).status_code == 401

    # Inactive project rejects both API key and User JWT operations
    with SessionLocal() as db:
        p = db.get(Project, uuid.UUID(proj["id"]))
        assert p is not None
        p.status = "suspended"
        db.commit()

    assert client.get("/v1/projects", headers={"X-API-Key": api_key}).status_code == 401
    assert (
        client.post(
            "/v1/rooms",
            headers=headers,
            json={"project_id": proj["id"], "max_participants": 4},
        ).status_code
        == 403
    )
