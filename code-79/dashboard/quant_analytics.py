"""Risk and performance analytics for the dashboard's AI names, with QuantStats and gs-quant.

Usage: <venv>/bin/python code-79/dashboard/quant_analytics.py BARS_CSV OUT_DIR [--tearsheets]
Needs: pip install quantstats gs-quant   (only gs_quant.timeseries is used: it runs offline, no Marquee login)
Reads the daily closes in BARS_CSV (ticker,date,close,volume; from fetch_ai_names.py) and writes:
  OUT_DIR/risk_metrics.json   {rows, meta}: one row per ticker, QuantStats metrics vs SPY plus latest gs-quant values
  OUT_DIR/risk_rolling.csv    weekly 63-day rolling volatility, beta and correlation vs SPY (gs-quant)
  OUT_DIR/tearsheets/<T>.html full QuantStats reports vs SPY (with --tearsheets)
Returns are simple daily returns of closes adjusted for splits and dividends; risk-free rate 0%.
"""
import json, os, sys, warnings

import pandas as pd
import quantstats as qs
import gs_quant.timeseries as ts

warnings.filterwarnings('ignore')
bars_csv, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
BENCH = 'SPY'
WINDOW = 63  # about three months of trading days

df = pd.read_csv(bars_csv, parse_dates=['date'])
prices = df.pivot(index='date', columns='ticker', values='close').sort_index()
bench_px = prices[BENCH].dropna()
bench_ret = bench_px.pct_change().dropna()


def num(x, dp=4):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if pd.isna(x) or x in (float('inf'), float('-inf')) else round(x, dp)


rows, rolling = [], []
for t in prices.columns:
    px = prices[t].dropna()
    ret = px.pct_change().dropna()
    if len(ret) < WINDOW:
        continue
    b = bench_ret.reindex(ret.index).dropna()
    r = ret.reindex(b.index)
    greeks = qs.stats.greeks(r, b) if t != BENCH else {'alpha': 0.0, 'beta': 1.0}
    row = dict(
        ticker=t, start=str(px.index[0].date()), end=str(px.index[-1].date()), days=int(len(ret)),
        total_return_pct=num(qs.stats.comp(ret) * 100, 2), cagr_pct=num(qs.stats.cagr(ret, periods=252) * 100, 2),
        volatility_pct=num(qs.stats.volatility(ret, periods=252) * 100, 2),
        sharpe=num(qs.stats.sharpe(ret, periods=252), 2), sortino=num(qs.stats.sortino(ret, periods=252), 2),
        max_drawdown_pct=num(qs.stats.max_drawdown(px) * 100, 2), calmar=num(qs.stats.calmar(ret), 2),
        var_95_pct=num(qs.stats.value_at_risk(ret) * 100, 2), cvar_95_pct=num(qs.stats.cvar(ret) * 100, 2),
        win_rate_pct=num(qs.stats.win_rate(ret) * 100, 1), best_day_pct=num(qs.stats.best(ret) * 100, 2),
        worst_day_pct=num(qs.stats.worst(ret) * 100, 2),
        beta=num(greeks['beta'], 2), alpha_pct=num(greeks['alpha'] * 100, 2),
    )
    # gs-quant rolling analytics vs SPY
    vol = ts.volatility(px, ts.Window(WINDOW, WINDOW))
    if t != BENCH:
        bx = bench_px.reindex(px.index).dropna()
        p2 = px.reindex(bx.index)
        beta = ts.beta(p2, bx, ts.Window(WINDOW, WINDOW))
        corr = ts.correlation(p2, bx, ts.Window(WINDOW, WINDOW))
    else:
        beta = corr = pd.Series(1.0, index=px.index)
    z = ts.zscores(px, ts.Window(WINDOW, WINDOW))
    row.update(vol_3m_pct=num(vol.iloc[-1], 2), beta_3m=num(beta.iloc[-1], 2), corr_3m=num(corr.iloc[-1], 2),
               price_z_3m=num(z.iloc[-1], 2))
    rows.append(row)
    weekly = pd.DataFrame({'vol': vol, 'beta': beta, 'corr': corr}).dropna().resample('W-FRI').last().dropna()
    for d, v in weekly.iterrows():
        rolling.append(dict(ticker=t, date=str(d.date()), vol_3m_pct=num(v['vol'], 2), beta_3m=num(v['beta'], 3), corr_3m=num(v['corr'], 3)))
    if '--tearsheets' in sys.argv:
        os.makedirs(os.path.join(out, 'tearsheets'), exist_ok=True)
        qs.reports.html(ret, benchmark=None if t == BENCH else b.rename('SPY'), periods_per_year=252, rf=0.0,
                        title='%s vs SPY' % t, output=os.path.join(out, 'tearsheets', t + '.html'))
    print(t, row['sharpe'], row['max_drawdown_pct'], row['beta'], row['vol_3m_pct'], flush=True)

code = open(__file__).read()
json.dump(dict(rows=rows, meta=[
    dict(label='quant_analytics.py', value=code, type='code', lang='python'),
    dict(label='Input', value='ai_bars.csv (daily closes from Tauric)'),
    dict(label='Libraries', value='quantstats %s, gs-quant (gs_quant.timeseries only)' % qs.__version__),
]), open(os.path.join(out, 'risk_metrics.json'), 'w'))
pd.DataFrame(rolling).to_csv(os.path.join(out, 'risk_rolling.csv'), index=False)
print(len(rows), 'tickers;', len(rolling), 'weekly rolling rows')
