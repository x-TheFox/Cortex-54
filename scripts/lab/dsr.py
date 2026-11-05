#!/usr/bin/env python3
"""Deflated Sharpe ratio (Bailey & López de Prado 2014) for the chosen lab candidate.
Inputs: the trial Sharpe ratios recorded in .lab/runs/lab-results.jsonl (tuning set, all variants), the candidate's
annualised Sharpe, the number of daily observations, and skew/kurtosis of its daily returns (passed in)."""
import json, math, sys
from statistics import NormalDist, pvariance
N = NormalDist()
def dsr(sr_ann, n_obs, n_trials, var_trials_ann, skew=0.0, kurt=3.0, periods=365):
    sr = sr_ann / math.sqrt(periods); var = var_trials_ann / periods
    e = 0.5772156649
    sr0 = math.sqrt(var) * ((1 - e) * N.inv_cdf(1 - 1 / n_trials) + e * N.inv_cdf(1 - 1 / (n_trials * math.e)))
    z = (sr - sr0) * math.sqrt(n_obs - 1) / math.sqrt(1 - skew * sr + (kurt - 1) / 4 * sr * sr)
    return N.cdf(z), sr0 * math.sqrt(periods)
srs = []
for line in open(".lab/runs/lab-results.jsonl"):
    r = json.loads(line)
    if r["set"] != "tuning": continue
    m = r["m"]
    for k in ("m1", "m10"):
        if isinstance(m, dict) and k in m: srs.append(m[k]["sharpe"])
    if isinstance(m, dict) and "sharpe" in m: srs.append(m["sharpe"])
srs = [s for s in srs if s == s and abs(s) < 10]
n_trials = int(json.load(open(".lab/runs/lab-variants.json"))["variants"])
sr_ann, n_obs = float(sys.argv[1]), int(sys.argv[2])
skew = float(sys.argv[3]) if len(sys.argv) > 3 else 0.0
kurt = float(sys.argv[4]) if len(sys.argv) > 4 else 3.0
p, sr0 = dsr(sr_ann, n_obs, n_trials, pvariance(srs), skew, kurt)
print(json.dumps({"trials": n_trials, "recorded_trial_sharpes": len(srs), "var_trial_sharpe": round(pvariance(srs), 4),
                  "expected_max_sharpe_under_null": round(sr0, 3), "candidate_sharpe": sr_ann, "dsr": round(p, 4)}))
