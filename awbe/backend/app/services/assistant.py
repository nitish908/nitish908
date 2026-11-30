"""AI Security Assistant: retrieval over platform data first, model second.

The answer always has two separately-labelled parts: FACTS (assembled by code from stored evidence) and
HYPOTHESES (rule- or model-generated interpretation). The assistant can *suggest* actions; it cannot perform them.
"""
from __future__ import annotations

import re
from datetime import timedelta

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.ai import analyst
from app.ai.ollama import OllamaClient
from app.core.config import Settings
from app.models.entities import AIInsight, Deviation, Policy, RuntimeEvent, Simulation, Workload, utcnow
from app.services import behaviour as B
from app.services import normalize as N

SCHEMA = {"type": "object", "required": ["answer", "hypotheses"], "properties": {
    "answer": {"type": "string"},
    "hypotheses": {"type": "array", "items": {"type": "object", "required": ["text", "evidence"], "properties": {
        "text": {"type": "string"}, "evidence": {"type": "array", "items": {"type": "string"}}}}}}}


def _pick_workload(db: Session, tenant_id: str, question: str, workload_id: str | None) -> Workload | None:
    if workload_id:
        return db.scalar(select(Workload).where(Workload.id == workload_id, Workload.tenant_id == tenant_id))
    q = question.lower()
    wls = list(db.scalars(select(Workload).where(Workload.tenant_id == tenant_id)))
    for w in sorted(wls, key=lambda w: -len(w.name)):
        if w.name.lower() in q:
            return w
    return None


def _intent(q: str) -> str:
    q = q.lower()
    if re.search(r"unexplained|unknown|suspicious.*(network|connection)|network.*(unexplained|unknown|unseen)", q):
        return "unexplained_network"
    if re.search(r"what (would|will) happen|if i appl|simulat|impact", q):
        return "policy_impact"
    if re.search(r"least[- ]privilege|generate .*policy|create .*policy|write .*policy", q):
        return "least_privilege"
    if re.search(r"what changed|last (24|\d+) ?h|changes|new (process|connection|behaviou?r)", q):
        return "changes"
    if re.search(r"which permission|permissions|what (does|do) .* need|needs?\b", q):
        return "permissions"
    if re.search(r"why .*(execut|run|start|spawn)|why is", q):
        return "why_process"
    if re.search(r"explain .*(event|deviation|alert)|event \d+", q):
        return "explain_event"
    return "overview"


def answer(db: Session, tenant_id: str, question: str, workload_id: str | None, s: Settings, client: OllamaClient | None) -> dict:
    wl = _pick_workload(db, tenant_id, question, workload_id)
    intent = _intent(question)
    facts: list[dict] = []
    evidence_ids: set[str] = set()
    actions: list[dict] = []
    now = utcnow()

    def fact(text, ev):
        facts.append(analyst.claim(text, "fact", ev))
        evidence_ids.update(ev)

    if intent == "unexplained_network":
        devs = list(db.scalars(select(Deviation).where(Deviation.tenant_id == tenant_id, Deviation.kind == "network",
                                                       Deviation.status.in_(["open", "explained"])).order_by(Deviation.last_seen.desc())))
        if not devs:
            fact("No open unexplained network deviations were found.", [])
        names = {w.id: w.name for w in db.scalars(select(Workload).where(Workload.tenant_id == tenant_id))}
        for d in devs[:15]:
            fact(f"{names.get(d.workload_id, '?')}: connection to {d.subject} ({d.severity}) seen {d.count}× since {d.first_seen:%Y-%m-%d %H:%M} UTC — {d.reason}", [f"dev:{d.id}"])
    elif wl is None and intent != "overview":
        fact("I could not tell which workload you mean. Select a workload or mention its name.", [])
    elif intent == "changes" and wl:
        since = now - timedelta(hours=24)
        devs = list(db.scalars(select(Deviation).where(Deviation.workload_id == wl.id, Deviation.last_seen >= since).order_by(Deviation.last_seen.desc())))
        n = db.scalar(select(func.count()).select_from(RuntimeEvent).where(RuntimeEvent.workload_id == wl.id, RuntimeEvent.ts >= since)) or 0
        fact(f"{wl.name}: {n} runtime events in the last 24h; {len(devs)} deviation(s) active in that period.", [])
        if wl.last_seen < since:
            fact(f"Note: the most recent event for this workload is {wl.last_seen:%Y-%m-%d %H:%M} UTC, older than 24h.", [])
        for d in devs[:12]:
            fact(f"{d.kind} deviation '{d.subject}' ({d.severity}, {d.status}): {d.reason}", [f"dev:{d.id}"])
    elif intent in ("permissions", "least_privilege") and wl:
        bp = B.latest_baseline(db, wl)
        if not bp:
            fact("No baseline exists yet; permissions cannot be derived from observed behaviour.", [])
        else:
            f, ev = analyst.workload_facts(db, wl, bp)
            facts += f
            evidence_ids.update(ev)
            pols = list(db.scalars(select(Policy).where(Policy.workload_id == wl.id, Policy.status.notin_(["superseded", "rejected"]))))
            if pols:
                fact("Existing policy recommendations: " + "; ".join(f"{p.name} [{p.status}, confidence {p.confidence:.2f}]" for p in pols), [f"policy:{p.id}" for p in pols])
            actions.append({"type": "generate_policy", "label": "Generate least-privilege policies (recommendation mode)", "workload_id": wl.id,
                            "note": "Requires you to click; policies start in recommendation/audit mode."})
    elif intent == "policy_impact" and wl:
        pols = list(db.scalars(select(Policy).where(Policy.workload_id == wl.id, Policy.status.notin_(["superseded", "rejected"])).order_by(Policy.created_at.desc())))
        sims = {p.id: db.scalar(select(Simulation).where(Simulation.policy_id == p.id).order_by(Simulation.created_at.desc()).limit(1)) for p in pols}
        if not pols:
            fact("No policy exists for this workload yet.", [])
        for p in pols:
            sm = sims.get(p.id)
            if sm:
                r = sm.results
                fact(f"{p.name}: simulation blocked {sm.blocked} of {sm.total_events} replayed events; {len(r['legitimate_at_risk'])} behaviour(s) "
                     f"seen in baseline would be blocked; {len(r['deviations_caught'])} deviation(s) would be caught. Verdict: {r['verdict']}.", [f"policy:{p.id}", f"sim:{sm.id}"])
            else:
                fact(f"{p.name}: not simulated yet — impact is unknown. Run a simulation before approval.", [f"policy:{p.id}"])
    elif intent == "why_process" and wl:
        bp = B.latest_baseline(db, wl)
        m = re.search(r"(/[\w./-]+|\b[\w.-]+\b)\s*\??$", question.strip())
        cand = [b for b in (bp.profile["processes"] if bp else {}) if b in question or N.basename(b) in question.lower().replace("?", "").split()]
        devs = [d for d in db.scalars(select(Deviation).where(Deviation.workload_id == wl.id, Deviation.kind == "process"))
                if d.subject in question or N.basename(d.subject.split(" -> ")[-1]) in question.lower().replace("?", "").split()]
        for b in cand[:3]:
            i = bp.profile["processes"][b]
            fact(f"'{b}' is part of the baseline: executed {i['count']}× (first {i['first'][:16]}, last {i['last'][:16]}), parents {i['parents']}.", [f"proc:{b}"])
        for d in devs[:3]:
            fact(f"'{d.subject}' is NOT in the baseline and is a {d.severity} deviation ({d.rule}): {d.reason}", [f"dev:{d.id}"])
        if not cand and not devs:
            fact(f"I found no process matching your question in {wl.name}'s baseline or deviations.", [])
    elif intent == "explain_event":
        m = re.search(r"(\d+)", question)
        ev = db.scalar(select(RuntimeEvent).where(RuntimeEvent.id == int(m.group(1)), RuntimeEvent.tenant_id == tenant_id)) if m else None
        if ev:
            fact(f"Event {ev.id} ({ev.kind}) at {ev.ts:%Y-%m-%d %H:%M:%S} UTC: binary '{ev.binary}', args '{N.basename(ev.args)[:0]}{ev.args[:160]}', path '{ev.path}', dst '{ev.dst_ip}:{ev.dst_port or ''}'.", [f"event:{ev.id}"])
            d = next((x for x in db.scalars(select(Deviation).where(Deviation.workload_id == ev.workload_id)) if ev.id in (x.evidence_event_ids or [])), None)
            if d:
                fact(f"This event is evidence for deviation '{d.subject}' ({d.severity}): {d.reason}", [f"dev:{d.id}"])
        else:
            fact("Provide an event id (e.g. 'explain event 123') that belongs to your tenant.", [])
    else:  # overview
        total = db.scalar(select(func.count()).select_from(Workload).where(Workload.tenant_id == tenant_id)) or 0
        openn = db.scalar(select(func.count()).select_from(Deviation).where(Deviation.tenant_id == tenant_id, Deviation.status.in_(["open", "explained"]))) or 0
        fact(f"{total} workload(s) discovered; {openn} unresolved deviation(s).", [])
        if wl:
            bp = B.latest_baseline(db, wl)
            f, ev = analyst.workload_facts(db, wl, bp)
            facts += f
            evidence_ids.update(ev)

    # Optional model step: narrates/interprets ONLY the facts. Output validated like all model output.
    hyps: list[dict] = []
    source, narrative = "deterministic", ""
    out, err = analyst._call(client, s, {"question": question, "facts": [f["text"] for f in facts], "evidence_ids": sorted(evidence_ids)},
                             "Answer the user's question using only the facts. Clearly separate interpretation from facts.", SCHEMA)
    if out:
        source = "ollama"
        narrative = analyst.validate_text(out.get("answer"), 1200) or ""
        for h in (out.get("hypotheses") or [])[:5]:
            t = analyst.validate_text(h.get("text") if isinstance(h, dict) else None)
            if t:
                hyps.append(analyst.claim(t, "hypothesis", analyst.validate_evidence(h.get("evidence"), evidence_ids), 0.4, "model"))
    return {"intent": intent, "workload": {"id": wl.id, "name": wl.name} if wl else None, "source": source,
            "model": s.ollama_model if source == "ollama" else "", "narrative": narrative, "facts": facts, "hypotheses": hyps,
            "suggested_actions": actions, "note": err if not out else ""}
