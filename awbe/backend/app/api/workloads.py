from __future__ import annotations

from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.api.deps import owned, workload_of
from app.core.config import Settings, get_settings
from app.core.security import Principal, current_principal, require_role
from app.database.session import get_db
from app.models.entities import BaselineProfile, ContextDocument, Deviation, Policy, RuntimeEvent, Workload, utcnow
from app.services import audit, behaviour, context_docs

router = APIRouter()


def wl_out(w: Workload, extra: dict | None = None) -> dict:
    d = {"id": w.id, "key": w.key, "name": w.name, "namespace": w.namespace, "kind": w.kind, "cluster": w.cluster,
         "labels": w.labels, "images": w.images, "pods": w.pods, "containers": w.containers, "source": w.source,
         "first_seen": w.first_seen, "last_seen": w.last_seen, "baseline_status": w.baseline_status, "event_count": w.event_count}
    return {**d, **(extra or {})}


@router.get("/workloads")
def list_workloads(namespace: str | None = None, q: str | None = Query(default=None, max_length=100),
                   p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    stmt = select(Workload).where(Workload.tenant_id == p.tenant_id)
    if namespace:
        stmt = stmt.where(Workload.namespace == namespace)
    if q:
        stmt = stmt.where(Workload.name.ilike(f"%{q}%"))
    rows = db.scalars(stmt.order_by(Workload.namespace, Workload.name)).all()
    open_counts = dict(db.execute(select(Deviation.workload_id, func.count()).where(
        Deviation.tenant_id == p.tenant_id, Deviation.status.in_(["open", "explained"])).group_by(Deviation.workload_id)).all())
    worst = {}
    order = {"low": 1, "medium": 2, "high": 3, "critical": 4}
    for wid, sev in db.execute(select(Deviation.workload_id, Deviation.severity).where(
            Deviation.tenant_id == p.tenant_id, Deviation.status.in_(["open", "explained"]))).all():
        if order[sev] > order.get(worst.get(wid, ""), 0):
            worst[wid] = sev
    return [wl_out(w, {"open_deviations": open_counts.get(w.id, 0), "worst_severity": worst.get(w.id)}) for w in rows]


@router.get("/workloads/{wid}")
def get_workload(wid: str, p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    w = workload_of(db, wid, p)
    bp = behaviour.latest_baseline(db, w)
    counts = dict(db.execute(select(RuntimeEvent.kind, func.count()).where(RuntimeEvent.workload_id == w.id).group_by(RuntimeEvent.kind)).all())
    devs = db.scalar(select(func.count()).select_from(Deviation).where(Deviation.workload_id == w.id, Deviation.status.in_(["open", "explained"]))) or 0
    pols = db.scalar(select(func.count()).select_from(Policy).where(Policy.workload_id == w.id, Policy.status.notin_(["superseded", "rejected"]))) or 0
    return wl_out(w, {"event_counts": counts, "open_deviations": devs, "active_policies": pols,
                      "baseline": _bp_out(bp, summary=True) if bp else None})


def _bp_out(bp: BaselineProfile, summary: bool = False) -> dict:
    d = {"id": bp.id, "version": bp.version, "status": bp.status, "built_at": bp.built_at, "window_start": bp.window_start,
         "window_end": bp.window_end, "event_count": bp.event_count, "accepted_extensions": bp.accepted_extensions}
    d["stats"] = bp.profile["stats"]
    if not summary:
        pr = bp.profile
        d["processes"] = sorted(({"binary": b, "count": i["count"], "parents": i["parents"], "first": i["first"], "last": i["last"],
                                  "arg_samples": i["arg_samples"]} for b, i in pr["processes"].items()), key=lambda x: -x["count"])
        d["files"] = sorted(({"path": f, "count": i["count"], "ops": i["ops"], "binaries": i["binaries"]} for f, i in pr["files"].items()),
                            key=lambda x: -x["count"])[:200]
        d["network"] = sorted(({"destination": k, "ip": i["ip"], "port": i["port"], "public": i["public"], "count": i["count"],
                                "binaries": i["binaries"]} for k, i in pr["network"].items()), key=lambda x: -x["count"])
        d["uids"], d["rates"] = pr["uids"], pr["rates"]
    return d


@router.get("/workloads/{wid}/baseline")
def get_baseline(wid: str, p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    w = workload_of(db, wid, p)
    bp = behaviour.latest_baseline(db, w)
    if not bp:
        raise HTTPException(404, "no baseline yet (still learning)")
    return _bp_out(bp)


class RebuildIn(BaseModel):
    note: str = Field(default="", max_length=500)


@router.post("/workloads/{wid}/analyze")
def analyze(wid: str, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db), s: Settings = Depends(get_settings)):
    w = workload_of(db, wid, p)
    res = behaviour.process_workload(db, w, s)
    audit.record(db, p.tenant_id, p.email, "workload.analyze", "workload", w.id, res, p.role)
    return res


@router.post("/workloads/{wid}/baseline/rebuild")
def rebuild(wid: str, body: RebuildIn, p: Principal = Depends(require_role("approver")), db: Session = Depends(get_db),
            s: Settings = Depends(get_settings)):
    """Re-learn the baseline over the learning window (keeps human-accepted extensions)."""
    w = workload_of(db, wid, p)
    bp = behaviour.build_baseline(db, w, s)
    audit.record(db, p.tenant_id, p.email, "baseline.rebuild", "workload", w.id, {"version": bp.version, "status": bp.status, "note": body.note}, p.role)
    return _bp_out(bp, summary=True)


@router.get("/workloads/{wid}/events")
def events(wid: str, kind: str | None = None, limit: int = Query(100, ge=1, le=500), offset: int = Query(0, ge=0),
           p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    w = workload_of(db, wid, p)
    stmt = select(RuntimeEvent).where(RuntimeEvent.workload_id == w.id)
    if kind:
        stmt = stmt.where(RuntimeEvent.kind == kind)
    rows = db.scalars(stmt.order_by(RuntimeEvent.ts.desc()).limit(limit).offset(offset)).all()
    return [{"id": e.id, "ts": e.ts, "kind": e.kind, "binary": e.binary, "args": e.args, "parent_binary": e.parent_binary, "uid": e.uid,
             "path": e.path, "file_op": e.file_op, "dst": f"{e.dst_ip}:{e.dst_port}" if e.dst_ip else "", "pod": e.pod} for e in rows]


@router.get("/workloads/{wid}/activity")
def activity(wid: str, hours: int = Query(72, ge=1, le=720), p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    w = workload_of(db, wid, p)
    since = utcnow() - timedelta(hours=hours)
    rows = db.execute(text("SELECT date_trunc('hour', ts) h, kind, count(*) FROM runtime_events WHERE workload_id=:w AND ts>=:s GROUP BY 1,2 ORDER BY 1"),
                      {"w": w.id, "s": since}).all()
    return [{"hour": h, "kind": k, "count": c} for h, k, c in rows]


class DocIn(BaseModel):
    kind: str = Field(pattern="^(manifest|dockerfile|config|docs|policy)$")
    name: str = Field(min_length=1, max_length=300)
    content: str = Field(min_length=1, max_length=200_000)


@router.get("/workloads/{wid}/documents")
def docs(wid: str, p: Principal = Depends(current_principal), db: Session = Depends(get_db)):
    w = workload_of(db, wid, p)
    return [{"id": d.id, "kind": d.kind, "name": d.name, "sha256": d.sha256, "extracted": d.extracted,
             "injection_flags": d.injection_flags, "created_at": d.created_at, "bytes": len(d.content)}
            for d in db.scalars(select(ContextDocument).where(ContextDocument.workload_id == w.id))]


@router.post("/workloads/{wid}/documents", status_code=201)
def add_doc(wid: str, body: DocIn, p: Principal = Depends(require_role("analyst")), db: Session = Depends(get_db)):
    w = workload_of(db, wid, p)
    d = context_docs.make_document(p.tenant_id, w.id, body.kind, body.name, body.content)
    db.add(d)
    db.flush()
    audit.record(db, p.tenant_id, p.email, "document.add", "document", d.id,
                 {"kind": d.kind, "name": d.name, "sha256": d.sha256, "injection_flags": len(d.injection_flags)}, p.role)
    return {"id": d.id, "extracted": d.extracted, "injection_flags": d.injection_flags}
