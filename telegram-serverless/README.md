# Telegram Serverless

A Telegram bot that runs on a serverless platform (no server to keep running).

Status: empty project, nothing built yet.

## Plan
1. Create a bot with @BotFather in Telegram and get its token.
2. Write a small webhook function that Telegram calls on each message.
3. Deploy it to a serverless host (for example Cloudflare Workers, Vercel or AWS Lambda).
4. Point the bot's webhook at the deployed URL.

Keep the bot token in the host's secret settings, never in this repository (it is public).
