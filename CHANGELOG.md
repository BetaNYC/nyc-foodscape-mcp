# Changelog

All notable changes for developers. Reader-facing changes are in [WHATS-CHANGED.md](WHATS-CHANGED.md).

## [0.1.0] - Unreleased

### Added
- `harvester/harvest.py`: change check, schema-drift stop, every table at finest grain and every visual's query from the dashboard's public `querydata` endpoint, paced one request at a time, at least 2.5 seconds apart. Writes one SQLite file per refresh, gzipped raw responses and a manifest.
- Server tools: `list_pages`, `get_page`, `get_visual`, `list_tables`, `describe_table`, `query_table`, `source_of`, `food_profile`, `find_food_help`, plus the shared `about_data`, `whats_changed` and `about_betanyc`.
- `ops/`: an office launchd job and a Home Assistant webhook report (not installed).
