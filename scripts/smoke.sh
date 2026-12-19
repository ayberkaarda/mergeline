#!/usr/bin/env bash
# Smoke test for a running stack (e.g. `docker compose -f deploy/docker-compose.yml up -d`).
set -euo pipefail

RELAY_URL="${RELAY_URL:-http://localhost:8787}"
WEB_URL="${WEB_URL:-http://localhost:8080}"
ATTEMPTS="${ATTEMPTS:-30}"

retry() {
  local i
  for ((i = 1; i <= ATTEMPTS; i++)); do
    if "$@"; then return 0; fi
    sleep 1
  done
  return 1
}

check_relay() {
  local body
  body="$(curl -fsS "$RELAY_URL/healthz")" || return 1
  [[ "$body" == *'"status":"ok"'* ]] || return 1
  echo "relay /healthz: $body"
}

check_web() {
  local body
  body="$(curl -fsS "$WEB_URL/")" || return 1
  [[ "$body" == *'<title>Mergeline</title>'* ]] || return 1
  echo "web /: serves Mergeline"
}

check_web_proxy() {
  local body
  body="$(curl -fsS "$WEB_URL/healthz")" || return 1
  [[ "$body" == *'"status":"ok"'* ]] || return 1
  echo "web /healthz (proxied to relay): $body"
}

check_token() {
  local body
  body="$(curl -fsS -X POST -H 'content-type: application/json' -d '{"docId":"smoke"}' "$WEB_URL/token")" || return 1
  [[ "$body" == *'"token":'* ]] || return 1
  echo "web /token (proxied to relay): issues room tokens"
}

retry check_relay || { echo "relay health check failed: $RELAY_URL/healthz" >&2; exit 1; }
retry check_web || { echo "web check failed: $WEB_URL/" >&2; exit 1; }
retry check_web_proxy || { echo "web proxy check failed: $WEB_URL/healthz" >&2; exit 1; }
retry check_token || { echo "token check failed: $WEB_URL/token" >&2; exit 1; }
echo "smoke test passed"
