"""Regression tests for audit rules RULE-230+ that live in the Python research/governor code (release/rules2).

Every test name starts with the rule id it pins. Network and brokers are never touched: every I/O helper is
monkeypatched to return fixtures.
"""

from __future__ import annotations

import json
import sys
import types
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pytest

from cortex_research import backtest as B
from cortex_research import kronos_forecast as K
from cortex_research.deep.agent import DEPTHS, Limits
from cortex_research.governor import exits as GX
from cortex_research.governor import memory as MEM
from cortex_research.governor import metrics as M
from cortex_research.options import lab as LAB
from cortex_research.options import structures as S

REPO = Path(__file__).resolve().parents[2]
DAY = 86_400_000
NOW = 100 * DAY


# ---------------------------------------------------------------------------------------------- options shadow lab


def _rising(n: int, start: float = 100.0) -> list[float]:
    return [start + i * 0.5 for i in range(n)]


def _lab_run(monkeypatch, capsys, *, market_open: bool, spot_above_sma: bool, opened: list[dict] | None = None):
    """Run options lab main() --dry-run on fixtures; every plan builder returns a valid plan."""
    closes = _rising(80)
    calls: list[tuple[str, str]] = []

    def fake_get(url, params=None):
        if url.endswith("/v2/clock"):
            return {"is_open": market_open}
        if "trades/latest" in url:
            syms = params["symbols"].split(",")
            px = closes[-1] + 1 if spot_above_sma else 50.0
            return {"trades": {s: {"p": px} for s in syms}}
        return {}

    def fake_paged(url, params, key):
        if "stocks/bars" in url:
            return {s: [{"c": c} for c in closes] for s in params["symbols"].split(",")}
        return {}

    def plan(sid, und, *a, **k):
        calls.append((sid, und))
        return S.Plan(sid, "vertical_credit", und, [S.Leg(f"{und}P1", "short", "put", 95, "2026-12-01"),
                                                   S.Leg(f"{und}P2", "long", "put", 90, "2026-12-01")],
                      1.0, 40_020, 9_980, S.fees_cents(2))

    monkeypatch.setattr(LAB, "_get", fake_get)
    monkeypatch.setattr(LAB, "_paged", fake_paged)
    monkeypatch.setattr(LAB, "export", lambda table, limit=100: opened or [])
    monkeypatch.setattr(LAB, "chain", lambda *a, **k: [])
    monkeypatch.setattr(LAB, "with_oi", lambda und, q, *a: q)
    monkeypatch.setattr(S, "bull_put_spread", plan)
    monkeypatch.setattr(S, "bull_call_debit", plan)
    monkeypatch.setattr(S, "pmcc", plan)
    monkeypatch.setattr(sys, "argv", ["lab", "--dry-run"])
    assert LAB.main() == 0
    return calls, capsys.readouterr().out


def test_RULE_232_options_opens_capped_at_6_per_run_and_15_open(monkeypatch, capsys):
    assert LAB.MAX_OPEN == 15 and LAB.MAX_OPENS_PER_RUN == 6
    calls, out = _lab_run(monkeypatch, capsys, market_open=True, spot_above_sma=True)
    assert len(calls) == 6  # 3 strategies x 9 underlyings would allow 27; the run stops at 6
    assert "options-lab: 6 open" in out
    # one open per strategy x underlying
    assert len(set(calls)) == len(calls)
    # with 14 already open only one more may open (15 total)
    opened = [{"trade_id": f"t{i}", "kind": "OPEN", "strategy": "X", "underlying": f"U{i}", "legs_json": "[]"}
              for i in range(14)]
    calls, out = _lab_run(monkeypatch, capsys, market_open=True, spot_above_sma=True, opened=opened)
    assert len(calls) == 1 and "options-lab: 1 open" in out


def test_RULE_232_options_open_only_when_market_open_and_spot_above_sma50(monkeypatch, capsys):
    calls, out = _lab_run(monkeypatch, capsys, market_open=False, spot_above_sma=True)
    assert calls == [] and "market closed" in out
    calls, out = _lab_run(monkeypatch, capsys, market_open=True, spot_above_sma=False)
    assert calls == [] and "below SMA50" in out


def test_RULE_232_one_open_per_strategy_and_underlying(monkeypatch, capsys):
    opened = [{"trade_id": "a", "kind": "OPEN", "strategy": "OPTIONS_BULL_PUT_SPREAD_V1", "underlying": "AAPL",
               "legs_json": json.dumps([{"symbol": "AAPL261218P00100000", "side": "short", "kind": "put", "strike": 100,
                                         "expiry": "2099-12-18"}])}]
    calls, _ = _lab_run(monkeypatch, capsys, market_open=True, spot_above_sma=True, opened=opened)
    assert ("OPTIONS_BULL_PUT_SPREAD_V1", "AAPL") not in calls


def test_RULE_234_shadow_fill_fee_is_5_cents_per_contract_per_fill_one_contract():
    assert S.FEE_PER_CONTRACT == 0.05 and S.MULT == 100
    assert S.fees_cents(2) == 20  # 2 legs x 2 fills x $0.05
    assert S.fees_cents(2, 1) == 10
    assert S.fees_cents(1) == 10
    # a 2-leg vertical prices exactly one contract per leg: max loss = (width - credit) x 100 + fees
    puts = [S.Quote("XYZ261120P00095000", "put", 95, date(2026, 11, 20), 2.0, 2.1, -0.25, 0.3, 100, 500),
            S.Quote("XYZ261120P00090000", "put", 90, date(2026, 11, 20), 0.9, 1.0, -0.12, 0.3, 100, 500)]
    p = {"dte": [14, 45], "short_delta": [0.2, 0.3], "width_pct": 0.05, "min_credit_to_width": 0.18}
    plan = S.bull_put_spread("S", "XYZ", 100, puts, date(2026, 10, 22), p)
    assert not isinstance(plan, str)
    assert plan.entry_cash == pytest.approx(1.0)  # sell at bid 2.0, buy at ask 1.0
    assert plan.max_loss_cents == round((5 - 1.0) * 100 * 100) + 20
    ev = plan.as_event(1, "t", False)
    assert "qty" not in ev and all("qty" not in leg for leg in ev["legs"])


# ---------------------------------------------------------------------------------------------------- governor


def test_RULE_236_phase5_options_gate_needs_30_scored_closes():
    from cortex_research.governor.run import options_gate

    def closes(n):
        return [{"trade_id": f"t{i}", "kind": "CLOSE", "strategy": "S", "r": 0.1} for i in range(n)]

    assert options_gate(closes(29))[0]["status"] == "FAIL"
    assert options_gate(closes(30))[0]["status"] == "PASS"
    # an unscored close (r None) does not count
    assert options_gate(closes(29) + [{"trade_id": "x", "kind": "CLOSE", "strategy": "S", "r": None}])[0]["status"] == "FAIL"


def _governor_main(monkeypatch, capsys, tables: dict[str, list[dict]]):
    from cortex_research.governor import run as R

    seen: dict = {}
    real_rep = MEM.reputation

    def spy(outcomes, now, min_signals=20):
        seen["outcomes"] = list(outcomes)
        return real_rep(outcomes, now, min_signals)

    monkeypatch.setattr(R, "export", lambda table, limit=100: tables.get(table, []))
    monkeypatch.setattr(R, "grade_rejections", lambda *a, **k: [])
    monkeypatch.setattr(R, "exit_and_monkey", lambda *a, **k: ({}, {"n_real": 0}))
    monkeypatch.setattr(R, "find_missed_moves", lambda *a, **k: [])
    monkeypatch.setattr(R.MEM, "reputation", spy)
    monkeypatch.setattr(R, "STATE", None)
    monkeypatch.setattr(sys, "argv", ["governor", "--dry-run"])
    assert R.main() == 0
    return seen, capsys.readouterr().out


def test_RULE_241_reputation_outcomes_include_72h_validator_grades(monkeypatch, capsys):
    import time

    now = int(time.time() * 1000)
    k = {"contract_id": "k1", "bull_case_receipts": json.dumps([{"evidence_id": "catalyst_source", "metric_value": "news:x"}]),
         "clef_probabilities": json.dumps({"raw": {"win_prob": 0.6}})}
    tables = {
        "decision_contracts": [k],
        "rejections": [{"id": 1, "stage": "VALIDATOR", "contract_id": "k1", "ts": now - DAY, "symbol": "SOL/USD"},
                       {"id": 2, "stage": "TIER1", "contract_id": "k1", "ts": now - DAY, "symbol": "SOL/USD"}],
        "rejection_grades": [{"rejection_id": 1, "horizon": "72h", "outcome_r": 0.8, "hit": "TARGET"},
                             {"rejection_id": 1, "horizon": "24h", "outcome_r": 0.3, "hit": None},
                             {"rejection_id": 2, "horizon": "72h", "outcome_r": -1.0, "hit": "STOP"}],
    }
    seen, _ = _governor_main(monkeypatch, capsys, tables)
    assert seen["outcomes"] == [{"source": "news:x", "r": 0.8, "ts": now - DAY, "p": 0.6, "win": True}]


def test_RULE_259_r2_gate_fails_at_15_bps_live_vs_paper(monkeypatch, capsys):
    def fills(live_px):
        return [
            {"seq": 1, "kind": "FILL", "account": "PAPER", "ref_id": "c54-P-abcd1234-E-1", "ts": 1,
             "payload_json": json.dumps({"price": 100.0, "qty": 1, "role": "ENTRY"}), "prev_row_sha256": "", "row_sha256": ""},
            {"seq": 2, "kind": "FILL", "account": "LIVE", "ref_id": "c54-L-abcd1234-E-1", "ts": 1,
             "payload_json": json.dumps({"price": live_px, "qty": 1, "role": "ENTRY"}), "prev_row_sha256": "", "row_sha256": ""},
        ]

    assert M.twin_divergence(fills_as_rows := [{"account": "PAPER", "contract": "a", "role": "ENTRY", "qty": 1, "price": 100},
                                               {"account": "LIVE", "contract": "a", "role": "ENTRY", "qty": 1, "price": 100.15}])["mean_bps"] == 15.0
    assert fills_as_rows
    _, out = _governor_main(monkeypatch, capsys, {"journal": fills(100.15)})
    assert "gate FAIL   R2: live-vs-paper slippage < 15 bps: mean 15.0 bps" in out
    _, out = _governor_main(monkeypatch, capsys, {"journal": fills(100.14)})
    assert "gate PASS   R2: live-vs-paper slippage < 15 bps: mean 14.0 bps" in out


def test_RULE_242_reputation_is_1_until_20_signals_and_bounded():
    def outs(n, r):
        return [{"source": "s", "r": r, "ts": NOW, "p": None, "win": None} for _ in range(n)]

    assert MEM.reputation(outs(19, 1.0), NOW)[0]["weight"] == 1.0
    w20 = MEM.reputation(outs(20, 1.0), NOW)[0]["weight"]
    assert w20 == pytest.approx(1.2)  # 1 + 0.5*1*20/40 = 1.25 -> capped at 1.2
    assert MEM.reputation(outs(20, 0.2), NOW)[0]["weight"] == pytest.approx(1.05)
    assert MEM.reputation(outs(200, -5.0), NOW)[0]["weight"] == 0.5
    assert (MEM.W_MIN, MEM.W_MAX) == (0.5, 1.2)


def _tr(cid, sym, r, ts=NOW, sid="S1", arena="CRYPTO"):
    return {"contract_id": cid, "symbol": sym, "arena": arena, "strategy_id": sid, "r": r, "ts": ts}


def test_RULE_246_symbol_cooldown_30_days_after_3_losses_sum_r_minus_2():
    today = date.fromtimestamp(NOW / 1000)
    lose = [_tr(f"k{i}", "DOGE/USD", -0.67) for i in range(3)]  # sum -2.01
    props = MEM.scar_proposals(lose, {}, [], today)
    assert len(props) == 1 and props[0]["expires"] == (today + timedelta(days=30)).isoformat()
    # sum(R) -1.98 > -2 → no proposal
    assert MEM.scar_proposals([_tr(f"k{i}", "DOGE/USD", -0.66) for i in range(3)], {}, [], today) == []
    # losses older than 14 days do not count
    old = [_tr(f"k{i}", "DOGE/USD", -1.0, ts=NOW - 16 * DAY) for i in range(3)]
    assert MEM.scar_proposals(old, {}, [], today) == []


def test_RULE_246_strategy_posture_rule_needs_expectancy_minus_half():
    today = date.fromtimestamp(NOW / 1000)
    syms = ["A", "B", "C", "D"]
    facts = {f"k{i}": {"posture": "CAUTION"} for i in range(4)}
    # E[R] = (-0.5*3 + 0.0)/4 = -0.375 > -0.5 → none (different symbols avoid the symbol cooldown)
    t = [_tr(f"k{i}", syms[i], -0.5) for i in range(3)] + [_tr("k3", "D", 0.0)]
    assert MEM.scar_proposals(t, facts, [], today) == []
    t = [_tr(f"k{i}", syms[i], -0.5) for i in range(3)]  # E[R] -0.5 exactly
    props = MEM.scar_proposals(t, facts, [], today)
    assert len(props) == 1 and "expires" not in props[0]
    assert props[0]["expression"]["all"][1] == {"field": "posture", "op": "==", "value": "CAUTION"}


def test_RULE_247_beliefs_need_3_closed_trades_inside_30_days():
    two = [_tr("a", "SOL/USD", 1.0, sid="X"), _tr("b", "SOL/USD", 1.0, sid="Y")]
    assert [b for b in MEM.beliefs(two, NOW) if b["belief_id"].startswith("sym:")] == []
    three = two + [_tr("c", "SOL/USD", 1.0, sid="Z")]
    assert any(b["belief_id"] == "sym:SOL/USD:CRYPTO" for b in MEM.beliefs(three, NOW))
    stale = two + [_tr("c", "SOL/USD", 1.0, sid="Z", ts=NOW - 31 * DAY)]
    assert [b for b in MEM.beliefs(stale, NOW) if b["belief_id"].startswith("sym:")] == []


def test_RULE_312_calibration_ladder_platt_below_300_isotonic_from_300():
    rng = np.random.default_rng(1)
    pairs = [(float(p), int(rng.random() < p)) for p in rng.random(300)]
    assert M.calibration_map(pairs[:299])[0] == "platt"
    method, pts = M.calibration_map(pairs[:299])
    assert len(pts) == 21 and all(b[1] >= a[1] for a, b in zip(pts, pts[1:]))
    assert M.calibration_map(pairs)[0] == "isotonic"


def test_RULE_354_RULE_355_worse_map_is_not_proposed_holdout_newest_30pct():
    # well-calibrated pairs: identity is right; a candidate that maps everything to 0.9 is worse
    rng = np.random.default_rng(7)
    pairs = [(float(p), int(rng.random() < p)) for p in rng.random(100)]
    bad = lambda train: ("platt", [(0.0, 0.9), (1.0, 0.9)])  # noqa: E731
    r = M.map_beats_incumbent(pairs, bad, None)
    assert r["ok"] is False and r["holdout"] == 30
    good = lambda train: ("platt", [(0.0, 0.0), (1.0, 1.0)])  # noqa: E731
    assert M.map_beats_incumbent(pairs, good, None)["ok"] is True
    # purge: same symbol inside 3 days keeps only the first
    items = [{"symbol": "SOL", "ts": 0}, {"symbol": "SOL", "ts": DAY}, {"symbol": "SOL", "ts": 3 * DAY},
             {"symbol": "BTC", "ts": DAY}]
    assert [(i["symbol"], i["ts"]) for i in M.purge_overlaps(items)] == [("SOL", 0), ("BTC", DAY), ("SOL", 3 * DAY)]


def test_RULE_377_missed_moves_threshold_is_3_atr():
    from cortex_research.governor.exits import Bar as GBar

    T0 = 10 * DAY

    def bars(last_move):
        quiet = [GBar(T0 + i * DAY, 101.0, 99.0, 100.0) for i in range(20)]
        return quiet + [GBar(T0 + 20 * DAY, 100 + last_move + 1, 99.0, 100 + last_move)]

    # ATR14 of the quiet bars is 2.0; the last bar's true range widens it slightly, so pick clear sides of 3 ATR
    assert GX.missed_moves({"X": bars(7.0)}, set(), T0)[0]["move_atr"] >= 3.0
    assert GX.missed_moves({"X": bars(5.0)}, set(), T0) == []
    import inspect

    assert inspect.signature(GX.missed_moves).parameters["atr_mult"].default == 3.0


# -------------------------------------------------------------------------------------------------- backtest lab


def test_RULE_293_backtest_three_years_and_fees_per_side():
    assert B.YEARS == 3
    assert B.FEE["CRYPTO"] == pytest.approx(0.0035) and B.FEE["EQUITIES"] == pytest.approx(0.0005)


def test_RULE_294_pass_needs_q_below_0_1_and_positive_latest_third():
    good = {"n": 50, "expectancy_r": 0.2, "q_value": 0.05, "last_third_r": 0.1, "dsr": 0.97}
    assert B.verdict(good) == "PASS"
    assert B.verdict({**good, "q_value": 0.1}) == "UNPROVEN"
    assert B.verdict({**good, "q_value": 0.099}) == "PASS"
    assert B.verdict({**good, "last_third_r": 0.0}) == "UNPROVEN"
    assert B.verdict({**good, "q_value": None}) == "UNPROVEN"


def test_RULE_358_pass_needs_deflated_sharpe_at_least_0_95():
    good = {"n": 50, "expectancy_r": 0.2, "q_value": 0.05, "last_third_r": 0.1}
    assert B.verdict({**good, "dsr": 0.949}) == "UNPROVEN"
    assert B.verdict({**good, "dsr": 0.95}) == "PASS"
    assert B.verdict({**good, "dsr": 0.99}, pbo=0.51) == "UNPROVEN"
    assert B.verdict({**good, "dsr": 0.99}, pbo=0.5) == "PASS"


# -------------------------------------------------------------------------------------------- research skill runner


def test_RULE_273_research_skill_retries_once_after_20_s(monkeypatch, tmp_path):
    from cortex_research import run as RUN

    runs: list[list[str]] = []
    sleeps: list[float] = []

    class Res:
        def __init__(self, code):
            self.returncode, self.stderr, self.stdout = code, "boom", ""

    codes = iter([1, 0])
    monkeypatch.setenv("UPSTREAM_DIR", str(tmp_path))
    monkeypatch.setattr(RUN.subprocess, "run", lambda cmd, **k: runs.append(cmd) or Res(next(codes)))
    monkeypatch.setattr(RUN.time, "sleep", lambda s: sleeps.append(s))
    RUN.run_skill("x", "s.py", [], tmp_path)
    assert len(runs) == 2 and sleeps == [20]
    # two failures → raises after exactly one retry
    codes = iter([1, 1, 0])
    runs.clear()
    sleeps.clear()
    with pytest.raises(RuntimeError):
        RUN.run_skill("x", "s.py", [], tmp_path)
    assert len(runs) == 2 and sleeps == [20]


# ---------------------------------------------------------------------------------------------------------- Kronos


def _bars(n, hours, start=100.0):
    t0 = 1_700_000_000_000
    return [{"t": t0 + i * hours * 3_600_000, "o": start, "h": start + 1, "l": start - 1, "c": start + (i % 3) * 0.1, "v": 1}
            for i in range(n)]


def _kronos(monkeypatch, companion=None):
    calls: list[dict] = []
    monkeypatch.setattr(K, "crypto_bars", lambda syms, tf, days: {s: _bars(400, 4 if tf != "1Day" else 24) for s in syms})
    monkeypatch.setattr(K, "stock_daily_bars", lambda syms, days: (calls.append({"stock_days": days}) or {s: _bars(400, 24) for s in syms}))
    monkeypatch.setattr(K, "load_predictor", lambda d: object())

    def fake_paths(pred, bars, horizon, n_paths, candle_hours=4, freq=None):
        calls.append({"n_bars": len(bars), "horizon": horizon, "paths": n_paths, "freq": freq})
        c = np.full((n_paths, horizon), bars[-1]["c"]) * np.linspace(1.0, 1.01, horizon)
        return c * 1.001, c * 0.999, c

    monkeypatch.setattr(K, "forecast_paths", fake_paths)
    from cortex_research import companions as C

    monkeypatch.setattr(C, "load", lambda: companion)
    monkeypatch.setattr(C, "forecast", lambda comp, bars, steps, freq: {"p_up": 0.99, "model": "chronos"})
    return calls


def test_RULE_274_kronos_uses_180_four_hour_candles_and_24_paths_over_48_h(monkeypatch):
    calls = _kronos(monkeypatch)
    out = K.kronos_job(Path("/nonexistent"), REPO / "config" / "doctrine.yaml", 1, "v", None)
    assert out is not None
    crypto = [c for c in calls if c.get("freq") is None and "n_bars" in c]
    assert crypto and all(c["n_bars"] == 180 and c["paths"] == 24 and c["horizon"] == 12 for c in crypto)


def test_RULE_324_kronos_stock_forecasts_use_250_daily_candles_2_trading_days(monkeypatch):
    calls = _kronos(monkeypatch)
    K.kronos_job(Path("/nonexistent"), REPO / "config" / "doctrine.yaml", 1, "v", None)
    stocks = [c for c in calls if c.get("freq") == "B"]
    assert stocks and all(c["n_bars"] == 250 and c["horizon"] == 2 for c in stocks)
    # the Kronos strategy itself trades only its crypto universe (stocks are context only)
    s = K.strategy(REPO / "config" / "doctrine.yaml")
    assert s["arena"] == "CRYPTO" and all(u.endswith("/USD") for u in s["universe"])


def test_RULE_389_chronos_companion_is_shadow_only(monkeypatch):
    _kronos(monkeypatch, companion=None)
    base = K.kronos_job(Path("/x"), REPO / "config" / "doctrine.yaml", 1, "v", None)
    _kronos(monkeypatch, companion=object())
    withc = K.kronos_job(Path("/x"), REPO / "config" / "doctrine.yaml", 1, "v", None)
    def forecasts(b):
        return b["items"][0]["payload"]["forecasts"]
    fa, fc = forecasts(base), forecasts(withc)
    assert all(f["companions"] == [] for f in fa)
    assert all(f["companions"] == [{"p_up": 0.99, "model": "chronos"}] for f in fc)
    strip = lambda fs: [{k: v for k, v in f.items() if k != "companions"} for f in fs]  # noqa: E731
    assert strip(fa) == strip(fc)  # the companion never changes a Kronos probability


def test_RULE_313_kronos_weights_load_by_pinned_revision(monkeypatch, tmp_path):
    got: dict[str, str | None] = {}

    class Fake:
        @classmethod
        def from_pretrained(cls, name, revision=None):
            got[name] = revision
            return cls()

    model = types.ModuleType("model")
    model.Kronos = type("Kronos", (Fake,), {})
    model.KronosTokenizer = type("KronosTokenizer", (Fake,), {})
    model.KronosPredictor = lambda m, t, device, max_context: ("pred", device, max_context)
    torch = types.ModuleType("torch")
    torch.manual_seed = lambda s: None
    torch.set_num_threads = lambda n: None
    monkeypatch.setitem(sys.modules, "model", model)
    monkeypatch.setitem(sys.modules, "torch", torch)
    assert K.load_predictor(tmp_path) == ("pred", "cpu", 512)
    assert got[K.MODEL] == K.MODEL_REVISION and got[K.TOKENIZER] == K.TOKENIZER_REVISION
    assert all(len(v or "") == 40 and int(v, 16) >= 0 for v in got.values())  # a full commit SHA, not a branch


# ------------------------------------------------------------------------------------------------ research desk


def test_RULE_366_compaction_triggers_past_55_percent_of_context():
    assert Limits().compact_at == 0.55
    from cortex_research.deep.agent import Run, Task

    class Chain:
        tokens = 0

    run = Run(Task("BTC/USD", "CRYPTO", "t"), Chain(), types.SimpleNamespace(specs=lambda: []), Limits(context_tokens=1000))
    # est_tokens = len // 4 + 1 per part: 1 + 549 = 550 tokens is not over 55% of 1000; 1 + 550 = 551 is
    assert run._over("", "a" * 2192) is False
    assert run._over("", "a" * 2196) is True


@pytest.mark.xfail(strict=True, reason="RULE-317/318 BUG: rule says 22 steps / 14 min / 450K tokens / 3 tool calls; "
                                        "code defaults are 30 / 14 min / 600K / 8 (deep/agent.py:74-77)")
def test_RULE_317_RULE_318_research_loop_limits_match_the_rule():
    lim = Limits()
    assert (lim.max_steps, lim.max_wall_s, lim.max_tokens, lim.max_actions_per_step) == (22, 14 * 60, 450_000, 3)


def test_RULE_317_research_loop_limits_as_shipped():
    lim = Limits()
    assert (lim.max_steps, lim.max_wall_s, lim.max_tokens, lim.max_actions_per_step) == (30, 14 * 60, 600_000, 8)
    assert DEPTHS["deep"].max_wall_s + DEPTHS["deep"].deep_wall_s == 128 * 60


# ------------------------------------------------------------------------------------------------ setup screeners


def test_RULE_257_screener_hits_need_score_70():
    from cortex_research import screeners as SC

    assert SC.MIN_SCORE == 70
    rep = {"candidates": [
        {"symbol": "SOLUSD", "setup_score": 69, "state": "ACTIONABLE_DAY1", "date": "2026-10-21"},
        {"symbol": "SOLUSD", "setup_score": 70, "state": "ACTIONABLE_DAY1", "date": "2026-10-22"},
        {"symbol": "SOLUSD", "setup_score": 95, "state": "REJECTED", "date": "2026-10-23"},
    ]}
    out = SC.candidates("stockbee-momentum-burst-screener", rep, {"SOLUSD": "SOL/USD"}, 1)
    assert [c["score"] for c in out] == [70]
    assert out[0]["symbol"] == "SOL/USD"


# ---------------------------------------------------------------------------------- the 30-day autonomous clock


def _gate_days(journal):
    from cortex_research.governor.run import gate_status

    now = 40 * DAY
    rows = [{"kind": "BOOT", "ts": 0, "account": "SYSTEM", "payload_json": "{}"}] + journal
    g = next(x for x in gate_status(rows, [], [], None, 0, now) if x["criterion"].startswith("(b) ≥30 days"))
    return g


def _row(kind, payload, ts=20 * DAY, account="PAPER"):
    return {"kind": kind, "ts": ts, "account": account, "payload_json": json.dumps(payload)}


@pytest.mark.parametrize("row", [
    _row("KILL_SEEN", {}),
    _row("COURT_REQUEST", {"by": "web:local"}),
    _row("RESET", {"by": "op"}),
    _row("UNLOCK", {"by": "web:local", "postmortem": "x" * 60}),
    _row("DIAL", {"stop": 2, "by": "web:local"}),
    _row("MODE", {"from": "NORMAL", "to": "PAUSED", "reason": "paused by web:local"}),
    _row("MODE", {"from": "NORMAL", "to": "PAUSED", "reason": "paused by discord:42"}),
    _row("FLATTEN", {"why": "operator web:42", "exits_submitted": 0}),  # cloud path (AgentCortexDO.flatten)
])
def test_RULE_260_every_operator_control_restarts_the_30_day_clock(row):
    g = _gate_days([row])
    assert g["status"] == "FAIL" and g["value"].startswith("20.0 days")


def test_RULE_260_automatic_events_do_not_restart_the_clock():
    g = _gate_days([_row("UNLOCK", {"by": "auto", "postmortem": "x"}),
                    _row("MODE", {"from": "NORMAL", "to": "REDUCE_ONLY", "reason": "budget"})])
    assert g["status"] == "PASS"


@pytest.mark.xfail(strict=True, reason="RULE-260 BUG: the local app's FLATTEN journals why='requested by you (app)' "
                                        "(local/runtime.ts:642) and MODE reason 'flatten: requested by you (app)'; "
                                        "the Governor only counts FLATTEN with 'operator' or MODE with web:/discord: "
                                        "(governor/run.py:306), so a flatten from the app never restarts the clock")
def test_RULE_260_a_flatten_from_the_local_app_restarts_the_clock():
    rows = [_row("MODE", {"from": "NORMAL", "to": "REDUCE_ONLY", "reason": "flatten: requested by you (app)"}),
            _row("FLATTEN", {"why": "requested by you (app)", "exits_submitted": 1})]
    assert _gate_days(rows)["status"] == "FAIL"
