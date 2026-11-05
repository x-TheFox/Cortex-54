#!/bin/bash
# Repeatable stale-era check (audit Phase 2). Fails when a customer-visible leftover appears that is not in the
# accepted baseline (scripts/lab/stale-baseline.json: compat shims and deliberate wording, each with a reason in STALE.md).
#   scripts/lab/stale-check.sh            check the tree
#   scripts/lab/stale-check.sh --update   accept the current hits as the new baseline (review the diff!)
#   scripts/lab/stale-check.sh --staged   pre-commit mode (same check; quiet when clean)
set -e
cd "$(dirname "$0")/../.."
out=$(mktemp); trap 'rm -f "$out"' EXIT
pnpm exec tsx scripts/lab/stale-era.ts --json "$out" >/dev/null 2>&1 || true
python3 -I - "$out" "$1" <<'PY'
import json,sys
hits=json.load(open(sys.argv[1]))["hits"]
key=lambda h:f'{h["rule"]}|{h["where"]}|{h["text"].strip()[:80]}'
base_p="scripts/lab/stale-baseline.json"
if sys.argv[2:]==["--update"]:
    json.dump(sorted({key(h) for h in hits if h["severity"] in("high","medium")}),open(base_p,"w"),indent=1); print("baseline updated"); sys.exit(0)
base=set(json.load(open(base_p)))
new=[h for h in hits if h["severity"] in("high","medium") and key(h) not in base]
for h in new: print(f'stale-check: NEW {h["severity"]} {h["rule"]} {h["where"]}: {h["text"].strip()[:100]}', file=sys.stderr)
sys.exit(1 if new else 0)
PY
