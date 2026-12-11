#!/usr/bin/env bash
# Free alternative to OpenRouter: a Google AI Studio (Gemini) key from
# https://aistudio.google.com/apikey . Prompts for the key (hidden, never echoed
# or stored in a file), CHECKS it against Google, picks a Gemini model that key
# can actually use, and only then saves it as a Vercel production secret and
# redeploys. A key Google rejects changes nothing.
set -euo pipefail
cd "$(dirname "$0")/.."

read -rs -p "Paste your Google AI Studio (Gemini) key (input hidden), then press Enter: " KEY; echo
KEY="$(printf %s "$KEY" | tr -d '[:space:]"'"'"'')"
[ -n "$KEY" ] || { echo "No key entered."; exit 1; }

# The key goes to curl on stdin (-K -), never on the command line where `ps` could show it.
g_curl() { printf 'header = "x-goog-api-key: %s"\n' "$KEY" | curl -sS -K - "$@"; }
BASE="https://generativelanguage.googleapis.com/v1beta"

echo "Checking the key with Google..."
LIST="$(g_curl -w '\n%{http_code}' "$BASE/models?pageSize=200" || true)"
CODE="$(printf '%s' "$LIST" | tail -n1)"
if [ "$CODE" != "200" ]; then
  echo
  echo "Google rejected this key (HTTP $CODE). Nothing was changed and nothing was deployed."
  echo "Create a key at https://aistudio.google.com/apikey and run this script again."
  exit 1
fi

# Models the key can list, newest Flash first. A listed model is not always callable (Google retires models for new
# users), so each candidate gets a real test call, exactly as the agent makes it, and the first that answers wins.
CANDIDATES="$(printf '%s' "$LIST" | sed '$d' | python3 -c '
import sys, json
have = {m["name"].split("/",1)[1] for m in json.load(sys.stdin).get("models", []) if "generateContent" in m.get("supportedGenerationMethods", [])}
for want in ["gemini-3.5-flash", "gemini-3-flash", "gemini-flash-latest", "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"]:
    if want in have:
        print(want)
')"
[ -n "$CANDIDATES" ] || { echo "This key works, but none of the expected Gemini models is available to it. Nothing was changed."; exit 1; }

MODEL=""
for CAND in $CANDIDATES; do
  echo "Key is valid. Trying one tiny test request with $CAND..."
  RESP="$(g_curl -w '\n%{http_code}' -H 'content-type: application/json' "$BASE/models/$CAND:generateContent" \
    -d '{"contents":[{"parts":[{"text":"Reply with {\"ok\":true} as JSON"}]}],"generationConfig":{"temperature":0,"responseMimeType":"application/json"}}' || true)"
  CODE="$(printf '%s' "$RESP" | tail -n1)"
  if [ "$CODE" = "200" ]; then MODEL="$CAND"; break; fi
  WHY="$(printf '%s' "$RESP" | sed '$d' | python3 -c 'import sys,json
try: print(json.load(sys.stdin)["error"]["message"][:90])
except Exception: pass')"
  echo "  not usable (HTTP $CODE): $WHY"
done
if [ -z "$MODEL" ]; then
  echo
  echo "The key is valid but none of the Gemini models answered a test request. Nothing was changed."
  exit 1
fi

echo "Test request worked ($MODEL). Saving to Vercel and redeploying..."
set_env() { vercel env rm "$1" production --yes >/dev/null 2>&1 || true; printf %s "$2" | vercel env add "$1" production "${@:3}" >/dev/null; }
set_env GEMINI_API_KEY "$KEY"
set_env GEMINI_BACKEND google
set_env GEMINI_MODEL "$MODEL"
unset KEY
vercel deploy --prod --yes | tail -3
echo "Done. The agent now reads replies with $MODEL directly from Google."
