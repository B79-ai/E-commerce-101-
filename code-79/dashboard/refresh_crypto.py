"""Fetch the 100 largest cryptocurrencies from CoinGecko and write the page's crypto.json.

Usage: python3 -I dashboard/refresh_crypto.py OUT_DIR
Writes OUT_DIR/raw/markets.json (CoinGecko's answer), OUT_DIR/crypto.json (rows for the page) and
OUT_DIR/btc_history.json (Bitcoin's daily closing prices for the last 90 days, for the price-tree model).
"""
import json, os, sys, time, urllib.request

URL = ("https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc"
       "&per_page=100&page=1&price_change_percentage=24h,7d&sparkline=false")
STABLE = {'usdt', 'usdc', 'dai', 'usde', 'fdusd', 'tusd', 'usds', 'pyusd', 'usd1', 'usdtb', 'rlusd', 'bsc-usd',
          'susde', 'buidl', 'usdf', 'usdg', 'gho', 'frax', 'usdd', 'lusd', 'eurc'}

HIST_URL = "https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily"


def fetch(url):
    for attempt in range(4):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return json.load(r)
        except Exception:  # rate limit or network hiccup
            if attempt == 3:
                raise
            time.sleep(30)


out = sys.argv[1]
os.makedirs(os.path.join(out, 'raw'), exist_ok=True)
data = fetch(URL)
json.dump(data, open(os.path.join(out, 'raw', 'markets.json'), 'w'))

rows = []
for c in data:
    price = c.get('current_price')
    name = c['name']
    stable = c['symbol'] in STABLE or (price and abs(price - 1) < 0.03 and 'usd' in name.lower()) \
        or (price and abs(price - 1) < 0.01 and 'stable' in name.lower())
    rows.append(dict(
        id=c['id'], symbol=c['symbol'].upper(), name=name, price=price,
        market_cap=c.get('market_cap'), rank=c.get('market_cap_rank'), volume_24h=c.get('total_volume'),
        change_24h_pct=round(c.get('price_change_percentage_24h_in_currency') or c.get('price_change_percentage_24h') or 0, 2),
        change_7d_pct=round(c.get('price_change_percentage_7d_in_currency') or 0, 2),
        high_24h=c.get('high_24h'), low_24h=c.get('low_24h'), stablecoin=bool(stable), updated=c.get('last_updated')))
json.dump(rows, open(os.path.join(out, 'crypto.json'), 'w'))
print(len(rows), 'coins, as of', rows[0]['updated'] if rows else None)

hist = fetch(HIST_URL)
json.dump(hist, open(os.path.join(out, 'raw', 'btc_history.json'), 'w'))
days = {}
for ms, price in hist.get('prices', []):
    days[time.strftime('%Y-%m-%d', time.gmtime(ms / 1000))] = price  # last point of each day wins
hrows = [dict(date=d, close=round(p, 2)) for d, p in sorted(days.items())]
json.dump(hrows, open(os.path.join(out, 'btc_history.json'), 'w'))
print(len(hrows), 'days of BTC history,', hrows[0]['date'] if hrows else None, 'to', hrows[-1]['date'] if hrows else None)
