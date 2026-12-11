#!/usr/bin/env bash
set -euo pipefail

# Benchmark n8n's packages/nodes-base unit tests: stock Vitest isolation vs a
# reused-process pool that still gives every file a fresh module graph.
# Linux only. Needs git, Node 26+, pnpm 12.4+, and GNU /usr/bin/time.
#
# Arms: A n8n as is, D pool + reset-shared-state.ts,
#       R isolate: false on forks + reset-modules.ts (vi.resetModules()) + reset-shared-state.ts, no pool,
#       C pool without the reset file, E plain isolate: false (no pool, no reset file)
#
# Examples:
#   ./run-repro.sh                                  # A, D and R, 3 rounds, 12 workers
#   ./run-repro.sh --arms A,C,D,E --rounds 1        # also show what breaks without the reset file
#   ./run-repro.sh --max-workers 8 --max-heap-mb 512
#   ./run-repro.sh --arms A,D --rounds 1 --vitest-args '--sequence.shuffle.files --sequence.seed=101'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
N8N_SHA="edb2c67da02478eae95830a6df0592435b1c0355"
WORK_DIR="${WORK_DIR:-$SCRIPT_DIR/.work}"
REPO_DIR="$WORK_DIR/n8n"

ARMS="A,D,R"
ROUNDS="3"
MAX_WORKERS="12"
MAX_HEAP_MB="1024"
VITEST_ARGS=""
OUT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arms) ARMS="$2"; shift 2 ;;
    --rounds) ROUNDS="$2"; shift 2 ;;
    --max-workers) MAX_WORKERS="$2"; shift 2 ;;
    --max-heap-mb) MAX_HEAP_MB="$2"; shift 2 ;;
    --vitest-args) VITEST_ARGS="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    -h|--help)
      sed -n '4,17p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$WORK_DIR"
if [[ ! -d "$REPO_DIR/.git" ]]; then
  echo "Cloning n8n at $N8N_SHA..."
  git init -q "$REPO_DIR"
  git -C "$REPO_DIR" remote add origin https://github.com/n8n-io/n8n.git
  git -C "$REPO_DIR" fetch --depth 1 origin "$N8N_SHA"
  git -C "$REPO_DIR" -c advice.detachedHead=false checkout FETCH_HEAD
else
  git -C "$REPO_DIR" checkout -- packages/nodes-base/vite.config.ts 2>/dev/null || true
  rm -f "$REPO_DIR/packages/nodes-base/test/reset-shared-state.ts"
fi

BUILT_MARKER="$WORK_DIR/.built-$N8N_SHA"
if [[ ! -f "$BUILT_MARKER" ]]; then
  echo "Installing dependencies and building nodes-base's dependencies..."
  (
    cd "$REPO_DIR"
    CI=true pnpm install --frozen-lockfile
    # MistralAi.node.test.ts loads @n8n/n8n-nodes-langchain's dist at runtime
    CI=true pnpm turbo run build build:test-tooling \
      --filter='n8n-nodes-base...' \
      --filter='@n8n/n8n-nodes-langchain...' \
      --filter='@n8n/vitest-config'
  )
  touch "$BUILT_MARKER"
fi

echo "Node: $(node -v)"
echo "pnpm: $(cd "$REPO_DIR" && pnpm --version)"
echo "Vitest: $(node -p "require('$REPO_DIR/packages/nodes-base/node_modules/vitest/package.json').version")"
echo "n8n: $(git -C "$REPO_DIR" rev-parse HEAD)"

exec node "$SCRIPT_DIR/bench.mjs" \
  --repo "$REPO_DIR" \
  --arms "$ARMS" \
  --rounds "$ROUNDS" \
  --max-workers "$MAX_WORKERS" \
  --max-heap-mb "$MAX_HEAP_MB" \
  --vitest-args "$VITEST_ARGS" \
  ${OUT_DIR:+--out-dir "$OUT_DIR"}
