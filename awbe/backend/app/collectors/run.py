"""Standalone collector process: parse Tetragon JSON events and POST them to the AWBE API.

It is deliberately a separate process from the API/analysis code (collection != analysis) and only
needs an ingest key, so it can run as a DaemonSet-side sidecar with no database access.

  python -m app.collectors.run --api http://localhost:8000 --key $AWBE_INGEST_KEY --file /var/log/tetragon/tetragon.log --follow
  tetra getevents -o json | python -m app.collectors.run --api ... --key ... --stdin
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from collections.abc import Iterable, Iterator

import httpx

from app.collectors import tail
from app.collectors.tetragon import parse_line


def batches(lines: Iterable[str], size: int, cluster: str, flush_s: float = 2.0) -> Iterator[list[dict]]:
    buf: list[dict] = []
    last = time.monotonic()
    for line in lines:
        ev = parse_line(line, cluster=cluster)
        if ev is not None:
            buf.append(event_to_payload(ev))
        if len(buf) >= size or (buf and time.monotonic() - last > flush_s):
            yield buf
            buf, last = [], time.monotonic()
    if buf:
        yield buf


def event_to_payload(ev) -> dict:
    return {
        "ts": ev.ts.isoformat(), "kind": ev.kind, "dedup_key": ev.dedup_key,
        "workload": {"cluster": ev.workload.cluster, "namespace": ev.workload.namespace, "kind": ev.workload.kind,
                     "name": ev.workload.name, "pod": ev.workload.pod, "container": ev.workload.container,
                     "image": ev.workload.image, "labels": ev.workload.labels},
        "binary": ev.binary, "args": ev.args, "parent_binary": ev.parent_binary, "uid": ev.uid, "path": ev.path,
        "file_op": ev.file_op, "dst_ip": ev.dst_ip, "dst_port": ev.dst_port, "proto": ev.proto,
        "syscall": ev.syscall, "raw": ev.raw,
    }


def ship(client: httpx.Client, api: str, key: str, batch: list[dict]) -> dict:
    for attempt in range(5):
        try:
            r = client.post(f"{api}/api/v1/ingest/events", json={"events": batch}, headers={"X-AWBE-Key": key}, timeout=60)
            if r.status_code == 401:
                raise SystemExit("ingest key rejected (401)")
            r.raise_for_status()
            return r.json()
        except httpx.HTTPError as exc:
            time.sleep(min(2**attempt, 15))
            if attempt == 4:
                raise SystemExit(f"giving up shipping batch: {exc}")
    return {}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--api", required=True)
    ap.add_argument("--key", required=True, help="tenant ingest key (never logged)")
    ap.add_argument("--cluster", default="default")
    ap.add_argument("--file")
    ap.add_argument("--stdin", action="store_true")
    ap.add_argument("--follow", action="store_true")
    ap.add_argument("--batch", type=int, default=500)
    a = ap.parse_args(argv)
    if a.stdin:
        lines: Iterable[str] = (l.strip() for l in sys.stdin if l.strip())
    elif a.file:
        lines = tail.follow(a.file, from_start=True) if a.follow else tail.read_existing(a.file)
    else:
        ap.error("need --file or --stdin")
    totals = {"received": 0, "stored": 0, "duplicates": 0}
    with httpx.Client() as client:
        for batch in batches(lines, a.batch, a.cluster):
            res = ship(client, a.api, a.key, batch)
            for k in totals:
                totals[k] += res.get(k, 0)
            print(json.dumps({"shipped": len(batch), **totals}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
