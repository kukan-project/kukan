#!/usr/bin/env bash
# Move a Docker Compose PostgreSQL from 16 to 18: dump every database and role
# from the 16 server, restore them into the 18 server's own volume, and name 18
# in the env file. The 16 volume is left as it was, so setting POSTGRES_VERSION
# back to 16 returns to the data as of the dump.
#
#   scripts/upgrade-postgres.sh                                              # compose.yml
#   scripts/upgrade-postgres.sh -f docker/multi-site/compose.shared.yml      # multi-site
#
# Arguments are passed to `docker compose`. The env file updated is the .env in
# the project directory (the first -f file's directory, or the current one);
# ENV_FILE overrides it. Stop whatever else writes to the database first: the
# dev server (pnpm dev), or each site's web and worker on multi-site.
set -euo pipefail

FROM=16
TO=18
COMPOSE_ARGS=("$@")

compose() { docker compose "${COMPOSE_ARGS[@]}" "$@"; }
at() {
  local version=$1
  shift
  POSTGRES_VERSION=$version compose "$@"
}
fail() {
  echo "error: $*" >&2
  exit 1
}

project_dir=.
for ((i = 0; i < ${#COMPOSE_ARGS[@]}; i++)); do
  if [[ ${COMPOSE_ARGS[i]} == -f || ${COMPOSE_ARGS[i]} == --file ]]; then
    project_dir=$(dirname "${COMPOSE_ARGS[i + 1]}")
    break
  fi
done
env_file=${ENV_FILE:-$project_dir/.env}

current=${POSTGRES_VERSION:-}
if [[ -z $current && -f $env_file ]]; then
  current=$(sed -n 's/^POSTGRES_VERSION=//p' "$env_file" | tail -n 1)
fi
# Unset: an installation from before the setting, which runs 16
current=${current:-$FROM}
[[ $current == "$TO" ]] && fail "POSTGRES_VERSION is already $TO ($env_file)"
[[ $current == "$FROM" ]] || fail "POSTGRES_VERSION is $current; this script moves $FROM to $TO"

project=$(at "$FROM" config | awk '/^name:/ { print $2; exit }')
# A volume left by an earlier attempt would take the restore on top of its data
if docker volume inspect "${project}_pgdata$TO" >/dev/null 2>&1; then
  fail "the volume ${project}_pgdata$TO already exists. Remove it after checking" \
    "(docker volume rm ${project}_pgdata$TO) and run this again"
fi
dump="postgres-$FROM-$(date +%Y%m%d%H%M%S).sql"

cat <<EOF
Upgrading PostgreSQL $FROM → $TO for the Compose project "$project".
  dump file:   $dump (holds every database, including password hashes)
  env file:    $env_file
  old volume:  ${project}_pgdata (kept)
Stop everything outside this project that writes to the database first
(pnpm dev, or each site's web and worker on multi-site).
EOF
read -r -p "Continue? [y/N] " answer
[[ $answer == y || $answer == Y ]] || exit 1

running=$(at "$FROM" ps --services --status running | grep -vx postgres || true)
if [[ -n $running ]]; then
  echo "Stopping: $(echo "$running" | tr '\n' ' ')"
  # shellcheck disable=SC2086 # one service name per word
  at "$FROM" stop $running
fi

echo "Dumping from PostgreSQL $FROM..."
at "$FROM" up -d --wait postgres
(
  umask 077
  at "$FROM" exec -T postgres sh -c 'pg_dumpall -U "$POSTGRES_USER"' >"$dump"
)
at "$FROM" stop postgres
at "$FROM" rm -f postgres

echo "Restoring into PostgreSQL $TO (no progress shown; index builds can take minutes)..."
at "$TO" up -d --wait postgres
errors=$(at "$TO" exec -T postgres sh -c 'psql -Xq -U "$POSTGRES_USER" -d postgres 2>&1 >/dev/null' <"$dump")
# The new server already has the bootstrap role and database the image creates
unexpected=$(echo "$errors" | grep 'ERROR' | grep -v -E 'role ".*" already exists|database ".*" already exists' || true)
if [[ -n $unexpected ]]; then
  echo "$unexpected" >&2
  at "$TO" stop postgres
  at "$TO" rm -f postgres
  # shellcheck disable=SC2086
  at "$FROM" up -d postgres $running
  fail "the restore reported the errors above, so PostgreSQL $FROM is back as it was." \
    "Remove ${project}_pgdata$TO before trying again"
fi

echo "Collecting planner statistics..."
at "$TO" exec -T postgres sh -c 'vacuumdb -U "$POSTGRES_USER" --all --analyze-in-stages --quiet'

if [[ -f $env_file ]] && grep -q '^POSTGRES_VERSION=' "$env_file"; then
  sed -i.bak "s/^POSTGRES_VERSION=.*/POSTGRES_VERSION=$TO/" "$env_file" && rm -f "$env_file.bak"
else
  # Appended to a last line without its newline, it would join that line
  if [[ -s $env_file && -n $(tail -c 1 "$env_file") ]]; then
    echo >>"$env_file"
  fi
  echo "POSTGRES_VERSION=$TO" >>"$env_file"
fi

if [[ -n $running ]]; then
  # shellcheck disable=SC2086
  at "$TO" up -d $running
fi

cat <<EOF
Done: PostgreSQL $TO is running, and $env_file names POSTGRES_VERSION=$TO.
  Back to $FROM: set POSTGRES_VERSION=$FROM and run docker compose up -d
    (changes made on $TO are not in the $FROM data).
  Once satisfied, remove the $FROM data and the dump:
    docker volume rm ${project}_pgdata && rm $dump
EOF
