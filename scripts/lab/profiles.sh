#!/bin/bash
# The risk profiles (ADR-113) on today's engine: the numbers in their in-app warnings and on the engine card come from
# these runs (scripts/build-results.py → docs/results/engine-summary.json → config:build fills the warning tokens).
#   scripts/lab/profiles.sh [parallel jobs, default 2]
set -u
cd "$(dirname "$0")/../.."
mkdir -p .lab/stress-logs
jobs=()
for preset in standard growth aggressive; do
  for w in "2018-01-01:2022-12-31" "2023-01-31:2025-06-30"; do
    jobs+=("$preset|${w%%:*}|${w##*:}")
  done
done
run() {
  IFS='|' read -r preset f t <<< "$1"
  tag="profile-$preset"
  pnpm exec tsx scripts/lab/brain-replay.ts --variant shipped --arena all --from "$f" --to "$t" --equity 1000 \
    --preset "$preset" --tag "$tag" > ".lab/stress-logs/$tag-$f.log" 2>&1 && echo "done $tag $f" || echo "FAILED $tag $f"
}
export -f run
printf '%s\n' "${jobs[@]}" | xargs -P "${1:-2}" -I{} bash -c 'run "$@"' _ {}
echo PROFILES-DONE
