from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.ai import analyst
from app.api.deps import Settings, get_settings, ollama_client, owned, workload_of
from app.core.security import Principal, current_principal, require_role
from app.database.session import get_db
from app.models.entities import AIInsight, Deviation, Workload
from app.services import assistant, audit, behaviour

router = APIRouter()


def dev_out(d: Deviation, wname: str = "") -> dict:
    return {"id": d.id, "workload_id": d.workload_id, "workload": wname, "kind": d.kind, "subject": d.subject, "rule": d.rule,
            "severity": d.severity, "reason": d.reason, "status": d.status, "first_seen": d.first_seen, "last_seen": d.last_seen,
            "count": d.count, "evidence_event_ids": d.evidence_event_ids, "baseline_version": d.baseline_version,
            "resolution_note": d.resolution_note, "resolved_by": d.resolved_by}


def ins_out(i: AIInsight, wname: str = "") -> dict:
    return {"id": i.id, "workload_id": i.workload_id, "workload": wname, "deviation_id": i.deviation_id, "kind": i.kind,
            "source": i.source, "model": i.model, "summary": i.summary, "claims": i.claims, "evidence_refs": i.evidence_refs,
            "validation": i.validation, "status": i.status, "created_at": i.created_at}


@router.get("/deviations")
def list_deviations(status: str | None = None, severity: str | None = None, kind: str | None = None, workload_id: str | None = None,
                    limit: int = Query(200, ge=1, le=500), p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    stmt = select(Deviation).where(Deviation.tenant_id == p.tenant_id)
    if status == "unresolved":
        stmt = stmt.where(Deviation.status.in_(["open", "explained"]))
    elif status:
        stmt = stmt.where(Deviation.status == status)
    for col, val in ((Deviation.severity, severity), (Deviation.kind, kind), (Deviation.workload_id, workload_id)):
        if val:
            stmt = stmt.where(col == val)
    names = {w.id: w.name for w in db.scalars(select(Workload).where(Workload.tenant_id == p.tenant_id))}
    rows = db.scalars(stmt.order_by(Deviation.last_seen.desc()).limit(limit)).all()
    return [dev_out(d, names.get(d.workload_id, "")) for d in rows]


@router.get("/deviations/{did}")
def get_deviation(did: str, p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    d = owned(db, Deviation, did, p)
    w = db.get(Workload, d.workload_id)
    ins = db.scalars(select(AIInsight).where(AIInsight.deviation_id == d.id).order_by(AIInsight.created_at.desc())).all()
    return {**dev_out(d, w.name), "insights": [ins_out(i, w.name) for i in ins]}


@router.post("/deviations/{did}/explain")
def explain(did: str, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db),
            s: Settings = Depends(get_settings), client=Depends(ollama_client)):
    d = owned(db, Deviation, did, p)
    w = db.get(Workload, d.workload_id)
    ins = analyst.explain_deviation(db, w, d, s, client)
    audit.record(db, p.tenant_id, p.email, "ai.explain_deviation", "deviation", d.id, {"insight": ins.id, "source": ins.source}, p.role)
    return ins_out(ins, w.name)


class ResolveIn(BaseModel):
    action: str = Field(pattern="^(accept|dismiss)$")
    note: str = Field(min_length=5, max_length=1000)


@router.post("/deviations/{did}/resolve")
def resolve(did: str, body: ResolveIn, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db)):
    d = owned(db, Deviation, did, p)
    w = db.get(Workload, d.workload_id)
    if d.kind == "rate" and body.action == "accept":
        raise HTTPException(400, "rate deviations cannot extend the baseline; dismiss instead")
    if body.action == "accept":
        if not p.at_least("approver"):
            raise HTTPException(403, "accepting behaviour as legitimate widens the security contract: requires 'approver'")
        bp = behaviour.accept_deviation(db, w, d, body.note, p.email)
        audit.record(db, p.tenant_id, p.email, "deviation.accept", "deviation", d.id,
                     {"subject": d.subject, "kind": d.kind, "note": body.note, "baseline_version": bp.version,
                      "effect": "baseline contract extended; existing policies are NOT changed until regenerated and approved"}, p.role)
    else:
        d.status, d.resolution_note, d.resolved_by = "dismissed", body.note, p.email
        audit.record(db, p.tenant_id, p.email, "deviation.dismiss", "deviation", d.id, {"subject": d.subject, "note": body.note}, p.role)
    return dev_out(d, w.name)


@router.get("/insights")
def list_insights(kind: str | None = None, status: str | None = None, workload_id: str | None = None,
                  limit: int = Query(100, ge=1, le=300), p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    stmt = select(AIInsight).where(AIInsight.tenant_id == p.tenant_id)
    for col, val in ((AIInsight.kind, kind), (AIInsight.status, status), (AIInsight.workload_id, workload_id)):
        if val:
            stmt = stmt.where(col == val)
    names = {w.id: w.name for w in db.scalars(select(Workload).where(Workload.tenant_id == p.tenant_id))}
    return [ins_out(i, names.get(i.workload_id, "")) for i in db.scalars(stmt.order_by(AIInsight.created_at.desc()).limit(limit))]


@router.post("/workloads/{wid}/insights/behaviour")
def behaviour_insight(wid: str, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db),
                      s: Settings = Depends(get_settings), client=Depends(ollama_client)):
    w = workload_of(db, wid, p)
    ins = analyst.analyze_behaviour(db, w, s, client)
    audit.record(db, p.tenant_id, p.email, "ai.analyze_behaviour", "workload", w.id, {"insight": ins.id, "source": ins.source}, p.role)
    return ins_out(ins, w.name)


@router.post("/workloads/{wid}/recommendations/generate")
def gen_recs(wid: str, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db)):
    w = workload_of(db, wid, p)
    out = analyst.generate_recommendations(db, w)
    audit.record(db, p.tenant_id, p.email, "ai.recommendations", "workload", w.id, {"created": len(out)}, p.role)
    return [ins_out(i, w.name) for i in out]


class InsightStatus(BaseModel):
    status: str = Field(pattern="^(pending|acknowledged|dismissed)$")


@router.post("/insights/{iid}/status")
def set_status(iid: str, body: InsightStatus, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db)):
    i = owned(db, AIInsight, iid, p)
    i.status = body.status
    audit.record(db, p.tenant_id, p.email, "insight.status", "insight", i.id, {"status": body.status, "summary": i.summary[:120]}, p.role)
    return {"id": i.id, "status": i.status}


class AskIn(BaseModel):
    question: str = Field(min_length=3, max_length=1000)
    workload_id: str | None = None


@router.post("/assistant/ask")
def ask(body: AskIn, p: Principal = Depends(require_role("viewer")), db: Session = Depends(get_db),
        s: Settings = Depends(get_settings), client=Depends(ollama_client)):
    res = assistant.answer(db, p.tenant_id, body.question, body.workload_id, s, client)
    audit.record(db, p.tenant_id, p.email, "assistant.ask", "assistant", "", {"question": body.question[:200], "intent": res["intent"], "source": res["source"]}, p.role)
    return res
