#!/usr/bin/env bash
# Runs the integration tests against a local Supabase stack (Docker required).
# Starts the stack, applies the upgrade path and supabase/schema.sql with psql
# (checking both give the same schema), serves the edge
# function, runs the tests against a fake OpenRouter, then stops the stack.
# Never touches a remote project.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

FAKE_PORT="${IT_FAKE_OPENROUTER_PORT:-18787}"
MCP_KEY="integration-test-key"
WORKDIR="$(mktemp -d)"
ENV_FILE="$(mktemp)"
SERVE_LOG="$(mktemp)"
SERVE_PID=""

cleanup() {
  status=$?
  if [ -n "$SERVE_PID" ]; then kill "$SERVE_PID" 2>/dev/null || true; fi
  supabase --workdir "$WORKDIR" stop --no-backup >/dev/null 2>&1 || true
  rm -rf "$WORKDIR"
  rm -f "$ENV_FILE"
  if [ $status -ne 0 ]; then
    echo "--- last edge function log ---" >&2
    tail -n 40 "$SERVE_LOG" >&2 || true
  fi
  rm -f "$SERVE_LOG"
  exit $status
}
trap cleanup EXIT

# Use a throwaway project (own project id, shifted ports) so a developer's own
# local stack and its data are never started, reused or deleted by this script.
mkdir -p "$WORKDIR/supabase"
sed -e 's/^project_id = .*/project_id = "open-brain-it"/' \
    -e 's/^\([a-z_]*port = \)543\([0-9][0-9]\)/\1553\2/' \
    -e 's/^inspector_port = 8083/inspector_port = 8183/' \
    supabase/config.toml > "$WORKDIR/supabase/config.toml"
ln -s "$ROOT/supabase/functions" "$WORKDIR/supabase/functions"
SB="supabase --workdir $WORKDIR"

echo "Starting local Supabase stack..."
$SB start -x realtime,storage-api,imgproxy,mailpit,studio,postgres-meta,logflare,vector,supavisor

eval "$($SB status -o env | sed -n 's/^\([A-Z_]*\)=\(.*\)$/export SB_\1=\2/p')"

: "${SB_ANON_KEY:?supabase status did not report ANON_KEY}"
: "${SB_SERVICE_ROLE_KEY:?supabase status did not report SERVICE_ROLE_KEY}"

SNAPSHOT_SQL="supabase/functions/open_brain_mcp/tests/integration/schema_snapshot.sql"
UPGRADE_SNAPSHOT="$WORKDIR/upgrade.snapshot"
FRESH_SNAPSHOT="$WORKDIR/fresh.snapshot"
PSQL="psql $SB_DB_URL -v ON_ERROR_STOP=1 -q"

echo "Applying the upgrade path (supabase/schema/[0-9]*.sql)..."
# The numbered files assume pgvector is already enabled (as in a hosted project,
# where it lives in the "extensions" schema).
$PSQL -c "create extension if not exists vector with schema extensions"
for f in $(ls supabase/schema/[0-9]*.sql | sort -V); do
  echo "  $f"
  PGOPTIONS="-c search_path=public,extensions" $PSQL -f "$f"
done
$PSQL -tA -f "$SNAPSHOT_SQL" > "$UPGRADE_SNAPSHOT"

echo "Resetting, then applying the fresh-install schema (supabase/schema.sql)..."
$PSQL -f scripts/lib/reset_local_schema.sql
$PSQL -f supabase/schema.sql
$PSQL -tA -f "$SNAPSHOT_SQL" > "$FRESH_SNAPSHOT"

echo "Comparing the two schemas..."
if ! diff -u "$UPGRADE_SNAPSHOT" "$FRESH_SNAPSHOT"; then
  echo "The upgrade path and supabase/schema.sql produce different schemas." >&2
  exit 1
fi
echo "  identical ($(wc -l < "$FRESH_SNAPSHOT" | tr -d ' ') items)"

echo "Testing scripts/upgrade_instance.ts on old-schema databases..."
(
  cd supabase/functions/open_brain_mcp
  IT_API_URL="$SB_API_URL" IT_ANON_KEY="$SB_ANON_KEY" \
  IT_SERVICE_ROLE_KEY="$SB_SERVICE_ROLE_KEY" IT_DB_URL="$SB_DB_URL" \
  IT_MCP_URL=unused IT_MCP_ACCESS_KEY=unused \
  IT_FAKE_OPENROUTER_PORT="$FAKE_PORT" IT_WORKDIR="$WORKDIR" \
  IT_FRESH_SNAPSHOT="$FRESH_SNAPSHOT" \
    deno test --allow-net --allow-env --allow-run --allow-read \
    tests/integration/upgrade.integration.ts
)
$PSQL -f scripts/lib/reset_local_schema.sql
$PSQL -f supabase/schema.sql
# The tests below run against the fresh-install schema.

cat > "$ENV_FILE" <<EOF
OPENROUTER_API_KEY=fake-key
OPENROUTER_BASE_URL=http://host.docker.internal:${FAKE_PORT}/v1
MCP_ACCESS_KEY=${MCP_KEY}
OPEN_BRAIN_CITATION_BASE_URL=https://example.test/thoughts
EOF

echo "Serving edge function..."
$SB functions serve open_brain_mcp --env-file "$ENV_FILE" >"$SERVE_LOG" 2>&1 &
SERVE_PID=$!

MCP_URL="${SB_API_URL}/functions/v1/open_brain_mcp"
for i in $(seq 1 90); do
  if [ "$(curl -sI -o /dev/null -w '%{http_code}' "$MCP_URL" || true)" = "200" ]; then break; fi
  if [ "$i" = 90 ]; then echo "Edge function did not become ready" >&2; exit 1; fi
  sleep 1
done

echo "Running integration tests..."
cd supabase/functions/open_brain_mcp
IT_API_URL="$SB_API_URL" \
IT_ANON_KEY="$SB_ANON_KEY" \
IT_SERVICE_ROLE_KEY="$SB_SERVICE_ROLE_KEY" \
IT_DB_URL="$SB_DB_URL" \
IT_MCP_URL="$MCP_URL" \
IT_MCP_ACCESS_KEY="$MCP_KEY" \
IT_FAKE_OPENROUTER_PORT="$FAKE_PORT" \
  deno test --allow-net --allow-env --allow-run --allow-read \
  tests/integration/mcp.integration.ts
