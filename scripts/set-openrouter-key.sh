#!/usr/bin/env bash
# Prompts for your OpenRouter key (hidden, never echoed or stored in a file),
# CHECKS it against OpenRouter, and only if it works saves it as a Vercel
# production secret and redeploys. A key that OpenRouter rejects changes nothing.
set -euo pipefail
cd "$(dirname "$0")/.."

MODEL="google/gemini-3.5-flash-lite"

read -rs -p "Paste your OpenRouter key (input hidden), then press Enter: " KEY; echo
# Pasting often drags along spaces, a newline or quotes; none of them belong in a key.
KEY="$(printf %s "$KEY" | tr -d '[:space:]"'"'"'')"
[ -n "$KEY" ] || { echo "No key entered."; exit 1; }

# The key goes to curl on stdin (-K -), never on the command line where `ps` could show it.
or_curl() { printf 'header = "Authorization: Bearer %s"\n' "$KEY" | curl -sS -K - "$@"; }

echo "Checking the key with OpenRouter..."
CODE="$(or_curl -o /dev/null -w '%{http_code}' https://openrouter.ai/api/v1/auth/key || true)"
if [ "$CODE" != "200" ]; then
  echo
  echo "OpenRouter rejected this key (HTTP $CODE). Nothing was changed and nothing was deployed."
  [ "$CODE" = "401" ] && echo "401 means OpenRouter has no account for this key: it may be mistyped, revoked, or from a deleted account."
  echo "Sign in at https://openrouter.ai/keys, create a NEW key, and run this script again."
  exit 1
fi

echo "Key is valid. Trying one tiny test request with $MODEL..."
RESP="$(or_curl -w '\n%{http_code}' -H 'content-type: application/json' https://openrouter.ai/api/v1/chat/completions \
  -d "{\"model\":\"$MODEL\",\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"Reply with the word ok\"}],\"provider\":{\"only\":[\"google-vertex\",\"google-ai-studio\"],\"allow_fallbacks\":false}}" || true)"
CODE="$(printf '%s' "$RESP" | tail -n1)"
if [ "$CODE" != "200" ]; then
  echo
  echo "The key is valid but the test request failed (HTTP $CODE). Nothing was changed."
  printf '%s' "$RESP" | sed '$d' | python3 -c 'import sys,json
try: print("OpenRouter says:", json.load(sys.stdin)["error"]["message"])
except Exception: pass'
  echo "If it mentions credits or a data/privacy policy, fix that in https://openrouter.ai/settings and run this again."
  exit 1
fi

echo "Test request worked. Saving to Vercel and redeploying..."
set_env() { vercel env rm "$1" production --yes >/dev/null 2>&1 || true; printf %s "$2" | vercel env add "$1" production "${@:3}" >/dev/null; }
set_env OPENROUTER_API_KEY "$KEY"
set_env GEMINI_BACKEND openrouter
set_env GEMINI_MODEL "$MODEL"
unset KEY
vercel deploy --prod --yes | tail -3
echo "Done. The agent now reads replies with Gemini via OpenRouter."
