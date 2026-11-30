from __future__ import annotations

import logging
import secrets
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import select

from app.api import auth_admin, behaviour_ai, ingest, platform, policies, workloads
from app.core import security as sec
from app.core.config import get_settings
from app.database import session as dbs
from app.models.entities import Tenant, User
from app.services import audit

log = logging.getLogger("awbe")


def bootstrap() -> None:
    s = get_settings()
    dbs.create_all()
    with dbs.session_scope() as db:
        tenant = db.scalar(select(Tenant).where(Tenant.slug == s.bootstrap_tenant))
        if tenant is None:
            tenant = Tenant(slug=s.bootstrap_tenant, name=s.bootstrap_tenant.title())
            db.add(tenant)
            db.flush()
        if not db.scalar(select(User.id).where(User.tenant_id == tenant.id)):
            pw = s.bootstrap_admin_password
            if not pw:
                if s.env == "production":
                    raise RuntimeError("AWBE_BOOTSTRAP_ADMIN_PASSWORD(_FILE) required to create the first admin in production")
                pw = secrets.token_urlsafe(16)
                log.warning("Generated one-time dev admin password for %s: %s", s.bootstrap_admin_email, pw)
            db.add(User(tenant_id=tenant.id, email=s.bootstrap_admin_email.lower(), password_hash=sec.hash_password(pw), role="admin"))
            db.flush()
            audit.record(db, tenant.id, "system", "bootstrap.admin_created", "user", "", {"email": s.bootstrap_admin_email})


@asynccontextmanager
async def lifespan(_app: FastAPI):
    bootstrap()
    yield


def create_app() -> FastAPI:
    s = get_settings()
    dev = s.env != "production"
    app = FastAPI(title="AI Workload Behaviour Engineer", version="0.1.0", lifespan=lifespan,
                  docs_url="/docs" if dev else None, redoc_url=None, openapi_url="/openapi.json" if dev else None)
    app.add_middleware(CORSMiddleware, allow_origins=[o.strip() for o in s.cors_origins.split(",") if o.strip()],
                       allow_methods=["GET", "POST", "PATCH", "DELETE"], allow_headers=["Authorization", "Content-Type", "X-AWBE-Key"],
                       allow_credentials=False, max_age=600)

    @app.middleware("http")
    async def guard(request: Request, call_next):
        cl = request.headers.get("content-length")
        if cl and cl.isdigit() and int(cl) > s.max_body_bytes:
            return JSONResponse({"detail": "request body too large"}, status_code=413)
        resp = await call_next(request)
        resp.headers.update({"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
                             "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'"} if not request.url.path.startswith("/docs") else {})
        return resp

    @app.get("/healthz")
    def healthz():
        return {"status": "ok"}

    for r in (auth_admin.router, ingest.router, workloads.router, behaviour_ai.router, policies.router, platform.router):
        app.include_router(r, prefix="/api/v1")
    return app


app = create_app()
