import json, sys, csv, re, os
d = sys.argv[1]; out = sys.argv[2]; tickers = sys.argv[3].split(',')
stocks, news, prices = [], [], []
for t in tickers:
    p = os.path.join(d, t + '.out')
    if not os.path.exists(p) or not os.path.getsize(p): print('missing', t); continue
    txt = open(p).read().strip()
    txt = txt[txt.find('{'): txt.rfind('}') + 1]
    try: j = json.loads(txt)
    except Exception as e: print('bad json', t, e); continue
    for r in j.pop('prices', []) or []:
        prices.append([j['ticker']] + list(r))
    for n in j.pop('news', []) or []:
        news.append({'ticker': j['ticker'], **n})
    stocks.append(j)
    print(t, len([r for r in prices if r[0] == j['ticker']]), 'days', len([n for n in news if n['ticker'] == j['ticker']]), 'news', j.get('price'))
json.dump(stocks, open(os.path.join(out, 'stocks.json'), 'w'))
json.dump(news, open(os.path.join(out, 'news.json'), 'w'))
with open(os.path.join(out, 'prices.csv'), 'w', newline='') as f:
    w = csv.writer(f, lineterminator='\n'); w.writerow(['ticker', 'date', 'open', 'high', 'low', 'close', 'volume']); w.writerows(prices)
