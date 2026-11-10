#!/usr/bin/env python3
"""Build landing/results.json: the only source of performance numbers on getsavant.pro (SAV-MKT-002, LEGAL_STRATEGY.md).

Every figure comes from a committed real-Brain run record in docs/results/runs/ (simulated, fees and slippage net) or, for
the buy-and-hold benchmarks, from the cached price history the replays used. The output carries each source file and its
SHA-256, so every number on the site traces to a reproducible run (MARKETING.md claims register).

  python3 -I scripts/build-results.py     # needs .lab/cache/history for the benchmarks; otherwise keeps them

The shipped configuration is the doctrine on the branch (Standard profile, crypto + stocks in one account). Change the
PERIODS table only when the shipped configuration changes, and rerun the replays it names.
"""
import datetime as dt
import gzip
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNS = ROOT / "docs/results/runs"
HIST = ROOT / ".lab/cache/history"
OUT = ROOT / "landing/results.json"

# period id → (label, from, to, run file at $1,000, run file at $10,000 or None)
PERIODS = [
    ("2018-2022", "2018–2022", "2018-01-01", "2022-12-31",
     "brain-e-idio-base-2018-01-01-2022-12-31-1000.json", "brain-e-idio-10k-2018-01-01-2022-12-31-10000.json"),
    ("2023-2025", "Feb 2023 – Jun 2025", "2023-01-31", "2025-06-30",
     "brain-e-idio-base-h-2023-01-31-2025-06-30-1000.json", "brain-e-idio-10k-h-2023-01-31-2025-06-30-10000.json"),
    ("2026", "Jul – Nov 2026", "2026-07-01", "2026-11-02",
     "brain-e-idio-post-2026-07-01-2026-11-02-1000.json", None),
]
BENCH = [("Bitcoin, bought and held", "alpaca-BTCUSD-1d"), ("S&P 500 (SPY), bought and held", "alpaca-SPY-1d-all")]
# runs use the SPY-relative earnings stand-in (SAV-ENG-014), the closest model of the blackout the app enforces
# hindsight control (EXPERIMENTS.md §7): stocks alone with a list fixed in 2018 vs today's list, Feb 2023 – Jun 2025
HINDSIGHT = ("brain-e-idio-ctl2018-h-2023-01-31-2025-06-30-1000.json",
             "brain-e-idio-sf1-h-2023-01-31-2025-06-30-1000.json")


def ms(d: str) -> float:
    return dt.datetime.fromisoformat(d).replace(tzinfo=dt.timezone.utc).timestamp() * 1000


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def run(name: str) -> dict:
    p = RUNS / name
    o = json.loads(p.read_text())
    # W5-D-001: Binance's public data excludes commercial use, so a published run with crypto must replay Alpaca bars
    if o.get("arena", "crypto") != "equities" and o.get("cryptoData") != "alpaca":
        raise SystemExit(f"{name}: crypto replayed on non-Alpaca data can't be published (W5-D-001)")
    return {
        "annual": round(o["cagr"], 4),
        "total": round(o["end"] / o["equity0"] - 1, 4),
        "max_drop": round(o["maxDrawdown"], 4),
        "worst_day": round(o["worstDay"], 4),
        "trades": o["exits"],
        "win_rate": round(o["wins"] / o["exits"], 4) if o.get("exits") else None,
        "profit_factor": round(o["grossWinCents"] / -o["grossLossCents"], 2) if o.get("grossLossCents") else None,
        "sharpe": round(o["sharpe"], 2) if o.get("sharpe") is not None else None,
        "violations": o["violationCount"],
        "chain_ok": o["chain"]["ok"],
        "source": f"docs/results/runs/{name}",
        "sha256": sha(p),
    }


def bench(file: str, a: str, b: str) -> dict:
    rows = json.load(gzip.open(HIST / f"{file}.json.gz"))
    c = [r[4] for r in rows if ms(a) <= r[0] <= ms(b) + 86_400_000]
    yrs = (ms(b) - ms(a)) / (365.25 * 86_400_000)
    peak, dd = c[0], 0.0
    for v in c:
        peak = max(peak, v)
        dd = max(dd, (peak - v) / peak)
    return {"annual": round((c[-1] / c[0]) ** (1 / yrs) - 1, 4), "total": round(c[-1] / c[0] - 1, 4),
            "max_drop": round(dd, 4), "source": f".lab/cache/history/{file}.json.gz (manifest: runs/history-manifest.json)"}


def main() -> None:
    old = json.loads(OUT.read_text()) if OUT.exists() else {}
    periods = []
    for pid, label, a, b, r1k, r10k in PERIODS:
        p = {"id": pid, "label": label, "from": a, "to": b, "short": pid == "2026",
             "savant_1k": run(r1k), "savant_10k": run(r10k) if r10k else None, "benchmarks": []}
        for bl, bf in BENCH:
            if HIST.exists():
                p["benchmarks"].append({"label": bl, **bench(bf, a, b)})
            else:  # keep what was computed when the cache was present
                prev = next((x for x in old.get("periods", []) if x["id"] == pid), None)
                p["benchmarks"] = prev["benchmarks"] if prev else []
                break
        periods.append(p)
    ctl, chosen = (run(x) for x in HINDSIGHT)
    out = {
        "label": "Simulated (hypothetical) results. Not live trading, not a forecast.",
        "configuration": "Standard risk profile, crypto and US stocks in one cash account, as shipped (ADR-111–115)",
        "method": "The shipped trading engine replayed hour by hour on historical prices against a simulated broker; "
                  "fees, spreads and slippage charged; strategies tuned on 2018–2022 only and checked once on later data.",
        "periods": periods,
        "hindsight": {"stocks_today_list_annual": chosen["annual"], "stocks_2018_list_annual": ctl["annual"],
                      "sources": [chosen["source"], ctl["source"]]},
        "generated": dt.date.today().isoformat(),
    }
    OUT.write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n")
    # served on the site as /results.json, so anyone can check the numbers against the run-record hashes
    (ROOT / "landing/public/results.json").write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(periods)} periods")


if __name__ == "__main__":
    main()
