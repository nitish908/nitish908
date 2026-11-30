"""Policy simulation: replay historical events against a candidate policy using the real OPA engine.

Events are grouped by (kind, key, op, path, uid) so OPA evaluates each distinct behaviour once; counts are
re-attached afterwards. Nothing here deploys or enforces anything.
"""
from __future__ import annotations

import json
from collections import OrderedDict
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.entities import BaselineProfile, Deviation, Policy, RuntimeEvent, Simulation, Workload
from app.policy.generator import _rego_str
from app.policy.opa import OPA
from app.services import normalize as N

ENFORCED = {"rego": ["process_exec", "file_access", "network_connect"], "tetragon_exec": ["process_exec"],
            "tetragon_network": ["network_connect"], "network_policy": ["network_connect"], "tetragon_file": ["file_access"],
            "k8s_security_context": ["process_exec", "file_access"]}


def event_input(e: RuntimeEvent) -> dict | None:
    if e.kind == "process_exec":
        return {"kind": e.kind, "key": e.binary, "op": "exec", "norm_path": "", "uid": e.uid}
    if e.kind == "file_access":
        np_ = N.normalize_path(e.path)
        return {"kind": e.kind, "key": f"{e.file_op}:{np_}", "op": e.file_op, "norm_path": np_, "uid": e.uid}
    if e.kind == "network_connect":
        return {"kind": e.kind, "key": N.net_key(e.dst_ip, e.dst_port), "op": "connect", "norm_path": "", "uid": e.uid}
    return None


def sim_rego(policy: Policy) -> str:
    a = policy.allowlist.get("allowlist", {})
    def sset(items): return "{" + ", ".join(_rego_str(i) for i in items) + "}"
    if policy.kind == "k8s_security_context":
        wd = "[" + ", ".join(_rego_str(d.rstrip("/") + "/") for d in a.get("writable_dirs", [])) + "]"
        return f'''package awbe.sim

run_as_non_root := {json.dumps(bool(a.get("run_as_non_root")))}
read_only := {json.dumps(bool(a.get("read_only_root_fs")))}
disable_sa := {json.dumps(bool(a.get("disable_sa_token")))}
writable := {wd}

deny(e) if {{
	run_as_non_root
	e.uid == 0
}}

deny(e) if {{
	read_only
	e.kind == "file_access"
	e.op == "write"
	not under_writable(e.norm_path)
}}

deny(e) if {{
	disable_sa
	e.kind == "file_access"
	startswith(e.norm_path, "/var/run/secrets/kubernetes.io/serviceaccount")
}}

under_writable(p) if {{
	some w in writable
	startswith(p, w)
}}

default allow_event(_) := true

allow_event(e) := false if deny(e)

decisions := [{{"i": i, "allow": allow_event(e)}} | some i, e in input.events]
'''
    cats = ENFORCED[policy.kind]
    if policy.kind == "tetragon_file":
        # Sensitive-path guard: deny any access under the listed prefixes.
        sp = "[" + ", ".join(_rego_str(p) for p in a.get("sensitive_paths", [])) + "]"
        return f'''package awbe.sim

sensitive := {sp}

deny(e) if {{
	e.kind == "file_access"
	some p in sensitive
	startswith(e.norm_path, p)
}}

default allow_event(_) := true

allow_event(e) := false if deny(e)

decisions := [{{"i": i, "allow": allow_event(e)}} | some i, e in input.events]
'''
    allowed = ",\n\t".join(f'{_rego_str(c)}: {sset(a.get(c, []))}' for c in cats)
    prefixes = "[" + ", ".join(f'{{"op": {_rego_str(p["op"])}, "prefix": {_rego_str(p["prefix"])}}}' for p in a.get("file_prefixes", [])) + "]" if "file_access" in cats else "[]"
    return f'''package awbe.sim

allowed := {{
	{allowed},
}}

file_prefixes := {prefixes}

default allow_event(_) := false

allow_event(e) if e.key in allowed[e.kind]

allow_event(e) if {{
	e.kind == "file_access"
	some p in file_prefixes
	p.op == e.op
	startswith(e.norm_path, p.prefix)
}}

allow_event(e) if not allowed[e.kind]

decisions := [{{"i": i, "allow": allow_event(e)}} | some i, e in input.events]
'''


def run(db: Session, policy: Policy, wl: Workload, bp: BaselineProfile, opa: OPA, actor: str,
        rare_min: int = 3) -> Simulation:
    groups: OrderedDict[tuple, dict] = OrderedDict()
    q = select(RuntimeEvent).where(RuntimeEvent.workload_id == wl.id).order_by(RuntimeEvent.ts)
    first_ts = last_ts = None
    total = 0
    for e in db.scalars(q).yield_per(5000):
        inp = event_input(e)
        if inp is None:
            continue
        total += 1
        first_ts = first_ts or e.ts
        last_ts = e.ts
        k = (inp["kind"], inp["key"], inp["op"], inp["norm_path"], inp["uid"])
        g = groups.get(k)
        if g is None:
            g = groups[k] = {"input": inp, "base": 0, "after": 0, "ids": [], "first": e.ts, "last": e.ts}
        g["base" if e.ts <= bp.window_end else "after"] += 1
        g["last"] = e.ts
        if len(g["ids"]) < 3:
            g["ids"].append(e.id)
    rego = sim_rego(policy)
    keys = list(groups)
    decisions = opa.eval(rego, {"events": [groups[k]["input"] for k in keys]}, "data.awbe.sim.decisions") if keys else []
    allow = {d["i"]: d["allow"] for d in decisions}

    prof = bp.profile
    baseline_keys = {("process_exec", b) for b, i in prof["processes"].items()}
    baseline_keys |= {("file_access", f"{op}:{f}") for f, i in prof["files"].items() for op in i["ops"]}
    baseline_keys |= {("network_connect", k) for k in prof["network"]}
    devs = list(db.scalars(select(Deviation).where(Deviation.workload_id == wl.id)))
    dev_subjects = {(d.kind, d.subject) for d in devs}

    agg = {"base": [0, 0], "after": [0, 0]}  # [allowed, blocked]
    blocked_rows, legit, caught, deps = [], [], [], []
    for idx, k in enumerate(keys):
        g, ok = groups[k], allow.get(idx, True)
        for phase in ("base", "after"):
            agg[phase][0 if ok else 1] += g[phase]
        if ok:
            continue
        kind, key = k[0], k[1]
        in_base = (kind, key) in baseline_keys
        bkey = {"process_exec": "process", "file_access": "file", "network_connect": "network"}[kind]
        subj = key if kind != "file_access" else key.replace(":", " ", 1)
        row = {"kind": kind, "key": key, "count_baseline_window": g["base"], "count_after_baseline": g["after"],
               "first_seen": g["first"].isoformat(), "last_seen": g["last"].isoformat(), "sample_event_ids": g["ids"],
               "seen_in_baseline": in_base, "matches_open_deviation": (bkey, subj) in dev_subjects}
        blocked_rows.append(row)
        if g["base"] > 0:
            legit.append({**row, "why": "Observed during the baseline window - blocking it would affect normal operation"
                          + (f" (rare: <{rare_min} occurrences, excluded from policy)" if in_base else "")})
        elif g["after"] > 0 and row["matches_open_deviation"]:
            caught.append(row)
        if kind == "network_connect":
            ip, _, port = key.rpartition(":")
            if g["base"] > 0:
                deps.append({"destination": key, "service": _svc(port), "count": g["base"], "impact": "Connectivity to this dependency would break"})
    blocked_rows.sort(key=lambda r: -(r["count_baseline_window"] + r["count_after_baseline"]))
    needs = []
    hours = prof["stats"]["hours"]
    if hours < 168:
        needs.append(f"Baseline covers {hours}h (<7 days): weekly/monthly jobs (cron, backups, certificate rotation) may be missing.")
    if bp.event_count < 500:
        needs.append(f"Only {bp.event_count} baseline events; behaviour coverage may be incomplete.")
    for r in legit:
        needs.append(f"Test '{r['key']}' ({r['kind']}): blocked but seen {r['count_baseline_window']}× in baseline.")
    unreviewed = [r for r in blocked_rows if r["count_after_baseline"] and not r["matches_open_deviation"] and not r["seen_in_baseline"]]
    for r in unreviewed[:5]:
        needs.append(f"New behaviour '{r['key']}' occurred after the baseline and would be blocked; confirm it is not legitimate.")
    verdict = "ready_for_review" if not legit else "would_break_legitimate_behaviour"
    results = {
        "policy_kind": policy.kind, "categories": ENFORCED[policy.kind],
        "baseline_window": {"events": sum(agg["base"]), "allowed": agg["base"][0], "blocked": agg["base"][1]},
        "after_baseline": {"events": sum(agg["after"]), "allowed": agg["after"][0], "blocked": agg["after"][1]},
        "would_block": blocked_rows[:100], "legitimate_at_risk": legit[:50], "deviations_caught": caught[:50],
        "dependencies_affected": deps[:30], "needs_further_testing": needs[:30], "verdict": verdict,
        "distinct_behaviours_evaluated": len(keys),
        "notes": ["Simulation evaluates the policy's allowlist semantics with OPA over recorded events; it does not exercise a live "
                  "Tetragon/Kubernetes data plane. Validate in audit mode in staging before enforcement."],
    }
    sim = Simulation(tenant_id=policy.tenant_id, policy_id=policy.id, workload_id=wl.id, created_by=actor, engine="opa",
                     engine_version=opa.version(), window_start=first_ts, window_end=last_ts, total_events=total,
                     allowed=agg["base"][0] + agg["after"][0], blocked=agg["base"][1] + agg["after"][1], results=results)
    db.add(sim)
    db.flush()
    return sim


def _svc(port: str) -> str:
    from app.ai.analyst import KNOWN_PORTS
    return KNOWN_PORTS.get(int(port), "") if port.isdigit() else ""
