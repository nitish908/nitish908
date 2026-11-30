import json

from app.collectors import kubernetes as kube
from app.collectors.tetragon import parse_line, parse_time
from app.services import normalize as N


def _proc(**kw):
    p = {"exec_id": "abc", "pid": 7, "uid": 0, "binary": "/bin/ls", "arguments": "-la", "pod": {
        "namespace": "ns", "name": "api-6d9f8b7c5-x2k4q", "container": {"name": "c", "image": {"name": "img:1"}},
        "pod_labels": {"app": "api"}, "workload": "api", "workload_kind": "Deployment"}}
    p.update(kw)
    return p


def test_exec_event_parsed_with_k8s_identity():
    ev = parse_line(json.dumps({"process_exec": {"process": _proc(), "parent": {"binary": "/bin/bash"}},
                                "node_name": "n1", "time": "2026-01-02T03:04:05.123456789Z"}), cluster="c1")
    assert ev.kind == "process_exec" and ev.binary == "/bin/ls" and ev.parent_binary == "/bin/bash"
    assert ev.workload.key == "c1/ns/Deployment/api" and ev.workload.image == "img:1"
    assert ev.ts.microsecond == 123456


def test_host_event_without_pod_becomes_host_workload():
    p = _proc()
    del p["pod"]
    ev = parse_line({"process_exec": {"process": p, "parent": {}}, "node_name": "node-9", "time": "2026-01-02T03:04:05Z"})
    assert ev.workload.kind == "Host" and ev.workload.name == "node-9"


def test_file_and_network_kprobes():
    f = parse_line({"process_kprobe": {"process": _proc(), "function_name": "security_file_permission",
                                       "args": [{"file_arg": {"path": "/etc/passwd"}}, {"int_arg": 2}]},
                    "node_name": "n", "time": "2026-01-02T03:04:05Z"})
    assert (f.kind, f.path, f.file_op) == ("file_access", "/etc/passwd", "write")
    n = parse_line({"process_kprobe": {"process": _proc(), "function_name": "tcp_connect",
                                       "args": [{"sock_arg": {"daddr": "1.2.3.4", "dport": 443, "protocol": "IPPROTO_TCP"}}]},
                    "node_name": "n", "time": "2026-01-02T03:04:05Z"})
    assert (n.kind, n.dst_ip, n.dst_port) == ("network_connect", "1.2.3.4", 443)


def test_garbage_and_unknown_events_are_ignored_not_fatal():
    for bad in ("not json", "[]", "{}", json.dumps({"process_exit": {"process": _proc()}, "time": "2026-01-02T03:04:05Z"}),
                json.dumps({"process_exec": {"process": {}}, "time": "garbage"})):
        assert parse_line(bad) is None


def test_untrusted_strings_are_cleaned():
    ev = parse_line({"process_exec": {"process": _proc(arguments="ok\x1b[31m\x00evil\n"), "parent": {}}, "node_name": "n", "time": "2026-01-02T03:04:05Z"})
    assert "\x1b" not in ev.args and "\x00" not in ev.args and "\n" not in ev.args


def test_dedup_key_is_stable():
    line = {"process_exec": {"process": _proc(), "parent": {}}, "node_name": "n", "time": "2026-01-02T03:04:05Z"}
    assert parse_line(line).dedup_key == parse_line(dict(line)).dedup_key


def test_path_normalisation():
    assert N.normalize_path("/tmp/tmpab12cd34") == "/tmp/*"
    assert N.normalize_path("/proc/1234/environ") == "/proc/*/environ"
    assert N.normalize_path("/var/run/secrets/kubernetes.io/serviceaccount/..2026_11_30/token").endswith("/*/token")
    assert N.normalize_path("/app/config/settings.yaml") == "/app/config/settings.yaml"
    assert N.is_sensitive_path(N.normalize_path("/proc/99/environ"))


def test_ip_classification():
    assert N.is_public_ip("185.220.101.45") and not N.is_public_ip("10.96.0.1") and not N.is_public_ip("169.254.169.254")


def test_kubernetes_pod_list_grouping():
    doc = {"items": [{"metadata": {"name": "api-7c9d5f6b8-abcde", "namespace": "shop", "labels": {"app": "api", "pod-template-hash": "x"},
                                   "ownerReferences": [{"kind": "ReplicaSet", "name": "api-7c9d5f6b8", "controller": True}]},
                      "spec": {"containers": [{"name": "api", "image": "img:2"}]}},
                     {"metadata": {"name": "api-7c9d5f6b8-fghij", "namespace": "shop",
                                   "ownerReferences": [{"kind": "ReplicaSet", "name": "api-7c9d5f6b8", "controller": True}]},
                      "spec": {"containers": [{"name": "api", "image": "img:2"}]}}]}
    out = kube.parse_pod_list(doc, "c")
    assert len(out) == 1 and out[0]["key"] == "c/shop/Deployment/api" and len(out[0]["pods"]) == 2
