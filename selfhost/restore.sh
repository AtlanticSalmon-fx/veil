#!/bin/sh
# Put a Veil server back to a backup made by backup.sh (docs/self-host.md).
#
#   ./restore.sh backups/veil-20270101-030000.tar.gz
#
# Everything after the backup is lost: new accounts, messages, attachments.
# Devices keep their own copy of the messages they already have. The current
# data is saved first as backups/before-restore-<time>.tar.gz.
set -eu
cd "$(dirname "$0")"
[ $# -eq 1 ] && [ -f "$1" ] || { echo "usage: ./restore.sh <backup.tar.gz>" >&2; exit 2; }
src="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
id=$(docker compose ps -aq veil)
[ -n "$id" ] || { echo "restore.sh: no veil container here (run it next to docker-compose.yml)" >&2; exit 1; }
mkdir -p backups
before="before-restore-$(date -u +%Y%m%d-%H%M%S).tar.gz"
docker compose stop veil
docker run --rm --volumes-from "$id" -v "$(pwd)/backups:/backup" -v "$src:/restore.tar.gz:ro" busybox sh -c \
  "tar czf /backup/$before -C /data . && find /data -mindepth 1 -delete && tar xzf /restore.tar.gz -C /data && chown -R 65532:65532 /data"
docker compose start veil
echo "restore.sh: restored $1 (the data before it is in backups/$before)"
