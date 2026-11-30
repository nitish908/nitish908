"""Behaviour baseline engine: deterministic profiles, statistical rate checks, deviation detection.

No LLM is involved here. AI only *interprets* the deviations produced by these rules (see app/ai).
"""
from __future__ import annotations

import math
import statistics
from collections import Counter, defaultdict
from datetime import datetime, timedelta

from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.models.entities import BaselineProfile, Deviation, RuntimeEvent, Workload, utcnow
from app.services import normalize as N

SEV_ORDER = {"low": 1, "medium": 2, "high": 3, "critical": 4}


def latest_baseline(db: Session, wl: Workload) -> BaselineProfile | None:
    return db.scalar(select(BaselineProfile).where(BaselineProfile.workload_id == wl.id,
                                                   BaselineProfile.status != "superseded")
                     .order_by(BaselineProfile.version.desc()).limit(1))


def build_profile(db: Session, wl: Workload, start: datetime, end: datetime) -> dict:
    procs: dict[str, dict] = {}
    files: dict[str, dict] = {}
    dirs: dict[str, dict] = {}
    net: dict[str, dict] = {}
    uids: Counter = Counter()
    syscalls: Counter = Counter()
    hourly: dict[str, Counter] = defaultdict(Counter)
    total = 0
    q = select(RuntimeEvent).where(RuntimeEvent.workload_id == wl.id, RuntimeEvent.ts >= start,
                                   RuntimeEvent.ts <= end).order_by(RuntimeEvent.ts)
    for e in db.scalars(q).yield_per(2000):
        total += 1
        hourly[e.kind][e.ts.replace(minute=0, second=0, microsecond=0).isoformat()] += 1
        if e.uid is not None:
            uids[str(e.uid)] += 1
        if e.kind == "process_exec":
            p = procs.setdefault(e.binary, {"count": 0, "first": e.ts.isoformat(), "last": e.ts.isoformat(),
                                            "parents": Counter(), "arg_samples": [], "event_ids": []})
            p["count"] += 1
            p["last"] = e.ts.isoformat()
            p["parents"][e.parent_binary] += 1
            if len(p["arg_samples"]) < 3 and e.args and e.args not in p["arg_samples"]:
                p["arg_samples"].append(e.args[:200])
            if len(p["event_ids"]) < 5:
                p["event_ids"].append(e.id)
        elif e.kind == "file_access":
            np_ = N.normalize_path(e.path)
            f = files.setdefault(np_, {"count": 0, "ops": Counter(), "binaries": Counter(), "event_ids": []})
            f["count"] += 1
            f["ops"][e.file_op] += 1
            f["binaries"][N.basename(e.binary)] += 1
            if len(f["event_ids"]) < 5:
                f["event_ids"].append(e.id)
            d = np_.rsplit("/", 1)[0] or "/"
            dd = dirs.setdefault(d, {"files": set(), "ops": Counter()})
            dd["files"].add(np_)
            dd["ops"][e.file_op] += 1
        elif e.kind == "network_connect":
            k = N.net_key(e.dst_ip, e.dst_port)
            n = net.setdefault(k, {"ip": e.dst_ip, "port": e.dst_port, "public": N.is_public_ip(e.dst_ip),
                                   "count": 0, "binaries": Counter(), "event_ids": []})
            n["count"] += 1
            n["binaries"][N.basename(e.binary)] += 1
            if len(n["event_ids"]) < 5:
                n["event_ids"].append(e.id)
        elif e.kind == "syscall":
            syscalls[e.syscall] += 1

    hours = max(1.0, (end - start).total_seconds() / 3600)
    rates = {}
    for kind, buckets in hourly.items():
        counts = list(buckets.values()) + [0] * max(0, int(hours) - len(buckets))
        rates[kind] = {"mean": statistics.fmean(counts) if counts else 0.0,
                       "std": statistics.pstdev(counts) if len(counts) > 1 else 0.0, "hours": len(counts)}
    for p in procs.values():
        p["parents"] = dict(p["parents"])
    for f in files.values():
        f["ops"], f["binaries"] = dict(f["ops"]), dict(f["binaries"])
    for n in net.values():
        n["binaries"] = dict(n["binaries"])
    return {
        "processes": procs, "files": files,
        "dirs": {d: {"distinct_files": len(v["files"]), "ops": dict(v["ops"])} for d, v in dirs.items()},
        "network": net, "uids": dict(uids), "syscalls": dict(syscalls), "rates": rates,
        "stats": {"events": total, "hours": round(hours, 2), "distinct_processes": len(procs),
                  "distinct_files": len(files), "distinct_destinations": len(net)},
    }


def build_baseline(db: Session, wl: Workload, s: Settings, start: datetime | None = None,
                   end: datetime | None = None, supersede: bool = False) -> BaselineProfile:
    start = start or wl.first_seen
    end = end or (wl.first_seen + timedelta(hours=s.learning_window_hours))
    end = min(end, wl.last_seen)
    profile = build_profile(db, wl, start, end)
    n = profile["stats"]["events"]
    minutes = (end - start).total_seconds() / 60
    status = "established" if n >= s.baseline_min_events and minutes >= s.baseline_min_window_minutes else "learning"
    prev = latest_baseline(db, wl)
    version = (prev.version + 1) if prev else 1
    ext = {}
    if prev:
        prev.status = "superseded"
        ext = prev.accepted_extensions or {}
        db.flush()
    bp = BaselineProfile(tenant_id=wl.tenant_id, workload_id=wl.id, version=version, status=status,
                         window_start=start, window_end=end, event_count=n, profile=profile,
                         accepted_extensions=ext)
    db.add(bp)
    wl.baseline_status = status
    wl.eval_cursor = 0 if status == "established" else wl.eval_cursor
    db.flush()
    return bp


# ---------------------------------------------------------------- deviation detection

def _classify_process(binary: str, bp_uids: dict, uid: int | None) -> tuple[str, str, str]:
    base = N.basename(binary)
    if base in N.SHELLS:
        return "high", "process.unseen.shell", f"Shell '{binary}' executed; never seen during baseline."
    if base in N.NET_TOOLS:
        return "high", "process.unseen.nettool", f"Network utility '{binary}' executed; never seen during baseline."
    if base in N.COMPILERS or base in N.PKG_TOOLS:
        return "high", "process.unseen.buildtool", f"Package manager/compiler '{binary}' executed at runtime; never seen during baseline."
    sev = "medium"
    if uid == 0 and bp_uids and "0" not in bp_uids:
        sev = "high"
    return sev, "process.unseen", f"Process '{binary}' was never executed during the baseline window."


def _classify_file(np_: str, op: str, baseline_files: dict) -> tuple[str, str, str]:
    if N.is_sensitive_path(np_):
        sev = "critical" if "serviceaccount" in np_ or "/shadow" in np_ or "docker.sock" in np_ else "high"
        return sev, "file.unseen.sensitive", f"Sensitive path '{np_}' ({op}) was never accessed during baseline."
    if op == "write" and np_.startswith(("/bin/", "/usr/bin/", "/usr/sbin/", "/sbin/", "/etc/", "/usr/lib/")):
        return "high", "file.unseen.system_write", f"Write to system path '{np_}' never seen during baseline."
    return ("medium" if op == "write" else "low"), "file.unseen", f"Path '{np_}' ({op}) was never accessed during baseline."


def _classify_net(ip: str, port: int | None) -> tuple[str, str, str]:
    if ip in N.METADATA_IPS:
        return "high", "net.unseen.metadata", f"Connection to cloud metadata endpoint {ip}; never seen during baseline."
    if port in N.SUSPICIOUS_PORTS:
        return "critical", "net.unseen.suspicious_port", f"Connection to {ip}:{port} (port commonly used by reverse shells/C2); never seen during baseline."
    if N.is_public_ip(ip):
        return ("high" if port not in (80, 443) else "medium"), "net.unseen.public", f"First outbound connection to public address {ip}:{port}."
    return "medium", "net.unseen.internal", f"First connection to internal address {ip}:{port}."


def _upsert_dev(db: Session, wl: Workload, bp: BaselineProfile, kind: str, subject: str, rule: str, sev: str,
                reason: str, ts: datetime, event_id: int) -> Deviation:
    dev = db.scalar(select(Deviation).where(Deviation.tenant_id == wl.tenant_id, Deviation.workload_id == wl.id,
                                            Deviation.kind == kind, Deviation.subject == subject))
    if dev is None:
        dev = Deviation(tenant_id=wl.tenant_id, workload_id=wl.id, kind=kind, subject=subject[:1000], rule=rule,
                        severity=sev, reason=reason, first_seen=ts, last_seen=ts, count=0, evidence_event_ids=[],
                        baseline_version=bp.version)
        db.add(dev)
    dev.count += 1
    dev.last_seen = max(dev.last_seen, ts)
    dev.first_seen = min(dev.first_seen, ts)
    if event_id not in dev.evidence_event_ids and len(dev.evidence_event_ids) < 10:
        dev.evidence_event_ids = [*dev.evidence_event_ids, event_id]
    return dev


def evaluate(db: Session, wl: Workload, bp: BaselineProfile, s: Settings) -> list[Deviation]:
    prof = bp.profile
    ext = bp.accepted_extensions or {}
    known_procs = set(prof["processes"]) | set(ext.get("processes", []))
    known_files = set(prof["files"]) | set(ext.get("files", []))
    known_net = set(prof["network"]) | set(ext.get("network", []))
    known_net_ips = {v["ip"] for v in prof["network"].values()}
    touched: dict[str, Deviation] = {}
    q = (select(RuntimeEvent).where(RuntimeEvent.workload_id == wl.id, RuntimeEvent.id > wl.eval_cursor,
                                    RuntimeEvent.ts > bp.window_end).order_by(RuntimeEvent.id))
    last_id = wl.eval_cursor
    for e in db.scalars(q).yield_per(2000):
        last_id = max(last_id, e.id)
        dev = None
        if e.kind == "process_exec":
            if e.binary not in known_procs:
                sev, rule, reason = _classify_process(e.binary, prof["uids"], e.uid)
                dev = _upsert_dev(db, wl, bp, "process", e.binary, rule, sev, reason, e.ts, e.id)
            else:
                pinfo = prof["processes"].get(e.binary)
                if pinfo and e.parent_binary and e.parent_binary not in pinfo["parents"] and e.parent_binary not in known_procs:
                    subj = f"{e.parent_binary} -> {e.binary}"
                    dev = _upsert_dev(db, wl, bp, "process", subj, "process.new_parent", "medium",
                                      f"'{e.binary}' normally runs under {sorted(pinfo['parents'])}, now spawned by unknown parent '{e.parent_binary}'.",
                                      e.ts, e.id)
        elif e.kind == "file_access":
            np_ = N.normalize_path(e.path)
            if np_ not in known_files:
                d = np_.rsplit("/", 1)[0] or "/"
                dinfo = prof["dirs"].get(d)
                known_dir = bool(dinfo and dinfo["distinct_files"] >= 5 and e.file_op in dinfo["ops"])
                sensitive = N.is_sensitive_path(np_)
                if sensitive or not known_dir:
                    sev, rule, reason = _classify_file(np_, e.file_op, prof["files"])
                    dev = _upsert_dev(db, wl, bp, "file", f"{e.file_op} {np_}", rule, sev, reason, e.ts, e.id)
        elif e.kind == "network_connect":
            k = N.net_key(e.dst_ip, e.dst_port)
            if k not in known_net:
                sev, rule, reason = _classify_net(e.dst_ip, e.dst_port)
                if e.dst_ip in known_net_ips and rule == "net.unseen.internal":
                    sev, reason = "low", f"Known destination {e.dst_ip} contacted on new port {e.dst_port}."
                dev = _upsert_dev(db, wl, bp, "network", k, rule, sev, reason, e.ts, e.id)
        if dev is not None:
            touched[dev.id or f"{dev.kind}:{dev.subject}"] = dev
    wl.eval_cursor = last_id
    _evaluate_rates(db, wl, bp, s)
    db.flush()
    return list(touched.values())


def _evaluate_rates(db: Session, wl: Workload, bp: BaselineProfile, s: Settings) -> None:
    rows = db.execute(text(
        "SELECT kind, date_trunc('hour', ts) AS h, count(*) FROM runtime_events "
        "WHERE workload_id=:w AND ts > :end GROUP BY 1,2"), {"w": wl.id, "end": bp.window_end}).all()
    for kind, hour, cnt in rows:
        r = bp.profile["rates"].get(kind)
        if not r or hour + timedelta(hours=1) > wl.last_seen:  # skip the still-open hour
            continue
        std = max(r["std"], 1.0)
        z = (cnt - r["mean"]) / std
        if z >= 4 and cnt >= r["mean"] + 10:
            subj = f"{kind} rate {hour.isoformat()}"
            dev = db.scalar(select(Deviation).where(Deviation.workload_id == wl.id, Deviation.kind == "rate",
                                                    Deviation.subject == subj))
            if dev is None:
                db.add(Deviation(tenant_id=wl.tenant_id, workload_id=wl.id, kind="rate", subject=subj,
                                 rule="rate.zscore", severity="medium" if z < 8 else "high", count=int(cnt),
                                 first_seen=hour, last_seen=hour, baseline_version=bp.version, evidence_event_ids=[],
                                 reason=f"{kind} volume {cnt}/h vs baseline mean {r['mean']:.1f}/h (σ={r['std']:.1f}, z={z:.1f})."))


def process_workload(db: Session, wl: Workload, s: Settings) -> dict:
    """Idempotent: build baseline when the learning window has elapsed, then evaluate new events."""
    bp = latest_baseline(db, wl)
    built = False
    if bp is None or bp.status == "learning":
        elapsed = (wl.last_seen - wl.first_seen).total_seconds() / 3600
        if elapsed >= s.learning_window_hours:
            bp = build_baseline(db, wl, s)
            built = True
        else:
            wl.baseline_status = "learning" if wl.event_count else "none"
            return {"baseline": "learning", "built": False, "new_deviations": 0}
    new = evaluate(db, wl, bp, s) if bp.status == "established" else []
    return {"baseline": bp.status, "built": built, "new_deviations": len(new)}


def accept_deviation(db: Session, wl: Workload, dev: Deviation, note: str, actor: str) -> BaselineProfile:
    """Human decision: this behaviour is legitimate. Extends the approved contract (never silent)."""
    bp = latest_baseline(db, wl)
    ext = {k: list(v) for k, v in (bp.accepted_extensions or {}).items()}
    if dev.kind == "process":
        ext.setdefault("processes", []).append(dev.subject.split(" -> ")[-1])
    elif dev.kind == "file":
        ext.setdefault("files", []).append(dev.subject.split(" ", 1)[1])
    elif dev.kind == "network":
        ext.setdefault("network", []).append(dev.subject)
    bp.accepted_extensions = ext
    dev.status, dev.resolution_note, dev.resolved_by = "accepted", note, actor
    db.flush()
    return bp
