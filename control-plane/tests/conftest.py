from __future__ import annotations

import uuid
import pytest
from fastapi.testclient import TestClient

from app.main import app


@pytest.fixture
def client() -> TestClient:
    try:
        from app.redis_client import get_redis

        redis = get_redis()
        if redis is not None:
            for key in redis.scan_iter(match="yv:ratelimit:*"):
                redis.delete(key)
    except Exception:
        pass
    with TestClient(app) as c:
        yield c


def register_user(client: TestClient, suffix: str | None = None) -> tuple[str, dict]:
    tag = suffix or uuid.uuid4().hex[:8]
    resp = client.post(
        "/v1/auth/register",
        json={
            "email": f"dev_{tag}@yourvoice.test",
            "name": f"Dev {tag}",
            "password": "StrongPassword123!",
        },
    )
    assert resp.status_code == 201, resp.text
    data = resp.json()
    return data["access_token"], data["user"]
