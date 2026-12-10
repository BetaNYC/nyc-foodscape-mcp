#!/bin/sh
# Download the newest harvested data file instead of harvesting it yourself:
#   sh ops/get-data.sh      -> ~/Data/nyc-foodscape/<harvest date>/foodscape.sqlite
# It comes from this repo's newest GitHub release. Needs curl and Node.js 22.13 or later.
set -eu
ROOT="${FOODSCAPE_ROOT:-$HOME/Data/nyc-foodscape}"
URL="${URL:-https://github.com/BetaNYC/nyc-foodscape-mcp/releases/latest/download/foodscape.sqlite.gz}"
TMP="$(mktemp -d)"
curl -fL "$URL" | gunzip > "$TMP/foodscape.sqlite"
DAY="$(node -e 'const {DatabaseSync}=require("node:sqlite");console.log(new DatabaseSync(process.argv[1],{readOnly:true}).prepare("select value from meta where key=?").get("harvested_at").value.slice(0,10))' "$TMP/foodscape.sqlite")"
mkdir -p "$ROOT/$DAY"
[ ! -e "$ROOT/$DAY/foodscape.sqlite" ] || mv "$ROOT/$DAY/foodscape.sqlite" "$ROOT/$DAY/foodscape.sqlite.old"
mv "$TMP/foodscape.sqlite" "$ROOT/$DAY/foodscape.sqlite"
echo "$ROOT/$DAY/foodscape.sqlite"
