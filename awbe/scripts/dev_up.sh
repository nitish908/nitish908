#!/usr/bin/env bash
# Start PostgreSQL (local, no Docker), the API and the web console for development. Ctrl-C stops the API/UI.
set -euo pipefail
cd "$(dirname "$0")/.."
./scripts/dev_postgres.sh
export AWBE_DATABASE_URL=${AWBE_DATABASE_URL:-postgresql+psycopg://awbe:awbe@127.0.0.1:5433/awbe}
export AWBE_BOOTSTRAP_ADMIN_PASSWORD=${AWBE_BOOTSTRAP_ADMIN_PASSWORD:?set AWBE_BOOTSTRAP_ADMIN_PASSWORD (min 12 chars)}
export AWBE_OPA_BIN=${AWBE_OPA_BIN:-$(command -v opa || echo /opt/awbe-tools/opa)}
(cd backend && . .venv/bin/activate && uvicorn app.main:app --port 8000) &
API=$!; trap 'kill $API' EXIT
(cd frontend && npx vite --host 127.0.0.1)
