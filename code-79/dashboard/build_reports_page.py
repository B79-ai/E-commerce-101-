"""Build the 'QuantStats Reports' index page (https://claude.ai/artifact/FxXDZ7yUX167RU9uFTEpGv).

Usage: python3 -I code-79/dashboard/build_reports_page.py QUANT_DIR AI_DIR OUT_DIR
Reads QUANT_DIR/risk_metrics.json and QUANT_DIR/tearsheets/*.html (from quant_analytics.py --tearsheets) and
AI_DIR/ai_meta.json, and writes OUT_DIR/index.html plus OUT_DIR/tearsheets/. Publish OUT_DIR/index.html with the
tearsheets as `files` to the same artifact URL.
"""
import json, os, shutil, sys

quant, ai, out = sys.argv[1:4]
here = os.path.dirname(os.path.abspath(__file__))
rows = json.load(open(os.path.join(quant, 'risk_metrics.json')))['rows']
meta = {m['ticker']: m for m in json.load(open(os.path.join(ai, 'ai_meta.json')))}
funds = ['SPY', 'QQQ', 'SOXX']
order = [t for t in funds if any(r['ticker'] == t for r in rows)] + \
    [r['ticker'] for r in sorted((r for r in rows if r['ticker'] not in funds), key=lambda r: -(r['sharpe'] or 0))]
by = {r['ticker']: r for r in rows}
data = [dict(by[t], name=meta.get(t, {}).get('name', ''), group=meta.get(t, {}).get('group', '')) for t in order]
end = max(r['end'] for r in rows)
page = open(os.path.join(here, 'reports_template.html')).read().replace('__DATA__', json.dumps(data)).replace('__END__', end)
os.makedirs(os.path.join(out, 'tearsheets'), exist_ok=True)
open(os.path.join(out, 'index.html'), 'w').write(page)
for f in os.listdir(os.path.join(quant, 'tearsheets')):
    shutil.copy(os.path.join(quant, 'tearsheets', f), os.path.join(out, 'tearsheets', f))
print(len(data), 'tickers to', end)
