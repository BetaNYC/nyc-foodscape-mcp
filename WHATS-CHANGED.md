# What's changed

This page lists the changes to nyc-foodscape-mcp that a reader would notice: new tools, new data, and corrections when the server gave a wrong answer. Newest first. Routine data refreshes are not listed.

- **History begins:** 2026-12-09, the first version. Corrections made before this date may be missing.

To report a bug in this server or ask for a new feature, [open an issue on GitHub](https://github.com/BetaNYC/nyc-foodscape-mcp/issues).

## Unreleased: Food help near an address

- **Tags:** MCP, Data
- **What changed:** `find_food_help` and `food_profile` now take a street address ("125 Worth St, Manhattan"), a street corner ("E 161 St & Grand Concourse, Bronx") or a named place ("Penn Station"), and find food pantries and soup kitchens near it. The address is looked up in an address file on your own computer, built by BetaNYC from NYC Planning's address directory and street map, so it is never sent anywhere. It reads messy text too, like "3411A Boston Rd", "2261-2263 Jerome Ave" or "JFK Terminal 7" (found as the airport). Without that file, the server asks for a borough, ZIP code, neighborhood or community district, as before.
- **MCP version:** [nyc-foodscape-mcp 0.1.0](CHANGELOG.md)
- **More detail:** [Where the data comes from](DATA-SOURCES.json)

## Unreleased: A server for the NYC Foodscape Navigator

- **Tags:** MCP, Data
- **What changed:** The first version. It answers questions about the NYC Foodscape Navigator, the Mayor's Office of Food Policy's public food dashboard: its pages and charts, every table behind them, what the data says about one neighborhood, district or borough, and which food pantries and soup kitchens are open near a place on a given day. It also copies the 14 public map layers the dashboard's maps draw, such as community district boundaries, food insecurity by census tract, farmers markets, WIC sites and stores and food scrap drop-offs, and finds food help inside a community district by its real boundary. Every answer names the Mayor's Office of Food Policy, the date the dashboard was refreshed, a link to it, and where each table first came from.
- **MCP version:** [nyc-foodscape-mcp 0.1.0](CHANGELOG.md)
- **More detail:** [Where the data comes from](DATA-SOURCES.json)
