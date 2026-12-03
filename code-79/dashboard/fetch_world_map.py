"""Fetch world-map data straight from Tauric's data API (no AI credits needed).

Usage: python3 -I code-79/dashboard/fetch_world_map.py OUT_DIR
Needs the Tauric key, which the cloud environment's network settings add to requests to api.tauric.ai.
Writes OUT_DIR/map_markets.json (one row per market) and OUT_DIR/map_companies.json (one row per company).
Tauric covers US-listed shares only, so non-US companies appear through their US listings (ADRs).
"""
import json, math, os, sys, time, urllib.error, urllib.parse, urllib.request

API = 'https://api.tauric.ai'
# market id, country, region, index series key (None if Tauric has none), index name, candidate US-listed tickers
MARKETS = [
    ('us', 'United States', 'Americas', 'us.equity_index.sp500', 'S&P 500',
     'NVDA AAPL MSFT GOOGL AMZN META AVGO TSLA BRK.B JPM LLY V WMT ORCL XOM'),
    ('ca', 'Canada', 'Americas', 'ca.equity_index.sp_tsx_composite', 'S&P/TSX Composite', 'RY SHOP TD ENB BN CNQ CP CNI BMO TRI'),
    ('jp', 'Japan', 'Asia', 'jp.equity_index.nikkei_225', 'Nikkei 225', 'TM SONY MUFG SMFG MFG HMC NMR IX TAK'),
    ('kr', 'South Korea', 'Asia', 'kr.equity_index.kospi', 'KOSPI', 'KB SHG PKX KEP SKM WF KT LPL'),
    ('hk', 'Hong Kong', 'Asia', 'hk.equity_index.hang_seng', 'Hang Seng', 'BABA HSBC JD NTES TCOM BIDU LI YUMC NIO'),
    ('cn', 'China (mainland)', 'Asia', 'cn.equity_index.csi_300', 'CSI 300', 'PDD BEKE ZTO TME'),
    ('tw', 'Taiwan', 'Asia', None, 'TAIEX', 'TSM UMC ASX CHT HIMX'),
    ('in', 'India', 'Asia', 'in.equity_index.nifty_50', 'Nifty 50', 'HDB IBN INFY WIT RDY'),
    ('au', 'Australia', 'Asia', 'au.equity_index.sp_asx_200', 'S&P/ASX 200', 'BHP WDS JHX'),
    ('th', 'Thailand', 'Asia', None, 'SET50', ''),
    ('nl', 'Netherlands', 'Europe', 'ea.equity_index.euro_stoxx_50', 'Euro Stoxx 50', 'ASML ING PHG'),
    ('de', 'Germany', 'Europe', 'de.equity_index.dax', 'DAX', 'SAP DB FMS'),
    ('fr', 'France', 'Europe', 'fr.equity_index.cac_40', 'CAC 40', 'TTE SNY'),
    ('gb', 'United Kingdom', 'Europe', 'gb.equity_index.ftse_100', 'FTSE 100', 'AZN SHEL HSBC UL RIO BP GSK BTI DEO LYG BCS NGG RELX'),
]
PRODUCTS_INDEX = {'ca': 'S&P/TSX 60', 'kr': 'KOSPI 200', 'nl': 'AEX'}
NASDAQ100 = {'NVDA', 'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'AVGO', 'TSLA', 'ASML', 'PDD', 'AZN', 'SHOP', 'JD', 'NTES', 'BIDU'}
PER_MARKET = 10
_last = [0.0]


def get(path):
    for attempt in range(3):
        wait = 1.1 - (time.time() - _last[0])  # stay under 60 requests a minute
        if wait > 0:
            time.sleep(wait)
        _last[0] = time.time()
        req = urllib.request.Request(API + path, headers={'Authorization': 'Bearer placeholder', 'User-Agent': 'stock-dashboard'})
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


EQUITY_CONCEPTS = ('EquityAttributableToOwnersOfParent', 'StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest', 'Equity')
_fx = {}


def usd_per(cur):
    """US dollars per one unit of currency `cur`, from Tauric's FX quotes."""
    if cur == 'USD':
        return 1.0
    if cur not in _fx:
        rate = None
        q = get('/v1/fx/USD%s/quote' % cur)
        if q and q.get('price'):
            rate = 1 / q['price']
        else:
            q = get('/v1/fx/%sUSD/quote' % cur)
            if q and q.get('price'):
                rate = q['price']
        if rate is None:  # Tauric lacks some Asian currencies: fall back to CoinGecko's exchange rates
            if '_cg' not in _fx:
                with urllib.request.urlopen('https://api.coingecko.com/api/v3/exchange_rates', timeout=60) as r:
                    _fx['_cg'] = json.load(r).get('rates', {})
            cg = _fx['_cg']
            if cur.lower() in cg and 'usd' in cg:
                rate = cg['usd']['value'] / cg[cur.lower()]['value']
        _fx[cur] = rate
    return _fx[cur]


def book_equity_usd(t):
    """Latest annual shareholders' equity in US dollars, from the balance sheet; None if not found."""
    d = get('/v1/securities/%s/financials?statement=balance_sheet&period_type=annual&limit=1' % urllib.parse.quote(t))
    for period in (d or {}).get('data', [])[:1]:
        lines = period.get('lines', [])
        for want in EQUITY_CONCEPTS:
            for l in lines:
                if any(c.split(':')[-1] == want for c in l.get('concepts') or []) and l.get('value'):
                    rate = usd_per((l.get('unit') or {}).get('currency') or 'USD')
                    return l['value'] * rate if rate else None
    return None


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


def pct(x):
    return None if x is None else round(x * 100, 2)


out = sys.argv[1]
os.makedirs(out, exist_ok=True)
markets, companies = [], []
for mid, country, region, series, index_name, tickers in MARKETS:
    m = dict(id=mid, country=country, region=region, index=index_name, products_index=PRODUCTS_INDEX.get(mid, index_name), index_level=None, index_change_pct=None, as_of=None)
    if series:
        s = get('/v1/series/' + urllib.parse.quote('series:' + series, safe=':'))
        q = (s or {}).get('quote') or {}
        m.update(index_level=q.get('price'), index_change_pct=round(((q.get('change') or {}).get('percent') or 0), 2) if q.get('change') else None,
                 as_of=q.get('session_date'))
    rows = []
    for t in tickers.split():
        p = get('/v1/securities/%s/profile' % urllib.parse.quote(t))
        q = get('/v1/securities/%s/quote' % urllib.parse.quote(t))
        if not p or not q or not p.get('market_cap'):
            continue
        price = q.get('price')
        # Tauric's own ratio is unreliable for US listings of foreign companies (ADR share ratios), and
        # sometimes 0 when missing, so non-US companies always use their balance sheet.
        pb = p.get('price_to_book') if mid == 'us' and p.get('price_to_book') else None
        pb_source = 'Tauric profile' if pb else None
        if not pb:
            eq = book_equity_usd(t)
            if eq and eq > 0:
                pb, pb_source = p['market_cap'] / eq, 'company value ÷ latest annual equity (converted to USD)'
        rows.append(dict(
            market=mid, ticker=t, name=clean_name((q.get('instrument') or {}).get('name') or t), country=p.get('country') or country,
            sector=p.get('sector'), industry=p.get('industry'), market_cap_usd=p.get('market_cap'), price=price,
            change_pct=round(((q.get('change') or {}).get('percent') or 0), 2) if q.get('change') else None,
            price_to_book=round(pb, 2) if pb and pb >= 0.05 else None, price_to_book_source=pb_source if pb and pb >= 0.05 else None,
            book_value_per_share=round(price / pb, 2) if price and pb and pb >= 0.05 else None,
            revenue_growth_pct=pct(p.get('revenue_growth')), operating_margin_pct=pct(p.get('operating_margin')),
            profit_margin_pct=pct(p.get('profit_margin')), roe_pct=pct(p.get('return_on_equity')),
            earnings_growth_pct=pct(p.get('earnings_growth')),
            debt_to_equity=round(p['debt_to_equity'], 2) if p.get('debt_to_equity') is not None else None,
            via_adr=mid != 'us', nasdaq100=t in NASDAQ100, as_of=q.get('session_date')))
    rows.sort(key=lambda r: -r['market_cap_usd'])
    companies += rows[:PER_MARKET]
    m['companies'] = len(rows[:PER_MARKET])
    markets.append(m)
    print(country, m['index_level'], m['index_change_pct'], len(rows), 'companies', flush=True)
json.dump(markets, open(os.path.join(out, 'map_markets.json'), 'w'))
json.dump(companies, open(os.path.join(out, 'map_companies.json'), 'w'))
print(len(markets), 'markets,', len(companies), 'companies')
