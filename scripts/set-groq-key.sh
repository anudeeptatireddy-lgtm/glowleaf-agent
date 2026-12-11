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
HDRS="$(mktemp)"; trap 'rm -f "$HDRS"' EXIT # response headers only (no key in them); used to show your real limits

echo "Checking the key with Groq..."
LIST="$(g_curl -w '\n%{http_code}' "$BASE/models" || true)"
CODE="$(printf '%s' "$LIST" | tail -n1)"
if [ "$CODE" != "200" ]; then
  echo
  echo "Groq rejected this key (HTTP $CODE). Nothing was changed and nothing was deployed."
  echo "Create a key at https://console.groq.com/keys and run this script again."
  exit 1
fi

# Candidate models the key can use, best first; ids drift, so ask Groq rather than assume.
CANDIDATES="$(printf '%s' "$LIST" | sed '$d' | python3 -c '
import sys, json
have = {m["id"] for m in json.load(sys.stdin).get("data", [])}
for want in ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "meta-llama/llama-4-scout-17b-16e-instruct", "openai/gpt-oss-20b", "openai/gpt-oss-120b"]:
    if want in have:
        print(want)
')"
if [ -z "$CANDIDATES" ]; then
  echo "This key works, but none of the models this agent knows about is available to it. Nothing was changed."
  printf '%s' "$LIST" | sed '$d' | python3 -c 'import sys,json; print("Models on this key:", ", ".join(sorted(m["id"] for m in json.load(sys.stdin).get("data", []))[:25]))'
  exit 1
fi

# Test each candidate the way the agent really calls it (JSON mode, temperature 0, no token cap), and keep the first
# that answers with valid JSON. A model that is valid on paper but cannot do JSON mode is skipped, not chosen.
MODEL=""
for CAND in $CANDIDATES; do
  echo "Trying $CAND (JSON mode, as the agent uses it)..."
  RESP="$(g_curl -D "$HDRS" -w '\n%{http_code}' -H 'content-type: application/json' "$BASE/chat/completions" \
    -d "{\"model\":\"$CAND\",\"temperature\":0,\"response_format\":{\"type\":\"json_object\"},\"messages\":[{\"role\":\"user\",\"content\":\"Classify this creator reply and return ONLY a JSON object with keys fee_stance (AGREES_TO_OFFER, PROPOSES_FEE, DECLINES or NO_FEE_POSITION) and confidence (0 to 1). Reply: Yes, 8000 works for me!\"}]}" || true)"
  CODE="$(printf '%s' "$RESP" | tail -n1)"
  if [ "$CODE" = "200" ] && printf '%s' "$RESP" | sed '$d' | python3 -c 'import sys,json; json.loads(json.load(sys.stdin)["choices"][0]["message"]["content"])' 2>/dev/null; then
    MODEL="$CAND"; break
  fi
  WHY="$(printf '%s' "$RESP" | sed '$d' | python3 -c 'import sys,json
try: print(json.load(sys.stdin)["error"]["message"][:140])
except Exception: print("no valid JSON in the answer")')"
  echo "  not usable (HTTP $CODE): $WHY"
done
if [ -z "$MODEL" ]; then
  echo
  echo "The key is valid, but none of these models answered in JSON mode. Nothing was changed."
  exit 1
fi

echo "Test request worked ($MODEL)."
echo
echo "Your key's limits for this model, as Groq reports them right now:"
tr -d '\r' < "$HDRS" | python3 -c '
import sys
h = {}
for line in sys.stdin:
    if ":" in line:
        k, v = line.split(":", 1); h[k.strip().lower()] = v.strip()
def g(k): return h.get("x-ratelimit-" + k, "not reported")
print("  requests per day : %s   (left now: %s, resets in %s)" % (g("limit-requests"), g("remaining-requests"), g("reset-requests")))
print("  tokens per minute: %s   (left now: %s, resets in %s)" % (g("limit-tokens"), g("remaining-tokens"), g("reset-tokens")))
print("  One reply read costs roughly 600 tokens, so tokens-per-minute / 600 is how many replies per minute it can read.")
'
echo
echo "Saving to Vercel and redeploying (Groq first, OpenRouter as the backup, then the built-in rules reader)..."
set_env() { vercel env rm "$1" production --yes >/dev/null 2>&1 || true; printf %s "$2" | vercel env add "$1" production "${@:3}" >/dev/null; }
set_env GROQ_API_KEY "$KEY"
set_env GROQ_MODEL "$MODEL"
set_env LLM_CHAIN groq,gemini # Groq first; if it is rate-limited or down, the next in line (OpenRouter, once its key is valid)
unset KEY
vercel deploy --prod --yes | tail -3
echo "Done. The agent now reads replies with $MODEL on Groq."
