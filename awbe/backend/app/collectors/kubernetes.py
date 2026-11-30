"""Kubernetes workload discovery via the REST API (in-cluster service account or kubeconfig-less token).

Needs only read access: get/list on pods, deployments, statefulsets, daemonsets, cronjobs (see
deployment/kubernetes/rbac.yaml). Pure parsing is separated from I/O so it is unit-testable.
"""
from __future__ import annotations

from pathlib import Path

import httpx

SA_DIR = Path("/var/run/secrets/kubernetes.io/serviceaccount")


def _owner_workload(pod: dict) -> tuple[str, str]:
    refs = (pod.get("metadata") or {}).get("ownerReferences") or []
    meta_name = pod["metadata"]["name"]
    for r in refs:
        if r.get("controller"):
            kind, name = r["kind"], r["name"]
            if kind == "ReplicaSet":  # Deployment-managed: strip the pod-template-hash
                head, _, tail = name.rpartition("-")
                if head and tail.isalnum():
                    return "Deployment", head
            return kind, name
    return "Pod", meta_name


def parse_pod_list(doc: dict, cluster: str = "default") -> list[dict]:
    """Group pods into workloads: {key,cluster,namespace,kind,name,labels,images,pods,containers}."""
    out: dict[str, dict] = {}
    for pod in doc.get("items", []):
        meta, spec = pod.get("metadata", {}), pod.get("spec", {})
        ns = meta.get("namespace", "default")
        kind, name = _owner_workload(pod)
        key = f"{cluster}/{ns}/{kind}/{name}"
        w = out.setdefault(key, {"key": key, "cluster": cluster, "namespace": ns, "kind": kind, "name": name,
                                 "labels": {}, "images": [], "pods": [], "containers": []})
        w["labels"].update({k: v for k, v in (meta.get("labels") or {}).items() if k != "pod-template-hash"})
        w["pods"].append(meta.get("name"))
        for c in spec.get("containers", []):
            if c["image"] not in w["images"]:
                w["images"].append(c["image"])
            if c["name"] not in w["containers"]:
                w["containers"].append(c["name"])
    return list(out.values())


def fetch_pods(api_server: str, token: str, ca: str | bool = True, timeout: float = 20.0) -> dict:
    with httpx.Client(verify=ca, timeout=timeout, headers={"Authorization": f"Bearer {token}"}) as c:
        r = c.get(f"{api_server}/api/v1/pods")
        r.raise_for_status()
        return r.json()


def in_cluster_discovery(cluster: str = "default") -> list[dict]:
    token = (SA_DIR / "token").read_text().strip()
    return parse_pod_list(fetch_pods("https://kubernetes.default.svc", token, str(SA_DIR / "ca.crt")), cluster)
