#!/usr/bin/env bash
# Connects your Telegram bot to the telegram-bot function. Run once (and again
# if you change the secret). Usage:
#   TELEGRAM_BOT_TOKEN=123:abc TELEGRAM_WEBHOOK_SECRET=your-secret SUPABASE_PROJECT_REF=abcd1234 ./scripts/set-webhook.sh
set -euo pipefail

: "${TELEGRAM_BOT_TOKEN:?Set TELEGRAM_BOT_TOKEN}"
: "${TELEGRAM_WEBHOOK_SECRET:?Set TELEGRAM_WEBHOOK_SECRET}"
: "${SUPABASE_PROJECT_REF:?Set SUPABASE_PROJECT_REF (the id in your Supabase project URL)}"

URL="https://${SUPABASE_PROJECT_REF}.supabase.co/functions/v1/telegram-bot"

curl -sS "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -d "url=${URL}" \
  -d "secret_token=${TELEGRAM_WEBHOOK_SECRET}" \
  -d 'allowed_updates=["message","callback_query"]' \
  -d "drop_pending_updates=true"
echo
echo "Check it with:"
echo "  curl -sS https://api.telegram.org/bot\$TELEGRAM_BOT_TOKEN/getWebhookInfo"
