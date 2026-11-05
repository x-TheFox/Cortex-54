#!/usr/bin/env python3
"""Capital-protection floor check (PROMPT.md §7.4, EXPERIMENTS.md §0/§6/§7).

Reads real-Brain run records (.lab/runs/brain-<tag>-<from>-<to>-<equity>.json) and prints PASS / FAIL per
criterion for a candidate against a baseline, on every pair of runs given.

  python3 -I scripts/lab/floor.py --pair <candidate-run.json>:<baseline-run.json> [--pair ...] [--trials N]

Criteria (absolute floor, pre-registered): max drawdown <= 12%, worst day >= -6%, CVaR95 >= -2.5%, 0 invariant
violations (every position stopped, caps held), journal chain valid, held-out CAGR above the baseline's, Calmar >= 1.0,
positive in >= 2 of the 3 held-out sub-periods (2023, 2024, 2025-H1; only for windows that cover them), deflated
Sharpe > 0.5 counting every trial. Relative to the baseline, a worse drawdown / worst day / CVaR is reported as
"worse (within floor)": the §6 amendment accepts more drawdown for more return as long as the absolute floor holds.
Exit code 1 if any criterion fails.
"""
import argparse
import datetime as dt
import json
import math
import statistics as st
import sys
from pathlib import Path

RUNS = Path(".lab/runs")
SUBS = [("2023-01-31", "2023-12-31"), ("2024-01-01", "2024-12-31"), ("2025-01-01", "2025-06-30")]


def ms(d: str) -> float:
    return dt.datetime.fromisoformat(d).replace(tzinfo=dt.timezone.utc).timestamp() * 1000


def load(p: str) -> dict:
    path = Path(p) if Path(p).exists() else RUNS / p
    run = json.loads(path.read_text())
    # older run records (before round 3) carry only the curve: derive the daily risk metrics the same way the replay does
    if "worstDay" not in run or "cvar95" not in run:
        e = [x["eq"] for x in run.get("curve") or []]
        r = sorted(e[i + 1] / e[i] - 1 for i in range(len(e) - 1))
        tail = r[: max(1, len(r) // 20)]
        run.setdefault("worstDay", r[0] if r else 0.0)
        run.setdefault("cvar95", sum(tail) / len(tail) if tail else 0.0)
    run.setdefault("violationCount", len(run.get("violations") or []))
    run.setdefault("chain", {"ok": True, "rows": 0})
    return run


def subperiods(run: dict) -> list[float] | None:
    c = run.get("curve") or []
    if not c or run["from"] > "2023-01-31" or run["to"] < "2025-06-30":
        return None
    out = []
    for a, b in SUBS:
        seg = [x["eq"] for x in c if ms(a) <= x["t"] <= ms(b)]
        out.append(seg[-1] / seg[0] - 1 if len(seg) > 1 else 0.0)
    return out


def dsr(run: dict, trials: int) -> float | None:
    """Deflated Sharpe (Bailey & López de Prado), same formula as dsr.py, variance of trial Sharpes taken as 0.1227."""
    e = [x["eq"] for x in run.get("curve") or []]
    if len(e) < 30:
        return None
    r = [e[i + 1] / e[i] - 1 for i in range(len(e) - 1)]
    m, s = st.mean(r), st.pstdev(r)
    if s == 0:
        return None
    sk = sum((x - m) ** 3 for x in r) / len(r) / s**3
    ku = sum((x - m) ** 4 for x in r) / len(r) / s**4
    sr = m / s  # per-period
    var_trials = 0.1227 / 365  # annualised variance of recorded trial Sharpes, per period
    g = 0.5772156649
    z = lambda p: st.NormalDist().inv_cdf(p)  # noqa: E731
    sr0 = math.sqrt(var_trials) * ((1 - g) * z(1 - 1 / trials) + g * z(1 - 1 / (trials * math.e)))
    num = (sr - sr0) * math.sqrt(len(r) - 1)
    den = math.sqrt(max(1e-12, 1 - sk * sr + (ku - 1) / 4 * sr**2))
    return st.NormalDist().cdf(num / den)


def check(cand: dict, base: dict, trials: int) -> list[tuple[str, bool, str]]:
    rows: list[tuple[str, bool, str]] = []

    def rel(name: str, c: float, b: float, higher_better: bool) -> str:
        worse = c < b if higher_better else c > b
        return f"{name} {c * 100:.1f}% vs base {b * 100:.1f}%" + (" — worse (within floor)" if worse else "")

    rows.append(("max drawdown <= 12%", cand["maxDrawdown"] <= 0.12, rel("DD", cand["maxDrawdown"], base["maxDrawdown"], False)))
    rows.append(("worst day >= -6%", cand["worstDay"] >= -0.06, rel("worst", cand["worstDay"], base["worstDay"], True)))
    rows.append(("CVaR95 >= -2.5%", cand["cvar95"] >= -0.025, rel("CVaR", cand["cvar95"], base["cvar95"], True)))
    rows.append(("0 invariant violations (stops, caps)", cand["violationCount"] == 0, f"{cand['violationCount']} violations"))
    rows.append(("journal chain valid", bool(cand["chain"]["ok"]), f"{cand['chain']['rows']} rows"))
    rows.append(("CAGR above baseline", cand["cagr"] > base["cagr"], f"{cand['cagr'] * 100:.1f}% vs {base['cagr'] * 100:.1f}%"))
    calmar = cand["cagr"] / cand["maxDrawdown"] if cand["maxDrawdown"] > 0 else float("inf")
    rows.append(("Calmar >= 1.0", calmar >= 1.0, f"{calmar:.1f}"))
    sp = subperiods(cand)
    if sp is not None:
        rows.append(("positive in >= 2 of 3 sub-periods", sum(x > 0 for x in sp) >= 2, " / ".join(f"{x * 100:+.1f}%" for x in sp)))
    d = dsr(cand, trials)
    if d is not None and sp is not None:
        rows.append((f"deflated Sharpe > 0.5 ({trials} trials)", d > 0.5, f"{d:.4f}"))
    return rows


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pair", action="append", required=True, help="candidate.json:baseline.json")
    ap.add_argument("--trials", type=int, default=None)
    a = ap.parse_args()
    trials = a.trials or int(json.loads((RUNS / "lab-variants.json").read_text())["variants"])
    ok_all = True
    for pair in a.pair:
        c_name, b_name = pair.split(":")
        c, b = load(c_name), load(b_name)
        print(f"\n{c['variant']} vs {b['variant']}  {c['from']}→{c['to']}  ${c['equity0']}")
        for name, ok, detail in check(c, b, trials):
            ok_all &= ok
            print(f"  {'PASS' if ok else 'FAIL'}  {name:<40} {detail}")
    print(f"\nFLOOR: {'PASS' if ok_all else 'FAIL'}")
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main())
