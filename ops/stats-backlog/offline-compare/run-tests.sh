#!/usr/bin/env bash
# Run the offline comparison specs against a release's locked dependencies without touching the release.
#   ops/stats-backlog/offline-compare/run-tests.sh <release root with dist/ and node_modules/> [vitest args...]
# Optional: OFFLINE_COMPARE_ADDON=<absolute addon exporting LiveDatabase and ReadOnlyLiveDatabase> for the real binding.
set -euo pipefail
release=$(cd "$1" && pwd -P); shift
checkout=$(cd "$(dirname "$0")/../../.." && pwd -P)
work=$(mktemp -d "${OFFLINE_COMPARE_TMP:-${TMPDIR:-/tmp}}/offline-compare-run.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/root"
# This checkout's comparator and its specs, beside the writer sources they certify. The allowlist, the cited source
# lines and the release pins describe the Stats backlog writer, which predates the removal of RocksDB from src/, so
# src/, tests/ and the manifests come from that writer's exact blobs. A symlink to the release's node_modules follows:
# bare imports resolve there.
writer=3ed713b1a3f3ef7e99369e60e40d6cd99efcceee
export GIT_INDEX_FILE="$work/index"
git -C "$checkout" read-tree "$writer"
git -C "$checkout" ls-files -z -- src tests package.json tsconfig.json |
  git -C "$checkout" checkout-index -z --stdin --prefix="$work/root/"
unset GIT_INDEX_FILE
cp -R "$checkout/ops" "$work/root/ops"
ln -s "$release/node_modules" "$work/root/node_modules"
export OFFLINE_COMPARE_RELEASE="$release" OFFLINE_COMPARE_CACHE_DIR="$work/vite-cache" OFFLINE_COMPARE_TMP="${OFFLINE_COMPARE_TMP:-$work}"
cd "$work/root"
node "$release/node_modules/vitest/vitest.mjs" run --config ops/stats-backlog/offline-compare/vitest.config.mjs "$@"
