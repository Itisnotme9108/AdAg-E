from __future__ import annotations

import base64
from collections import defaultdict
import hashlib
import hmac
import logging
import secrets
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

import bcrypt
import jwt
from fastapi import Depends, Header, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db
from app.models import AccessToken, Project, ProjectApiKey, User
from app.redis_client import get_redis
from app.schemas import IceServerEntry, ParticipantPermissions

logger = logging.getLogger("yourvoice.security")

_fallback_rl_lock = threading.Lock()
_fallback_rl_counts: dict[tuple[str, int], int] = defaultdict(int)


def _check_fallback_rate_limit(bucket_key: str, bucket: int, limit: int) -> None:
    with _fallback_rl_lock:
        if len(_fallback_rl_counts) > 10_000:
            stale_keys = [k for k in _fallback_rl_counts if k[1] < bucket - 1]
            for k in stale_keys:
                _fallback_rl_counts.pop(k, None)
        key = (bucket_key, bucket)
        _fallback_rl_counts[key] += 1
        if _fallback_rl_counts[key] > limit:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Rate limit exceeded",
            )


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))
    except ValueError:
        return False


def hmac_hash(value: str, pepper: str | None = None) -> str:
    secret = (pepper or get_settings().api_key_pepper).encode("utf-8")
    return hmac.new(secret, value.encode("utf-8"), hashlib.sha256).hexdigest()


def generate_api_key() -> tuple[str, str, str]:
    """Returns (plaintext_key, key_prefix, key_hash)."""
    raw_secret = secrets.token_urlsafe(32)
    plaintext = f"yv_live_{raw_secret}"
    prefix = plaintext[:16]
    return plaintext, prefix, hmac_hash(plaintext)


def generate_app_credentials() -> tuple[str, str, str]:
    """Returns (app_id, plaintext_app_secret, app_secret_hash)."""
    app_id = f"yv_app_{secrets.token_hex(12)}"
    app_secret = f"yv_sec_{secrets.token_urlsafe(32)}"
    return app_id, app_secret, hmac_hash(app_secret)


def create_user_jwt(user: User) -> tuple[str, int]:
    settings = get_settings()
    ttl_seconds = settings.user_jwt_expiry_minutes * 60
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user.id),
        "email": user.email,
        "type": "user_auth",
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(seconds=ttl_seconds)).timestamp()),
    }
    token = jwt.encode(payload, settings.jwt_secret_key, algorithm="HS256")
    return token, ttl_seconds


def create_room_access_token(
    *,
    project_id: uuid.UUID,
    room_id: uuid.UUID,
    participant_uuid: uuid.UUID,
    external_user_id: str,
    display_name: str,
    permissions: ParticipantPermissions,
    ttl_seconds: int,
) -> tuple[str, str, str, datetime]:
    """Creates a signed HS256 room access token. Returns (jwt, jti, token_hash, expires_at)."""
    settings = get_settings()
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(seconds=ttl_seconds)
    jti = uuid.uuid4().hex
    payload: dict[str, Any] = {
        "jti": jti,
        "type": "room_access",
        "project_id": str(project_id),
        "room_id": str(room_id),
        "participant_id": str(participant_uuid),
        "external_user_id": external_user_id,
        "display_name": display_name,
        "permissions": permissions.model_dump(),
        "iat": int(now.timestamp()),
        "exp": int(expires_at.timestamp()),
    }
    token = jwt.encode(payload, settings.token_signing_secret, algorithm="HS256")
    token_hash = hmac_hash(token, settings.token_signing_secret)
    return token, jti, token_hash, expires_at


def decode_room_access_token(token: str) -> dict[str, Any]:
    settings = get_settings()
    return jwt.decode(
        token,
        settings.token_signing_secret,
        algorithms=["HS256"],
        options={"require": ["exp", "iat", "jti", "type", "project_id", "room_id", "participant_id"]},
    )


def build_ice_servers() -> list[IceServerEntry]:
    settings = get_settings()
    servers: list[IceServerEntry] = []

    stun_urls = [u.strip() for u in settings.stun_urls.split(",") if u.strip()]
    if stun_urls:
        servers.append(IceServerEntry(urls=stun_urls))

    turn_urls = [u.strip() for u in settings.turn_urls.split(",") if u.strip()]
    if turn_urls:
        expiry = int(time.time()) + settings.turn_credential_ttl_seconds
        username = f"{expiry}:yourvoice"
        digest = hmac.new(
            settings.turn_shared_secret.encode("utf-8"),
            username.encode("utf-8"),
            hashlib.sha1,
        ).digest()
        credential = base64.b64encode(digest).decode("utf-8")
        servers.append(IceServerEntry(urls=turn_urls, username=username, credential=credential))

    return servers


@dataclass
class AuthContext:
    actor_type: str  # "user" or "api_key"
    user: User | None
    project: Project | None
    api_key: ProjectApiKey | None


def get_auth_context(
    authorization: str | None = Header(default=None),
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    db: Session = Depends(get_db),
) -> AuthContext:
    if x_api_key is not None:
        raw_key = x_api_key.strip()
        if not raw_key:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid or revoked API key",
            )
        key_hash = hmac_hash(raw_key)
        api_key = db.scalar(select(ProjectApiKey).where(ProjectApiKey.key_hash == key_hash))
        if not api_key or api_key.status != "active" or api_key.revoked_at is not None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid or revoked API key",
            )
        project = db.get(Project, api_key.project_id)
        if not project or project.status != "active":
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Project is inactive",
            )
        owner = db.get(User, project.owner_id)
        if not owner or owner.status != "active":
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Project owner is inactive",
            )
        now = datetime.now(timezone.utc)
        if api_key.last_used_at is None or (now - api_key.last_used_at).total_seconds() >= 60:
            api_key.last_used_at = now
            db.commit()
        return AuthContext(actor_type="api_key", user=None, project=project, api_key=api_key)

    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
        settings = get_settings()
        try:
            payload = jwt.decode(
                token,
                settings.jwt_secret_key,
                algorithms=["HS256"],
                options={"require": ["exp", "iat", "sub", "type"]},
            )
        except jwt.PyJWTError as exc:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail=f"Invalid bearer token: {exc}",
            ) from exc

        if payload.get("type") != "user_auth":
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid token type",
            )

        try:
            user_id = uuid.UUID(str(payload["sub"]))
        except (KeyError, ValueError, TypeError) as exc:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid token subject",
            ) from exc

        user = db.get(User, user_id)
        if not user or user.status != "active":
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="User not found or inactive",
            )
        return AuthContext(actor_type="user", user=user, project=None, api_key=None)

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Missing authentication credentials (Bearer JWT or X-API-Key)",
    )


def require_user_auth(ctx: AuthContext = Depends(get_auth_context)) -> User:
    if ctx.actor_type != "user" or ctx.user is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Developer user JWT authentication required for this operation",
        )
    return ctx.user


def resolve_authorized_project(
    db: Session,
    ctx: AuthContext,
    project_id: uuid.UUID | None,
) -> Project:
    """Enforces strict project isolation and active status for both user JWT and API key auth."""
    if ctx.actor_type == "api_key":
        assert ctx.project is not None
        if project_id is not None and project_id != ctx.project.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="API key is isolated to its own project",
            )
        if ctx.project.status != "active":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Project is inactive",
            )
        return ctx.project

    assert ctx.user is not None
    if project_id is None:
        projects = list(
            db.scalars(
                select(Project).where(
                    Project.owner_id == ctx.user.id, Project.status == "active"
                )
            )
        )
        if len(projects) == 1:
            return projects[0]
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="project_id is required when user owns zero or multiple projects",
        )

    project = db.get(Project, project_id)
    if not project:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Project not found")
    if project.owner_id != ctx.user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Project access denied",
        )
    if project.status != "active":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Project is inactive",
        )
    return project


def verify_internal_secret(
    x_internal_secret: str | None = Header(default=None, alias="X-Internal-Secret"),
) -> None:
    expected = get_settings().internal_api_secret
    if not expected or not x_internal_secret or not hmac.compare_digest(x_internal_secret, expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized internal service request",
        )


def _apply_rate_limit(request: Request, scope: str, limit: int) -> None:
    client_ip = request.client.host if request.client else "unknown"
    bucket = int(time.time() // 60)
    key = f"yv:ratelimit:{scope}:{client_ip}:{bucket}"
    try:
        r = get_redis()
        count = r.incr(key)
        if count == 1:
            r.expire(key, 65)
        if count > limit:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Rate limit exceeded",
            )
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning(
            "Redis unavailable for rate limiting (scope=%s); enforcing in-process fallback: %s",
            scope,
            type(exc).__name__,
        )
        _check_fallback_rate_limit(f"{scope}:{client_ip}", bucket, limit)


def enforce_rate_limit(request: Request) -> None:
    settings = get_settings()
    _apply_rate_limit(request, "api", settings.rate_limit_requests_per_minute)


def enforce_auth_rate_limit(request: Request) -> None:
    settings = get_settings()
    _apply_rate_limit(request, "auth", settings.auth_rate_limit_requests_per_minute)


def revoke_room_tokens(
    db: Session, room_id: uuid.UUID, participant_id: uuid.UUID | None = None
) -> None:
    now = datetime.now(timezone.utc)
    stmt = select(AccessToken).where(
        AccessToken.room_id == room_id, AccessToken.revoked_at.is_(None)
    )
    if participant_id is not None:
        stmt = stmt.where(AccessToken.participant_id == participant_id)
    tokens = list(db.scalars(stmt))
    if not tokens:
        return
    try:
        r = get_redis()
    except Exception as exc:
        logger.error("Redis unavailable while revoking tokens: %s", type(exc).__name__)
        r = None
    for tok in tokens:
        tok.revoked_at = now
        if r is not None:
            try:
                ttl = max(60, int((tok.expires_at - now).total_seconds()) + 60)
                r.setex(f"yv:revoked_jti:{tok.jti}", min(ttl, 86400), "1")
            except Exception as exc:
                logger.error("Failed to cache revoked token jti in Redis: %s", type(exc).__name__)
