from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import Settings, get_settings, opa_engine, owned, workload_of
from app.core.security import Principal, current_principal, require_role
from app.database.session import get_db
from app.models.entities import Policy, Simulation, Workload
from app.policy import service as PS
from app.policy.opa import OPA, OPAError
from app.services import audit, behaviour
from app.simulation import engine as SIM

router = APIRouter()


def pol_out(p: Policy, wname: str = "", full: bool = False) -> dict:
    d = {"id": p.id, "workload_id": p.workload_id, "workload": wname, "family": p.family, "version": p.version, "name": p.name,
         "kind": p.kind, "description": p.description, "objective": p.objective, "risk_reduced": p.risk_reduced, "impact": p.impact,
         "confidence": p.confidence, "confidence_factors": p.confidence_factors, "validation_status": p.validation_status,
         "validation_detail": p.validation_detail, "status": p.status, "mode": p.mode, "weakens": p.weakens,
         "created_by": p.created_by, "created_at": p.created_at, "approved_by": p.approved_by, "approved_at": p.approved_at}
    if full:
        d.update(content=p.content, evidence=p.evidence, diff_from_previous=p.diff_from_previous)
    return d


def sim_out(s: Simulation) -> dict:
    return {"id": s.id, "policy_id": s.policy_id, "workload_id": s.workload_id, "created_at": s.created_at, "created_by": s.created_by,
            "engine": s.engine, "engine_version": s.engine_version, "window_start": s.window_start, "window_end": s.window_end,
            "total_events": s.total_events, "allowed": s.allowed, "blocked": s.blocked, "results": s.results}


@router.get("/policies")
def list_policies(status: str | None = None, workload_id: str | None = None, p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    stmt = select(Policy).where(Policy.tenant_id == p.tenant_id)
    if status == "awaiting_approval":
        stmt = stmt.where(Policy.status.in_(["recommended", "simulated"]))
    elif status:
        stmt = stmt.where(Policy.status == status)
    if workload_id:
        stmt = stmt.where(Policy.workload_id == workload_id)
    names = {w.id: w.name for w in db.scalars(select(Workload).where(Workload.tenant_id == p.tenant_id))}
    return [pol_out(x, names.get(x.workload_id, "")) for x in db.scalars(stmt.order_by(Policy.created_at.desc()).limit(300))]


@router.get("/policies/{pid}")
def get_policy(pid: str, p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    pol = owned(db, Policy, pid, p)
    w = db.get(Workload, pol.workload_id)
    sims = db.scalars(select(Simulation).where(Simulation.policy_id == pol.id).order_by(Simulation.created_at.desc()).limit(10)).all()
    return {**pol_out(pol, w.name, full=True), "simulations": [sim_out(s) for s in sims]}


@router.post("/workloads/{wid}/policies/generate")
def generate(wid: str, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db),
             s: Settings = Depends(get_settings), opa: OPA = Depends(opa_engine)):
    w = workload_of(db, wid, p)
    bp = behaviour.latest_baseline(db, w)
    if not bp or bp.status != "established":
        raise HTTPException(409, "an established baseline is required before policies can be generated")
    pols = PS.generate(db, w, bp, s, opa, p.email)
    for x in pols:
        audit.record(db, p.tenant_id, p.email, "policy.recommend", "policy", x.id,
                     {"name": x.name, "kind": x.kind, "version": x.version, "confidence": x.confidence, "weakens": x.weakens,
                      "validation": x.validation_status, "baseline_version": bp.version, "mode": "audit"}, p.role)
    return {"created": [pol_out(x, w.name) for x in pols], "unchanged": 6 - len(pols)}


@router.post("/policies/{pid}/simulate")
def simulate(pid: str, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db),
             s: Settings = Depends(get_settings), opa: OPA = Depends(opa_engine)):
    pol = owned(db, Policy, pid, p)
    w = db.get(Workload, pol.workload_id)
    bp = behaviour.latest_baseline(db, w)
    if not bp:
        raise HTTPException(409, "no baseline")
    try:
        sim = SIM.run(db, pol, w, bp, opa, p.email, s.rare_min_count)
    except OPAError as exc:
        raise HTTPException(503, f"OPA evaluation failed: {exc}")
    if pol.status == "recommended":
        pol.status = "simulated"
    audit.record(db, p.tenant_id, p.email, "policy.simulate", "policy", pol.id,
                 {"simulation": sim.id, "blocked": sim.blocked, "total": sim.total_events, "verdict": sim.results["verdict"]}, p.role)
    return sim_out(sim)


class ApproveIn(BaseModel):
    justification: str = Field(default="", max_length=1000)


@router.post("/policies/{pid}/approve")
def approve(pid: str, body: ApproveIn, p: Principal = Depends(require_role("approver")), db: Session = Depends(get_db)):
    pol = owned(db, Policy, pid, p)
    try:
        PS.approve(db, pol, p.email, body.justification)
    except PS.PolicyStateError as exc:
        raise HTTPException(409, str(exc))
    audit.record(db, p.tenant_id, p.email, "policy.approve", "policy", pol.id,
                 {"name": pol.name, "version": pol.version, "weakens": pol.weakens, "justification": body.justification}, p.role)
    return pol_out(pol)


@router.post("/policies/{pid}/reject")
def reject(pid: str, body: ApproveIn, p: Principal = Depends(require_role("approver")), db: Session = Depends(get_db)):
    pol = owned(db, Policy, pid, p)
    if pol.status in ("exported", "superseded"):
        raise HTTPException(409, f"cannot reject a policy in status {pol.status}")
    pol.status = "rejected"
    audit.record(db, p.tenant_id, p.email, "policy.reject", "policy", pol.id, {"name": pol.name, "reason": body.justification}, p.role)
    return pol_out(pol)


class ExportIn(BaseModel):
    mode: str = Field(pattern="^(audit|enforce)$")
    confirm: bool = False


@router.post("/policies/{pid}/export")
def export(pid: str, body: ExportIn, p: Principal = Depends(require_role("approver")), db: Session = Depends(get_db),
           s: Settings = Depends(get_settings)):
    """Writes the approved artifact for GitOps. Enforce mode needs explicit confirmation + clean simulation."""
    pol = owned(db, Policy, pid, p)
    if not body.confirm:
        raise HTTPException(400, "explicit confirmation required (confirm=true)")
    w = db.get(Workload, pol.workload_id)
    try:
        res = PS.export(db, pol, w, s, p.email, body.mode)
    except PS.PolicyStateError as exc:
        raise HTTPException(409, str(exc))
    audit.record(db, p.tenant_id, p.email, "policy.export", "policy", pol.id,
                 {"name": pol.name, "version": pol.version, "mode": body.mode, "sha256": res["sha256"], "path": res["path"]}, p.role)
    return {**res, "policy": pol_out(pol)}


@router.get("/simulations")
def list_simulations(limit: int = Query(30, ge=1, le=100), p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    pols = {x.id: x for x in db.scalars(select(Policy).where(Policy.tenant_id == p.tenant_id))}
    names = {w.id: w.name for w in db.scalars(select(Workload).where(Workload.tenant_id == p.tenant_id))}
    rows = db.scalars(select(Simulation).where(Simulation.tenant_id == p.tenant_id).order_by(Simulation.created_at.desc()).limit(limit)).all()
    return [{**sim_out(s), "policy_name": pols[s.policy_id].name if s.policy_id in pols else "", "workload": names.get(s.workload_id, "")} for s in rows]
