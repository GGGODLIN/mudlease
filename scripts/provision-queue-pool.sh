#!/usr/bin/env bash
# Creates the fixed SQS queue pool for one environment, once, before launch.
# The app never creates or deletes queues at runtime; a drill borrows one pair and returns it.
# Safe to re-run: CreateQueue returns the existing queue when its attributes match.
set -euo pipefail

env_name="${1:?usage: provision-queue-pool.sh <preview|production> [pool-size]}"
pool_size="${2:-20}"
case "$env_name" in
  preview | production) ;;
  *) echo "unknown environment: $env_name" >&2; exit 2 ;;
esac

prefix="mudlease-${env_name}-pool-"
tags="project=mudlease,environment=${env_name}"

for i in $(seq 1 "$pool_size"); do
  n=$(printf '%02d' "$i")

  # Four days of retention keeps dead letters well past the 30-minute drill.
  dlq_url=$(aws sqs create-queue --queue-name "${prefix}${n}-dlq" \
    --attributes MessageRetentionPeriod=345600 --tags "$tags" \
    --query QueueUrl --output text)
  dlq_arn=$(aws sqs get-queue-attributes --queue-url "$dlq_url" \
    --attribute-names QueueArn --query Attributes.QueueArn --output text)

  # maxReceiveCount 3: the fourth receive moves the message to the DLQ (verified in ticket 01).
  attributes=$(jq -cn --arg arn "$dlq_arn" \
    '{VisibilityTimeout: "30", RedrivePolicy: ({deadLetterTargetArn: $arn, maxReceiveCount: "3"} | tojson)}')
  aws sqs create-queue --queue-name "${prefix}${n}" \
    --attributes "$attributes" --tags "$tags" \
    --query QueueUrl --output text > /dev/null
done

aws sqs list-queues --queue-name-prefix "$prefix" --max-results 1000 \
  --query 'length(QueueUrls)' --output text
