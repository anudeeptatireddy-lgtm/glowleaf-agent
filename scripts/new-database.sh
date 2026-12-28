#!/usr/bin/env bash
# Moves Glowleaf to a fresh, free Neon database, which has its own monthly compute allowance.
# The connection string goes straight from Neon to Vercel: it is never printed or written to a file.
# Safe to run again: it reuses the project it made today.
set -euo pipefail
cd "$(dirname "$0")/.."

ORG="${NEON_ORG_ID:-org-old-cloud-18145871}"
NAME="glowleaf-agent-$(date +%Y%m%d)"

command -v neon >/dev/null || { echo "The neon command is missing. Install it with: npm i -g neon"; exit 1; }
if ! neon projects list --org-id "$ORG" --output json >/dev/null 2>&1; then
  echo "Signing in to Neon: click Authorize in the browser window that opens."
  neon login
fi

project_id=$(neon projects list --org-id "$ORG" --output json | NAME="$NAME" python3 -c '
import json, os, sys
data = json.load(sys.stdin)
projects = data.get("projects", []) if isinstance(data, dict) else data
print(next((p["id"] for p in projects if p["name"] == os.environ["NAME"]), ""))')

if [ -z "$project_id" ]; then
  echo "Creating the database project $NAME ..."
  project_id=$(neon projects create --org-id "$ORG" --name "$NAME" --region-id aws-us-west-2 --output json |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["project"]["id"])')
fi
echo "Using project $project_id."

url=$(neon connection-string --project-id "$project_id")
DATABASE_URL="$url" node scripts/apply-schema.mjs

cat <<'WARNING'

WARNING: the new database is empty. Switching to it loses what the old one remembers:
  - The opt-out list (suppression table) is empty: creators who opted out could be emailed again.
  - There is no run history: re-uploading an old roster sends its offers again.
  - Negotiations still open in the old database are not carried over.
To keep the opt-outs, copy the suppression table from the old database before uploading any roster.

WARNING

echo "Pointing Vercel at the new database ..."
printf '%s' "$url" | vercel env add DATABASE_URL production --sensitive --force >/dev/null
unset url

echo "Redeploying ..."
latest=$(vercel api "/v6/deployments?projectId=prj_oKGQ1uJK5eChueaW022o9veeIWIp&teamId=team_PeXARIwqOcOUXCNveNh4FY3p&target=production&state=READY&limit=1" 2>/dev/null |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["deployments"][0]["url"])')
vercel redeploy "https://$latest" --target production >/dev/null
echo "Done. The agent is on the new database."
