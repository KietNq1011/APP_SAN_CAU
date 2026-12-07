#!/bin/sh
# Container entry point.
# With LITESTREAM_BUCKET set: restore the latest database from the bucket (first start after a
# redeploy/restart), then run the server under Litestream so every write is copied to the bucket.
# Without it (local Docker test): just run the server.
set -e
mkdir -p "$(dirname "$DB_PATH")"
NODE_CMD="node --disable-warning=ExperimentalWarning server.js"

if [ -n "$LITESTREAM_BUCKET" ]; then
  litestream restore -config /app/litestream.yml -if-db-not-exists -if-replica-exists "$DB_PATH"
  exec litestream replicate -config /app/litestream.yml -exec "$NODE_CMD"
fi

exec $NODE_CMD
