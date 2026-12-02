"""Risk and performance analytics for the dashboard's AI names, with QuantStats and gs-quant.

Usage: <venv>/bin/python code-79/dashboard/quant_analytics.py BARS_CSV OUT_DIR [--tearsheets]
Needs: pip install quantstats gs-quant   (only gs_quant.timeseries is used: it runs offline, no Marquee login)
Reads the daily closes in BARS_CSV (ticker,date,close,volume; from fetch_ai_names.py) and writes:
  OUT_DIR/risk_metrics.json   {rows, meta}: one row per ticker, QuantStats metrics vs SPY plus latest gs-quant values
  OUT_DIR/risk_rolling.csv    weekly 63-day rolling volatility, beta and correlation vs SPY (gs-quant) and
                              126-day rolling Sharpe (QuantStats)
  OUT_DIR/qs_report.json      {rows, meta}: the QuantStats 'full' metrics list per ticker, next to SPY
  OUT_DIR/qs_periods.csv      monthly and yearly returns per ticker (QuantStats)
  OUT_DIR/qs_drawdowns.csv    the 5 worst drawdowns per ticker (QuantStats drawdown_details)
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


MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']


def col_index(c):
    return MONTHS.index(str(c)[:3].upper()) + 1 if str(c)[:3].upper() in MONTHS else 13


def num(x, dp=4):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if pd.isna(x) or x in (float('inf'), float('-inf')) else round(x, dp)


# The metrics shown from QuantStats' 'full' list: (section, QuantStats name, label, kind)
REPORT = [
    ('Returns', 'Cumulative Return', 'Total return', 'pct'), ('Returns', 'CAGR﹪', 'Yearly growth (CAGR)', 'pct'),
    ('Returns', 'MTD', 'This month', 'pct'), ('Returns', '3M', '3 months', 'pct'), ('Returns', '6M', '6 months', 'pct'),
    ('Returns', 'YTD', 'This year', 'pct'), ('Returns', '1Y', '1 year', 'pct'), ('Returns', '3Y (ann.)', '3 years, per year', 'pct'),
    ('Returns', 'Best Day', 'Best day', 'pct'), ('Returns', 'Worst Day', 'Worst day', 'pct'),
    ('Returns', 'Best Month', 'Best month', 'pct'), ('Returns', 'Worst Month', 'Worst month', 'pct'),
    ('Returns', 'Best Year', 'Best year', 'pct'), ('Returns', 'Worst Year', 'Worst year', 'pct'),
    ('Risk-adjusted', 'Sharpe', 'Sharpe', 'num'), ('Risk-adjusted', 'Prob. Sharpe Ratio', 'Chance Sharpe is above 0', 'pct'),
    ('Risk-adjusted', 'Smart Sharpe', 'Smart Sharpe', 'num'), ('Risk-adjusted', 'Sortino', 'Sortino', 'num'),
    ('Risk-adjusted', 'Omega', 'Omega', 'num'), ('Risk-adjusted', 'Calmar', 'Calmar', 'num'),
    ('Risk-adjusted', 'Recovery Factor', 'Recovery factor', 'num'), ('Risk-adjusted', 'Serenity Index', 'Serenity index', 'num'),
    ('Risk', 'Volatility (ann.)', 'Volatility (yearly)', 'pct'), ('Risk', 'Max Drawdown', 'Max drawdown', 'pct'),
    ('Risk', 'Max DD Period Start', 'Max drawdown began', 'date'), ('Risk', 'Max DD Date', 'Max drawdown bottom', 'date'),
    ('Risk', 'Max DD Period End', 'Max drawdown ended', 'date'), ('Risk', 'Longest DD Days', 'Longest drawdown, days', 'int'),
    ('Risk', 'Avg. Drawdown', 'Average drawdown', 'pct'), ('Risk', 'Ulcer Index', 'Ulcer index', 'num'),
    ('Risk', 'Daily Value-at-Risk', 'Bad day (VaR 95%)', 'pct'), ('Risk', 'Expected Shortfall (cVaR)', 'Average very bad day (cVaR)', 'pct'),
    ('Risk', 'Skew', 'Skew', 'num'), ('Risk', 'Kurtosis', 'Kurtosis (fat tails)', 'num'),
    ('Wins and losses', 'Win Days', 'Up days', 'pct'), ('Wins and losses', 'Win Month', 'Up months', 'pct'),
    ('Wins and losses', 'Win Quarter', 'Up quarters', 'pct'), ('Wins and losses', 'Win Year', 'Up years', 'pct'),
    ('Wins and losses', 'Avg. Win', 'Average up day', 'pct'), ('Wins and losses', 'Avg. Loss', 'Average down day', 'pct'),
    ('Wins and losses', 'Payoff Ratio', 'Payoff ratio', 'num'), ('Wins and losses', 'Profit Factor', 'Profit factor', 'num'),
    ('Wins and losses', 'Max Consecutive Wins', 'Longest winning streak, days', 'int'),
    ('Wins and losses', 'Max Consecutive Losses', 'Longest losing streak, days', 'int'),
    ('Wins and losses', 'Kelly Criterion', 'Kelly criterion', 'pct'), ('Wins and losses', 'Tail Ratio', 'Tail ratio', 'num'),
    ('Against SPY', 'Beta', 'Beta', 'num'), ('Against SPY', 'Alpha', 'Alpha (yearly)', 'alpha'),
    ('Against SPY', 'Correlation', 'Correlation', 'pct'), ('Against SPY', 'R^2', 'R² (share explained by SPY)', 'num'),
]


def cell(v, kind):
    if v is None or (isinstance(v, str) and v.strip() in ('', '-')):
        return None
    if kind == 'date':
        return str(v)[:10]
    try:
        x = float(str(v).replace('%', ''))
    except ValueError:
        return None
    if pd.isna(x):
        return None
    if kind == 'alpha':  # QuantStats gives yearly alpha as a fraction
        return round(x * 100, 2)
    return int(round(x)) if kind == 'int' else round(x, 2)


report, periods, drawdowns = [], [], []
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
    sharpe6 = qs.stats.rolling_sharpe(ret, rolling_period=126, periods_per_year=252)
    weekly = pd.DataFrame({'vol': vol, 'beta': beta, 'corr': corr}).dropna().resample('W-FRI').last().dropna()
    sh_w = sharpe6.resample('W-FRI').last()
    for d, v in weekly.iterrows():
        rolling.append(dict(ticker=t, date=str(d.date()), vol_3m_pct=num(v['vol'], 2), beta_3m=num(v['beta'], 3), corr_3m=num(v['corr'], 3),
                            sharpe_6m=num(sh_w.get(d), 2)))
    # QuantStats 'full' report metrics, next to SPY
    m = qs.reports.metrics(ret, benchmark=None if t == BENCH else b.rename('SPY'), rf=0.0, mode='full', display=False,
                           periods_per_year=252, as_pct=True)
    scol = 'Strategy' if 'Strategy' in m.columns else m.columns[-1]
    for section, key, label, kind in REPORT:
        if key not in m.index:
            continue
        report.append(dict(ticker=t, section=section, metric=label, kind='pct' if kind == 'alpha' else kind, value=cell(m.loc[key, scol], kind),
                           spy=cell(m.loc[key, 'Benchmark'], kind) if 'Benchmark' in m.columns else None))
    # monthly and yearly returns
    mr = qs.stats.monthly_returns(ret, eoy=True, compounded=True)
    for year, r_ in mr.iterrows():
        for col, v in r_.items():
            if pd.isna(v) or (col != 'EOY' and v == 0 and str(year) == str(px.index[0].year) and col_index(col) < px.index[0].month):
                continue
            periods.append(dict(ticker=t, year=int(year), period='Year' if col == 'EOY' else str(col)[:3].title(), return_pct=num(v * 100, 2)))
    # five worst drawdowns
    dd = qs.stats.drawdown_details(qs.stats.to_drawdown_series(ret))
    if len(dd):
        for _, d in dd.sort_values('max drawdown').head(5).iterrows():
            drawdowns.append(dict(ticker=t, start=str(d['start'])[:10], bottom=str(d['valley'])[:10],
                                  end=str(d['end'])[:10] if str(px.index[-1].date()) != str(d['end'])[:10] else '',
                                  depth_pct=num(d['max drawdown'], 2), days=int(d['days'])))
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
json.dump(dict(rows=report, meta=[dict(label='quant_analytics.py', value=code, type='code', lang='python'),
                                  dict(label='Input', value='ai_bars.csv (daily closes from Tauric)')]),
          open(os.path.join(out, 'qs_report.json'), 'w'))
pd.DataFrame(periods).to_csv(os.path.join(out, 'qs_periods.csv'), index=False)
pd.DataFrame(drawdowns).to_csv(os.path.join(out, 'qs_drawdowns.csv'), index=False)
print(len(report), 'report rows;', len(periods), 'period returns;', len(drawdowns), 'drawdowns')
print(len(rows), 'tickers;', len(rolling), 'weekly rolling rows')
