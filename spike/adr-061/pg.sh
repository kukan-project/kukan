#!/usr/bin/env bash
# Dedicated PostgreSQL for the spike — never the dev database or the test template.
# Memory is sized like a mid-tier RDS instance (16 GB, shared_buffers 4 GB). The disk is
# whatever backs WSL2 (a SATA HDD on the machine measured): cold reads are slower than Aurora,
# warm reads come from RAM.
set -euo pipefail
NAME=adr061-pg
case "${1:-up}" in
  up)
    docker run -d --name "$NAME" -p 127.0.0.1:5433:5432 --memory=16g --shm-size=2g \
      -e POSTGRES_PASSWORD=spike -e POSTGRES_DB=spike \
      pgvector/pgvector:pg16 \
      -c shared_buffers=4GB -c effective_cache_size=12GB -c work_mem=64MB \
      -c maintenance_work_mem=2GB -c max_parallel_workers_per_gather=2 \
      -c max_wal_size=8GB -c synchronous_commit=off
    ;;
  down) docker rm -f -v "$NAME" ;; # -v: the image declares a data volume
  *) echo "usage: $0 [up|down]" >&2; exit 1 ;;
esac
