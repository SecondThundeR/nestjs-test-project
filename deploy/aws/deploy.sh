#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077

if [[ ! ${1:-} =~ ^[0-9a-f]{40}$ ]]; then
  echo 'Usage: bash deploy/aws/deploy.sh <40-character commit SHA>' >&2
  exit 2
fi
export RELEASE_SHA="$1"
exec 9>deploy/aws/.deploy.lock
flock -n 9

compose=(docker compose -p nestjs-aws --env-file .env.aws
  -f docker-compose.yml -f deploy/aws/compose.yaml)
"${compose[@]}" config --quiet

# Validate the resolved settings without printing secrets or sourcing the env file.
domain=$("${compose[@]}" config --format json | jq -er '
  .services as $s |
  [
    $s.auth.environment.JWT_SECRET,
    $s["products-db"].environment.POSTGRES_PASSWORD,
    $s["orders-db"].environment.POSTGRES_PASSWORD,
    $s["orders-db-replica"].environment.ORDERS_DB_REPLICATION_PASSWORD,
    $s["users-db"].environment.POSTGRES_PASSWORD,
    $s["auth-db"].environment.POSTGRES_PASSWORD
  ] as $secrets |
  if ($secrets | all(type == "string" and test("^[0-9a-f]{64,}$"))) and
     ($secrets | unique | length == 6)
  then $s.proxy.environment.APP_DOMAIN
  else error("Set six distinct hex secrets (openssl rand -hex 32) in .env.aws")
  end |
  if test("^[a-zA-Z0-9-]+(\\.[a-zA-Z0-9-]+)+$")
  then .
  else error("Set APP_DOMAIN to a hostname without a scheme, port or path")
  end
')
"${compose[@]}" pull
"${compose[@]}" up -d --no-build --pull never --wait --wait-timeout 180 kafka
"${compose[@]}" run --rm --no-deps -T gateway node --input-type=module < docker/kafka/ensure-topics.mjs
"${compose[@]}" up -d --no-build --pull never --wait --wait-timeout 240
curl --fail --silent --show-error --noproxy "$domain" --max-time 15 --retry 20 --retry-delay 5 --retry-all-errors \
  --resolve "$domain:443:127.0.0.1" "https://$domain/api/v1/health" | jq -e '.status == "ok"'
curl --fail --silent --show-error --noproxy "$domain" --max-time 15 --retry 5 --retry-all-errors \
  --resolve "$domain:443:127.0.0.1" "https://$domain/api/v1/product" | jq -e 'type == "array"'

printf '%s\n' "$RELEASE_SHA" > deploy/aws/.deployed-sha.tmp
mv deploy/aws/.deployed-sha.tmp deploy/aws/.deployed-sha
