#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

if docker ps >/dev/null 2>&1; then
  DOCKER_CMD="docker"
elif command -v docker.exe >/dev/null 2>&1; then
  DOCKER_CMD="docker.exe"
else
  echo "Error: docker (or docker.exe in WSL) is not available." >&2
  exit 1
fi

WAIT_SECONDS="${WAIT_SECONDS:-360}"
LOAD_REQUESTS="${LOAD_REQUESTS:-1500}"

echo "Starting load (${LOAD_REQUESTS} requests)..."
LOAD_REQUESTS="${LOAD_REQUESTS}" node harness/load.js &
LOAD_PID=$!

sleep 1
echo "Killing api1 mid-run with SIGKILL..."
"${DOCKER_CMD}" compose kill -s KILL api1

wait "${LOAD_PID}" || true
echo "Load finished. Waiting ${WAIT_SECONDS}s for expiry sweeper and recovery worker..."
sleep "${WAIT_SECONDS}"

echo "Checking invariants (requiring reserved = 0)..."
node harness/check-invariants.js --require-zero-reserved

echo "Restarting api1..."
"${DOCKER_CMD}" compose up -d --wait api1
echo "CHAOS TEST PASSED."
