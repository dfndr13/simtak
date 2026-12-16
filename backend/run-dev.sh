#!/usr/bin/env bash
# Launch the SimTAK backend for local dry-run testing.
#
#   - node:24-alpine, --network host, this dir mounted at /app
#   - dry-run: CONNECT_TAK unset/false, so no TLS to TAK Server, no cert reads
#   - listens on 127.0.0.1:8090 (SIM_HTTP_PORT default)
#   - settings are read from ./.env if there is one;
#     .env is gitignored — see .env.example for the shape
#
# Pair with dev-proxy.py (serves web/ and forwards to :8090, on 127.0.0.1:8092).

set -euo pipefail
cd "$(dirname "$0")"

NAME=simtak-dev
ENV=(); [ -f .env ] && ENV=(--env-file "$(pwd)/.env")

docker rm -f "$NAME" >/dev/null 2>&1 || true
exec docker run -d --name "$NAME" --network host \
  -v "$(pwd)":/app -w /app \
  "${ENV[@]}" \
  -e CONNECT_TAK=false \
  node:24-alpine node server.js
