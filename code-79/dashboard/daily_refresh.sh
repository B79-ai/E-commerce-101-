#!/usr/bin/env bash
# Fetch everything the Stock Research page shows, in one go, from free sources (Tauric data API, CoinGecko).
# No AI credits are used. Usage: bash code-79/dashboard/daily_refresh.sh OUT_DIR
# Writes OUT_DIR/upload.txt: one "dataset_id<TAB>file" line per file to upload to the page.
set -euo pipefail
OUT="$1"; HERE="$(cd "$(dirname "$0")" && pwd)"; mkdir -p "$OUT"
QS="$OUT/qsenv/bin/python"
[ -x "$QS" ] || { python3 -m venv "$OUT/qsenv" && "$OUT/qsenv/bin/pip" install -q -r "$HERE/requirements-quant.txt"; }
python3 -I "$HERE/fetch_world_map.py" "$OUT/map" | tail -1
python3 -I "$HERE/fetch_us_market.py" "$OUT/usmkt" "$OUT/map/map_companies.json" | tail -c 300; echo
python3 -I "$HERE/fetch_stocks.py" "$OUT/stocks" MSFT,AAPL | tail -2
python3 -I "$HERE/fetch_ai_names.py" "$OUT/ai" | tail -1
"$QS" "$HERE/quant_analytics.py" "$OUT/ai/ai_bars.csv" "$OUT/quant" 2>/dev/null | tail -1
python3 -I "$HERE/refresh_crypto.py" "$OUT/crypto" | tail -2
cat > "$OUT/upload.txt" <<LIST
map_markets	$OUT/map/map_markets.json
map_companies	$OUT/map/map_companies.json
market	$OUT/usmkt/market.json
movers	$OUT/usmkt/movers.json
top_companies	$OUT/usmkt/top_companies.json
stocks	$OUT/stocks/stocks.json
news	$OUT/stocks/news.json
prices	$OUT/stocks/prices.csv
ai_bars	$OUT/ai/ai_bars.csv
ai_meta	$OUT/ai/ai_meta.json
us_breadth	$OUT/ai/us_breadth.json
risk_metrics	$OUT/quant/risk_metrics.json
risk_rolling	$OUT/quant/risk_rolling.csv
qs_report	$OUT/quant/qs_report.json
qs_periods	$OUT/quant/qs_periods.csv
qs_drawdowns	$OUT/quant/qs_drawdowns.csv
crypto	$OUT/crypto/crypto.json
btc_history	$OUT/crypto/btc_history.json
LIST
echo "ready: $(wc -l < "$OUT/upload.txt") files listed in $OUT/upload.txt"
