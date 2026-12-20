"""Fetch a year of daily prices for AI stocks and the indexes from Tauric's data API (no AI credits).

Usage: python3 -I code-79/dashboard/fetch_ai_names.py OUT_DIR [YEARS]
Writes OUT_DIR/ai_meta.json (one row per ticker), OUT_DIR/ai_bars.csv (ticker,date,close,volume; YEARS of
history, default 3, fetched in the API's 366-day windows)
and OUT_DIR/us_breadth.json (US index moves and sector breadth for the latest session).
"""
import csv, datetime, json, os, sys, time, urllib.error, urllib.parse, urllib.request

API = 'https://api.tauric.ai'
# ticker, group, short label
NAMES = [
    ('SPY', 'Index fund', 'S&P 500 fund'), ('QQQ', 'Index fund', 'Nasdaq-100 fund'), ('SOXX', 'Index fund', 'Semiconductor fund'),
    ('NVDA', 'AI chips', 'NVIDIA'), ('AMD', 'AI chips', 'AMD'), ('AVGO', 'AI chips', 'Broadcom'), ('TSM', 'AI chips', 'TSMC (US shares)'),
    ('ASML', 'AI chips', 'ASML (US shares)'), ('MU', 'Memory', 'Micron'), ('SNDK', 'Memory', 'SanDisk'),
    ('NBIS', 'Neocloud', 'Nebius'), ('CRWV', 'Neocloud', 'CoreWeave'),
    ('ORCL', 'Software', 'Oracle'), ('PLTR', 'Software', 'Palantir'), ('MSFT', 'Software', 'Microsoft'), ('SAP', 'Software', 'SAP (US shares)'),
    ('GOOGL', 'Platforms', 'Alphabet'), ('AMZN', 'Platforms', 'Amazon'), ('META', 'Platforms', 'Meta'), ('BABA', 'Platforms', 'Alibaba (US shares)'),
]
_last = [0.0]


def get(path, **params):
    url = API + path + ('?' + urllib.parse.urlencode(params) if params else '')
    for attempt in range(3):
        wait = 1.1 - (time.time() - _last[0])
        if wait > 0:
            time.sleep(wait)
        _last[0] = time.time()
        req = urllib.request.Request(url, headers={'Authorization': 'Bearer placeholder', 'User-Agent': 'stock-dashboard'})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code == 429 and attempt < 2:
                time.sleep(30)
                continue
            raise


out = sys.argv[1]
os.makedirs(out, exist_ok=True)
YEARS = int(sys.argv[2]) if len(sys.argv) > 2 else 3
today = datetime.date.today()


def history(t):
    """Daily bars for the last YEARS years, oldest first, fetched one 365-day window at a time."""
    bars, end = {}, today
    for _ in range(YEARS):
        start = end - datetime.timedelta(days=365)
        h = get('/v1/securities/%s/history' % t, interval='1d', start=start.isoformat(), end=end.isoformat(), limit=400)
        rows = (h or {}).get('data', [])
        for b in rows:
            bars[b['date']] = b
        if not rows:
            break  # listed more recently than this window
        end = start - datetime.timedelta(days=1)
    return [bars[d] for d in sorted(bars)] or None


meta, bars = [], []
for t, group, label in NAMES:
    q = get('/v1/securities/%s/quote' % t)
    p = get('/v1/securities/%s/profile' % t) or {}
    h = history(t)
    if not q or not h:
        print('skip', t)
        continue
    rows = [b for b in h if b.get('close')]
    for b in rows:
        bars.append([t, b['date'], b['close'], b.get('volume') or 0])
    name = (q.get('instrument') or {}).get('name') or t
    meta.append(dict(ticker=t, name=label or name, group=group, country=p.get('country') or ('United States' if group == 'Index fund' else None),
                     market_cap_usd=p.get('market_cap'), first_date=rows[0]['date'] if rows else None,
                     last_date=rows[-1]['date'] if rows else None))
    print(t, len(rows), 'days', flush=True)
idx = get('/v1/markets/equity/indices') or {}
summ = get('/v1/markets/equity/summary') or {}
breadth = dict(
    session_date=(summ.get('breadth') or {}).get('session_date'),
    sectors_up=(summ.get('breadth') or {}).get('positive_sectors'), sectors_total=(summ.get('breadth') or {}).get('measured_sectors'),
    indices=[dict(name=(x.get('instrument') or {}).get('name'), level=x.get('price'),
                  change_pct=round(((x.get('change') or {}).get('percent') or 0), 2), high_52w=(x.get('range_52w') or {}).get('high'))
             for x in idx.get('data', [])])
json.dump(meta, open(os.path.join(out, 'ai_meta.json'), 'w'))
json.dump([breadth], open(os.path.join(out, 'us_breadth.json'), 'w'))
with open(os.path.join(out, 'ai_bars.csv'), 'w', newline='') as f:
    w = csv.writer(f, lineterminator='\n')
    w.writerow(['ticker', 'date', 'close', 'volume'])
    w.writerows(bars)
print(len(meta), 'tickers,', len(bars), 'bars; breadth', breadth['sectors_up'], 'of', breadth['sectors_total'])
