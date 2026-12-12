# E-commerce-101-

This repository holds three separate projects:

| Folder | Project |
|---|---|
| [`ecommerce/`](ecommerce/) | The e-commerce project (not started yet). |
| [`code-79/`](code-79/) | "Code 79": a copy of [TradingAgents](https://github.com/TauricResearch/TradingAgents) (Apache 2.0, see `code-79/LICENSE`), plus `code-79/dashboard/`, the refresh kit for the Stock Research page. |
| [`telegram-serverless/`](telegram-serverless/) | A serverless Telegram bot (not started yet). |

To run TradingAgents: `cd code-79 && npm ci --ignore-scripts && npm run build && node dist/cli/main.js`.

The GitHub workflows that came with TradingAgents now sit in `code-79/.github/` and do not run from there.
