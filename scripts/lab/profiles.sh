#!/bin/bash
# The risk profiles (ADR-113) on today's engine: the numbers in their in-app warnings and on the engine card come from
# these runs (scripts/build-results.py → docs/results/engine-summary.json → config:build fills the warning tokens).
#   scripts/lab/profiles.sh [parallel jobs, default 2]
set -u
cd "$(dirname "$0")/../.."
mkdir -p .lab/stress-logs
jobs=()
for preset in standard growth; do
  for w in "2018-01-01:2022-12-31:binance" "2023-01-31:2025-06-30:alpaca" "2026-07-01:2026-11-02:alpaca"; do
    IFS=: read -r f t data <<< "$w"
    jobs+=("$preset|$f|$t|$data")
  done
done
run() {
  IFS='|' read -r preset f t data <<< "$1"
  tag="profile-$preset"
  pnpm exec tsx scripts/lab/brain-replay.ts --variant shipped --arena all --from "$f" --to "$t" --equity 1000 \
    --preset "$preset" --crypto-data "$data" --tag "$tag" > ".lab/stress-logs/$tag-$f.log" 2>&1 && echo "done $tag $f" || echo "FAILED $tag $f"
}
export -f run
printf '%s\n' "${jobs[@]}" | xargs -P "${1:-2}" -I{} bash -c 'run "$@"' _ {}
echo PROFILES-DONE
