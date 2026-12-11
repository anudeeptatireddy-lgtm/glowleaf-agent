#!/usr/bin/env bash
# Another free route: a Groq key from https://console.groq.com/keys (sign in with Google or GitHub, no card).
# Prompts for the key (hidden, never echoed or stored in a file), CHECKS it against Groq, picks a model that
# key can use, and only then saves it as a Vercel production secret, points the agent's model chain at Groq,
# and redeploys. A key Groq rejects changes nothing.
set -euo pipefail
cd "$(dirname "$0")/.."

read -rs -p "Paste your Groq key (input hidden), then press Enter: " KEY; echo
KEY="$(printf %s "$KEY" | tr -d '[:space:]"'"'"'')"
[ -n "$KEY" ] || { echo "No key entered."; exit 1; }

# The key goes to curl on stdin (-K -), never on the command line where `ps` could show it.
g_curl() { printf 'header = "Authorization: Bearer %s"\n' "$KEY" | curl -sS -K - "$@"; }
BASE="https://api.groq.com/openai/v1"

echo "Checking the key with Groq..."
LIST="$(g_curl -w '\n%{http_code}' "$BASE/models" || true)"
CODE="$(printf '%s' "$LIST" | tail -n1)"
if [ "$CODE" != "200" ]; then
  echo
  echo "Groq rejected this key (HTTP $CODE). Nothing was changed and nothing was deployed."
  echo "Create a key at https://console.groq.com/keys and run this script again."
  exit 1
fi

# First of these the key can use; model ids drift, so ask Groq rather than assume.
MODEL="$(printf '%s' "$LIST" | sed '$d' | python3 -c '
import sys, json
have = {m["id"] for m in json.load(sys.stdin).get("data", [])}
for want in ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "openai/gpt-oss-20b", "openai/gpt-oss-120b"]:
    if want in have:
        print(want); break
')"
[ -n "$MODEL" ] || { echo "This key works, but none of the expected Groq models is available to it. Nothing was changed."; exit 1; }

echo "Key is valid. Trying one tiny test request with $MODEL (JSON mode, as the agent uses it)..."
RESP="$(g_curl -w '\n%{http_code}' -H 'content-type: application/json' "$BASE/chat/completions" \
  -d "{\"model\":\"$MODEL\",\"max_tokens\":20,\"response_format\":{\"type\":\"json_object\"},\"messages\":[{\"role\":\"user\",\"content\":\"Reply with {\\\"ok\\\":true} as JSON\"}]}" || true)"
CODE="$(printf '%s' "$RESP" | tail -n1)"
if [ "$CODE" != "200" ]; then
  echo
  echo "The key is valid but the test request failed (HTTP $CODE). Nothing was changed."
  printf '%s' "$RESP" | sed '$d' | python3 -c 'import sys,json
try: print("Groq says:", json.load(sys.stdin)["error"]["message"][:200])
except Exception: pass'
  exit 1
fi

echo "Test request worked ($MODEL). Saving to Vercel and redeploying..."
set_env() { vercel env rm "$1" production --yes >/dev/null 2>&1 || true; printf %s "$2" | vercel env add "$1" production "${@:3}" >/dev/null; }
set_env GROQ_API_KEY "$KEY"
set_env GROQ_MODEL "$MODEL"
set_env LLM_CHAIN groq
unset KEY
vercel deploy --prod --yes | tail -3
echo "Done. The agent now reads replies with $MODEL on Groq."
