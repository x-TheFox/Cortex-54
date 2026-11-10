#!/usr/bin/env python3
"""Long price history for the engine lab (audit §6.3/§7). Writes gzip JSON to .lab/cache/history/ (git-ignored)
and a manifest (source URL, retrieval time, sha256, rows, first/last bar) to .lab/runs/history-manifest.json.

  python3 -I scripts/lab/fetch_history.py crypto   # Binance public mirror, USDT pairs, 1d + 1h, 2017-08 → now (research only)
  python3 -I scripts/lab/fetch_history.py crypto-alpaca   # Alpaca USD pairs, 1d + 1h, 2021-01 → now (publishable)
  python3 -I scripts/lab/fetch_history.py equity   # Alpaca market data (SIP, >15 min old is free), 1Day, raw + all

Crypto: Savant trades USD pairs on Alpaca; Binance USDT pairs are the longest free proxy (USDT ≈ USD; depeg days are
noted, not adjusted). Equities: `raw` = as traded (for splits on the day), `all` = split+dividend adjusted (total
return). Bars carry the bar's open time; a daily bar becomes available at its close (open + 1 day).
"""
import gzip, hashlib, json, os, sys, time, urllib.parse, urllib.request
from datetime import datetime, timezone

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT = os.path.join(ROOT, ".lab", "cache", "history")
MAN = os.path.join(ROOT, "docs", "results", "runs", "history-manifest.json")
os.makedirs(OUT, exist_ok=True)
os.makedirs(os.path.dirname(MAN), exist_ok=True)
manifest = json.load(open(MAN)) if os.path.exists(MAN) else {}

CRYPTO = ["BTC", "ETH", "SOL", "XRP", "LINK", "AVAX", "DOGE", "LTC", "BCH", "DOT", "UNI", "AAVE", "ADA"]
EQUITY = ["SPY", "QQQ", "IWM", "DIA", "SH", "PSQ", "RWM", "BITI", "COIN", "MSTR", "IBIT", "AAPL", "MSFT", "NVDA",
          "AMZN", "META", "GOOGL", "TSLA", "AMD", "AVGO", "NFLX", "JPM", "XOM", "TLT", "GLD", "BIL"]


def get(url, headers=None, tries=5):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "savant-audit-history/1.0", **(headers or {})})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read())
        except Exception as e:  # noqa: BLE001
            wait = 2 ** i
            print(f"  retry {i + 1} after {e!r} ({wait}s)", file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError(f"failed: {url.split('?')[0]}")


def save(name, rows, src):
    path = os.path.join(OUT, f"{name}.json.gz")
    data = json.dumps(rows, separators=(",", ":")).encode()
    with gzip.open(path, "wb") as f:
        f.write(data)
    manifest[name] = {
        "source": src, "retrieved": datetime.now(timezone.utc).isoformat(), "sha256": hashlib.sha256(data).hexdigest(),
        "rows": len(rows), "first": rows[0][0] if rows else None, "last": rows[-1][0] if rows else None,
    }
    json.dump(manifest, open(MAN, "w"), indent=1, sort_keys=True)
    print(f"{name}: {len(rows)} rows")


def crypto():
    base = "https://data-api.binance.vision/api/v3/klines"
    for sym in CRYPTO:
        for interval, step in (("1d", 86_400_000), ("1h", 3_600_000)):
            name = f"binance-{sym}USDT-{interval}"
            if name in manifest and time.time() * 1000 - manifest[name]["last"] < 3 * step:
                continue
            start, rows = int(datetime(2017, 8, 1, tzinfo=timezone.utc).timestamp() * 1000), []
            while True:
                q = urllib.parse.urlencode({"symbol": f"{sym}USDT", "interval": interval, "startTime": start, "limit": 1000})
                k = get(f"{base}?{q}")
                if not k:
                    break
                # [open_ms, o, h, l, c, base_volume, quote_volume]
                rows += [[int(x[0]), float(x[1]), float(x[2]), float(x[3]), float(x[4]), float(x[5]), float(x[7])] for x in k]
                start = int(k[-1][0]) + step
                if len(k) < 1000 or start > time.time() * 1000:
                    break
                time.sleep(0.15)
            if rows:
                save(name, rows, f"{base}?symbol={sym}USDT&interval={interval}")


def equity():
    env = {}
    for line in open(os.path.expanduser("~/.savant-audit/secrets.env")):
        if "=" in line and not line.startswith("#"):
            k, v = line.strip().split("=", 1)
            env[k.strip()] = v.split(" #")[0].strip().strip('"').strip("'")
    h = {"APCA-API-KEY-ID": env["ALPACA_API_KEY_ID"], "APCA-API-SECRET-KEY": env["ALPACA_API_SECRET_KEY"]}
    base = "https://data.alpaca.markets/v2/stocks/bars"
    for adj in ("raw", "all"):
        for sym in EQUITY:
            name = f"alpaca-{sym}-1d-{adj}"
            rows, token = [], None
            while True:
                q = {"symbols": sym, "timeframe": "1Day", "start": "2016-01-01T00:00:00Z", "adjustment": adj,
                     "feed": "sip", "limit": 10000, "end": datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00Z")}
                if token:
                    q["page_token"] = token
                d = get(f"{base}?{urllib.parse.urlencode(q)}", h)
                for b in (d.get("bars") or {}).get(sym, []):
                    t = int(datetime.fromisoformat(b["t"].replace("Z", "+00:00")).timestamp() * 1000)
                    rows.append([t, b["o"], b["h"], b["l"], b["c"], b["v"], b.get("vw")])
                token = d.get("next_page_token")
                if not token:
                    break
                time.sleep(0.3)
            if rows:
                save(name, rows, f"{base}?symbols={sym}&timeframe=1Day&adjustment={adj}&feed=sip")
            time.sleep(0.3)


def alpaca_env():
    env = {}
    for line in open(os.path.expanduser("~/.savant-audit/secrets.env")):
        if "=" in line and not line.startswith("#"):
            k, v = line.strip().split("=", 1)
            env[k.strip()] = v.split(" #")[0].strip().strip('"').strip("'")
    return {"APCA-API-KEY-ID": env["ALPACA_API_KEY_ID"], "APCA-API-SECRET-KEY": env["ALPACA_API_SECRET_KEY"]}


def crypto_alpaca():
    """W5-D-001: Alpaca's own crypto bars (USD pairs, from 2021-01-01), for every number that gets published.
    Binance's public data stays for private research on 2018-2020 only (its terms exclude commercial use)."""
    h = alpaca_env()
    base = "https://data.alpaca.markets/v1beta3/crypto/us/bars"
    for sym in CRYPTO:
        for tf, interval in (("1Day", "1d"), ("1Hour", "1h")):
            name = f"alpaca-{sym}USD-{interval}"
            rows, token = [], None
            while True:
                q = {"symbols": f"{sym}/USD", "timeframe": tf, "start": "2021-01-01T00:00:00Z", "limit": 10000,
                     "end": datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00Z"), "sort": "asc"}
                if token:
                    q["page_token"] = token
                d = get(f"{base}?{urllib.parse.urlencode(q)}", h)
                for b in (d.get("bars") or {}).get(f"{sym}/USD", []):
                    t = int(datetime.fromisoformat(b["t"].replace("Z", "+00:00")).timestamp() * 1000)
                    rows.append([t, b["o"], b["h"], b["l"], b["c"], b["v"], b.get("vw")])
                token = d.get("next_page_token")
                if not token:
                    break
                time.sleep(0.3)
            if rows:
                save(name, rows, f"{base}?symbols={sym}/USD&timeframe={tf}")
            time.sleep(0.3)


if __name__ == "__main__":
    {"crypto": crypto, "crypto-alpaca": crypto_alpaca, "equity": equity}[sys.argv[1]]()
