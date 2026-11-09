"""Rules register (first half): Governor rules that live in Python. Each test name carries its rule id."""

from pathlib import Path

import yaml

from cortex_research.governor import metrics as M
from cortex_research.governor import run as R
from cortex_research.governor.run import calibration_pairs, gate_status

DAY = 86_400_000
REPO = Path(__file__).resolve().parents[2]


def test_rule_226_rejections_graded_at_24h_72h_7d_same_bar_touch_is_stop():
    assert M.HORIZONS_H == {"24h": 24, "72h": 72, "7d": 168}
    h = M.Hypo(entry=100, stop=96, target=106)
    # a bar that touches both stop and target counts as STOP (conservative)
    assert M.grade_path([M.Bar(5, 107, 95, 100)], h, 0, 10) == ("STOP", -1.0)
    # a touch after the horizon ends is not counted
    assert M.grade_path([M.Bar(20, 107, 99, 106)], h, 0, 10) == ("NEITHER", None)


def _court_contract(cid, p):
    return {"origin": "COURT", "clef_probabilities": '{"raw": {"win_prob": %s}}' % p}


def test_rule_227_calibration_pairs_come_from_court_trades_and_validator_declines_graded_at_72h():
    contracts = {"court": _court_contract("court", 0.7), "rule": {"origin": "RULE", "clef_probabilities": None}}
    trades = [
        {"origin": "COURT", "win_prob_raw": 0.65, "reason": "TARGET", "ts": 1, "symbol": "BTC/USD"},
        {"origin": "RULE", "win_prob_raw": None, "reason": "TARGET", "ts": 2, "symbol": "ETH/USD"},
    ]
    rej = [
        {"id": 1, "contract_id": "court", "stage": "VALIDATOR", "ts": 10 * DAY, "symbol": "SOL/USD"},
        {"id": 2, "contract_id": "court", "stage": "SCAR", "ts": 20 * DAY, "symbol": "LINK/USD"},
        {"id": 3, "contract_id": "rule", "stage": "VALIDATOR", "ts": 30 * DAY, "symbol": "AVAX/USD"},
        {"id": 4, "contract_id": "court", "stage": "VALIDATOR", "ts": 40 * DAY, "symbol": "DOT/USD"},
    ]
    grades = [
        {"rejection_id": 1, "horizon": "72h", "hit": "TARGET"},
        {"rejection_id": 2, "horizon": "72h", "hit": "TARGET"},  # not a validator decline
        {"rejection_id": 3, "horizon": "72h", "hit": "STOP"},  # not a court contract
        {"rejection_id": 4, "horizon": "24h", "hit": "STOP"},  # wrong horizon
    ]
    assert calibration_pairs(trades, rej, grades, contracts) == [(0.65, 1), (0.7, 1)]


def test_rule_227_no_calibration_proposal_below_50_pairs():
    doctrine = yaml.safe_load((REPO / "config" / "doctrine.yaml").read_text())
    assert R.MIN_OUTCOMES_FOR_MAP == 50
    assert doctrine["funnel"]["calibration"]["min_outcomes_before_trusting"] == R.MIN_OUTCOMES_FOR_MAP
    src = (REPO / "research" / "cortex_research" / "governor" / "run.py").read_text()
    assert "len(pairs) >= MIN_OUTCOMES_FOR_MAP" in src


def _gate(trades, rejections=(), now=60 * DAY):
    journal = [{"ts": 0, "kind": "BOOT", "account": "SYSTEM", "payload_json": "{}"}]
    return {g["criterion"]: g for g in gate_status(journal, list(trades), list(rejections), 0.2, 30, now)}


def _paper(rs):
    return [{"account": "PAPER", "r": r} for r in rs]


def test_rule_228_gate_fails_on_negative_expectancy_and_low_profit_factor():
    losing = _gate(_paper([1.0] * 10 + [-1.0] * 20))
    assert losing["(b) ≥25 closed PAPER trades"]["status"] == "PASS"
    assert losing["(b) post-fee expectancy > 0"]["status"] == "FAIL"
    assert losing["(b) profit factor > 1.2"]["status"] == "FAIL"
    thin = _gate(_paper([1.1] * 13 + [-1.0] * 12))  # positive expectancy, PF ≈ 1.19
    assert thin["(b) post-fee expectancy > 0"]["status"] == "PASS"
    assert thin["(b) profit factor > 1.2"]["status"] == "FAIL"
    good = _gate(_paper([2.0] * 15 + [-1.0] * 10))
    assert good["(b) post-fee expectancy > 0"]["status"] == "PASS"
    assert good["(b) profit factor > 1.2"]["status"] == "PASS"


def test_rule_228_gate_fails_on_any_rail_violation():
    rails = [{"reason_codes": '["U3 leveraged, inverse or volatility product"]'}]
    g = _gate(_paper([2.0] * 25), rails)
    assert g["(b) zero rail violations"]["status"] == "FAIL"
    assert _gate(_paper([2.0] * 25))["(b) zero rail violations"]["status"] == "PASS"


def test_rule_229_gate_needs_25_paper_trades_30_days_and_a_brier_from_20_pairs():
    few = _gate(_paper([2.0] * 24))
    assert few["(b) ≥25 closed PAPER trades"]["status"] == "FAIL"
    # LIVE trades don't count toward the PAPER gate
    mixed = _gate(_paper([2.0] * 24) + [{"account": "LIVE", "r": 2.0}])
    assert mixed["(b) ≥25 closed PAPER trades"]["status"] == "FAIL"
    young = _gate(_paper([2.0] * 25), now=29 * DAY)
    assert young["(b) ≥30 days fully autonomous"]["status"] == "FAIL"
    journal = [{"ts": 0, "kind": "BOOT", "account": "SYSTEM", "payload_json": "{}"}]
    rows = {g["criterion"]: g for g in gate_status(journal, _paper([2.0] * 25), [], 0.3, 25, 60 * DAY)}
    assert rows["(b) calibrated Brier < 0.25 (≥20 pairs)"]["status"] == "FAIL"
    rows = {g["criterion"]: g for g in gate_status(journal, _paper([2.0] * 25), [], 0.1, 19, 60 * DAY)}
    assert rows["(b) calibrated Brier < 0.25 (≥20 pairs)"]["status"] == "WAIT"
