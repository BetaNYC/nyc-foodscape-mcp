# Changelog

All notable changes for developers. Reader-facing changes are in [WHATS-CHANGED.md](WHATS-CHANGED.md).

## [0.1.0] - Unreleased

### Added
- `harvester/harvest.py`: change check, schema-drift stop, every table at finest grain and every visual's query from the dashboard's public `querydata` endpoint, paced one request at a time, at least 2.5 seconds apart. Writes one SQLite file per refresh, gzipped raw responses and a manifest.
- Server tools: `list_pages`, `get_page`, `get_visual`, `list_tables`, `describe_table`, `query_table`, `source_of`, `food_profile`, `find_food_help`, plus the shared `about_data`, `whats_changed` and `about_betanyc`.
- Map layers: the harvester reads the dashboard's ArcGIS FeatureServer layer links from its saved layout and copies each layer's metadata, count and every feature (GeoJSON, WGS84, paged by object id) into `map_layers` and `map_features`, with a `layer_count` check. `--layers-only` refreshes them into an existing run and skips a layer whose `editingInfo.lastEditDate` has not moved. Layers needing a token are skipped and recorded.
- Server tools `list_map_layers` and `get_map_layer`. `find_food_help` matches sites inside a community district's boundary, and `food_profile` lists map features inside a district or borough, with a dependency-free point-in-polygon check (`src/layers.ts`).
- `ops/`: an office launchd job and a Home Assistant webhook report (not installed).
- Street addresses: `find_food_help` and `food_profile` take an address, a street corner or a named place, looked up in BetaNYC's local address file (`src/address.ts`, a copy of nyc-address-lookup's `addressfile/find_address.ts`; `--address-file`, `NYC_ADDRESS_FILE`, or `~/.cache/betanyc/address/nyc-addresses.sqlite`). Needs address file format 2.
- `ops/get-data.sh` downloads the newest data file from GitHub releases; `ops/release-data.sh` publishes one (run by a person).
