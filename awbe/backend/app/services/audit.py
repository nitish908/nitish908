"""Tamper-evident audit trail: each row hashes the previous row's hash."""
from __future__ import annotations

import hashlib
import json

from datetime import timezone

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app.models.entities import AuditLog, utcnow


def _iso(ts) -> str:
    return ts.astimezone(timezone.utc).isoformat()


def _digest(prev: str, tenant_id: str, seq: int, ts: str, actor: str, action: str, etype: str, eid: str, detail: dict) -> str:
    body = json.dumps([prev, tenant_id, seq, ts, actor, action, etype, eid, detail], sort_keys=True, default=str)
    return hashlib.sha256(body.encode()).hexdigest()


def record(db: Session, tenant_id: str, actor: str, action: str, entity_type: str = "", entity_id: str = "",
           detail: dict | None = None, role: str = "") -> AuditLog:
    detail = detail or {}
    # Serialize appends per tenant so the chain stays linear.
    db.execute(text("SELECT pg_advisory_xact_lock(hashtext(:k))"), {"k": f"audit:{tenant_id}"})
    last = db.scalar(select(AuditLog).where(AuditLog.tenant_id == tenant_id).order_by(AuditLog.seq.desc()).limit(1))
    seq = (last.seq + 1) if last else 1
    prev = last.hash if last else ""
    ts = utcnow()
    row = AuditLog(tenant_id=tenant_id, seq=seq, ts=ts, actor=actor, actor_role=role, action=action,
                   entity_type=entity_type, entity_id=str(entity_id), detail=detail, prev_hash=prev,
                   hash=_digest(prev, tenant_id, seq, _iso(ts), actor, action, entity_type, str(entity_id), detail))
    db.add(row)
    db.flush()
    return row


def verify_chain(db: Session, tenant_id: str) -> dict:
    rows = db.scalars(select(AuditLog).where(AuditLog.tenant_id == tenant_id).order_by(AuditLog.seq)).all()
    prev = ""
    for r in rows:
        expect = _digest(prev, tenant_id, r.seq, _iso(r.ts), r.actor, r.action, r.entity_type, r.entity_id, r.detail)
        if r.prev_hash != prev or r.hash != expect:
            return {"valid": False, "checked": r.seq, "broken_at": r.seq}
        prev = r.hash
    return {"valid": True, "checked": len(rows), "broken_at": None}
