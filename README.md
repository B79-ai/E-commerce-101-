# E-commerce-101-

This repository holds two separate projects:

| Folder | Project |
|---|---|
| [`zak/`](zak/) | ZAK: Telegram marketplace for Myanmar, all in one folder. Mini app and seller bot (serverless Telegram kit), backend (`zak/backend/`) and brand kit. |
| [`code-79/`](code-79/) | "Code 79": a copy of [TradingAgents](https://github.com/TauricResearch/TradingAgents) (Apache 2.0, see `code-79/LICENSE`), plus `code-79/dashboard/`, the refresh kit for the Stock Research page. |

To run TradingAgents: `cd code-79 && npm ci --ignore-scripts && npm run build && node dist/cli/main.js`.

The GitHub workflows that came with TradingAgents now sit in `code-79/.github/` and do not run from there.
