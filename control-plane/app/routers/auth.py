from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import record_audit_log
from app.db import get_db
from app.models import User
from app.schemas import TokenAuthResponse, UserLoginRequest, UserRegisterRequest, UserResponse
from app.security import (
    AuthContext,
    create_user_jwt,
    enforce_auth_rate_limit,
    get_auth_context,
    hash_password,
    verify_password,
)

router = APIRouter(
    prefix="/v1/auth",
    tags=["auth"],
    dependencies=[Depends(enforce_auth_rate_limit)],
)


@router.post("/register", response_model=TokenAuthResponse, status_code=status.HTTP_201_CREATED)
def register(
    payload: UserRegisterRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> TokenAuthResponse:
    existing = db.scalar(select(User).where(User.email == payload.email))
    if existing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with this email already exists",
        )

    user = User(
        email=payload.email,
        name=payload.name.strip(),
        password_hash=hash_password(payload.password),
        status="active",
    )
    db.add(user)
    db.flush()

    record_audit_log(
        db,
        actor_type="user",
        actor_id=str(user.id),
        action="user.registered",
        resource_type="user",
        resource_id=str(user.id),
        details={"email": user.email},
        request=request,
    )
    db.commit()
    db.refresh(user)

    token, expires_in = create_user_jwt(user)
    return TokenAuthResponse(
        access_token=token,
        expires_in=expires_in,
        user=UserResponse(
            id=user.id,
            email=user.email,
            name=user.name,
            status=user.status,
            created_at=user.created_at,
        ),
    )


@router.post("/login", response_model=TokenAuthResponse)
def login(
    payload: UserLoginRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> TokenAuthResponse:
    email = payload.email.strip().lower()
    user = db.scalar(select(User).where(User.email == email))
    if not user or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password",
        )
    if user.status != "active":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account is disabled",
        )

    record_audit_log(
        db,
        actor_type="user",
        actor_id=str(user.id),
        action="user.logged_in",
        resource_type="user",
        resource_id=str(user.id),
        request=request,
    )
    db.commit()

    token, expires_in = create_user_jwt(user)
    return TokenAuthResponse(
        access_token=token,
        expires_in=expires_in,
        user=UserResponse(
            id=user.id,
            email=user.email,
            name=user.name,
            status=user.status,
            created_at=user.created_at,
        ),
    )


@router.get("/me", response_model=UserResponse)
def me(ctx: AuthContext = Depends(get_auth_context)) -> UserResponse:
    if ctx.actor_type != "user" or ctx.user is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User JWT required",
        )
    return UserResponse(
        id=ctx.user.id,
        email=ctx.user.email,
        name=ctx.user.name,
        status=ctx.user.status,
        created_at=ctx.user.created_at,
    )
