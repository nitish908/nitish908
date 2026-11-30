from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, EmailStr, Field, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import owned
from app.core import security as sec
from app.core.config import Settings, get_settings
from app.database.session import get_db
from app.models.entities import ApiKey, Tenant, User
from app.services import audit

router = APIRouter()


class LoginIn(BaseModel):
    email: str = Field(max_length=254)
    password: str = Field(max_length=200)
    tenant: str = Field(default="default", max_length=64)


@router.post("/auth/login")
def login(body: LoginIn, request: Request, db: Session = Depends(get_db), s: Settings = Depends(get_settings)):
    ip = request.client.host if request.client else "?"
    if not sec.login_limiter.check(f"{ip}:{body.email.lower()}", s.login_rate_limit_per_min):
        raise HTTPException(429, "too many login attempts")
    tenant = db.scalar(select(Tenant).where(Tenant.slug == body.tenant))
    user = db.scalar(select(User).where(User.tenant_id == tenant.id, User.email == body.email.lower())) if tenant else None
    ok = bool(user and user.is_active and sec.verify_password(body.password, user.password_hash))
    if not user:
        sec.verify_password(body.password, "scrypt$16384$8$1$00$00")  # equalise timing
    if not ok:
        if tenant:
            audit.record(db, tenant.id, body.email.lower()[:254], "auth.login_failed", "user", user.id if user else "", {"ip": ip})
            db.commit()
        raise HTTPException(401, "invalid credentials")
    audit.record(db, tenant.id, user.email, "auth.login", "user", user.id, {"ip": ip}, user.role)
    return {"access_token": sec.create_token(user), "token_type": "bearer", "role": user.role, "email": user.email,
            "tenant": tenant.slug}


@router.get("/auth/me")
def me(p: sec.Principal = Depends(sec.current_principal)):
    return {"user_id": p.user_id, "email": p.email, "role": p.role, "tenant_id": p.tenant_id}


class UserIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=12, max_length=200)
    role: str

    @field_validator("role")
    @classmethod
    def _role(cls, v):
        if v not in sec.ROLE_ORDER:
            raise ValueError("invalid role")
        return v


@router.get("/users")
def list_users(p=Depends(sec.require_role("admin")), db: Session = Depends(get_db)):
    return [{"id": u.id, "email": u.email, "role": u.role, "is_active": u.is_active}
            for u in db.scalars(select(User).where(User.tenant_id == p.tenant_id).order_by(User.email))]


@router.post("/users", status_code=201)
def create_user(body: UserIn, p=Depends(sec.require_role("admin")), db: Session = Depends(get_db)):
    if db.scalar(select(User.id).where(User.tenant_id == p.tenant_id, User.email == body.email.lower())):
        raise HTTPException(409, "user exists")
    u = User(tenant_id=p.tenant_id, email=body.email.lower(), password_hash=sec.hash_password(body.password), role=body.role)
    db.add(u)
    db.flush()
    audit.record(db, p.tenant_id, p.email, "user.create", "user", u.id, {"role": u.role}, p.role)
    return {"id": u.id, "email": u.email, "role": u.role}


class UserPatch(BaseModel):
    role: str | None = None
    is_active: bool | None = None


@router.patch("/users/{uid}")
def patch_user(uid: str, body: UserPatch, p=Depends(sec.require_role("admin")), db: Session = Depends(get_db)):
    u = owned(db, User, uid, p)
    if u.id == p.user_id and (body.is_active is False or (body.role and body.role != "admin")):
        raise HTTPException(400, "admins cannot demote or disable themselves")
    if body.role:
        if body.role not in sec.ROLE_ORDER:
            raise HTTPException(422, "invalid role")
        u.role = body.role
    if body.is_active is not None:
        u.is_active = body.is_active
    audit.record(db, p.tenant_id, p.email, "user.update", "user", u.id, body.model_dump(exclude_none=True), p.role)
    return {"id": u.id, "email": u.email, "role": u.role, "is_active": u.is_active}


@router.get("/api-keys")
def list_keys(p=Depends(sec.require_role("admin")), db: Session = Depends(get_db)):
    return [{"id": k.id, "name": k.name, "prefix": k.prefix, "revoked": k.revoked, "created_at": k.created_at,
             "last_used_at": k.last_used_at} for k in db.scalars(select(ApiKey).where(ApiKey.tenant_id == p.tenant_id))]


class KeyIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)


@router.post("/api-keys", status_code=201)
def create_key(body: KeyIn, p=Depends(sec.require_role("admin")), db: Session = Depends(get_db)):
    raw, digest, prefix = sec.new_api_key()
    k = ApiKey(tenant_id=p.tenant_id, name=body.name, key_hash=digest, prefix=prefix)
    db.add(k)
    db.flush()
    audit.record(db, p.tenant_id, p.email, "apikey.create", "api_key", k.id, {"name": body.name}, p.role)
    return {"id": k.id, "name": k.name, "key": raw, "note": "shown once; store it in your secret manager"}


@router.delete("/api-keys/{kid}")
def revoke_key(kid: str, p=Depends(sec.require_role("admin")), db: Session = Depends(get_db)):
    k = owned(db, ApiKey, kid, p)
    k.revoked = True
    audit.record(db, p.tenant_id, p.email, "apikey.revoke", "api_key", k.id, {}, p.role)
    return {"revoked": True}
