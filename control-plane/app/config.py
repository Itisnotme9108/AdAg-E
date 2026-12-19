from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from urllib.parse import urlparse

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


ROOT_ENV = Path(__file__).resolve().parents[2] / ".env"

_DEV_JWT_SECRET = "dev-yourvideo-jwt-secret-change-in-production-32b"
_DEV_TOKEN_SECRET = "dev-yourvideo-token-signing-secret-change-me-32b"
_DEV_API_KEY_PEPPER = "dev-yourvideo-api-key-pepper-change-me-32bytes"
_DEV_INTERNAL_SECRET = "dev-yourvideo-internal-api-secret-change-me-32b"
_DEV_DB_PASS = "yourvideo_dev_pass"

_ALLOWED_ENVS = {"development", "dev", "test", "testing", "staging", "production"}
_ALLOWED_PROVIDERS = {"livekit", "mock"}
_LOCALHOST_HOSTS = {"localhost", "127.0.0.1", "::1", "0.0.0.0"}


def _extract_host(url_or_uri: str) -> str | None:
    raw = url_or_uri.strip()
    if not raw:
        return None
    normalized = raw if "://" in raw else raw.replace(":", "://", 1)
    parsed = urlparse(normalized)
    return parsed.hostname.lower() if parsed.hostname else None


def _is_weak_or_dev_secret(value: str, dev_default: str, min_len: int = 32) -> bool:
    trimmed = value.strip()
    if len(trimmed) < min_len or trimmed == dev_default:
        return True
    lowered = trimmed.lower()
    return (
        lowered.startswith("dev-")
        or "change-me" in lowered
        or "change-in-production" in lowered
        or "yourvoice" in lowered
    )


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(ROOT_ENV) if ROOT_ENV.exists() else None,
        env_file_encoding="utf-8",
        extra="ignore",
    )

    yourvideo_env: str = "development"
    log_level: str = "INFO"
    otel_service_name: str = "yourvideo-control-plane"

    control_host: str = "127.0.0.1"
    control_port: int = 8000

    # Dedicated YourVideo database (never share with YourVoice)
    database_url: str = (
        "postgresql+psycopg://yourvideo:yourvideo_dev_pass@127.0.0.1:5432/yourvideo"
    )
    redis_url: str = "redis://127.0.0.1:6379/0"

    jwt_secret_key: str = _DEV_JWT_SECRET
    token_signing_secret: str = _DEV_TOKEN_SECRET
    api_key_pepper: str = _DEV_API_KEY_PEPPER
    internal_api_secret: str = _DEV_INTERNAL_SECRET

    user_jwt_expiry_minutes: int = 1440
    room_token_default_ttl_seconds: int = 900
    room_token_max_ttl_seconds: int = 3600
    room_default_ttl_seconds: int = 7200
    rate_limit_requests_per_minute: int = 120
    auth_rate_limit_requests_per_minute: int = 60
    auth_failure_limit_per_minute: int = 30
    max_request_body_bytes: int = 1_048_576
    reconcile_stale_seconds: int = 120
    structured_logs: bool = True

    # Database pool tuning (PostgreSQL)
    db_pool_size: int = 10
    db_max_overflow: int = 20
    db_pool_timeout_seconds: int = 10
    db_pool_recycle_seconds: int = 1800

    # Redis pool tuning
    redis_socket_timeout_seconds: float = 2.0
    redis_max_connections: int = 50

    cors_origins: str = (
        "http://127.0.0.1:5173,http://localhost:5173,"
        "http://127.0.0.1:5174,http://localhost:5174"
    )

    # Media Provider — LiveKit Cloud (backend only; never exposed to clients)
    media_provider: str = "mock"
    livekit_url: str = ""
    livekit_api_key: str = ""
    livekit_api_secret: str = ""
    livekit_empty_timeout_seconds: int = 300
    livekit_request_timeout_seconds: float = 10.0

    # Optional isolated AI Runtime
    ai_runtime_url: str = "http://127.0.0.1:8010"

    @property
    def is_production(self) -> bool:
        return self.yourvideo_env.strip().lower() in {"production", "staging"}

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def livekit_configured(self) -> bool:
        return bool(
            self.livekit_url.strip()
            and self.livekit_api_key.strip()
            and self.livekit_api_secret.strip()
        )

    @property
    def redis_key_prefix(self) -> str:
        return "yvid"

    @model_validator(mode="after")
    def validate_runtime_configuration(self) -> Settings:
        env_norm = self.yourvideo_env.strip().lower()
        if env_norm not in _ALLOWED_ENVS:
            raise ValueError(f"Unsupported YOURVIDEO_ENV: {self.yourvideo_env}")

        provider_norm = self.media_provider.strip().lower()
        if provider_norm not in _ALLOWED_PROVIDERS:
            raise ValueError(
                f"Unsupported MEDIA_PROVIDER: {self.media_provider} (expected one of {sorted(_ALLOWED_PROVIDERS)})"
            )
        self.media_provider = provider_norm

        if self.rate_limit_requests_per_minute < 1 or self.auth_rate_limit_requests_per_minute < 1:
            raise ValueError("Rate limits must be >= 1")
        if self.user_jwt_expiry_minutes < 1:
            raise ValueError("USER_JWT_EXPIRY_MINUTES must be >= 1")
        if self.room_token_default_ttl_seconds < 60 or self.room_default_ttl_seconds < 60:
            raise ValueError("Room and token default TTLs must be >= 60")
        if self.room_token_max_ttl_seconds < self.room_token_default_ttl_seconds:
            raise ValueError("ROOM_TOKEN_MAX_TTL_SECONDS must be >= ROOM_TOKEN_DEFAULT_TTL_SECONDS")
        if self.livekit_request_timeout_seconds <= 0:
            raise ValueError("LIVEKIT_REQUEST_TIMEOUT_SECONDS must be > 0")
        if self.livekit_empty_timeout_seconds < 0:
            raise ValueError("LIVEKIT_EMPTY_TIMEOUT_SECONDS must be >= 0")

        # Normalize platform-provided postgres:// / postgresql:// DSNs to psycopg3 driver
        if self.database_url.startswith("postgres://"):
            self.database_url = "postgresql+psycopg://" + self.database_url[len("postgres://"):]
        elif self.database_url.startswith("postgresql://"):
            self.database_url = "postgresql+psycopg://" + self.database_url[len("postgresql://"):]

        if not (
            self.database_url.startswith("postgresql")
            or (env_norm in {"test", "testing"} and self.database_url.startswith("sqlite"))
        ):
            raise ValueError("DATABASE_URL must be a PostgreSQL connection URL")
        if not (self.redis_url.startswith("redis://") or self.redis_url.startswith("rediss://")):
            raise ValueError("REDIS_URL must start with redis:// or rediss://")

        if self.livekit_url.strip():
            lk_parsed = urlparse(self.livekit_url.strip())
            if lk_parsed.scheme not in {"ws", "wss", "http", "https"} or not lk_parsed.hostname:
                raise ValueError("LIVEKIT_URL must be a valid wss:// (or ws:// for local test) URL")

        if not self.is_production:
            return self

        # Production / Staging strict validation
        if "yourvoice" in self.database_url.lower():
            raise ValueError("DATABASE_URL must point to an independent YourVideo database, not YourVoice")

        secret_checks = [
            ("JWT_SECRET_KEY", self.jwt_secret_key, _DEV_JWT_SECRET, 32),
            ("TOKEN_SIGNING_SECRET", self.token_signing_secret, _DEV_TOKEN_SECRET, 32),
            ("API_KEY_PEPPER", self.api_key_pepper, _DEV_API_KEY_PEPPER, 32),
            ("INTERNAL_API_SECRET", self.internal_api_secret, _DEV_INTERNAL_SECRET, 32),
        ]
        for name, value, dev_default, min_len in secret_checks:
            if _is_weak_or_dev_secret(value, dev_default, min_len=min_len):
                raise ValueError(
                    f"{name} must be a non-default secret of at least {min_len} characters in {env_norm}"
                )

        if self.jwt_secret_key.strip() == self.token_signing_secret.strip():
            raise ValueError("JWT_SECRET_KEY and TOKEN_SIGNING_SECRET must be distinct in production")

        if self.media_provider != "livekit":
            raise ValueError(
                f"MEDIA_PROVIDER must be 'livekit' in {env_norm}; mock provider is forbidden in production"
            )

        if not self.livekit_url.strip():
            raise ValueError(f"LIVEKIT_URL is required in {env_norm}")
        lk_parsed = urlparse(self.livekit_url.strip())
        if lk_parsed.scheme != "wss" or not lk_parsed.hostname:
            raise ValueError(f"LIVEKIT_URL must use wss:// in {env_norm}")
        if lk_parsed.hostname.lower() in _LOCALHOST_HOSTS:
            raise ValueError(f"LIVEKIT_URL cannot point to localhost in {env_norm}")

        if not self.livekit_api_key.strip() or self.livekit_api_key.strip().lower().startswith("dev"):
            raise ValueError(f"LIVEKIT_API_KEY must be configured with a valid credential in {env_norm}")
        if _is_weak_or_dev_secret(self.livekit_api_secret, "", min_len=24):
            raise ValueError(
                f"LIVEKIT_API_SECRET must be a non-default secret of at least 24 characters in {env_norm}"
            )

        db_parsed = urlparse(self.database_url)
        if not db_parsed.hostname or db_parsed.hostname.lower() in _LOCALHOST_HOSTS:
            raise ValueError("DATABASE_URL cannot point to localhost in production")
        if db_parsed.password in {_DEV_DB_PASS, "yourvoice_dev_pass"} or not db_parsed.password:
            raise ValueError("DATABASE_URL must use a non-default password in production")

        redis_host = _extract_host(self.redis_url)
        if not redis_host or redis_host in _LOCALHOST_HOSTS:
            raise ValueError("REDIS_URL cannot point to localhost in production")

        origins = self.cors_origin_list
        if not origins:
            raise ValueError("CORS_ORIGINS must be explicitly configured in production")
        for origin in origins:
            if origin == "*":
                raise ValueError("CORS_ORIGINS cannot contain wildcard '*' in production")
            origin_host = _extract_host(origin)
            if not origin_host or origin_host in _LOCALHOST_HOSTS:
                raise ValueError("CORS_ORIGINS cannot contain localhost origins in production")

        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
