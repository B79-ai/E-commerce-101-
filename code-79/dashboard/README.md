# Stock Research page: refresh kit

Lives in `code-79/dashboard/`. Run commands from `code-79/`. Files used to refresh the Stock Research dashboard artifact
(https://claude.ai/artifact/2EangoKvHvmA9C68wjyBY5). Claude uses these from scheduled tasks.

- `refresh_crypto.py OUT_DIR` fetches CoinGecko's top 100 coins and writes `crypto.json` (no API key needed).
- `stock_prompt.txt` is the TradingAgents question used per ticker (replace `TICKER`); run with
  `NODE_USE_ENV_PROXY=1 TAURIC_API_KEY=placeholder node dist/cli/main.js -p "<prompt>"` after `npm ci --ignore-scripts && npm run build`.
  The real Tauric key is injected by the cloud environment's network settings; never put it in a file.
- `build_stocks.py OUT_DIR OUT_DIR TICKERS` turns the per-ticker JSON answers into `stocks.json`, `news.json` and `prices.csv`.
- `index.html` is a copy of the page's code; `test_page.js` renders it in Playwright with local data files for checking.

## No-credit refreshers (Tauric data API, run daily)

- `fetch_world_map.py OUT_DIR`: world map markets and companies (about 4 minutes).
- `fetch_ai_names.py OUT_DIR [YEARS]`: 3 years of daily bars for the AI names and index funds, plus US breadth.
- `refresh_crypto.py OUT_DIR`: CoinGecko top 100 and Bitcoin's 90-day closes.
- `fetch_us_market.py OUT_DIR MAP_COMPANIES_JSON`: S&P 500 close, US breadth, biggest movers and the 10 largest US companies.

## Risk analytics (QuantStats + gs-quant)

Set up once: `python3 -m venv <scratchpad>/qsenv && <scratchpad>/qsenv/bin/pip install -r code-79/dashboard/requirements-quant.txt`.
Then `<scratchpad>/qsenv/bin/python code-79/dashboard/quant_analytics.py <ai_dir>/ai_bars.csv <quant_dir> --tearsheets`
and `python3 -I code-79/dashboard/build_reports_page.py <quant_dir> <ai_dir> <reports_dir>`.
Only `gs_quant.timeseries` is used (offline); nothing needs a Goldman Sachs Marquee login.

## Daily refresh (lean, no AI credits)

`bash code-79/dashboard/daily_refresh.sh <out_dir>` runs every free fetcher (world map, US market, MSFT/AAPL research,
AI names, QuantStats/gs-quant analytics, crypto) and writes `<out_dir>/upload.txt` listing dataset id and file.
Upload each file and update its dataset in one batch. TradingAgents (AI) is no longer used by the daily refresh:
`fetch_stocks.py` gets the same analyst, valuation and news data straight from Tauric's data API.
Replaced uploads are not deleted every day, to save steps; clean up old assets occasionally.
