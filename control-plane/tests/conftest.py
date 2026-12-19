from __future__ import annotations

import os
import tempfile
import uuid
from pathlib import Path

import pytest

# Default isolated test environment before importing app modules.
# If TEST_DATABASE_URL (e.g. a real PostgreSQL instance) is provided, use it;
# otherwise use a dedicated temporary SQLite file so unit/API tests run cleanly
# without requiring external services or touching any YourVoice/production DB.
_TEST_TMP_DIR = tempfile.mkdtemp(prefix="yourvideo_test_")
_SQLITE_URL = f"sqlite:///{Path(_TEST_TMP_DIR, 'yourvideo_test.db').as_posix()}"

os.environ["YOURVIDEO_ENV"] = "testing"
os.environ["MEDIA_PROVIDER"] = "mock"
os.environ["DATABASE_URL"] = os.environ.get("TEST_DATABASE_URL", _SQLITE_URL)
os.environ["REDIS_URL"] = os.environ.get("TEST_REDIS_URL", "redis://127.0.0.1:6399/15")
# Preserve any explicitly supplied LiveKit Cloud credentials for opt-in integration
# tests (test_livekit_cloud_integration.py) while keeping unit/API tests isolated on mock.
if os.environ.get("LIVEKIT_URL"):
    os.environ.setdefault("YOURVIDEO_INTEG_LIVEKIT_URL", os.environ["LIVEKIT_URL"])
if os.environ.get("LIVEKIT_API_KEY"):
    os.environ.setdefault("YOURVIDEO_INTEG_LIVEKIT_API_KEY", os.environ["LIVEKIT_API_KEY"])
if os.environ.get("LIVEKIT_API_SECRET"):
    os.environ.setdefault("YOURVIDEO_INTEG_LIVEKIT_API_SECRET", os.environ["LIVEKIT_API_SECRET"])
os.environ["LIVEKIT_URL"] = ""
os.environ["LIVEKIT_API_KEY"] = ""
os.environ["LIVEKIT_API_SECRET"] = ""

from app.config import get_settings  # noqa: E402

get_settings.cache_clear()

from fastapi.testclient import TestClient  # noqa: E402

from app.adapters.livekit import MockMediaProvider, set_media_provider_override  # noqa: E402
from app.db import Base, engine  # noqa: E402
from app.main import app  # noqa: E402
import app.security as sec_mod  # noqa: E402


class FakeRedis:
    """In-memory Redis stub for unit/API testing when no Redis server is running."""

    def __init__(self) -> None:
        self._store: dict[str, str] = {}

    def ping(self) -> bool:
        return True

    def get(self, key: str) -> str | None:
        return self._store.get(key)

    def setex(self, key: str, _ttl: int, value: str) -> bool:
        self._store[key] = str(value)
        return True

    def incr(self, key: str) -> int:
        val = int(self._store.get(key, "0")) + 1
        self._store[key] = str(val)
        return val

    def expire(self, _key: str, _ttl: int) -> bool:
        return True

    def delete(self, key: str) -> int:
        return 1 if self._store.pop(key, None) is not None else 0

    def scan_iter(self, match: str = "*"):
        prefix = match.rstrip("*")
        for k in list(self._store.keys()):
            if k.startswith(prefix):
                yield k


@pytest.fixture(scope="session", autouse=True)
def _init_test_schema():
    if engine.dialect.name == "sqlite":
        Base.metadata.create_all(bind=engine)
    yield
    if engine.dialect.name == "sqlite":
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


@pytest.fixture
def mock_provider() -> MockMediaProvider:
    settings = get_settings()
    provider = MockMediaProvider(signing_secret=settings.token_signing_secret)
    set_media_provider_override(provider)
    yield provider
    set_media_provider_override(None)


@pytest.fixture
def fake_redis(monkeypatch) -> FakeRedis:
    import app.routers.observability as obs_mod

    redis = FakeRedis()
    monkeypatch.setattr(sec_mod, "get_redis", lambda: redis)
    monkeypatch.setattr(obs_mod, "get_redis", lambda: redis)
    return redis


@pytest.fixture
def client(mock_provider: MockMediaProvider, fake_redis: FakeRedis) -> TestClient:
    sec_mod._fallback_rl_counts.clear()
    with TestClient(app) as c:
        yield c


def register_user(client: TestClient, suffix: str | None = None) -> tuple[str, dict]:
    tag = suffix or uuid.uuid4().hex[:8]
    resp = client.post(
        "/v1/auth/register",
        json={
            "email": f"dev_{tag}@yourvideo.test",
            "name": f"Dev {tag}",
            "password": "StrongPassword123!",
        },
    )
    assert resp.status_code == 201, resp.text
    data = resp.json()
    return data["access_token"], data["user"]
