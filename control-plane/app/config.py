from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from urllib.parse import urlparse

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


ROOT_ENV = Path(__file__).resolve().parents[2] / ".env"

_DEV_JWT_SECRET = "dev-jwt-secret-change-me-in-production-32bytes"
_DEV_TOKEN_SECRET = "dev-room-token-signing-secret-change-me-32bytes"
_DEV_API_KEY_PEPPER = "dev-api-key-pepper-change-me-32bytes"
_DEV_INTERNAL_SECRET = "dev-internal-control-media-secret-change-me"
_DEV_TURN_SECRET = "dev-turn-shared-secret-change-me"
_DEV_DB_PASS = "yourvoice_dev_pass"

_ALLOWED_ENVS = {"development", "dev", "test", "testing", "staging", "production"}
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
    return lowered.startswith("dev-") or "change-me" in lowered


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(ROOT_ENV) if ROOT_ENV.exists() else None,
        env_file_encoding="utf-8",
        extra="ignore",
    )

    yourvoice_env: str = "development"
    log_level: str = "INFO"

    control_host: str = "127.0.0.1"
    control_port: int = 8000

    database_url: str = (
        "postgresql+psycopg://yourvoice:yourvoice_dev_pass@127.0.0.1:5432/yourvoice"
    )
    redis_url: str = "redis://127.0.0.1:6379/0"

    jwt_secret_key: str = _DEV_JWT_SECRET
    token_signing_secret: str = _DEV_TOKEN_SECRET
    api_key_pepper: str = _DEV_API_KEY_PEPPER
    internal_api_secret: str = _DEV_INTERNAL_SECRET

    user_jwt_expiry_minutes: int = 1440
    room_token_default_ttl_seconds: int = 3600
    room_default_ttl_seconds: int = 7200
    rate_limit_requests_per_minute: int = 120
    auth_rate_limit_requests_per_minute: int = 60
    reconcile_stale_seconds: int = 120

    cors_origins: str = "http://127.0.0.1:5173,http://localhost:5173"

    media_host: str = "127.0.0.1"
    media_port: int = 3001
    public_signaling_url: str = "ws://127.0.0.1:3001/ws"
    ai_runtime_url: str = "http://127.0.0.1:8010"

    stun_urls: str = "stun:127.0.0.1:3478"
    turn_urls: str = ""
    turn_shared_secret: str = _DEV_TURN_SECRET
    turn_credential_ttl_seconds: int = 3600

    @property
    def is_production(self) -> bool:
        return self.yourvoice_env.strip().lower() in {"production", "staging"}

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def media_internal_url(self) -> str:
        return f"http://{self.media_host}:{self.media_port}"

    @model_validator(mode="after")
    def validate_runtime_configuration(self) -> Settings:
        env_norm = self.yourvoice_env.strip().lower()
        if env_norm not in _ALLOWED_ENVS:
            raise ValueError(f"Unsupported YOURVOICE_ENV: {self.yourvoice_env}")

        if self.rate_limit_requests_per_minute < 1 or self.auth_rate_limit_requests_per_minute < 1:
            raise ValueError("Rate limits must be >= 1")
        if self.user_jwt_expiry_minutes < 1 or self.turn_credential_ttl_seconds < 1:
            raise ValueError("Token and TURN TTLs must be >= 1")
        if self.room_token_default_ttl_seconds < 60 or self.room_default_ttl_seconds < 60:
            raise ValueError("Room and token default TTLs must be >= 60")

        if not self.database_url.startswith("postgresql"):
            raise ValueError("DATABASE_URL must be a PostgreSQL connection URL")
        if not (self.redis_url.startswith("redis://") or self.redis_url.startswith("rediss://")):
            raise ValueError("REDIS_URL must start with redis:// or rediss://")
        if not (
            self.public_signaling_url.startswith("ws://")
            or self.public_signaling_url.startswith("wss://")
        ):
            raise ValueError("PUBLIC_SIGNALING_URL must start with ws:// or wss://")

        if not self.is_production:
            return self

        secret_checks = [
            ("JWT_SECRET_KEY", self.jwt_secret_key, _DEV_JWT_SECRET, 32),
            ("TOKEN_SIGNING_SECRET", self.token_signing_secret, _DEV_TOKEN_SECRET, 32),
            ("API_KEY_PEPPER", self.api_key_pepper, _DEV_API_KEY_PEPPER, 32),
            ("INTERNAL_API_SECRET", self.internal_api_secret, _DEV_INTERNAL_SECRET, 32),
            ("TURN_SHARED_SECRET", self.turn_shared_secret, _DEV_TURN_SECRET, 24),
        ]
        for name, value, dev_default, min_len in secret_checks:
            if _is_weak_or_dev_secret(value, dev_default, min_len=min_len):
                raise ValueError(
                    f"{name} must be a non-default secret of at least {min_len} characters in {env_norm}"
                )

        if self.jwt_secret_key.strip() == self.token_signing_secret.strip():
            raise ValueError("JWT_SECRET_KEY and TOKEN_SIGNING_SECRET must be distinct in production")

        db_parsed = urlparse(self.database_url)
        if not db_parsed.hostname or db_parsed.hostname.lower() in _LOCALHOST_HOSTS:
            raise ValueError("DATABASE_URL cannot point to localhost in production")
        if db_parsed.password == _DEV_DB_PASS or not db_parsed.password:
            raise ValueError("DATABASE_URL must use a non-default password in production")

        redis_host = _extract_host(self.redis_url)
        if not redis_host or redis_host in _LOCALHOST_HOSTS:
            raise ValueError("REDIS_URL cannot point to localhost in production")

        if self.media_host.strip().lower() in _LOCALHOST_HOSTS:
            raise ValueError("MEDIA_HOST cannot be localhost in production")

        sig_host = _extract_host(self.public_signaling_url)
        if not sig_host or sig_host in _LOCALHOST_HOSTS:
            raise ValueError("PUBLIC_SIGNALING_URL cannot point to localhost in production")

        turn_list = [u.strip() for u in self.turn_urls.split(",") if u.strip()]
        if not turn_list:
            raise ValueError("TURN_URLS must be configured in production")
        for url in turn_list + [u.strip() for u in self.stun_urls.split(",") if u.strip()]:
            host = _extract_host(url)
            if not host or host in _LOCALHOST_HOSTS:
                raise ValueError("STUN_URLS and TURN_URLS cannot point to localhost in production")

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
