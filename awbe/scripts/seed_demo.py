#!/usr/bin/env python3
"""Load the synthetic demo scenario through the REAL pipeline: collector -> ingest API -> baseline -> deviations -> AI -> policies.

  python scripts/seed_demo.py --api http://localhost:8000 --email admin@example.com --password '...'
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT.parent / "backend"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="http://localhost:8000")
    ap.add_argument("--email", default="admin@example.com")
    ap.add_argument("--password", required=True)
    ap.add_argument("--tenant", default="default")
    ap.add_argument("--events", default=str(ROOT / "sample_data" / "tetragon-demo-events.ndjson"))
    ap.add_argument("--regenerate", action="store_true", help="regenerate synthetic events anchored at now")
    a = ap.parse_args()
    if a.regenerate or not Path(a.events).exists():
        subprocess.run([sys.executable, str(ROOT / "generate_sample_events.py"), "--out", a.events], check=True)
    c = httpx.Client(base_url=a.api + "/api/v1", timeout=300)
    r = c.post("/auth/login", json={"email": a.email, "password": a.password, "tenant": a.tenant})
    r.raise_for_status()
    c.headers["Authorization"] = f"Bearer {r.json()['access_token']}"
    key = c.post("/api-keys", json={"name": "demo-collector"}).json()["key"]
    print("1/6 replaying Tetragon-format events through the collector ...")
    subprocess.run([sys.executable, "-m", "app.collectors.run", "--api", a.api, "--key", key, "--cluster", "demo-cluster",
                    "--file", a.events, "--batch", "1000"], check=True, cwd=BACKEND, stdout=subprocess.DEVNULL)
    wls = c.get("/workloads").json()
    print(f"2/6 discovered {len(wls)} workloads: " + ", ".join(f"{w['name']}({w['baseline_status']})" for w in wls))
    by_name = {w["name"]: w for w in wls}
    print("3/6 attaching application context documents (untrusted input) ...")
    sd = ROOT / "sample_data"
    api = by_name.get("shop-api")
    if api:
        for kind, name, f in (("manifest", "shop-api.deployment.yaml", "shop-api.deployment.yaml"),
                              ("dockerfile", "shop-api.Dockerfile", "shop-api.Dockerfile"), ("docs", "README.md", "shop-api.README.md")):
            c.post(f"/workloads/{api['id']}/documents", json={"kind": kind, "name": name, "content": (sd / f).read_text()}).raise_for_status()
    print("4/6 AI behaviour analysis + recommendations ...")
    for w in wls:
        c.post(f"/workloads/{w['id']}/insights/behaviour").raise_for_status()
        c.post(f"/workloads/{w['id']}/recommendations/generate").raise_for_status()
    print("5/6 explaining deviations ...")
    for d in c.get("/deviations", params={"status": "unresolved"}).json():
        if d["severity"] in ("high", "critical"):
            c.post(f"/deviations/{d['id']}/explain").raise_for_status()
    print("6/6 generating policy recommendations and simulating them ...")
    for w in wls:
        if w["baseline_status"] == "established":
            g = c.post(f"/workloads/{w['id']}/policies/generate")
            g.raise_for_status()
            for pol in g.json()["created"]:
                c.post(f"/policies/{pol['id']}/simulate").raise_for_status()
    ov = c.get("/dashboard/overview").json()
    print({k: ov[k] for k in ("workloads_total", "baselines_established", "unexplained_behaviours", "pending_recommendations",
                              "policies_awaiting_approval", "events_total", "events_synthetic")})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
