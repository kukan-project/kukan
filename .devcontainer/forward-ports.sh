#!/bin/sh
# Put the root compose.yml's services at localhost, on the ports they have on
# the host, so one .env works in both. Each connection looks the name up again:
# a service may start, stop or be recreated at any time. 11434 is an Ollama
# installed on the host (macOS, for its GPU).
set -eu

while read -r port target; do
  socat "TCP-LISTEN:$port,bind=127.0.0.1,fork,reuseaddr" "TCP:$target" &
done <<PORTS
5432 postgres:5432
9000 minio:9000
9200 opensearch:9200
11434 host.docker.internal:11434
11435 ollama:11434
1025 mailpit:1025
8180 keycloak:8080
3310 clamav:3310
PORTS

wait
