# Running the harvest every day (office-mac)

Nothing here is installed yet. Noel decides after testing.

The job checks the dashboard once a day (one request). Only when the Mayor's Office of Food
Policy has refreshed it does the job pull everything again, into a new dated folder under
`~/Data/nyc-foodscape/`. The server always reads the newest folder's `foodscape.sqlite`.

## Install (when approved)

```bash
REPO="$HOME/Code/nyc-foodscape-mcp"
sed -e "s|@WRAPPER@|$REPO/ops/foodscape_harvest_cron.sh|" \
    -e "s|@WORKDIR@|$REPO|" \
    -e "s|@LOG@|$HOME/Library/Logs/betanyc-foodscape-harvest.log|" \
    "$REPO/ops/nyc.betanyc.foodscape-harvest.plist.template" \
    > "$HOME/Library/LaunchAgents/nyc.betanyc.foodscape-harvest.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/nyc.betanyc.foodscape-harvest.plist"
```

Home Assistant report: put the webhook URL, alone on one line, in
`~/.config/betanyc/foodscape-harvest-ha-webhook.url`. The JSON sent is
`{"date", "rc", "summary", "job": "foodscape-harvest"}`, the same shape as the MCP refresh job.

The map layers are copied with each full harvest. A layer can change between dashboard refreshes, and the daily job does not check layers on its own yet: refresh them by hand with `python3 -I harvester/harvest.py --layers-only` (it skips any layer whose `lastEditDate` has not moved).

Run it once by hand: `bash ops/foodscape_harvest_cron.sh`. Status: `cat ~/Library/Logs/betanyc-foodscape-harvest.last`.

## Exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | Unchanged, or a full harvest that went cleanly | Nothing |
| 3 | The dashboard's tables or columns changed | Read `schema-drift.txt` in the run folder; if the tools still fit, run `python3 -I harvester/harvest.py --accept-drift` |
| 4 | A login, CAPTCHA, 401 or 403 appeared | Stop. Do not work around it |
| 5 | Finished, but some tables or charts failed | Read the `failures` list in the run folder's `refresh.json` |

## Publishing a data file

After a harvest you have checked (`refresh.json` lists no failures, `npm test` passes), a person
publishes it as a GitHub release, so others can download it with `ops/get-data.sh`:

```bash
sh ops/release-data.sh ~/Data/nyc-foodscape/2026-12-08
```

The release is tagged `data-<harvest date>` and holds one file, `foodscape.sqlite.gz`. The daily
job never publishes on its own.

Uninstall: `launchctl bootout "gui/$(id -u)/nyc.betanyc.foodscape-harvest"` and delete the plist.
