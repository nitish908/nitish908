from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.core.security import ingest_principal
from app.database.session import get_db
from app.models.entities import Workload
from app.services import behaviour, workloads

router = APIRouter(prefix="/ingest")


class WorkloadRefIn(BaseModel):
    cluster: str = Field(max_length=100)
    namespace: str = Field(default="", max_length=100)
    kind: str = Field(max_length=50)
    name: str = Field(min_length=1, max_length=200)
    pod: str = Field(default="", max_length=200)
    container: str = Field(default="", max_length=200)
    image: str = Field(default="", max_length=300)
    labels: dict[str, str] = Field(default_factory=dict)

    @field_validator("labels")
    @classmethod
    def _labels(cls, v):
        if len(v) > 40:
            raise ValueError("too many labels")
        return {k[:63]: str(x)[:63] for k, x in v.items()}


class EventIn(BaseModel):
    ts: datetime
    kind: str = Field(pattern="^(process_exec|file_access|network_connect|syscall)$")
    dedup_key: str = Field(min_length=8, max_length=64)
    workload: WorkloadRefIn
    binary: str = Field(default="", max_length=500)
    args: str = Field(default="", max_length=2000)
    parent_binary: str = Field(default="", max_length=500)
    uid: int | None = None
    path: str = Field(default="", max_length=1000)
    file_op: str = Field(default="", max_length=20)
    dst_ip: str = Field(default="", max_length=64)
    dst_port: int | None = Field(default=None, ge=0, le=65535)
    proto: str = Field(default="", max_length=16)
    syscall: str = Field(default="", max_length=64)
    raw: dict = Field(default_factory=dict)


class EventBatch(BaseModel):
    events: list[EventIn]


@router.post("/events")
def ingest(batch: EventBatch, tenant_id: str = Depends(ingest_principal), db: Session = Depends(get_db),
           s: Settings = Depends(get_settings)):
    if len(batch.events) > s.ingest_batch_max:
        raise HTTPException(413, f"batch too large (max {s.ingest_batch_max})")
    res = workloads.ingest_events(db, tenant_id, [e.model_dump(mode="json") for e in batch.events])
    analysed = []
    for wid in res.pop("workloads"):
        wl = db.get(Workload, wid)
        analysed.append({"workload": wl.name, **behaviour.process_workload(db, wl, s)})
    return {**res, "analysis": analysed}


class DiscoveredWorkload(BaseModel):
    cluster: str
    namespace: str
    kind: str
    name: str
    labels: dict[str, str] = Field(default_factory=dict)
    images: list[str] = Field(default_factory=list)
    pods: list[str] = Field(default_factory=list)
    containers: list[str] = Field(default_factory=list)


@router.post("/workloads")
def ingest_workloads(items: list[DiscoveredWorkload], tenant_id: str = Depends(ingest_principal), db: Session = Depends(get_db)):
    """Kubernetes discovery results (see app/collectors/kubernetes.py)."""
    n = 0
    for it in items[:1000]:
        workloads.upsert_workload(db, tenant_id, it.model_dump(), source="kubernetes")
        n += 1
    return {"upserted": n}
