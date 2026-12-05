"""Stock research for the page's stock section from Tauric's data API: no AI, no AI credits.

Usage: python3 -I code-79/dashboard/fetch_stocks.py OUT_DIR TICKER[,TICKER...]
Writes OUT_DIR/stocks.json, OUT_DIR/news.json and OUT_DIR/prices.csv in the same shape as build_stocks.py,
so the page needs no change. The one-line takeaway is written from the numbers by a fixed rule.
"""
import csv, datetime, json, os, sys, time, urllib.error, urllib.parse, urllib.request

API = 'https://api.tauric.ai'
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


def pct(x, dp=2):
    return None if x is None else round(x * 100, dp)


def two_sentences(text):
    parts = (text or '').replace('\n', ' ').split('. ')
    return '. '.join(parts[:2]).rstrip('.') + '.' if text else None


def takeaway(s):
    bits = []
    if s.get('rating') and s.get('target_mean') and s.get('price'):
        up = (s['target_mean'] / s['price'] - 1) * 100
        bits.append('Analysts rate %s a %s, with an average target %s%.0f%% %s the price.' % (
            s['name'].split(',')[0].split(' Inc')[0].split(' Corporation')[0], s['rating'].replace('_', ' '),
            '', abs(up), 'above' if up >= 0 else 'below'))
    g, m = s.get('revenue_growth_pct'), s.get('operating_margin_pct')
    if g is not None and m is not None:
        bits.append('Sales are %s %.0f%% a year with a %.0f%% operating margin.' % ('growing' if g >= 0 else 'shrinking', abs(g), m))
    return ' '.join(bits) or None


out, tickers = sys.argv[1], sys.argv[2].split(',')
os.makedirs(out, exist_ok=True)
today = datetime.date.today()
stocks, news, prices = [], [], []
for t in tickers:
    q = get('/v1/securities/%s/quote' % t) or {}
    p = get('/v1/securities/%s/profile' % t) or {}
    a = get('/v1/securities/%s/analyst' % t) or {}
    c = (get('/v1/securities/%s/calendar' % t) or {}).get('earnings') or {}
    h = get('/v1/securities/%s/history' % t, interval='1d', start=(today - datetime.timedelta(days=95)).isoformat(), end=today.isoformat()) or {}
    n = get('/v1/news', instrument='security:' + t, limit=12, collapse='story') or {}
    if not q.get('price'):
        print('skip', t)
        continue
    rng = q.get('range_52w') or {}
    s = dict(
        ticker=t, name=(q.get('instrument') or {}).get('name') or t, sector=p.get('sector'), industry=p.get('industry'),
        description=two_sentences(p.get('description')), employees=p.get('employees'),
        price=q.get('price'), price_date=q.get('session_date'), day_change_pct=round((q.get('change') or {}).get('percent') or 0, 4),
        market_cap=p.get('market_cap'), week52_high=rng.get('high'), week52_low=rng.get('low'),
        pe_trailing=p.get('pe_ratio'), pe_forward=p.get('forward_pe'), peg=p.get('peg_ratio'), price_to_sales=p.get('price_to_sales'),
        price_to_book=p.get('price_to_book'), profit_margin_pct=pct(p.get('profit_margin')), operating_margin_pct=pct(p.get('operating_margin')),
        revenue_growth_pct=pct(p.get('revenue_growth'), 1), earnings_growth_pct=pct(p.get('earnings_growth'), 1),
        debt_to_equity=p.get('debt_to_equity'), dividend_yield_pct=pct(p.get('dividend_yield')), beta=p.get('beta'),
        rating=a.get('recommendation'), strong_buy=a.get('strong_buy'), buy=a.get('buy'), hold=a.get('hold'), sell=a.get('sell'),
        strong_sell=a.get('strong_sell'), target_mean=a.get('target_mean_price'), target_median=a.get('target_median_price'),
        target_high=a.get('target_high_price'), target_low=a.get('target_low_price'), eps_trailing=a.get('trailing_eps'),
        eps_forward=a.get('forward_eps'), next_earnings_date=c.get('earnings_date'), next_eps_estimate=c.get('eps_estimate'),
        next_revenue_estimate=c.get('revenue_estimate'))
    s['takeaway'] = takeaway(s)
    stocks.append(s)
    seen = set()
    for art in n.get('data', []):
        title = art.get('title')
        if not title or title in seen:
            continue
        seen.add(title)
        summ = ((art.get('annotations') or {}).get('summary') or [None])[0]
        news.append(dict(ticker=t, date=(art.get('published_at') or '')[:10], headline=title, summary=summ, publisher=art.get('publisher')))
        if len(seen) == 5:
            break
    for b in (h.get('data') or [])[-63:]:
        if b.get('close'):
            prices.append([t, b['date'], b['open'], b['high'], b['low'], b['close'], b.get('volume') or 0])
    print(t, s['price'], s['price_date'], len(seen), 'news', flush=True)
json.dump(stocks, open(os.path.join(out, 'stocks.json'), 'w'))
json.dump(news, open(os.path.join(out, 'news.json'), 'w'))
with open(os.path.join(out, 'prices.csv'), 'w', newline='') as f:
    w = csv.writer(f, lineterminator='\n')
    w.writerow(['ticker', 'date', 'open', 'high', 'low', 'close', 'volume'])
    w.writerows(prices)
