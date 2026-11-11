#!/usr/bin/env python3
"""Engine stress report (finish brief §5, ADR-123). Reads the stress and profile replays in .lab/runs/, runs each
new-engine scenario through floor.py against the old engine under the same stress, copies the run records into
docs/results/runs/{stress,profiles}/ (committed, hashed), and writes:

  docs/results/STRESS.md            the table, most painful numbers first
  docs/results/engine-summary.json  what config:build, the engine card and the profile warnings read

  python3 -I scripts/lab/stress-report.py

The variant count is the reconciled total in docs/results/runs/lab-variants.json (every strategy and parameter variant
tried during the audit; 538 and 544 in older notes were counts taken part-way through).
"""
import datetime as dt
import hashlib
import importlib.util
import json
import shutil
import statistics as st
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LAB = ROOT / ".lab/runs"
OUT = ROOT / "docs/results"
spec = importlib.util.spec_from_file_location("floor", ROOT / "scripts/lab/floor.py")
floor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(floor)

PERIODS = {"2018-01-01": ("2018-2022", "2018–2022"), "2023-01-31": ("2023-2025", "Feb 2023 – Jun 2025"),
           "2026-07-01": ("2026", "Jul – Nov 2026")}
SCENARIOS = {
    "base": "As shipped (today's stock list, standard fills)",
    "list2018": "Stock list fixed in 2018 (no hindsight)",
    "strictA": "Strict fills A: limits fill only through the price, +5 bps slippage",
    "strictB": "Strict fills B: through by 0.1%, +20 bps slippage",
    "raw": "Unadjusted stock prices",
    "live3d": "LIVE rules: no self-unlock after RED, owner back in 3 days",
    "live7d": "LIVE rules: no self-unlock after RED, owner back in 7 days",
    "worst": "All of the above at once (2018 list, raw prices, strict fills B, owner back in 7 days)",
}


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def underwater(curve: list) -> float:
    peak, peak_t, worst = -1.0, curve[0]["t"] if curve else 0, 0.0
    for x in curve:
        if x["eq"] >= peak:
            peak, peak_t = x["eq"], x["t"]
        else:
            worst = max(worst, (x["t"] - peak_t) / 86_400_000)
    return worst


def keep(src: Path, sub: str) -> Path:
    dst = OUT / "runs" / sub / src.name
    dst.parent.mkdir(parents=True, exist_ok=True)
    o = json.loads(src.read_text())
    o.pop("status", None)  # the final broker snapshot: not needed to check a figure
    dst.write_text(json.dumps(o, separators=(",", ":")) + "\n")
    return dst


def metrics(p: Path, kept: Path) -> dict:
    o = json.loads(p.read_text())
    years = max(1e-9, (dt.date.fromisoformat(o["to"]) - dt.date.fromisoformat(o["from"])).days / 365.25)
    reds = (o.get("diag") or {}).get("kinds", {}).get("RED_LOCK", 0)
    return {
        "cagr": round(o["cagr"], 4),
        "max_dd": round(o["maxDrawdown"], 4),
        "worst_day": round(o["worstDay"], 4),
        "underwater_days": round(o.get("longestUnderwaterDays", underwater(o.get("curve") or [])), 1),
        "trades": int(o["exits"]),
        "red_locks_per_year": round(reds / years, 2),
        "sharpe": round(o["sharpe"], 3),
        "chain_ok": bool(o["chain"]["ok"]),
        "violations": int(o["violationCount"]),
        "commit": o.get("commit", "unknown"),
        "source": str(kept.relative_to(ROOT)),
        "sha256": sha(kept),
    }


def main() -> int:
    trials = int(json.loads((OUT / "runs/lab-variants.json").read_text())["variants"])
    (LAB / "lab-variants.json").write_text((OUT / "runs/lab-variants.json").read_text())  # floor.py reads it here
    profiles: dict = {}
    for p in sorted(LAB.glob("brain-profile-*.json")):
        o = json.loads(p.read_text())
        name = o["variant"].removeprefix("profile-")
        pid = PERIODS.get(o["from"], (o["from"], o["from"]))[0]
        m = metrics(p, keep(p, "profiles"))
        profiles.setdefault(name, {})[pid] = {k: m[k] for k in (
            "cagr", "max_dd", "worst_day", "underwater_days", "trades", "red_locks_per_year", "sharpe", "source", "sha256")}
    stress, rows, commits = [], [], set()
    fails = 0
    for p in sorted(LAB.glob("brain-stress-new-*.json")):
        o = json.loads(p.read_text())
        scen = o["variant"].removeprefix("stress-new-")
        old = LAB / p.name.replace("stress-new-", "stress-old-")
        cand = floor.load(str(p))
        verdict, detail = "FAIL", "no old-engine run to compare"
        if old.exists():
            checks = floor.check(cand, floor.load(str(old)), trials)
            verdict = "PASS" if all(ok for _, ok, _ in checks) else "FAIL"
            detail = "; ".join(n for n, ok, _ in checks if not ok) or "all criteria"
        m = metrics(p, keep(p, "stress"))
        mo = metrics(old, keep(old, "stress")) if old.exists() else None
        commits.add(m["commit"])
        pid = PERIODS.get(o["from"], (o["from"], o["from"]))[0]
        fails += verdict == "FAIL"
        stress.append({"scenario": scen, "label": SCENARIOS.get(scen, scen), "engine": "new", "period": pid,
                       "equity": o["equity0"], **{k: m[k] for k in ("cagr", "max_dd", "worst_day", "underwater_days",
                                                                     "sharpe", "trades", "source", "sha256")},
                       "floor": verdict})
        if mo:
            stress.append({"scenario": scen, "label": SCENARIOS.get(scen, scen), "engine": "old", "period": pid,
                           "equity": o["equity0"], **{k: mo[k] for k in ("cagr", "max_dd", "worst_day",
                                                                          "underwater_days", "sharpe", "trades",
                                                                          "source", "sha256")}, "floor": "PASS"})
        rows.append((m["max_dd"], scen, pid, o["equity0"], m, mo, verdict, detail))
    # deflated Sharpe of the shipped profile on the held-out window, counting every variant ever tried
    held = LAB / "brain-profile-standard-2023-01-31-2025-06-30-1000.json"
    d = floor.dsr(floor.load(str(held)), trials) if held.exists() else None
    ho = json.loads(held.read_text()) if held.exists() else {"sharpe": 0, "days": 0}
    commit = sorted(commits)[0] if len(commits) == 1 else ",".join(sorted(commits))
    summary = {
        "commit": commit if commit else "unknown",
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "periods": {v[0]: v[1] for v in PERIODS.values()},
        "profiles": profiles,
        "stress": stress,
        "variants": {"count": trials, "how": "every strategy and parameter variant tried in the audit's lab and replays "
                                             "(docs/results/runs/lab-variants.json); stress runs are measurements, not variants"},
        "dsr": {"value": round(d, 4) if d is not None else 0.0, "sharpe": round(ho["sharpe"], 3), "n_obs": int(ho.get("days", 0))},
    }
    (OUT / "engine-summary.json").write_text(json.dumps(summary, indent=1, ensure_ascii=False) + "\n")

    pct = lambda x: f"{x * 100:+.1f}%"  # noqa: E731
    dd = lambda x: f"−{x * 100:.1f}%"  # noqa: E731
    lines = [
        "# Engine stress results",
        "",
        f"Measured on commit `{commit[:12]}` ({summary['generated_at'][:10]}) with `scripts/lab/stress.sh`, checked by",
        f"`scripts/lab/floor.py` against the previous engine (doctrine at `5072edd`) under the same stress. Nothing was",
        f"tuned. Variants ever tried: **{trials}**. Deflated Sharpe of the shipped profile on the held-out window, counting",
        f"all of them: **{summary['dsr']['value']:.3f}** (annualised Sharpe {summary['dsr']['sharpe']:.2f}).",
        "",
        f"**{fails} of {len(rows)} stress runs fail the floor.**" if fails else f"**All {len(rows)} stress runs pass the floor.**",
        "",
        "Most painful first (by worst drop). Simulated, not live trading.",
        "",
        "| Scenario | Period | Start | CAGR | Worst drop | Longest under water | Worst day | Sharpe | Trades | Old engine CAGR / drop | Floor |",
        "|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for _, scen, pid, eq, m, mo, verdict, detail in sorted(rows, key=lambda r: -r[0]):
        old = f"{pct(mo['cagr'])} / {dd(mo['max_dd'])}" if mo else "—"
        why = "" if verdict == "PASS" else f" ({detail})"
        lines.append(f"| {SCENARIOS.get(scen, scen)} | {PERIODS.get(pid, (pid, pid))[1] if pid in PERIODS else pid} | "
                     f"${eq:,.0f} | {pct(m['cagr'])} | {dd(m['max_dd'])} | {m['underwater_days']:.0f} days | "
                     f"{dd(-m['worst_day']) if m['worst_day'] < 0 else '0%'} | {m['sharpe']:.2f} | {m['trades']} | {old} | "
                     f"{verdict}{why} |")
    lines += ["", "## Risk profiles (as shipped, $1,000)", "",
              "| Profile | Period | CAGR | Worst drop | Longest under water | Worst day | RED locks a year | Trades |",
              "|---|---|---|---|---|---|---|---|"]
    for name, per in profiles.items():
        for pid, m in per.items():
            lines.append(f"| {name} | {pid} | {pct(m['cagr'])} | {dd(m['max_dd'])} | {m['underwater_days']:.0f} days | "
                         f"{dd(-m['worst_day'])} | {m['red_locks_per_year']:.1f} | {m['trades']} |")
    lines += ["", "Every row's run record is in `docs/results/runs/` with its SHA-256 in `engine-summary.json`.", ""]
    (OUT / "STRESS.md").write_text("\n".join(lines))
    print(f"stress: {len(rows)} scenarios, {fails} floor failures; profiles: {', '.join(profiles)}; DSR {summary['dsr']['value']}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
