# Quickstart (no Docker required)

Prerequisites: Python 3.11+ (tested 3.13), Node 20+ (tested 22), PostgreSQL 16 binaries, `curl`.

```bash
cd awbe
python3 -m venv backend/.venv && . backend/.venv/bin/activate
pip install -r backend/requirements-dev.txt
./scripts/install_opa.sh                      # real OPA binary -> ./bin/opa  (or put your own `opa` on PATH)
(cd frontend && npm ci)
```

Start PostgreSQL (throw-away local cluster on :5433), the API and the console:

```bash
export AWBE_BOOTSTRAP_ADMIN_PASSWORD='choose-a-long-password'
export AWBE_OPA_BIN="$PWD/bin/opa"
./scripts/dev_up.sh        # API on :8000, console on http://127.0.0.1:5173
```

Load the demo scenario through the real pipeline (new terminal; synthetic Tetragon-format events, see ENVIRONMENT.md):

```bash
. backend/.venv/bin/activate
python scripts/seed_demo.py --password "$AWBE_BOOTSTRAP_ADMIN_PASSWORD" --regenerate
```

Sign in at http://127.0.0.1:5173 as `admin@example.com` (tenant `default`). Suggested walk-through:
1. **Overview**: 3 workloads, baselines established, unexplained behaviours.
2. **Behaviour analysis**: investigate `/bin/sh` in `shop-api` (injected shell -> token read -> metadata and C2 connections).
3. **Policy simulation**: run `shop-api: runtime behaviour contract`; it blocks the intrusion chain and nothing legitimate.
4. **Policy management**: approve (needs the simulation), export in audit mode (file lands in `backend/exports/`).
5. **Behaviour analysis**: accept `shop-frontend -> 10.96.41.2:9000` as legitimate, regenerate its policies and see the new version flagged "widens allowlist".

Tests (real PostgreSQL + real OPA):

```bash
./scripts/dev_postgres.sh && cd backend && AWBE_OPA_BIN=../bin/opa python -m pytest -q
```

## AI (Ollama)
```bash
curl -fsSL https://ollama.com/install.sh | sh && ollama pull llama3.1:8b      # not run in the authoring sandbox
export AWBE_OLLAMA_URL=http://localhost:11434 AWBE_OLLAMA_MODEL=llama3.1:8b
```
Platform configuration shows whether Ollama is reachable and the model is present. Without it every AI feature still works in
deterministic mode and says so.

## Real Tetragon (Linux host with kprobes + BTF, privileged)
```bash
tetragon --export-filename /var/log/tetragon/tetragon.log --tracing-policy integrations/tetragon/awbe-collection-policy.yaml
# Create an ingest key in Platform configuration, then:
python -m app.collectors.run --api http://localhost:8000 --key "$AWBE_INGEST_KEY" --cluster prod-1 --file /var/log/tetragon/tetragon.log --follow
```

## Docker Compose (written, not run by the author)
`cp deployment/docker/.env.example deployment/docker/.env`, edit secrets, then
`docker compose -f deployment/docker/docker-compose.yml --env-file deployment/docker/.env up --build`.

## Production configuration
`AWBE_ENV=production` disables API docs and **requires** `AWBE_JWT_SECRET` (>=32 chars) and `AWBE_BOOTSTRAP_ADMIN_PASSWORD`;
secrets may be supplied as `AWBE_<NAME>_FILE` (mounted secret). Terminate TLS in front of the API.
