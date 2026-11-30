"""Parser for Tetragon's JSON event export (`--export-filename`, `tetra getevents -o json`).

Schema reference: Tetragon `GetEventsResponse` (process_exec / process_exit / process_kprobe ...).
This module is a pure parser: it performs no I/O, so it is safe to unit-test with recorded events.
Everything inside a Tetragon event is treated as untrusted data (argv, file paths, ...).
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime, timezone

MAX_ARGS = 2000
MAX_PATH = 1000

# security_file_permission int_arg is a MAY_* mask
MAY_EXEC, MAY_WRITE, MAY_READ, MAY_APPEND = 1, 2, 4, 8

FILE_FUNCTIONS = {"security_file_permission", "security_file_open", "security_path_truncate",
                  "security_path_unlink", "security_mmap_file", "fd_install"}
NET_FUNCTIONS = {"tcp_connect", "tcp_close", "udp_sendmsg"}


@dataclass
class WorkloadRef:
    cluster: str
    namespace: str
    kind: str
    name: str
    pod: str = ""
    container: str = ""
    image: str = ""
    labels: dict = field(default_factory=dict)

    @property
    def key(self) -> str:
        return f"{self.cluster}/{self.namespace}/{self.kind}/{self.name}"


@dataclass
class NormEvent:
    ts: datetime
    kind: str
    workload: WorkloadRef
    dedup_key: str
    binary: str = ""
    args: str = ""
    parent_binary: str = ""
    uid: int | None = None
    path: str = ""
    file_op: str = ""
    dst_ip: str = ""
    dst_port: int | None = None
    proto: str = ""
    syscall: str = ""
    raw: dict = field(default_factory=dict)


def _clean(s: object, limit: int) -> str:
    # Strip control characters (log injection / terminal escapes); keep printable text.
    text = "".join(ch for ch in str(s or "") if ch == "\t" or ch >= " " and ch != "\x7f")
    return text[:limit]


def parse_time(value: str) -> datetime:
    v = value.strip()
    if v.endswith("Z"):
        v = v[:-1] + "+00:00"
    # Tetragon emits nanoseconds; datetime supports microseconds.
    if "." in v:
        head, rest = v.split(".", 1)
        frac = ""
        i = 0
        while i < len(rest) and rest[i].isdigit():
            frac += rest[i]
            i += 1
        v = f"{head}.{frac[:6].ljust(6, '0')}{rest[i:]}"
    dt = datetime.fromisoformat(v)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _workload_from(process: dict, node: str, cluster: str) -> WorkloadRef:
    pod = process.get("pod") or {}
    if pod.get("name"):
        container = pod.get("container") or {}
        name = pod.get("workload") or _strip_pod_suffix(pod["name"])
        kind = pod.get("workload_kind") or "Pod"
        return WorkloadRef(cluster=cluster, namespace=_clean(pod.get("namespace"), 100), kind=_clean(kind, 50),
                           name=_clean(name, 200), pod=_clean(pod["name"], 200),
                           container=_clean(container.get("name"), 200),
                           image=_clean((container.get("image") or {}).get("name"), 300),
                           labels={_clean(k, 63): _clean(v, 63) for k, v in list((pod.get("pod_labels") or {}).items())[:30]})
    return WorkloadRef(cluster=cluster, namespace="", kind="Host", name=_clean(node or "unknown-host", 200))


def _strip_pod_suffix(pod: str) -> str:
    parts = pod.split("-")
    if len(parts) >= 3 and len(parts[-1]) in (5,) and len(parts[-2]) >= 6:
        return "-".join(parts[:-2])
    if len(parts) >= 2 and len(parts[-1]) in (5,):
        return "-".join(parts[:-1])
    return pod


def _dedup(*parts: object) -> str:
    return hashlib.sha256("|".join(str(p) for p in parts).encode()).hexdigest()[:40]


def _file_op(mask: int | None, function: str) -> str:
    if function in ("security_path_unlink",):
        return "unlink"
    if function == "security_path_truncate":
        return "write"
    if mask is None:
        return "access"
    if mask & (MAY_WRITE | MAY_APPEND):
        return "write"
    if mask & MAY_EXEC:
        return "exec"
    if mask & MAY_READ:
        return "read"
    return "access"


def parse_line(line: str | dict, cluster: str = "default") -> NormEvent | None:
    """Parse one Tetragon JSON event. Returns None for event types we do not model (exit, loader...)."""
    try:
        ev = json.loads(line) if isinstance(line, (str, bytes)) else line
    except (json.JSONDecodeError, TypeError):
        return None
    if not isinstance(ev, dict):
        return None
    node = _clean(ev.get("node_name"), 100)
    time_s = ev.get("time")
    try:
        if "process_exec" in ev:
            body = ev["process_exec"]
            proc, parent = body.get("process") or {}, body.get("parent") or {}
            ts = parse_time(time_s or proc.get("start_time"))
            wl = _workload_from(proc, node, cluster)
            return NormEvent(
                ts=ts, kind="process_exec", workload=wl,
                dedup_key=_dedup("exec", node, proc.get("exec_id"), ts.isoformat()),
                binary=_clean(proc.get("binary"), 500), args=_clean(proc.get("arguments"), MAX_ARGS),
                parent_binary=_clean(parent.get("binary"), 500), uid=proc.get("uid"),
                raw={"exec_id": proc.get("exec_id"), "pid": proc.get("pid"), "flags": proc.get("flags"),
                     "cwd": _clean(proc.get("cwd"), 300), "node": node, "synthetic": bool(ev.get("awbe_synthetic"))})
        if "process_kprobe" in ev:
            body = ev["process_kprobe"]
            proc = body.get("process") or {}
            fn = body.get("function_name", "")
            ts = parse_time(time_s or proc.get("start_time"))
            wl = _workload_from(proc, node, cluster)
            args = body.get("args") or []
            base = dict(ts=ts, workload=wl, binary=_clean(proc.get("binary"), 500), uid=proc.get("uid"),
                        raw={"function": fn, "policy": body.get("policy_name"), "exec_id": proc.get("exec_id"),
                             "node": node, "synthetic": bool(ev.get("awbe_synthetic"))})
            if fn in NET_FUNCTIONS and fn == "tcp_connect":
                sock = next((a["sock_arg"] for a in args if isinstance(a, dict) and "sock_arg" in a), None)
                if not sock:
                    return None
                return NormEvent(kind="network_connect", dst_ip=_clean(sock.get("daddr"), 64),
                                 dst_port=sock.get("dport"), proto=_clean(sock.get("protocol", "tcp"), 16),
                                 dedup_key=_dedup("net", node, proc.get("exec_id"), ts.isoformat(),
                                                  sock.get("daddr"), sock.get("dport"), sock.get("sport")), **base)
            if fn in FILE_FUNCTIONS:
                file_arg = next((a.get("file_arg") or a.get("path_arg") for a in args
                                 if isinstance(a, dict) and ("file_arg" in a or "path_arg" in a)), None)
                if not file_arg:
                    return None
                mask = next((a["int_arg"] for a in args if isinstance(a, dict) and isinstance(a.get("int_arg"), int)), None)
                path = _clean(file_arg.get("path"), MAX_PATH)
                return NormEvent(kind="file_access", path=path, file_op=_file_op(mask, fn),
                                 dedup_key=_dedup("file", node, proc.get("exec_id"), ts.isoformat(), fn, path, mask), **base)
            if fn.startswith(("__x64_sys_", "__arm64_sys_", "sys_")):
                name = fn.split("sys_", 1)[1]
                return NormEvent(kind="syscall", syscall=_clean(name, 64),
                                 dedup_key=_dedup("sys", node, proc.get("exec_id"), ts.isoformat(), fn), **base)
    except (KeyError, ValueError, TypeError, AttributeError):
        return None
    return None
