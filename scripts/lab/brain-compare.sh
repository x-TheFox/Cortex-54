#!/bin/bash
# Real-Brain comparison: shipped vs t4, tuning / held-out / post-cutoff, $1k and $10k (audit §7.4).
cd "$(dirname "$0")/../.."
for eq in 1000 10000; do for v in shipped t4; do
  for w in "2018-01-01:2022-12-31" "2023-01-31:2025-06-30" "2026-07-01:2026-11-02"; do
    f=${w%%:*}; t=${w##*:}
    pnpm exec tsx scripts/lab/brain-replay.ts --variant $v --from $f --to $t --equity $eq > .audit-logs/brain-$v-$f-$eq.log 2>&1
    python3 -I -c "import json;d=json.load(open('.lab/runs/brain-$v-$f-$t-$eq.json'));print('%-8s %s→%s \$%-6d end %8.0f  cagr %6.1f%%  mdd %5.1f%%  exits %4d  wins %4d  viol %d  chain %s'%('$v',d['from'],d['to'],d['equity0'],d['end'],d['cagr']*100,d['maxDrawdown']*100,d['exits'],d['wins'],d['violationCount'],d['chain']['ok']))"
  done; done; done
echo REPLAY-DONE
