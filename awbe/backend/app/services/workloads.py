"""Workload discovery + event ingest (idempotent via dedup_key)."""
from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from app.models.entities import RuntimeEvent, Workload, utcnow


def upsert_workload(db: Session, tenant_id: str, ref: dict[str, Any], source: str = "tetragon",
                    seen: datetime | None = None) -> Workload:
    key = f"{ref['cluster']}/{ref['namespace']}/{ref['kind']}/{ref['name']}"
    wl = db.scalar(select(Workload).where(Workload.tenant_id == tenant_id, Workload.key == key))
    seen = seen or utcnow()
    if wl is None:
        wl = Workload(tenant_id=tenant_id, key=key, cluster=ref["cluster"], namespace=ref["namespace"],
                      kind=ref["kind"], name=ref["name"], labels={}, images=[], pods=[], containers=[],
                      source=source, first_seen=seen, last_seen=seen)
        db.add(wl)
    if ref.get("labels"):
        wl.labels = {**(wl.labels or {}), **ref["labels"]}
    for field, ref_key in (("images", "image"), ("pods", "pod"), ("containers", "container")):
        val = ref.get(ref_key)
        cur = list(getattr(wl, field) or [])
        vals = ref.get(field) or ([val] if val else [])
        changed = False
        for v in vals:
            if v and v not in cur and len(cur) < 100:
                cur.append(v)
                changed = True
        if changed:
            setattr(wl, field, cur)
    if seen < wl.first_seen:
        wl.first_seen = seen
    if seen > wl.last_seen:
        wl.last_seen = seen
    db.flush()
    return wl


def ingest_events(db: Session, tenant_id: str, events: list[dict]) -> dict:
    stored = dups = 0
    touched: dict[str, Workload] = {}
    cache: dict[tuple, Workload] = {}
    for e in events:
        ts = datetime.fromisoformat(e["ts"])
        wkey = (e["workload"]["cluster"], e["workload"]["namespace"], e["workload"]["kind"], e["workload"]["name"])
        wl = cache.get(wkey)
        if wl is None or e["workload"].get("pod") not in (wl.pods or []):
            wl = cache[wkey] = upsert_workload(db, tenant_id, e["workload"], seen=ts)
        else:
            wl.first_seen, wl.last_seen = min(wl.first_seen, ts), max(wl.last_seen, ts)
        touched[wl.id] = wl
        stmt = pg_insert(RuntimeEvent).values(
            tenant_id=tenant_id, workload_id=wl.id, dedup_key=e["dedup_key"], ts=ts, kind=e["kind"],
            pod=e["workload"].get("pod", ""), container=e["workload"].get("container", ""),
            binary=e.get("binary", ""), args=e.get("args", ""), parent_binary=e.get("parent_binary", ""),
            uid=e.get("uid"), path=e.get("path", ""), file_op=e.get("file_op", ""), dst_ip=e.get("dst_ip", ""),
            dst_port=e.get("dst_port"), proto=e.get("proto", ""), syscall=e.get("syscall", ""), raw=e.get("raw") or {},
        ).on_conflict_do_nothing(index_elements=["tenant_id", "dedup_key"]).returning(RuntimeEvent.id)
        if db.execute(stmt).scalar() is not None:
            stored += 1
        else:
            dups += 1
    for wl in touched.values():
        wl.event_count = db.scalar(select(func.count()).select_from(RuntimeEvent).where(RuntimeEvent.workload_id == wl.id)) or 0
    return {"received": len(events), "stored": stored, "duplicates": dups, "workloads": [w.id for w in touched.values()]}
