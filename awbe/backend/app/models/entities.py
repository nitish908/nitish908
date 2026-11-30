"""Persistent entities. Every business table carries tenant_id; all queries must filter on it."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import JSON, BigInteger, Boolean, DateTime, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.database.session import Base

JSONType = JSON().with_variant(JSONB(), "postgresql")


def _uuid() -> str:
    return str(uuid.uuid4())


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _dt(**kw):
    return mapped_column(DateTime(timezone=True), **kw)


class Tenant(Base):
    __tablename__ = "tenants"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    slug: Mapped[str] = mapped_column(String(64), unique=True)
    name: Mapped[str] = mapped_column(String(200))
    created_at: Mapped[datetime] = _dt(default=utcnow)


class User(Base):
    __tablename__ = "users"
    __table_args__ = (UniqueConstraint("tenant_id", "email"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    email: Mapped[str] = mapped_column(String(254))
    password_hash: Mapped[str] = mapped_column(String(300))
    role: Mapped[str] = mapped_column(String(16))  # viewer | analyst | approver | admin
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = _dt(default=utcnow)


class ApiKey(Base):
    """Ingest keys for collectors. Only the SHA-256 digest is stored."""
    __tablename__ = "api_keys"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    name: Mapped[str] = mapped_column(String(100))
    key_hash: Mapped[str] = mapped_column(String(64), unique=True)
    prefix: Mapped[str] = mapped_column(String(12))
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = _dt(default=utcnow)
    last_used_at: Mapped[datetime | None] = _dt(nullable=True)


class Workload(Base):
    __tablename__ = "workloads"
    __table_args__ = (UniqueConstraint("tenant_id", "key"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    key: Mapped[str] = mapped_column(String(300))  # <cluster>/<namespace>/<kind>/<name>
    cluster: Mapped[str] = mapped_column(String(100), default="default")
    namespace: Mapped[str] = mapped_column(String(100), default="")
    kind: Mapped[str] = mapped_column(String(50), default="Deployment")  # Deployment|StatefulSet|...|Host
    name: Mapped[str] = mapped_column(String(200))
    labels: Mapped[dict] = mapped_column(JSONType, default=dict)
    images: Mapped[list] = mapped_column(JSONType, default=list)
    pods: Mapped[list] = mapped_column(JSONType, default=list)
    containers: Mapped[list] = mapped_column(JSONType, default=list)
    source: Mapped[str] = mapped_column(String(30), default="tetragon")
    first_seen: Mapped[datetime] = _dt(default=utcnow)
    last_seen: Mapped[datetime] = _dt(default=utcnow)
    baseline_status: Mapped[str] = mapped_column(String(16), default="none")  # none|learning|established
    event_count: Mapped[int] = mapped_column(BigInteger, default=0)
    eval_cursor: Mapped[int] = mapped_column(BigInteger, default=0)  # last runtime_events.id evaluated for deviations


class RuntimeEvent(Base):
    __tablename__ = "runtime_events"
    __table_args__ = (
        Index("ix_events_wl_ts", "tenant_id", "workload_id", "ts"),
        UniqueConstraint("tenant_id", "dedup_key"),
    )
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"))
    workload_id: Mapped[str] = mapped_column(ForeignKey("workloads.id"), index=True)
    dedup_key: Mapped[str] = mapped_column(String(64))
    ts: Mapped[datetime] = _dt()
    kind: Mapped[str] = mapped_column(String(20))  # process_exec|file_access|network_connect|syscall
    pod: Mapped[str] = mapped_column(String(200), default="")
    container: Mapped[str] = mapped_column(String(200), default="")
    binary: Mapped[str] = mapped_column(String(500), default="")
    args: Mapped[str] = mapped_column(Text, default="")
    parent_binary: Mapped[str] = mapped_column(String(500), default="")
    uid: Mapped[int | None] = mapped_column(Integer, nullable=True)
    path: Mapped[str] = mapped_column(String(1000), default="")
    file_op: Mapped[str] = mapped_column(String(20), default="")
    dst_ip: Mapped[str] = mapped_column(String(64), default="")
    dst_port: Mapped[int | None] = mapped_column(Integer, nullable=True)
    proto: Mapped[str] = mapped_column(String(16), default="")
    syscall: Mapped[str] = mapped_column(String(64), default="")
    raw: Mapped[dict] = mapped_column(JSONType, default=dict)


class BaselineProfile(Base):
    __tablename__ = "baseline_profiles"
    __table_args__ = (UniqueConstraint("tenant_id", "workload_id", "version"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    workload_id: Mapped[str] = mapped_column(ForeignKey("workloads.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(16))  # learning|established|superseded
    built_at: Mapped[datetime] = _dt(default=utcnow)
    window_start: Mapped[datetime] = _dt()
    window_end: Mapped[datetime] = _dt()
    event_count: Mapped[int] = mapped_column(Integer)
    profile: Mapped[dict] = mapped_column(JSONType)
    accepted_extensions: Mapped[dict] = mapped_column(JSONType, default=dict)  # human-approved additions


class Deviation(Base):
    __tablename__ = "deviations"
    __table_args__ = (UniqueConstraint("tenant_id", "workload_id", "kind", "subject"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    workload_id: Mapped[str] = mapped_column(ForeignKey("workloads.id"), index=True)
    kind: Mapped[str] = mapped_column(String(24))  # process|file|network|rate
    subject: Mapped[str] = mapped_column(String(1000))
    rule: Mapped[str] = mapped_column(String(64))
    severity: Mapped[str] = mapped_column(String(10))  # low|medium|high|critical
    reason: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(16), default="open")  # open|explained|accepted|dismissed
    first_seen: Mapped[datetime] = _dt()
    last_seen: Mapped[datetime] = _dt()
    count: Mapped[int] = mapped_column(Integer, default=1)
    evidence_event_ids: Mapped[list] = mapped_column(JSONType, default=list)
    baseline_version: Mapped[int] = mapped_column(Integer, default=0)
    resolution_note: Mapped[str] = mapped_column(Text, default="")
    resolved_by: Mapped[str] = mapped_column(String(254), default="")


class ContextDocument(Base):
    """Untrusted application context: manifests, Dockerfiles, configs, docs, existing policies."""
    __tablename__ = "context_documents"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    workload_id: Mapped[str] = mapped_column(ForeignKey("workloads.id"), index=True)
    kind: Mapped[str] = mapped_column(String(20))  # manifest|dockerfile|config|docs|policy
    name: Mapped[str] = mapped_column(String(300))
    content: Mapped[str] = mapped_column(Text)
    sha256: Mapped[str] = mapped_column(String(64))
    extracted: Mapped[dict] = mapped_column(JSONType, default=dict)
    injection_flags: Mapped[list] = mapped_column(JSONType, default=list)
    created_at: Mapped[datetime] = _dt(default=utcnow)


class AIInsight(Base):
    __tablename__ = "ai_insights"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    workload_id: Mapped[str | None] = mapped_column(ForeignKey("workloads.id"), nullable=True, index=True)
    deviation_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    kind: Mapped[str] = mapped_column(String(24))  # app_purpose|behaviour|deviation|recommendation
    source: Mapped[str] = mapped_column(String(16))  # ollama|deterministic
    model: Mapped[str] = mapped_column(String(100), default="")
    summary: Mapped[str] = mapped_column(Text)
    claims: Mapped[list] = mapped_column(JSONType, default=list)  # [{text,status,evidence,confidence}]
    evidence_refs: Mapped[list] = mapped_column(JSONType, default=list)
    validation: Mapped[dict] = mapped_column(JSONType, default=dict)
    status: Mapped[str] = mapped_column(String(16), default="pending")  # pending|acknowledged|dismissed
    created_at: Mapped[datetime] = _dt(default=utcnow)


class Policy(Base):
    __tablename__ = "policies"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    workload_id: Mapped[str] = mapped_column(ForeignKey("workloads.id"), index=True)
    family: Mapped[str] = mapped_column(String(80))  # stable id across versions
    version: Mapped[int] = mapped_column(Integer, default=1)
    name: Mapped[str] = mapped_column(String(200))
    kind: Mapped[str] = mapped_column(String(24))  # rego|tetragon|k8s_security_context|network_policy
    description: Mapped[str] = mapped_column(Text)
    objective: Mapped[str] = mapped_column(Text)
    content: Mapped[str] = mapped_column(Text)
    allowlist: Mapped[dict] = mapped_column(JSONType, default=dict)
    evidence: Mapped[dict] = mapped_column(JSONType, default=dict)
    risk_reduced: Mapped[str] = mapped_column(Text, default="")
    impact: Mapped[str] = mapped_column(Text, default="")
    confidence: Mapped[float] = mapped_column(Float, default=0.0)
    confidence_factors: Mapped[dict] = mapped_column(JSONType, default=dict)
    validation_status: Mapped[str] = mapped_column(String(16), default="unvalidated")
    validation_detail: Mapped[str] = mapped_column(Text, default="")
    # recommended -> simulated -> approved -> exported ; rejected / superseded terminal
    status: Mapped[str] = mapped_column(String(16), default="recommended")
    mode: Mapped[str] = mapped_column(String(10), default="audit")  # audit only until human approval
    weakens: Mapped[bool] = mapped_column(Boolean, default=False)
    diff_from_previous: Mapped[dict] = mapped_column(JSONType, default=dict)
    created_by: Mapped[str] = mapped_column(String(254), default="")
    created_at: Mapped[datetime] = _dt(default=utcnow)
    approved_by: Mapped[str] = mapped_column(String(254), default="")
    approved_at: Mapped[datetime | None] = _dt(nullable=True)


class Simulation(Base):
    __tablename__ = "simulations"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    policy_id: Mapped[str] = mapped_column(ForeignKey("policies.id"), index=True)
    workload_id: Mapped[str] = mapped_column(ForeignKey("workloads.id"))
    created_at: Mapped[datetime] = _dt(default=utcnow)
    created_by: Mapped[str] = mapped_column(String(254), default="")
    engine: Mapped[str] = mapped_column(String(40), default="opa")
    engine_version: Mapped[str] = mapped_column(String(40), default="")
    window_start: Mapped[datetime | None] = _dt(nullable=True)
    window_end: Mapped[datetime | None] = _dt(nullable=True)
    total_events: Mapped[int] = mapped_column(Integer, default=0)
    allowed: Mapped[int] = mapped_column(Integer, default=0)
    blocked: Mapped[int] = mapped_column(Integer, default=0)
    results: Mapped[dict] = mapped_column(JSONType, default=dict)


class AuditLog(Base):
    """Append-only, hash-chained per tenant (tamper-evident)."""
    __tablename__ = "audit_log"
    __table_args__ = (UniqueConstraint("tenant_id", "seq"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    tenant_id: Mapped[str] = mapped_column(ForeignKey("tenants.id"), index=True)
    seq: Mapped[int] = mapped_column(Integer)
    ts: Mapped[datetime] = _dt(default=utcnow)
    actor: Mapped[str] = mapped_column(String(254))
    actor_role: Mapped[str] = mapped_column(String(16), default="")
    action: Mapped[str] = mapped_column(String(64))
    entity_type: Mapped[str] = mapped_column(String(40), default="")
    entity_id: Mapped[str] = mapped_column(String(64), default="")
    detail: Mapped[dict] = mapped_column(JSONType, default=dict)
    prev_hash: Mapped[str] = mapped_column(String(64), default="")
    hash: Mapped[str] = mapped_column(String(64))
