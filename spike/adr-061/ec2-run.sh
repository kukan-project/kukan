#!/bin/bash
# On the spike EC2 host (see aurora.sh): fetch the scripts, resolve the cluster's
# connection string into .env.sh, and run a step in the background.
#   ec2-run.sh env            # only refresh scripts and .env.sh
#   ec2-run.sh build [args]   # node units.mjs (args appended) → units.log
#   ec2-run.sh bench [args]   # node bench-units.mjs (args appended) → bench.log
#   ec2-run.sh log            # tail of the latest log
set -euo pipefail
export AWS_REGION="${AWS_REGION:-ap-northeast-1}"
NAME=adr061-spike
cd /opt/spike
account=$(aws sts get-caller-identity --query Account --output text)
aws s3 sync "s3://$NAME-$account/spike" . --exclude 'node_modules/*' >/dev/null
[ -d node_modules ] || npm install --silent
host=$(aws rds describe-db-clusters --db-cluster-identifier $NAME --query 'DBClusters[0].Endpoint' --output text)
secret=$(aws rds describe-db-clusters --db-cluster-identifier $NAME --query 'DBClusters[0].MasterUserSecret.SecretArn' --output text)
pw=$(aws secretsmanager get-secret-value --secret-id "$secret" --query SecretString --output text | jq -r .password)
# PGPASSWORD rather than the URL: the generated password may hold characters a URL would misread
printf "export PGPASSWORD=%q\nexport SPIKE_DATABASE_URL='postgres://postgres@%s:5432/spike'\nexport PGHOST=%s PGUSER=postgres PGDATABASE=spike\n" "$pw" "$host" "$host" > .env.sh
source ./.env.sh
case "${1:-env}" in
  env) psql -c 'select version()' ;;
  build) shift; (nohup setsid node units.mjs "$@" > units.log 2>&1; echo "exit=$?" >> units.log) >/dev/null 2>&1 & echo "building; tail /opt/spike/units.log" ;;
  bench) shift; (nohup setsid node bench-units.mjs "$@" > bench.log 2>&1; echo "exit=$?" >> bench.log) >/dev/null 2>&1 & echo "benchmarking; tail /opt/spike/bench.log" ;;
  log) tail -n 20 "$(ls -t /opt/spike/*.log | head -1)" | tr '\r' '\n' | tail -n 8 ;;
esac
