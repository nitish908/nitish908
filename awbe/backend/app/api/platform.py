from __future__ import annotations

from datetime import timedelta

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.api.deps import Settings, get_settings, ollama_client, opa_engine
from app.core.security import Principal, current_principal, require_role
from app.database.session import get_db
from app.models.entities import AIInsight, AuditLog, BaselineProfile, Deviation, Policy, RuntimeEvent, Simulation, Workload, utcnow
from app.policy.opa import OPA
from app.services import audit

router = APIRouter()


@router.get("/dashboard/overview")
def overview(p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    t = p.tenant_id
    now = utcnow()
    day = now - timedelta(hours=24)

    def count(model, *conds):
        return db.scalar(select(func.count()).select_from(model).where(model.tenant_id == t, *conds)) or 0

    total = count(Workload)
    established = count(Workload, Workload.baseline_status == "established")
    learning = count(Workload, Workload.baseline_status == "learning")
    unresolved = [Deviation.status.in_(["open", "explained"])]
    sev = dict(db.execute(select(Deviation.severity, func.count()).where(Deviation.tenant_id == t, *unresolved).group_by(Deviation.severity)).all())
    names = {w.id: w.name for w in db.scalars(select(Workload).where(Workload.tenant_id == t))}
    sims = db.scalars(select(Simulation).where(Simulation.tenant_id == t).order_by(Simulation.created_at.desc()).limit(5)).all()
    pol_names = {x.id: x.name for x in db.scalars(select(Policy).where(Policy.tenant_id == t))}
    changes = []
    for d in db.scalars(select(Deviation).where(Deviation.tenant_id == t, Deviation.first_seen >= day).order_by(Deviation.first_seen.desc()).limit(12)):
        changes.append({"ts": d.first_seen, "type": "deviation", "severity": d.severity, "workload": names.get(d.workload_id, ""),
                        "workload_id": d.workload_id, "text": f"{d.kind}: {d.subject}"})
    for w in db.scalars(select(Workload).where(Workload.tenant_id == t, Workload.first_seen >= day).limit(10)):
        changes.append({"ts": w.first_seen, "type": "new_workload", "severity": "low", "workload": w.name, "workload_id": w.id, "text": "new workload discovered"})
    for bp in db.scalars(select(BaselineProfile).where(BaselineProfile.tenant_id == t, BaselineProfile.built_at >= day).limit(10)):
        changes.append({"ts": bp.built_at, "type": "baseline", "severity": "low", "workload": names.get(bp.workload_id, ""),
                        "workload_id": bp.workload_id, "text": f"baseline v{bp.version} {bp.status}"})
    changes.sort(key=lambda c: c["ts"], reverse=True)
    hourly = db.execute(text("SELECT date_trunc('hour', ts) h, count(*) FROM runtime_events WHERE tenant_id=:t AND ts>=:s GROUP BY 1 ORDER BY 1"),
                        {"t": t, "s": now - timedelta(hours=72)}).all()
    synthetic = db.scalar(text("SELECT count(*) FROM runtime_events WHERE tenant_id=:t AND raw->>'synthetic'='true'"), {"t": t}) or 0
    total_events = count(RuntimeEvent)
    return {
        "workloads_total": total, "baselines_established": established, "baselines_learning": learning,
        "unexplained_behaviours": sum(sev.values()), "deviations_by_severity": sev,
        "pending_recommendations": count(AIInsight, AIInsight.kind == "recommendation", AIInsight.status == "pending"),
        "policies_awaiting_approval": count(Policy, Policy.status.in_(["recommended", "simulated"])),
        "policies_approved": count(Policy, Policy.status.in_(["approved", "exported"])),
        "recent_simulations": [{"id": s.id, "policy": pol_names.get(s.policy_id, ""), "workload": names.get(s.workload_id, ""), "created_at": s.created_at,
                                "total": s.total_events, "blocked": s.blocked, "verdict": s.results.get("verdict"),
                                "legit_at_risk": len(s.results.get("legitimate_at_risk", [])), "caught": len(s.results.get("deviations_caught", []))} for s in sims],
        "recent_changes": changes[:15],
        "events_per_hour": [{"hour": h, "count": c} for h, c in hourly],
        "events_total": total_events, "events_synthetic": synthetic,
    }


@router.get("/audit")
def audit_list(limit: int = Query(100, ge=1, le=500), offset: int = Query(0, ge=0), action: str | None = None,
               p: Principal = Depends(require_role("viewer")), db: Session = Depends(get_db)):
    stmt = select(AuditLog).where(AuditLog.tenant_id == p.tenant_id)
    if action:
        stmt = stmt.where(AuditLog.action.like(f"{action}%"))
    rows = db.scalars(stmt.order_by(AuditLog.seq.desc()).limit(limit).offset(offset)).all()
    return [{"seq": r.seq, "ts": r.ts, "actor": r.actor, "role": r.actor_role, "action": r.action, "entity_type": r.entity_type,
             "entity_id": r.entity_id, "detail": r.detail, "hash": r.hash[:16]} for r in rows]


@router.get("/audit/verify")
def audit_verify(p: Principal = Depends(require_role("approver")), db: Session = Depends(get_db)):
    return audit.verify_chain(db, p.tenant_id)


@router.get("/platform/status")
def platform_status(p: Principal = Depends(current_principal), db: Session = Depends(get_db), s: Settings = Depends(get_settings),
                    client=Depends(ollama_client), opa: OPA = Depends(opa_engine)):
    ol = client.status() if client else None
    last = db.scalar(select(func.max(RuntimeEvent.ts)).where(RuntimeEvent.tenant_id == p.tenant_id))
    total = db.scalar(select(func.count()).select_from(RuntimeEvent).where(RuntimeEvent.tenant_id == p.tenant_id)) or 0
    synth = db.scalar(text("SELECT count(*) FROM runtime_events WHERE tenant_id=:t AND raw->>'synthetic'='true'"), {"t": p.tenant_id}) or 0
    return {
        "ollama": ({"enabled": True, "url": s.ollama_url, "model": s.ollama_model, "reachable": ol.reachable, "model_present": ol.model_present,
                    "models": ol.models, "error": ol.error} if ol else {"enabled": False}),
        "opa": {"available": opa.available(), "version": opa.version()},
        "database": {"server_version": db.scalar(text("show server_version"))},
        "tetragon": {"mode": "json-export ingest via collector (app.collectors.run)", "last_event_at": last, "events_total": total,
                     "events_synthetic_fixture": synth, "events_real": total - synth,
                     "note": "Events flagged synthetic come from the bundled demo generator, not from a live Tetragon agent."},
        "thresholds": {"learning_window_hours": s.learning_window_hours, "baseline_min_events": s.baseline_min_events,
                       "baseline_min_window_minutes": s.baseline_min_window_minutes, "rare_min_count": s.rare_min_count},
        "enforcement": {"backend": "export-only (GitOps)", "export_dir": s.export_dir,
                        "note": "AWBE never applies policies to a cluster. Approved policies are written as files for your CD pipeline."},
        "environment": s.env,
    }
