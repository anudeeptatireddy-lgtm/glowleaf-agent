#!/usr/bin/env bash
# Prompts for your OpenRouter key (hidden, never echoed or stored in a file),
# saves it as a Vercel production secret, and redeploys so the agent uses it.
set -euo pipefail
cd "$(dirname "$0")/.."
read -rs -p "Paste your OpenRouter key (input hidden), then press Enter: " KEY; echo
[ -n "$KEY" ] || { echo "No key entered."; exit 1; }
vercel env rm OPENROUTER_API_KEY production --yes >/dev/null 2>&1 || true
printf %s "$KEY" | vercel env add OPENROUTER_API_KEY production
unset KEY
vercel deploy --prod --yes | tail -3
echo "Done. The agent now reads replies with Gemini via OpenRouter."
