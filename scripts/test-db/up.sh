#!/usr/bin/env bash
# Linux/CI counterpart of up.ps1: provisions the same disposable PostgreSQL container (17 by default;
# TEST_DB_IMAGE_TAG=18.7-alpine selects 18 explicitly) with the same
# ownership label, token hash, 127.0.0.1:55432 binding and provisioning marker, so test-support/test-db.js
# verifies it exactly as it verifies the Windows one. Nothing about the safety checks is relaxed.
#
#   scripts/test-db/up.sh --github-env          append the three TEST_* variables to $GITHUB_ENV (CI)
#   scripts/test-db/up.sh --shell-file PATH      write `export` lines to PATH (mode 600); then `source PATH`
#
# The password and token are generated per run, are masked in GitHub logs, and are never printed.
set -euo pipefail

NAME='nursery-test-pg'
PORT=55432
DB='nursery_test_main'
USER_NAME='nursery_test_user'
LABEL_KEY='nursery.shivraj.test-db'
HASH_KEY='nursery.shivraj.test-db.token-sha256'
IMAGE="postgres:${TEST_DB_IMAGE_TAG:-17.12-alpine}"

MODE=''
TARGET=''
while [ $# -gt 0 ]; do
  case "$1" in
    --github-env) MODE='github' ;;
    --shell-file) MODE='file'; shift; TARGET="${1:-}" ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$MODE" ] || { echo "pass --github-env or --shell-file PATH" >&2; exit 2; }
[ "$MODE" != 'github' ] || [ -n "${GITHUB_ENV:-}" ] || { echo "GITHUB_ENV is not set" >&2; exit 2; }
[ "$MODE" != 'file' ] || [ -n "$TARGET" ] || { echo "--shell-file needs a path" >&2; exit 2; }

if ! [[ "${IMAGE#postgres:}" =~ ^(17|18)(\.[0-9]+)?-alpine$ ]]; then
  echo "TEST_DB_IMAGE_TAG must be a PostgreSQL 17 or 18 alpine tag" >&2; exit 2
fi
MAJOR="${IMAGE#postgres:}"; MAJOR="${MAJOR:0:2}"
# PostgreSQL 18 images keep data under /var/lib/postgresql/18/docker, so the in-memory volume sits one level higher.
if [ "$MAJOR" -ge 18 ]; then DATA_MOUNT=/var/lib/postgresql; else DATA_MOUNT=/var/lib/postgresql/data; fi
if [ -n "${TEST_DATABASE_URL:-}" ]; then
  echo "TEST_DATABASE_URL is already set in this environment; run down.sh first" >&2; exit 2
fi

docker version --format '{{.Server.Version}}' >/dev/null
if [ -z "$(docker images -q "$IMAGE")" ]; then docker pull "$IMAGE" >/dev/null; fi

if [ -n "$(docker ps -a --filter "name=^/${NAME}$" -q)" ]; then
  echo "A container named $NAME already exists; it was not touched" >&2; exit 1
fi
if [ -n "$(docker ps -a --filter "publish=${PORT}" -q)" ]; then
  echo "Another container publishes port $PORT; nothing was started" >&2; exit 1
fi
if (exec 3<>"/dev/tcp/127.0.0.1/${PORT}") 2>/dev/null; then
  echo "Port $PORT is already in use on this machine; nothing was started" >&2; exit 1
fi

PASSWORD="$(openssl rand -hex 32)"
TOKEN="$(openssl rand -hex 32)"
TOKEN_HASH="$(printf '%s' "$TOKEN" | sha256sum | cut -d' ' -f1)"
if [ "$MODE" = 'github' ]; then echo "::add-mask::${PASSWORD}"; echo "::add-mask::${TOKEN}"; fi

ID="$(POSTGRES_PASSWORD="$PASSWORD" docker run -d \
  --name "$NAME" \
  --label "${LABEL_KEY}=owner" \
  --label "${HASH_KEY}=${TOKEN_HASH}" \
  -p "127.0.0.1:${PORT}:5432" \
  -e "POSTGRES_USER=${USER_NAME}" \
  -e POSTGRES_PASSWORD \
  -e "POSTGRES_DB=${DB}" \
  --tmpfs "$DATA_MOUNT" \
  "$IMAGE")"
[[ "$ID" =~ ^[0-9a-f]{64}$ ]] || { echo "unexpected container id" >&2; exit 1; }

cleanup_failed() { echo "Provisioning failed; removing only the container this run created" >&2; docker rm -f "$ID" >/dev/null 2>&1 || true; }
trap cleanup_failed ERR

READY=0
for _ in $(seq 1 60); do
  if docker exec "$ID" pg_isready -h 127.0.0.1 -p 5432 -U "$USER_NAME" -d "$DB" >/dev/null 2>&1; then READY=1; break; fi
  sleep 1
done
[ "$READY" = 1 ] || { echo "PostgreSQL did not become ready within 60 seconds" >&2; false; }

VERSION="$(docker exec "$ID" psql -U "$USER_NAME" -d "$DB" -tAc 'SHOW server_version' | head -n1)"
[[ "$VERSION" =~ ^${MAJOR}\. ]] || { echo "Expected PostgreSQL ${MAJOR}, got '$VERSION'" >&2; false; }

docker exec "$ID" psql -U "$USER_NAME" -d "$DB" -v ON_ERROR_STOP=1 -c \
  "CREATE SCHEMA test_harness; CREATE TABLE test_harness.provision (token text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()); INSERT INTO test_harness.provision (token) VALUES ('${TOKEN}');" >/dev/null

URL="postgresql://${USER_NAME}:${PASSWORD}@127.0.0.1:${PORT}/${DB}"
if [ "$MODE" = 'github' ]; then
  { echo "TEST_DATABASE_URL=${URL}"; echo "TEST_DB_TOKEN=${TOKEN}"; echo "TEST_DB_CONTAINER_ID=${ID}"; echo "TEST_DB_PG_MAJOR=${MAJOR}"; } >> "$GITHUB_ENV"
else
  ( umask 077; { echo "export TEST_DATABASE_URL='${URL}'"; echo "export TEST_DB_TOKEN='${TOKEN}'"; echo "export TEST_DB_CONTAINER_ID='${ID}'"; echo "export TEST_DB_PG_MAJOR='${MAJOR}'"; } > "$TARGET" )
fi
trap - ERR
echo "Test database ready: container ${ID:0:12}, PostgreSQL ${VERSION}, 127.0.0.1:${PORT}/${DB}"
