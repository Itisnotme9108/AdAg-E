from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import jwt
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from redis.exceptions import ConnectionError as RedisConnectionError

from app.config import Settings, get_settings
from app.db import SessionLocal
from app.models import Project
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


def test_unauthorized_health_internal_and_webhook_calls(client: TestClient) -> None:
    assert client.get("/v1/health").status_code == 401
    assert client.post("/internal/v1/reconcile").status_code == 401
    assert (
        client.post(
            "/v1/webhooks/livekit",
            content="{}",
            headers={"Content-Type": "application/json"},
        ).status_code
        == 401
    )


def test_production_config_rejects_dev_secrets_and_localhost() -> None:
    valid_prod_kwargs = {
        "yourvideo_env": "production",
        "database_url": "postgresql+psycopg://yourvideo:sTr0ngProdPass99@db.internal:5432/yourvideo",
        "redis_url": "redis://redis.internal:6379/0",
        "jwt_secret_key": "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
        "token_signing_secret": "z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4",
        "api_key_pepper": "p1e2p3p4e5r6s7e8c9r0e1t2k3e4y5z6",
        "internal_api_secret": "i1n2t3e4r5n6a7l8s9e0c1r2e3t4k5e6",
        "media_provider": "livekit",
        "livekit_url": "wss://my-project.livekit.cloud",
        "livekit_api_key": "APIProdKey998877",
        "livekit_api_secret": "prodLiveKitSecretKeyAtLeast32CharsLong",
        "cors_origins": "https://app.example.com",
    }

    cfg = Settings(**valid_prod_kwargs)
    assert cfg.is_production is True

    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "jwt_secret_key": "dev-jwt-secret-change-me-in-production-32bytes"})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "internal_api_secret": "short-secret"})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "database_url": "postgresql+psycopg://yourvideo:strongpass@127.0.0.1:5432/yourvideo"})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "redis_url": "redis://localhost:6379/0"})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "media_provider": "mock"})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "livekit_api_secret": ""})
    with pytest.raises(ValidationError):
        Settings(**{**valid_prod_kwargs, "cors_origins": "*"})


def test_redis_outage_security_policies(client: TestClient, monkeypatch) -> None:
    import app.routers.observability as obs_mod
    import app.security as sec_mod

    token, _ = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Redis Outage"}).json()
    api_key = client.post(
        f"/v1/projects/{proj['id']}/api-keys",
        headers=headers,
        json={"name": "ro-key"},
    ).json()["api_key"]
    api_headers = {"X-API-Key": api_key}

    class BrokenRedis:
        def incr(self, *_a, **_kw):
            raise RedisConnectionError("redis down")

        def get(self, *_a, **_kw):
            raise RedisConnectionError("redis down")

        def ping(self):
            raise RedisConnectionError("redis down")

    broken = BrokenRedis()
    monkeypatch.setattr(sec_mod, "get_redis", lambda: broken)
    monkeypatch.setattr(obs_mod, "get_redis", lambda: broken)

    health = client.get("/v1/health", headers=api_headers)
    assert health.status_code == 200
    assert health.json()["status"] == "degraded"
    assert health.json()["redis"]["ok"] is False
    assert client.get("/ready").status_code == 503

    sec_mod._fallback_rl_counts.clear()
    settings = get_settings()
    monkeypatch.setattr(settings, "rate_limit_requests_per_minute", 2)
    assert client.get("/v1/rooms", headers=api_headers).status_code == 200
    assert client.get("/v1/rooms", headers=api_headers).status_code == 200
    assert client.get("/v1/rooms", headers=api_headers).status_code == 429


def test_jwt_validation_and_inactive_project_or_user(client: TestClient) -> None:
    settings = get_settings()
    token, user = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}
    proj = client.post("/v1/projects", headers=headers, json={"name": "Status Check"}).json()
    api_key = client.post(
        f"/v1/projects/{proj['id']}/api-keys",
        headers=headers,
        json={"name": "status-key"},
    ).json()["api_key"]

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
