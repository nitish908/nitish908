import hashlib

from sqlalchemy import text

from app.collectors.run import event_to_payload
from app.collectors.tetragon import parse_line
from app.database import session as dbs
from tests.conftest import login, make_user, synthetic_events


def test_health_and_security_headers(client):
    r = client.get("/healthz")
    assert r.status_code == 200 and r.headers["x-content-type-options"] == "nosniff"


def test_auth_required_and_login_failures(client):
    assert client.get("/api/v1/workloads").status_code == 401
    assert client.get("/api/v1/workloads", headers={"Authorization": "Bearer junk"}).status_code == 401
    r = client.post("/api/v1/auth/login", json={"email": "admin@example.com", "password": "wrong", "tenant": "default"})
    assert r.status_code == 401


def test_ingest_requires_valid_key(client, loaded):
    assert client.post("/api/v1/ingest/events", json={"events": []}).status_code == 401
    assert client.post("/api/v1/ingest/events", json={"events": []}, headers={"X-AWBE-Key": "awbe_nope"}).status_code == 401


def test_ingest_validates_input(client, ingest_key):
    bad = {"events": [{"ts": "2026-01-01T00:00:00+00:00", "kind": "rm -rf", "dedup_key": "x" * 12,
                       "workload": {"cluster": "c", "kind": "Deployment", "name": "n"}}]}
    assert client.post("/api/v1/ingest/events", json=bad, headers={"X-AWBE-Key": ingest_key}).status_code == 422


def test_ingest_is_idempotent(client, ingest_key, loaded):
    evs = [event_to_payload(parse_line(e, cluster="test")) for e in synthetic_events()[:50]]
    r = client.post("/api/v1/ingest/events", json={"events": evs}, headers={"X-AWBE-Key": ingest_key}).json()
    assert r["stored"] == 0 and r["duplicates"] == 50


def test_workloads_discovered_with_baselines(loaded):
    assert set(loaded) == {"shop-api", "shop-frontend", "report-generator"}
    assert all(w["baseline_status"] == "established" for w in loaded.values())
    assert loaded["shop-api"]["namespace"] == "shop" and loaded["shop-api"]["kind"] == "Deployment"


def test_deviations_detected_with_expected_severity(client, admin, loaded):
    devs = client.get("/api/v1/deviations", params={"status": "unresolved"}, headers=admin).json()
    api = {(d["kind"], d["subject"]): d for d in devs if d["workload"] == "shop-api"}
    assert api[("process", "/bin/sh")]["severity"] == "high"
    assert api[("network", "185.220.101.45:4444")]["severity"] == "critical"
    assert api[("file", "read /etc/shadow")]["severity"] == "critical"
    assert any(k[0] == "file" and "serviceaccount" in k[1] and v["severity"] == "critical" for k, v in api.items())
    assert api[("network", "169.254.169.254:80")]["severity"] == "high"
    # normal behaviour must not raise deviations: the clean batch workload has none
    assert not [d for d in devs if d["workload"] == "report-generator"]
    # the benign change is still reported (humans decide)
    assert any(d["workload"] == "shop-frontend" and d["subject"] == "10.96.41.2:9000" for d in devs)


def test_baseline_contains_normal_behaviour_only(client, admin, loaded):
    bl = client.get(f"/api/v1/workloads/{loaded['shop-api']['id']}/baseline", headers=admin).json()
    bins = {p["binary"] for p in bl["processes"]}
    assert "/usr/local/bin/python3.11" in bins and "/bin/sh" not in bins
    assert not any(n["ip"] == "185.220.101.45" for n in bl["network"])
    assert bl["status"] == "established"


def test_rbac_matrix(client, roles, loaded):
    wid = loaded["shop-api"]["id"]
    assert client.get("/api/v1/workloads", headers=roles["viewer"]).status_code == 200
    assert client.post(f"/api/v1/workloads/{wid}/policies/generate", headers=roles["viewer"]).status_code == 403
    assert client.get("/api/v1/users", headers=roles["analyst"]).status_code == 403
    assert client.post("/api/v1/api-keys", json={"name": "x"}, headers=roles["approver"]).status_code == 403
    assert client.get("/api/v1/audit/verify", headers=roles["viewer"]).status_code == 403


def test_tenant_isolation(client, admin, loaded):
    from app.core.security import hash_password
    from app.models.entities import Tenant, User
    with dbs.session_scope() as db:
        t = Tenant(slug="other", name="Other")
        db.add(t)
        db.flush()
        db.add(User(tenant_id=t.id, email="boss@other.test", password_hash=hash_password("other-tenant-password"), role="admin"))
    other = login(client, "boss@other.test", "other-tenant-password", "other")
    assert client.get("/api/v1/workloads", headers=other).json() == []
    wid = loaded["shop-api"]["id"]
    for path in (f"/api/v1/workloads/{wid}", f"/api/v1/workloads/{wid}/baseline", f"/api/v1/workloads/{wid}/events"):
        assert client.get(path, headers=other).status_code == 404
    assert client.post(f"/api/v1/workloads/{wid}/policies/generate", headers=other).status_code == 404
    assert client.get("/api/v1/deviations", headers=other).json() == []
    assert client.get("/api/v1/audit", headers=other).json() != client.get("/api/v1/audit", headers=admin).json()
    # admin of tenant A cannot see tenant B's users
    assert "boss@other.test" not in str(client.get("/api/v1/users", headers=admin).json())
    # same email can exist in both tenants (scoped uniqueness)
    assert client.post("/api/v1/users", json={"email": "viewer@example.com", "password": "x" * 14, "role": "viewer"}, headers=other).status_code == 201


def test_accept_requires_approver_and_extends_contract(client, roles, loaded):
    devs = client.get("/api/v1/deviations", params={"workload_id": loaded["shop-frontend"]["id"]}, headers=roles["viewer"]).json()
    d = next(x for x in devs if x["subject"] == "10.96.41.2:9000")
    body = {"action": "accept", "note": "analytics sidecar rollout approved in CHG-123"}
    assert client.post(f"/api/v1/deviations/{d['id']}/resolve", json=body, headers=roles["analyst"]).status_code == 403
    r = client.post(f"/api/v1/deviations/{d['id']}/resolve", json=body, headers=roles["approver"])
    assert r.status_code == 200 and r.json()["status"] == "accepted"
    bl = client.get(f"/api/v1/workloads/{loaded['shop-frontend']['id']}/baseline", headers=roles["viewer"]).json()
    assert "10.96.41.2:9000" in bl["accepted_extensions"]["network"]


def test_audit_chain_verifies_and_detects_tampering(client, roles):
    assert client.get("/api/v1/audit/verify", headers=roles["approver"]).json()["valid"] is True
    with dbs.session_scope() as db:
        db.execute(text("UPDATE audit_log SET detail = '{\"tampered\": true}'::jsonb WHERE seq = 2 AND tenant_id = (SELECT id FROM tenants WHERE slug='default')"))
    res = client.get("/api/v1/audit/verify", headers=roles["approver"]).json()
    assert res["valid"] is False and res["broken_at"] == 2


def test_passwords_hashed_and_keys_hashed(client, roles, ingest_key):
    with dbs.session_scope() as db:
        pw = db.scalar(text("select password_hash from users where email='viewer@example.com' limit 1"))
        kh = db.scalar(text("select key_hash from api_keys limit 1"))
    assert pw.startswith("scrypt$") and "a-long-test-password" not in pw
    assert kh == hashlib.sha256(ingest_key.encode()).hexdigest() and ingest_key not in kh
