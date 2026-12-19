from __future__ import annotations

from collections import defaultdict
import hashlib
import hmac
import logging
import re
import secrets
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import bcrypt
import jwt
from fastapi import Depends, Header, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db
from app.models import AccessToken, Project, ProjectApiKey, User
from app.redis_client import get_redis
from app.schemas import MediaConfig, ParticipantPermissions

logger = logging.getLogger("yourvideo.security")

_EMAIL_RE = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")
_PHONE_RE = re.compile(r"^\+?\d[\d\s\-().]{7,}\d$")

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
    plaintext = f"yvid_live_{raw_secret}"
    prefix = plaintext[:18]
    return plaintext, prefix, hmac_hash(plaintext)


def generate_app_credentials() -> tuple[str, str, str]:
    """Returns (app_id, plaintext_app_secret, app_secret_hash)."""
    app_id = f"yvid_app_{secrets.token_hex(12)}"
    app_secret = f"yvid_sec_{secrets.token_urlsafe(32)}"
    return app_id, app_secret, hmac_hash(app_secret)


def generate_provider_room_name(project_id: uuid.UUID, room_id: uuid.UUID) -> str:
    """Generates an isolated, opaque LiveKit room identifier decoupled from public aliases."""
    return f"yv_{project_id.hex[:8]}_{room_id.hex}"


def generate_opaque_provider_identity(participant_uuid: uuid.UUID) -> str:
    """Generates an opaque LiveKit participant identity containing zero PII."""
    return f"p_{participant_uuid.hex}"


def sanitize_display_name(raw_name: str) -> str:
    """Ensures participant alias sent to LiveKit never leaks email addresses or phone numbers."""
    cleaned = "".join(ch for ch in raw_name if ch.isprintable()).strip()[:128]
    if not cleaned:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="display_name cannot be empty",
        )
    if _EMAIL_RE.search(cleaned) or _PHONE_RE.match(cleaned):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="display_name must be a public alias and must not contain email addresses or phone numbers",
        )
    return cleaned


def resolve_effective_permissions(
    *,
    room_defaults: ParticipantPermissions,
    requested: ParticipantPermissions | None,
    media_config: MediaConfig,
    allow_elevate: bool = False,
) -> ParticipantPermissions:
    """Computes authoritative participant permissions constrained by room policy and media_config.

    When `allow_elevate` is False, requested permissions can ONLY narrow (intersect)
    `room_defaults`, preventing unauthorized permission escalation.
    Even when `allow_elevate` is True (trusted project backend API key / owner JWT),
    media publishing flags are strictly clamped to the room's `media_config`.
    """
    base = requested if (requested is not None and allow_elevate) else room_defaults
    if requested is not None and not allow_elevate:
        base = ParticipantPermissions(
            can_join=room_defaults.can_join and requested.can_join,
            can_publish=room_defaults.can_publish and requested.can_publish,
            can_publish_audio=room_defaults.can_publish_audio and requested.can_publish_audio,
            can_publish_video=room_defaults.can_publish_video and requested.can_publish_video,
            can_share_screen=room_defaults.can_share_screen and requested.can_share_screen,
            can_subscribe=room_defaults.can_subscribe and requested.can_subscribe,
            can_mute_self=room_defaults.can_mute_self and requested.can_mute_self,
            can_disconnect_participants=(
                room_defaults.can_disconnect_participants and requested.can_disconnect_participants
            ),
            can_manage_room=room_defaults.can_manage_room and requested.can_manage_room,
        )

    pub_audio = base.can_publish_audio and media_config.audio
    pub_video = base.can_publish_video and media_config.video
    share_screen = base.can_share_screen and media_config.screen_share
    can_publish = base.can_publish and (pub_audio or pub_video or share_screen)

    return ParticipantPermissions(
        can_join=base.can_join,
        can_publish=can_publish,
        can_publish_audio=pub_audio if can_publish else False,
        can_publish_video=pub_video if can_publish else False,
        can_share_screen=share_screen if can_publish else False,
        can_subscribe=base.can_subscribe,
        can_mute_self=base.can_mute_self,
        can_disconnect_participants=base.can_disconnect_participants,
        can_manage_room=base.can_manage_room,
    )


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


@dataclass
class AuthContext:
    actor_type: str  # "user" or "api_key"
    user: User | None
    project: Project | None
    api_key: ProjectApiKey | None


def _record_auth_failure(request: Request | None) -> None:
    if request is None:
        return
    settings = get_settings()
    _apply_rate_limit(request, "authfail", settings.auth_failure_limit_per_minute)


def get_auth_context(
    request: Request,
    authorization: str | None = Header(default=None),
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    db: Session = Depends(get_db),
) -> AuthContext:
    if x_api_key is not None:
        raw_key = x_api_key.strip()
        if not raw_key:
            _record_auth_failure(request)
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid or revoked API key",
            )
        key_hash = hmac_hash(raw_key)
        api_key = db.scalar(select(ProjectApiKey).where(ProjectApiKey.key_hash == key_hash))
        if not api_key or api_key.status != "active" or api_key.revoked_at is not None:
            _record_auth_failure(request)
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
        last_used = api_key.last_used_at
        if last_used is not None and last_used.tzinfo is None:
            last_used = last_used.replace(tzinfo=timezone.utc)
        if last_used is None or (now - last_used).total_seconds() >= 60:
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
            _record_auth_failure(request)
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
    settings = get_settings()
    client_ip = request.client.host if request.client else "unknown"
    bucket = int(time.time() // 60)
    key = f"{settings.redis_key_prefix}:ratelimit:{scope}:{client_ip}:{bucket}"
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


def cache_revoked_jti(jti: str, expires_at: datetime, now: datetime | None = None) -> None:
    settings = get_settings()
    ref_now = now or datetime.now(timezone.utc)
    exp = expires_at if expires_at.tzinfo else expires_at.replace(tzinfo=timezone.utc)
    try:
        r = get_redis()
        ttl = max(60, int((exp - ref_now).total_seconds()) + 60)
        r.setex(f"{settings.redis_key_prefix}:revoked_jti:{jti}", min(ttl, 86400), "1")
    except Exception as exc:
        logger.warning("Redis unavailable while caching revoked jti: %s", type(exc).__name__)


def revoke_room_tokens(
    db: Session,
    room_id: uuid.UUID,
    participant_id: uuid.UUID | None = None,
) -> list[AccessToken]:
    now = datetime.now(timezone.utc)
    stmt = select(AccessToken).where(
        AccessToken.room_id == room_id, AccessToken.revoked_at.is_(None)
    )
    if participant_id is not None:
        stmt = stmt.where(AccessToken.participant_id == participant_id)
    tokens = list(db.scalars(stmt))
    if not tokens:
        return []
    for tok in tokens:
        tok.revoked_at = now
        cache_revoked_jti(tok.jti, tok.expires_at, now=now)
    return tokens
