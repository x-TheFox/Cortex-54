"""Fetch Alpaca news for a window and symbols into .lab/cache/news/ (ignored). Keys from ~/.savant-audit/secrets.env.
   python3 -I scripts/lab/fetch_news.py 2026-10-01 2026-10-31 BTCUSD,ETHUSD,...  → news-<from>-<to>.json"""
import json, os, sys, time, urllib.request, urllib.parse
env = {}
for l in open(os.path.expanduser("~/.savant-audit/secrets.env")):
    if "=" in l and not l.startswith("#"):
        k, v = l.split("=", 1); env[k.strip()] = v.split(" #")[0].strip().strip("\"'")
start, end, syms = sys.argv[1], sys.argv[2], sys.argv[3]
out, tok = [], None
while True:
    q = {"start": f"{start}T00:00:00Z", "end": f"{end}T23:59:59Z", "limit": "50", "symbols": syms, "sort": "asc", "include_content": "false"}
    if tok: q["page_token"] = tok
    req = urllib.request.Request("https://data.alpaca.markets/v1beta1/news?" + urllib.parse.urlencode(q),
        headers={"APCA-API-KEY-ID": env["ALPACA_API_KEY_ID"], "APCA-API-SECRET-KEY": env["ALPACA_API_SECRET_KEY"]})
    d = json.load(urllib.request.urlopen(req, timeout=30))
    out += d.get("news", []); tok = d.get("next_page_token")
    if not tok: break
    time.sleep(0.35)
path = f".lab/cache/news/news-{start}-{end}.json"
json.dump(out, open(path, "w"))
print(len(out), "items →", path)
