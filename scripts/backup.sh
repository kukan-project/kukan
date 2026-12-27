#!/usr/bin/env bash
# Back up a Docker Compose installation: a pg_dump of every database, then a
# copy of every bucket. Runs while the site does.
#
#   BACKUP_DIR=/srv/kukan-backup scripts/backup.sh --env-file .env --env-file .env.prod
#   BACKUP_DIR=/srv/kukan-backup scripts/backup.sh -f docker/multi-site/compose.shared.yml
#
# Arguments are passed to `docker compose`. Run it as root: the copied files are
# root's. Files are never changed once
# written, so the copy under a month's directory only grows; a new month starts
# a full copy, and the months before the last KEEP_MONTHS (2) go with their
# dumps. That is also when a purged file leaves the backup.
#
# The database goes first: a file it names is then still in the bucket when the
# copy reaches it (a replaced one is kept for an hour at least).
#
# Not included: the env files, and the search index, which is rebuilt. How to
# restore: https://kukan.dev/en/system-admin-guide/backup-restore/
set -euo pipefail
umask 077

: "${BACKUP_DIR:?set BACKUP_DIR to where the backups go}"
KEEP_MONTHS=${KEEP_MONTHS:-2}
[[ $KEEP_MONTHS =~ ^[1-9][0-9]*$ ]] || { echo "error: KEEP_MONTHS must be 1 or more" >&2; exit 1; }
COMPOSE_ARGS=("$@")
compose() { docker compose "${COMPOSE_ARGS[@]}" "$@"; }

# With an external database or storage, the bundled one holds nothing to back
# up. (compose.shared.yml has no web service: its sites use the bundled ones.)
app=$(compose --profile prod config web 2>/dev/null || true)
if grep -E '^ +(POSTGRES_HOST|S3_ENDPOINT): ' <<<"$app" |
  grep -vE 'POSTGRES_HOST: "?(postgres|localhost)"?$|S3_ENDPOINT: "?http://(minio|localhost):[0-9]+"?$' >&2; then
  echo "error: the app uses the services above, not the bundled PostgreSQL and MinIO that this script backs up" >&2
  exit 1
fi

month=$(date +%Y%m)
stamp=$(date +%Y%m%d%H%M%S)
mkdir -p "$BACKUP_DIR/$month/files"
dir=$(cd "$BACKUP_DIR/$month" && pwd)
trap 'rm -f "$dir"/*.part' EXIT

databases=$(compose exec -T postgres sh -c \
  'psql -XAt -U "$POSTGRES_USER" -d postgres -c "SELECT datname FROM pg_database WHERE NOT datistemplate"')
for db in $databases; do
  echo "Dumping $db..."
  compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$0"' "$db" </dev/null >"$dir/$db-$stamp.dump.part"
done

echo "Copying the files..."
compose run --rm --no-deps -T -v "$dir/files:/backup" --entrypoint sh minio-init -c '
  mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null &&
  mc mirror --quiet local/ /backup' </dev/null >/dev/null

# Named .dump only now that the files it points at are copied too
for db in $databases; do
  mv "$dir/$db-$stamp.dump.part" "$dir/$db-$stamp.dump"
done

# Only directories named like a month, the oldest beyond the ones to keep
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '[0-9][0-9][0-9][0-9][0-9][0-9]' |
  sort -r | tail -n "+$((KEEP_MONTHS + 1))" | while read -r old; do
  echo "Removing $old"
  rm -rf "$old"
done
echo "Done: $dir"
