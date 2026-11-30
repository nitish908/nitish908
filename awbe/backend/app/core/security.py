"""Password hashing (scrypt), JWT, API keys, RBAC dependencies."""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import jwt
from fastapi import Depends, Header, HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.database.session import get_db
from app.models.entities import ApiKey, User, utcnow

ROLE_ORDER = {"viewer": 1, "analyst": 2, "approver": 3, "admin": 4}
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2**14, 8, 1


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=32)
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, n, r, p, salt, dk = stored.split("$")
        calc = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r), p=int(p), dklen=32)
        return hmac.compare_digest(calc.hex(), dk)
    except Exception:
        return False


def create_token(user: User) -> str:
    s = get_settings()
    now = datetime.now(timezone.utc)
    payload = {"sub": user.id, "tid": user.tenant_id, "role": user.role, "iat": now,
               "exp": now + timedelta(minutes=s.jwt_ttl_minutes), "iss": "awbe"}
    return jwt.encode(payload, s.jwt_secret, algorithm="HS256")


@dataclass
class Principal:
    user_id: str
    tenant_id: str
    email: str
    role: str

    def at_least(self, role: str) -> bool:
        return ROLE_ORDER[self.role] >= ROLE_ORDER[role]


def current_principal(authorization: str | None = Header(default=None), db: Session = Depends(get_db)) -> Principal:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "missing bearer token")
    token = authorization.split(" ", 1)[1]
    try:
        claims = jwt.decode(token, get_settings().jwt_secret, algorithms=["HS256"], issuer="awbe",
                            options={"require": ["exp", "sub", "tid"]})
    except jwt.PyJWTError:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid or expired token")
    user = db.get(User, claims["sub"])
    # Role and active flag come from the database, never from the token alone.
    if not user or not user.is_active or user.tenant_id != claims["tid"]:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "user disabled or not found")
    return Principal(user.id, user.tenant_id, user.email, user.role)


def require_role(role: str):
    def dep(p: Principal = Depends(current_principal)) -> Principal:
        if not p.at_least(role):
            raise HTTPException(status.HTTP_403_FORBIDDEN, f"requires role '{role}' or higher")
        return p
    return dep


def new_api_key() -> tuple[str, str, str]:
    raw = "awbe_" + secrets.token_urlsafe(32)
    return raw, hashlib.sha256(raw.encode()).hexdigest(), raw[:12]


def ingest_principal(x_awbe_key: str | None = Header(default=None), db: Session = Depends(get_db)) -> str:
    """Returns tenant_id for a valid ingest key."""
    if not x_awbe_key:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "missing X-AWBE-Key")
    digest = hashlib.sha256(x_awbe_key.encode()).hexdigest()
    key = db.scalar(select(ApiKey).where(ApiKey.key_hash == digest, ApiKey.revoked.is_(False)))
    if not key:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid ingest key")
    key.last_used_at = utcnow()
    return key.tenant_id


class RateLimiter:
    def __init__(self) -> None:
        self.hits: dict[str, deque] = defaultdict(deque)

    def check(self, key: str, limit: int, window_s: int = 60) -> bool:
        now = time.monotonic()
        q = self.hits[key]
        while q and now - q[0] > window_s:
            q.popleft()
        if len(q) >= limit:
            return False
        q.append(now)
        return True


login_limiter = RateLimiter()
