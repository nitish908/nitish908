from __future__ import annotations

import importlib.util
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

os.environ.update({
    "AWBE_DATABASE_URL": os.environ.get("AWBE_TEST_DATABASE_URL", "postgresql+psycopg://awbe:awbe@127.0.0.1:5433/awbe_test"),
    "AWBE_JWT_SECRET": "test-secret-test-secret-test-secret-123456",
    "AWBE_BOOTSTRAP_ADMIN_PASSWORD": "admin-password-for-tests",
    "AWBE_OPA_BIN": os.environ.get("AWBE_OPA_BIN", "/opt/awbe-tools/opa"),
    "AWBE_AI_ENABLED": "false",
    "AWBE_EXPORT_DIR": "/tmp/awbe-test-exports",
    "AWBE_LOGIN_RATE_LIMIT_PER_MIN": "1000",
})
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.collectors.run import event_to_payload  # noqa: E402
from app.collectors.tetragon import parse_line  # noqa: E402
from app.database import session as dbs  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
ANCHOR = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)


def synthetic_events() -> list[dict]:
    spec = importlib.util.spec_from_file_location("gen", ROOT / "scripts" / "generate_sample_events.py")
    gen = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gen)
    gen.build(ANCHOR)
    return gen.events


@pytest.fixture(scope="session")
def client():
    from app.main import app
    engine = dbs.get_engine()
    dbs.Base.metadata.drop_all(engine)
    from app.models import entities  # noqa: F401
    with TestClient(app) as c:
        yield c


def login(client, email="admin@example.com", password="admin-password-for-tests", tenant="default") -> dict:
    r = client.post("/api/v1/auth/login", json={"email": email, "password": password, "tenant": tenant})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


@pytest.fixture(scope="session")
def admin(client):
    return login(client)


def make_user(client, admin, email, role, password="a-long-test-password"):
    r = client.post("/api/v1/users", json={"email": email, "password": password, "role": role}, headers=admin)
    assert r.status_code == 201, r.text
    return login(client, email, password)


@pytest.fixture(scope="session")
def roles(client, admin):
    return {"admin": admin, **{r: make_user(client, admin, f"{r}@example.com", r) for r in ("viewer", "analyst", "approver")}}


@pytest.fixture(scope="session")
def ingest_key(client, admin):
    r = client.post("/api/v1/api-keys", json={"name": "tests"}, headers=admin)
    return r.json()["key"]


@pytest.fixture(scope="session")
def loaded(client, admin, roles, ingest_key):
    """Synthetic scenario ingested through the real ingest API (parser -> API -> baseline -> deviations)."""
    payload = [event_to_payload(parse_line(e, cluster="test")) for e in synthetic_events()]
    for i in range(0, len(payload), 1500):
        r = client.post("/api/v1/ingest/events", json={"events": payload[i:i + 1500]}, headers={"X-AWBE-Key": ingest_key})
        assert r.status_code == 200, r.text
    wls = {w["name"]: w for w in client.get("/api/v1/workloads", headers=admin).json()}
    return wls
