"""US market section: S&P 500 close, biggest movers and largest companies, from Tauric's data API (no AI credits).

Usage: python3 -I code-79/dashboard/fetch_us_market.py OUT_DIR [MAP_COMPANIES_JSON]
Writes OUT_DIR/market.json, OUT_DIR/movers.json (3 gainers, 3 losers among ~1,100 large US companies, with
how many rose and fell) and, from map_companies.json (fetch_world_map.py), OUT_DIR/top_companies.json.
"""
import json, os, sys, time, urllib.error, urllib.parse, urllib.request

API = 'https://api.tauric.ai'
_last = [0.0]
# same name tidying as fetch_world_map.py
KEEP_UPPER = {'PLC', 'AG', 'SE', 'NV', 'ADR', 'SA', 'KB', 'KT', 'LG', 'POSCO', 'HSBC', 'ING', 'BP', 'GSK', 'UMC', 'ASE',
              'SK', 'ASML', 'HDFC', 'ICICI', 'BHP', 'TD', 'PDD', 'UFJ', 'SAP', 'ZTO', 'NVIDIA', 'ORIX', 'NIO'}
SPECIAL = {'Astrazeneca': 'AstraZeneca', 'Totalenergies': 'TotalEnergies', 'Bank Of': 'Bank of'}


def clean_name(n):
    """'TOYOTA MOTOR CORP/' -> 'Toyota Motor Corp'; 'BROOKFIELD Corp /ON' -> 'Brookfield Corp'."""
    import re
    n = re.sub(r'\s*/\s*[A-Za-z]{0,3}\s*$', '', n).strip()
    n = ' '.join(w if w.upper() in KEEP_UPPER or not (w.isupper() and len(w) > 1) else w.capitalize() for w in n.split())
    for a, b in SPECIAL.items():
        n = n.replace(a, b)
    return n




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
idx = get('/v1/markets/equity/indices') or {}
spx = next((x for x in idx.get('data', []) if (x.get('instrument') or {}).get('key') == 'series:us.equity_index.sp500'), {})
movers, counts = [], {}
for kind, typ in (('gainer', 'gainers'), ('loser', 'losers')):
    d = get('/v1/markets/equity/movers', type=typ, limit=3) or {}
    counts[kind] = d.get('qualifying')
    counts['measured'] = (d.get('population') or {}).get('measured')
    for x in d.get('data', [])[:3]:
        t = (x.get('instrument') or {}).get('key', '').split(':')[-1]
        p = get('/v1/securities/%s/profile' % urllib.parse.quote(t)) or {}
        movers.append(dict(type=kind, ticker=t, name=clean_name((x.get('instrument') or {}).get('name') or t),
                           what=p.get('industry') or p.get('sector') or '', change_pct=round((x.get('change') or {}).get('percent') or 0, 2),
                           market_cap_usd=x.get('market_cap')))
market = [dict(index='S&P 500', date=spx.get('session_date'), close=spx.get('price'),
               change_pct=round(((spx.get('change') or {}).get('percent') or 0), 2),
               rose=counts.get('gainer'), fell=counts.get('loser'), measured=counts.get('measured'))]
json.dump(market, open(os.path.join(out, 'market.json'), 'w'))
json.dump(movers, open(os.path.join(out, 'movers.json'), 'w'))
if len(sys.argv) > 2:
    cos = [c for c in json.load(open(sys.argv[2])) if c.get('market') == 'us']
    cos.sort(key=lambda c: -(c.get('market_cap_usd') or 0))
    top = [dict(rank=i + 1, ticker=c['ticker'], name=clean_name(c['name']),
                value_text='$%.2fT' % (c['market_cap_usd'] / 1e12) if c['market_cap_usd'] >= 1e12 else '$%.0fB' % (c['market_cap_usd'] / 1e9))
           for i, c in enumerate(cos[:10])]
    json.dump(top, open(os.path.join(out, 'top_companies.json'), 'w'))
print(market, [(m['ticker'], m['change_pct']) for m in movers])
