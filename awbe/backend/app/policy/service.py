"""Policy lifecycle: generate -> validate -> simulate -> approve -> export.  Humans gate every transition that matters."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path

import yaml
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.models.entities import BaselineProfile, Policy, Simulation, Workload, utcnow
from app.policy import generator as G
from app.policy.opa import OPA

WEAKEN_KEYS = ("process_exec", "file_access", "network_connect", "writable_dirs")


def validate(kind: str, content: str, opa: OPA) -> tuple[str, str]:
    """Syntactic/structural validation only. Behavioural validation is the simulation."""
    if kind == "rego":
        ok, msg = opa.check(content)
        return ("syntax_ok", "opa check --strict passed") if ok else ("failed", msg)
    try:
        doc = yaml.safe_load(content)
    except yaml.YAMLError as exc:
        return "failed", f"invalid YAML: {exc}"
    if not isinstance(doc, dict) or not all(k in doc for k in ("apiVersion", "kind", "metadata")):
        return "failed", "missing apiVersion/kind/metadata"
    if kind.startswith("tetragon"):
        if not (doc.get("spec") or {}).get("kprobes"):
            return "failed", "TracingPolicy has no kprobes"
        return "syntax_ok", "YAML + TracingPolicy structure ok (not applied to a live Tetragon; validate in staging)"
    if kind == "network_policy" and doc.get("kind") == "NetworkPolicy":
        return "syntax_ok", "YAML + NetworkPolicy structure ok (not applied to a cluster)"
    if kind == "k8s_security_context":
        return "syntax_ok", "YAML structure ok (strategic-merge patch; not applied to a cluster)"
    return "failed", "unrecognised policy structure"


def _weakens(prev: dict, new: dict) -> tuple[bool, dict]:
    a, b = G.allowlist_items(prev.get("allowlist", {})), G.allowlist_items(new.get("allowlist", {}))
    added, removed = sorted(b - a), sorted(a - b)
    weakening = [x for x in added if not x.split(":", 1)[0] in ("run_as_non_root", "read_only_root_fs", "disable_sa_token")]
    for flag in ("run_as_non_root", "read_only_root_fs", "disable_sa_token"):
        if f"{flag}:False" in b and f"{flag}:True" in a:
            weakening.append(f"{flag}: True -> False")
    return bool(weakening), {"added": added[:200], "removed": removed[:200], "weakening": weakening[:200]}


def generate(db: Session, wl: Workload, bp: BaselineProfile, s: Settings, opa: OPA, actor: str) -> list[Policy]:
    out: list[Policy] = []
    for sp in G.build_specs(wl, bp, s):
        spec = {k: v for k, v in sp.allowlist.items()}
        prev = db.scalar(select(Policy).where(Policy.workload_id == wl.id, Policy.family == sp.family,
                                              Policy.status.notin_(["rejected"])).order_by(Policy.version.desc()).limit(1))
        if prev and G.allowlist_items(prev.allowlist.get("allowlist", {})) == G.allowlist_items(spec.get("allowlist", {})) \
                and prev.status != "superseded":
            continue  # nothing changed - do not churn versions
        content = G.render(sp.kind, spec, "audit")
        vs, vd = validate(sp.kind, content, opa)
        rare = sp.evidence.get("excluded_rare", {})
        conf, factors = G.confidence(bp, rare, vs == "syntax_ok")
        weakens, diff = (False, {})
        if prev:
            weakens, diff = _weakens(prev.allowlist, spec)
        pol = Policy(tenant_id=wl.tenant_id, workload_id=wl.id, family=sp.family, version=(prev.version + 1) if prev else 1,
                     name=sp.name, kind=sp.kind, description=sp.description, objective=sp.objective, content=content,
                     allowlist=spec, evidence=sp.evidence, risk_reduced=sp.risk_reduced, impact=sp.impact,
                     confidence=conf, confidence_factors=factors, validation_status=vs, validation_detail=vd,
                     status="recommended", mode="audit", weakens=weakens, diff_from_previous=diff, created_by=actor)
        db.add(pol)
        out.append(pol)
    db.flush()
    return out


def latest_simulation(db: Session, policy: Policy) -> Simulation | None:
    return db.scalar(select(Simulation).where(Simulation.policy_id == policy.id).order_by(Simulation.created_at.desc()).limit(1))


class PolicyStateError(Exception):
    pass


def approve(db: Session, policy: Policy, actor: str, justification: str) -> Policy:
    if policy.status not in ("recommended", "simulated"):
        raise PolicyStateError(f"policy in status '{policy.status}' cannot be approved")
    if policy.validation_status != "syntax_ok":
        raise PolicyStateError("policy failed validation and cannot be approved")
    sim = latest_simulation(db, policy)
    if sim is None:
        raise PolicyStateError("run a simulation before approval")
    if sim.results.get("verdict") != "ready_for_review" and len(justification.strip()) < 10:
        raise PolicyStateError("simulation shows legitimate behaviour would be blocked: a justification (>=10 chars) is required")
    if policy.weakens and len(justification.strip()) < 10:
        raise PolicyStateError("this version widens the allowlist (weakens the policy): a justification (>=10 chars) is required")
    policy.status, policy.approved_by, policy.approved_at = "approved", actor, utcnow()
    for old in db.scalars(select(Policy).where(Policy.workload_id == policy.workload_id, Policy.family == policy.family,
                                               Policy.id != policy.id, Policy.status.in_(["approved", "exported"]))):
        old.status = "superseded"
    db.flush()
    return policy


def export(db: Session, policy: Policy, wl: Workload, s: Settings, actor: str, mode: str) -> dict:
    """Write an approved policy to the export directory for GitOps. This process never touches a cluster."""
    if policy.status not in ("approved", "exported"):
        raise PolicyStateError("only approved policies can be exported")
    if mode not in ("audit", "enforce"):
        raise PolicyStateError("mode must be audit or enforce")
    if mode == "enforce":
        sim = latest_simulation(db, policy)
        if not sim or sim.results.get("verdict") != "ready_for_review":
            raise PolicyStateError("enforce mode requires a clean simulation (no legitimate behaviour blocked)")
        if policy.kind in ("network_policy", "k8s_security_context"):
            pass  # these have a single (enforcing) rendering by nature
    content = G.render(policy.kind, policy.allowlist, mode)
    digest = hashlib.sha256(content.encode()).hexdigest()
    ext = "rego" if policy.kind == "rego" else "yaml"
    base = Path(s.export_dir) / policy.tenant_id / wl.id
    base.mkdir(parents=True, exist_ok=True)
    fname = f"{policy.family}-v{policy.version}.{mode}.{ext}"
    (base / fname).write_text(content)
    manifest = {"policy_id": policy.id, "workload": wl.key, "family": policy.family, "version": policy.version, "mode": mode,
                "kind": policy.kind, "sha256": digest, "approved_by": policy.approved_by,
                "exported_by": actor, "exported_at": utcnow().isoformat(),
                "note": "Apply through your GitOps/CD pipeline. AWBE does not deploy to clusters."}
    (base / (fname + ".manifest.json")).write_text(json.dumps(manifest, indent=2))
    policy.status, policy.mode = "exported", mode
    db.flush()
    return {"path": str(base / fname), "sha256": digest, "mode": mode}
