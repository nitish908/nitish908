"""Ingest untrusted application context (manifests, Dockerfiles, configs, docs, existing policies)."""
from __future__ import annotations

import hashlib
import re

import yaml

from app.ai.sanitize import redact_secrets, sanitize
from app.models.entities import ContextDocument

HOST_RE = re.compile(r"\b([a-z0-9][a-z0-9-]{1,62}(?:\.[a-z0-9-]{1,63})+)\b", re.I)
WORKLOAD_KINDS = {"Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob", "Pod", "ReplicaSet"}


def _pod_spec(doc: dict) -> dict | None:
    kind = doc.get("kind")
    spec = doc.get("spec") or {}
    if kind == "Pod":
        return spec
    if kind == "CronJob":
        return (((spec.get("jobTemplate") or {}).get("spec") or {}).get("template") or {}).get("spec")
    return (spec.get("template") or {}).get("spec")


def extract_manifest(content: str) -> dict:
    out: dict = {"images": [], "ports": [], "env_names": [], "hostnames": [], "service_account": "",
                 "run_as_non_root": None, "privileged": False, "read_only_root_fs": None,
                 "caps_drop_all": None, "automount_sa_token": None, "kinds": [], "resources_set": False}
    try:
        docs = [d for d in yaml.safe_load_all(content) if isinstance(d, dict)]
    except yaml.YAMLError:
        return {"parse_error": True}
    for doc in docs:
        out["kinds"].append(doc.get("kind"))
        spec = _pod_spec(doc) if doc.get("kind") in WORKLOAD_KINDS else None
        if doc.get("kind") == "ConfigMap":
            for v in (doc.get("data") or {}).values():
                out["hostnames"] += [h.lower() for h in HOST_RE.findall(str(v))][:20]
        if not spec:
            continue
        out["service_account"] = spec.get("serviceAccountName", out["service_account"])
        out["automount_sa_token"] = spec.get("automountServiceAccountToken", out["automount_sa_token"])
        psc = spec.get("securityContext") or {}
        for c in spec.get("containers", []):
            out["images"].append(c.get("image", ""))
            out["ports"] += [p.get("containerPort") for p in c.get("ports", []) if p.get("containerPort")]
            sc = c.get("securityContext") or {}
            out["run_as_non_root"] = bool(sc.get("runAsNonRoot", psc.get("runAsNonRoot", False)))
            out["privileged"] = out["privileged"] or bool(sc.get("privileged"))
            out["read_only_root_fs"] = bool(sc.get("readOnlyRootFilesystem", False))
            out["caps_drop_all"] = "ALL" in ((sc.get("capabilities") or {}).get("drop") or [])
            out["resources_set"] = bool(c.get("resources"))
            for e in c.get("env", []):
                out["env_names"].append(e.get("name", ""))   # names only: values may be secrets
                if e.get("value"):
                    out["hostnames"] += [h.lower() for h in HOST_RE.findall(str(e["value"]))][:5]
    out["hostnames"] = sorted(set(out["hostnames"]))[:30]
    return out


def extract_dockerfile(content: str) -> dict:
    out = {"base_image": "", "user": "", "exposed": [], "cmd": "", "entrypoint": "", "installs_packages": False}
    for raw in content.splitlines():
        line = raw.strip()
        up = line.upper()
        if up.startswith("FROM "):
            out["base_image"] = line.split()[1]
        elif up.startswith("USER "):
            out["user"] = line.split(None, 1)[1]
        elif up.startswith("EXPOSE "):
            out["exposed"] += [int(p.split("/")[0]) for p in line.split()[1:] if p.split("/")[0].isdigit()]
        elif up.startswith("CMD "):
            out["cmd"] = line[4:][:200]
        elif up.startswith("ENTRYPOINT "):
            out["entrypoint"] = line[11:][:200]
        elif up.startswith("RUN ") and re.search(r"\b(apt-get|apk|yum|dnf|pip|npm) (install|add)\b", line):
            out["installs_packages"] = True
    return out


def extract_generic(content: str) -> dict:
    text = content[:20000]
    return {"hostnames": sorted({h.lower() for h in HOST_RE.findall(text)})[:30],
            "mentions": [w for w in ("postgres", "redis", "kafka", "mysql", "mongodb", "s3", "stripe", "smtp", "grpc", "nginx", "cron")
                         if re.search(w, text, re.I)]}


def make_document(tenant_id: str, workload_id: str, kind: str, name: str, content: str) -> ContextDocument:
    content = redact_secrets(content[:200_000])
    if kind == "manifest":
        extracted = extract_manifest(content)
    elif kind == "dockerfile":
        extracted = extract_dockerfile(content)
    else:
        extracted = extract_generic(content)
    _, flags = sanitize(content, limit=10**9)
    return ContextDocument(tenant_id=tenant_id, workload_id=workload_id, kind=kind, name=name[:300],
                           content=content, sha256=hashlib.sha256(content.encode()).hexdigest(),
                           extracted=extracted, injection_flags=flags)
