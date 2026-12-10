#!/bin/sh
# Back up a Veil server that runs with docker compose (docs/self-host.md).
#
#   ./backup.sh [folder]      default folder: ./backups; keeps the newest 7
#
# Veil stops for a few seconds so the copy is consistent: the accounts database,
# every group's Durable Object, attachments and avatars are all in the one data
# volume, and they are copied at the same moment. Send the file somewhere else
# (rclone, restic, scp): a backup on the same disk does not survive the disk.
set -eu
cd "$(dirname "$0")"
dir="${1:-backups}"
keep="${VEIL_BACKUP_COPIES:-7}"
mkdir -p "$dir"
id=$(docker compose ps -aq veil)
[ -n "$id" ] || { echo "backup.sh: no veil container here (run it next to docker-compose.yml)" >&2; exit 1; }
file="veil-$(date -u +%Y%m%d-%H%M%S).tar.gz"
docker compose stop veil
trap 'docker compose start veil' EXIT
docker run --rm --volumes-from "$id" -v "$(cd "$dir" && pwd):/backup" busybox \
  tar czf "/backup/$file" -C /data .
trap - EXIT
docker compose start veil
echo "backup.sh: wrote $dir/$file"
ls -1t "$dir"/veil-*.tar.gz | tail -n +"$((keep + 1))" | xargs -r rm --
