#!/usr/bin/env bash
# Removes the disposable test database container, and only that: it must carry this project's ownership label.
set -euo pipefail
NAME='nursery-test-pg'
LABEL_KEY='nursery.shivraj.test-db'

ID="$(docker ps -a --filter "name=^/${NAME}$" -q)"
if [ -z "$ID" ]; then echo "No $NAME container exists."; exit 0; fi
LABEL="$(docker inspect --format "{{ index .Config.Labels \"${LABEL_KEY}\" }}" "$ID")"
if [ "$LABEL" != 'owner' ]; then
  echo "Container $NAME does not carry the ownership label; it was not removed" >&2; exit 1
fi
docker rm -f "$ID" >/dev/null
echo "Removed $NAME."
