#!/usr/bin/env bash
# Start a throw-away local PostgreSQL 16 (no Docker needed). Data lives in $AWBE_PGDATA (default /tmp/awbe-pg).
# Usage: scripts/dev_postgres.sh   -> listens on 127.0.0.1:5433, role awbe/awbe, databases awbe and awbe_test.
set -euo pipefail
PGBIN=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)
DATA=${AWBE_PGDATA:-/tmp/awbe-pg}
PORT=${AWBE_PGPORT:-5433}
RUN="bash -c"
if [ "$(id -u)" = "0" ]; then RUN="su postgres -c"; fi   # postgres refuses to run as root
mkdir -p "$DATA"; [ "$(id -u)" = "0" ] && chown postgres:postgres "$DATA"
if [ ! -f "$DATA/PG_VERSION" ]; then
  $RUN "$PGBIN/initdb -D $DATA -U postgres --auth-local=trust --auth-host=scram-sha-256 -E UTF8 >/dev/null"
fi
if ! $RUN "$PGBIN/pg_ctl -D $DATA status" >/dev/null 2>&1; then
  $RUN "$PGBIN/pg_ctl -D $DATA -o '-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp' -l $DATA/server.log -w start" >/dev/null
fi
psql_() { $RUN "$PGBIN/psql -h /tmp -p $PORT -U postgres -tAc \"$1\""; }
[ "$(psql_ "select 1 from pg_roles where rolname='awbe'")" = "1" ] || psql_ "create role awbe login password 'awbe' createdb"
for db in awbe awbe_test; do
  [ "$(psql_ "select 1 from pg_database where datname='$db'")" = "1" ] || psql_ "create database $db owner awbe"
done
echo "PostgreSQL ready: postgresql+psycopg://awbe:awbe@127.0.0.1:$PORT/awbe  (tests: .../awbe_test)"
