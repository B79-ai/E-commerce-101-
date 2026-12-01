# Stock Research page: refresh kit

Lives in `code-79/dashboard/`. Run commands from `code-79/`. Files used to refresh the Stock Research dashboard artifact
(https://claude.ai/artifact/2EangoKvHvmA9C68wjyBY5). Claude uses these from scheduled tasks.

- `refresh_crypto.py OUT_DIR` fetches CoinGecko's top 100 coins and writes `crypto.json` (no API key needed).
- `stock_prompt.txt` is the TradingAgents question used per ticker (replace `TICKER`); run with
  `NODE_USE_ENV_PROXY=1 TAURIC_API_KEY=placeholder node dist/cli/main.js -p "<prompt>"` after `npm ci --ignore-scripts && npm run build`.
  The real Tauric key is injected by the cloud environment's network settings; never put it in a file.
- `build_stocks.py OUT_DIR OUT_DIR TICKERS` turns the per-ticker JSON answers into `stocks.json`, `news.json` and `prices.csv`.
- `index.html` is a copy of the page's code; `test_page.js` renders it in Playwright with local data files for checking.
