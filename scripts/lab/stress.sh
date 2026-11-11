#!/bin/bash
# Engine stress batch (finish brief §5; docs/LAB.md §stress). Measures, never tunes: every run uses the shipped defaults
# (or the pre-ADR-105 doctrine for "old"), only the world gets harder. Output: .lab/runs/brain-stress-*.json, then
# scripts/lab/stress-report.py writes docs/results/STRESS.md and docs/results/stress-summary.json. Windows after
# 2021 replay crypto on Alpaca's own bars (W5-D-001: their figures reach the app and the site); 2018-2022 can only use
# Binance's (Alpaca's crypto history starts in 2021), so those rows stay internal.
#   scripts/lab/stress.sh [parallel jobs, default 4]
set -u
cd "$(dirname "$0")/../.."
git show 5072edd:config/doctrine.yaml > .lab/doctrine-5072edd.yaml
mkdir -p .lab/stress-logs
jobs=()
for engine in new old; do
  for w in "2018-01-01:2022-12-31" "2023-01-31:2025-06-30" "2026-07-01:2026-11-02"; do
    for sc in "base:1000:" "base:10000:" "list2018:1000:--stocklist 2018" "list2018:10000:--stocklist 2018" \
      "strictA:1000:--fills strictA" "strictB:1000:--fills strictB" "raw:1000:--bars raw" \
      "live3d:1000:--live-rules 3" "live7d:1000:--live-rules 7" \
      "worst:1000:--stocklist 2018 --bars raw --fills strictB --live-rules 7" \
      "worst:10000:--stocklist 2018 --bars raw --fills strictB --live-rules 7"; do
      IFS=: read -r name eq flags <<< "$sc"
      # the short post-cutoff window only needs the as-shipped rows (the site shows them)
      [ "${w%%:*}" = 2026-07-01 ] && [ "$name" != base ] && continue
      [ "${w%%:*}" != 2018-01-01 ] && flags="$flags --crypto-data alpaca"
      jobs+=("$engine|${w%%:*}|${w##*:}|$name|$eq|$flags")
    done
  done
done
run() {
  IFS='|' read -r engine f t name eq flags <<< "$1"
  tag="stress-$engine-$name"
  env=()
  [ "$engine" = old ] && env=(SAVANT_LAB_DOCTRINE=.lab/doctrine-5072edd.yaml)
  # shellcheck disable=SC2086
  env "${env[@]}" pnpm exec tsx scripts/lab/brain-replay.ts --variant shipped --arena all --from "$f" --to "$t" \
    --equity "$eq" --tag "$tag" $flags > ".lab/stress-logs/$tag-$f-$eq.log" 2>&1 && echo "done $tag $f $eq" || echo "FAILED $tag $f $eq"
}
export -f run
printf '%s\n' "${jobs[@]}" | xargs -P "${1:-4}" -I{} bash -c 'run "$@"' _ {}
echo STRESS-DONE
