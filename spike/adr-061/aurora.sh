#!/usr/bin/env bash
# A temporary Aurora Serverless v2 cluster and a small EC2 in the same VPC, for
# ADR-061 stage 0: the three-layer shape measured where the buffer cache is the
# ACU's and a cold page is a network read. Synthetic data only. Everything is
# tagged kukan:spike=adr-061 and `down` removes it all.
#
#   AWS_PROFILE=... spike/adr-061/aurora.sh up      # create (cluster ~10 min, instance ~10 min more)
#   AWS_PROFILE=... spike/adr-061/aurora.sh status  # endpoints, states, how to connect
#   AWS_PROFILE=... spike/adr-061/aurora.sh sync    # copy this directory to the EC2's bucket again
#   AWS_PROFILE=... spike/adr-061/aurora.sh down    # delete everything (no final snapshot)
#
# On the EC2 (aws ssm start-session --target <instance id>):
#   sudo -iu ec2-user /opt/spike/pull.sh build --workers 4   # fetch scripts, then units.mjs in the background
#   sudo -iu ec2-user /opt/spike/pull.sh bench               # bench-units.mjs; `log` tails the latest log
set -euo pipefail
export AWS_REGION="${AWS_REGION:-ap-northeast-1}"
NAME=adr061-spike
TAG="Key=kukan:spike,Value=adr-061"
ENGINE_VERSION="${ENGINE_VERSION:-16.15}"
MAX_ACU="${MAX_ACU:-8}"
INSTANCE_TYPE="${INSTANCE_TYPE:-t4g.medium}"
HERE=$(cd "$(dirname "$0")" && pwd)
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET="$NAME-$ACCOUNT"
VPC=$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)
SUBNETS=$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC" --query 'Subnets[].SubnetId' --output text)

sg_id() { aws ec2 describe-security-groups --filters "Name=group-name,Values=$1" "Name=vpc-id,Values=$VPC" --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null; }
ec2_id() { aws ec2 describe-instances --filters "Name=tag:Name,Values=$NAME" Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[].Instances[0].InstanceId' --output text; }

up() {
  # Security groups: the EC2 has no inbound (SSM only); the DB takes 5432 from the EC2 only
  local ec2sg dbsg
  ec2sg=$(sg_id "$NAME-ec2"); [ "$ec2sg" = None ] && ec2sg=$(aws ec2 create-security-group --group-name "$NAME-ec2" --description "ADR-061 spike EC2" --vpc-id "$VPC" --tag-specifications "ResourceType=security-group,Tags=[{$TAG}]" --query GroupId --output text)
  dbsg=$(sg_id "$NAME-db"); [ "$dbsg" = None ] && dbsg=$(aws ec2 create-security-group --group-name "$NAME-db" --description "ADR-061 spike DB" --vpc-id "$VPC" --tag-specifications "ResourceType=security-group,Tags=[{$TAG}]" --query GroupId --output text)
  aws ec2 authorize-security-group-ingress --group-id "$dbsg" --protocol tcp --port 5432 --source-group "$ec2sg" >/dev/null 2>&1 || true

  aws rds describe-db-subnet-groups --db-subnet-group-name "$NAME" >/dev/null 2>&1 ||
    aws rds create-db-subnet-group --db-subnet-group-name "$NAME" --db-subnet-group-description "ADR-061 spike" --subnet-ids $SUBNETS --tags "$TAG" >/dev/null
  # track_io_timing so EXPLAIN (ANALYZE, BUFFERS) reports read time on Aurora storage
  aws rds describe-db-cluster-parameter-groups --db-cluster-parameter-group-name "$NAME" >/dev/null 2>&1 || {
    aws rds create-db-cluster-parameter-group --db-cluster-parameter-group-name "$NAME" --db-parameter-group-family "aurora-postgresql${ENGINE_VERSION%%.*}" --description "ADR-061 spike" --tags "$TAG" >/dev/null
    aws rds modify-db-cluster-parameter-group --db-cluster-parameter-group-name "$NAME" --parameters "ParameterName=track_io_timing,ParameterValue=1,ApplyMethod=immediate" >/dev/null
  }
  aws rds describe-db-clusters --db-cluster-identifier "$NAME" >/dev/null 2>&1 ||
    aws rds create-db-cluster --db-cluster-identifier "$NAME" --engine aurora-postgresql --engine-version "$ENGINE_VERSION" \
      --master-username postgres --manage-master-user-password --database-name spike \
      --db-subnet-group-name "$NAME" --vpc-security-group-ids "$dbsg" --db-cluster-parameter-group-name "$NAME" \
      --serverless-v2-scaling-configuration "MinCapacity=0.5,MaxCapacity=$MAX_ACU" \
      --storage-type aurora --backup-retention-period 1 --no-deletion-protection --tags "$TAG" >/dev/null
  aws rds describe-db-instances --db-instance-identifier "$NAME-1" >/dev/null 2>&1 ||
    aws rds create-db-instance --db-instance-identifier "$NAME-1" --db-cluster-identifier "$NAME" --db-instance-class db.serverless \
      --engine aurora-postgresql --enable-performance-insights --performance-insights-retention-period 7 --tags "$TAG" >/dev/null

  # The EC2's role: SSM, the cluster's secret, the scripts' bucket
  # The managed secret is named rds!cluster-<id> and may not exist yet; the condition limits it to this cluster's
  local secret="arn:aws:secretsmanager:$AWS_REGION:$ACCOUNT:secret:rds!cluster-*"
  aws iam get-role --role-name "$NAME-ec2" >/dev/null 2>&1 || {
    aws iam create-role --role-name "$NAME-ec2" --tags "$TAG" --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
    aws iam attach-role-policy --role-name "$NAME-ec2" --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
    aws iam put-role-policy --role-name "$NAME-ec2" --policy-name spike --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[
      {\"Effect\":\"Allow\",\"Action\":\"secretsmanager:GetSecretValue\",\"Resource\":\"$secret\",\"Condition\":{\"StringEquals\":{\"aws:ResourceTag/aws:rds:primaryDBClusterArn\":\"arn:aws:rds:$AWS_REGION:$ACCOUNT:cluster:$NAME\"}}},
      {\"Effect\":\"Allow\",\"Action\":\"rds:DescribeDBClusters\",\"Resource\":\"*\"},
      {\"Effect\":\"Allow\",\"Action\":[\"s3:ListBucket\",\"s3:GetObject\"],\"Resource\":[\"arn:aws:s3:::$BUCKET\",\"arn:aws:s3:::$BUCKET/*\"]}]}"
    aws iam create-instance-profile --instance-profile-name "$NAME-ec2" >/dev/null
    aws iam add-role-to-instance-profile --instance-profile-name "$NAME-ec2" --role-name "$NAME-ec2"
    sleep 10 # the profile takes a moment to become usable
  }
  aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1 ||
    aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=$AWS_REGION" >/dev/null
  sync

  [ "$(ec2_id)" != "" ] && [ "$(ec2_id)" != None ] || {
    local ami
    ami=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text)
    aws ec2 run-instances --image-id "$ami" --instance-type "$INSTANCE_TYPE" --subnet-id "$(echo $SUBNETS | awk '{print $1}')" \
      --security-group-ids "$ec2sg" --iam-instance-profile "Name=$NAME-ec2" --associate-public-ip-address \
      --block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=30,VolumeType=gp3}' \
      --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME},{$TAG}]" \
      --user-data "$(user_data)" --query 'Instances[0].InstanceId' --output text
  }
  status
}

user_data() {
  cat <<EOF
#!/bin/bash
dnf install -y nodejs22 npm postgresql16 jq >/var/log/spike-setup.log 2>&1
mkdir -p /opt/spike && chown ec2-user:ec2-user /opt/spike
cat > /opt/spike/pull.sh <<'PULL'
#!/bin/bash
# Fetch ec2-run.sh from the bucket and hand over to it (env | build | bench | log).
set -e
export AWS_REGION=$AWS_REGION
aws s3 cp "s3://$BUCKET/spike/ec2-run.sh" /opt/spike/ec2-run.sh --quiet && chmod +x /opt/spike/ec2-run.sh
exec /opt/spike/ec2-run.sh "\$@"
PULL
chmod +x /opt/spike/pull.sh; chown ec2-user:ec2-user /opt/spike/pull.sh
EOF
}

sync() {
  aws s3 sync "$HERE" "s3://$BUCKET/spike" --exclude 'node_modules/*' --exclude 'results*' --exclude '.env.sh' --delete >/dev/null
}

status() {
  aws rds describe-db-clusters --db-cluster-identifier "$NAME" --query 'DBClusters[0].[Status,Endpoint,ServerlessV2ScalingConfiguration.MaxCapacity]' --output text 2>/dev/null | sed 's/^/cluster: /' || echo "cluster: none"
  aws rds describe-db-instances --db-instance-identifier "$NAME-1" --query 'DBInstances[0].DBInstanceStatus' --output text 2>/dev/null | sed 's/^/instance: /' || echo "instance: none"
  local id; id=$(ec2_id)
  echo "ec2: ${id:-none}  →  aws ssm start-session --target $id"
}

down() {
  local id; id=$(ec2_id)
  [ -n "$id" ] && [ "$id" != None ] && aws ec2 terminate-instances --instance-ids "$id" >/dev/null && echo "terminating $id"
  aws rds delete-db-instance --db-instance-identifier "$NAME-1" --skip-final-snapshot >/dev/null 2>&1 && echo "deleting instance" || true
  aws rds delete-db-cluster --db-cluster-identifier "$NAME" --skip-final-snapshot >/dev/null 2>&1 && echo "deleting cluster" || true
  echo "waiting for the cluster to go…"
  aws rds wait db-cluster-deleted --db-cluster-identifier "$NAME" 2>/dev/null || true
  aws rds delete-db-subnet-group --db-subnet-group-name "$NAME" 2>/dev/null || true
  aws rds delete-db-cluster-parameter-group --db-cluster-parameter-group-name "$NAME" 2>/dev/null || true
  [ -n "$id" ] && [ "$id" != None ] && aws ec2 wait instance-terminated --instance-ids "$id"
  local dbsg ec2sg; dbsg=$(sg_id "$NAME-db"); ec2sg=$(sg_id "$NAME-ec2")
  [ "$dbsg" != None ] && aws ec2 delete-security-group --group-id "$dbsg"
  [ "$ec2sg" != None ] && aws ec2 delete-security-group --group-id "$ec2sg"
  aws iam remove-role-from-instance-profile --instance-profile-name "$NAME-ec2" --role-name "$NAME-ec2" 2>/dev/null || true
  aws iam delete-instance-profile --instance-profile-name "$NAME-ec2" 2>/dev/null || true
  aws iam delete-role-policy --role-name "$NAME-ec2" --policy-name spike 2>/dev/null || true
  aws iam detach-role-policy --role-name "$NAME-ec2" --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore 2>/dev/null || true
  aws iam delete-role --role-name "$NAME-ec2" 2>/dev/null || true
  aws s3 rb "s3://$BUCKET" --force >/dev/null 2>&1 || true
  echo "done"
}

case "${1:-status}" in
  up) up ;; status) status ;; sync) sync ;; down) down ;;
  *) echo "usage: $0 [up|status|sync|down]" >&2; exit 1 ;;
esac
