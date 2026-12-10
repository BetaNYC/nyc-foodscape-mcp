#!/bin/sh
# Publish one harvest's SQLite file as a GitHub release, so people can use ops/get-data.sh.
# A person runs this, after checking the run (refresh.json has no failures; npm test passes):
#   sh ops/release-data.sh ~/Data/nyc-foodscape/2026-12-08
set -eu
RUN="${1:?usage: ops/release-data.sh RUN_FOLDER}"
DAY="$(basename "$RUN")"
GZ="$(mktemp -d)/foodscape.sqlite.gz"  # get-data.sh downloads the asset by this name
gzip -9 -c "$RUN/foodscape.sqlite" > "$GZ"
gh release create "data-$DAY" "$GZ" -R BetaNYC/nyc-foodscape-mcp --title "Data: NYC Foodscape Navigator, harvested $DAY" --notes "The NYC Foodscape Navigator's tables, charts and map layers, harvested $DAY from the NYC Mayor's Office of Food Policy's public dashboard. Download it with ops/get-data.sh. Sources: DATA-SOURCES.json and data/table-register.csv."
