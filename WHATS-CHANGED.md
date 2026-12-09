# What's changed

This page lists the changes to nyc-foodscape-mcp that a reader would notice: new tools, new data, and corrections when the server gave a wrong answer. Newest first. Routine data refreshes are not listed.

- **History begins:** 2026-12-09, the first version. Corrections made before this date may be missing.
- **Data refresh:** BetaNYC copies the dashboard again each time the Mayor's Office of Food Policy refreshes it, checked once a day.

To report a bug in this server or ask for a new feature, [open an issue on GitHub](https://github.com/BetaNYC/nyc-foodscape-mcp/issues).

## Unreleased: The dashboard's map layers

- **Tags:** MCP, Data
- **What changed:** The server now copies the 14 public map layers the dashboard's maps draw, such as community district boundaries, food insecurity by census tract, farmers markets, WIC sites and stores, Shop Healthy stores and food scrap drop-offs. Two new tools list them and return their features. Finding food help in a community district now uses the district's real boundary instead of a distance from its center, and a place's food profile now lists the map features inside it. Every answer from a map layer names the layer and its own link.
- **MCP version:** [nyc-foodscape-mcp 0.1.0](CHANGELOG.md)
- **More detail:** [Where the data comes from](DATA-SOURCES.json)

## Unreleased: A server for the NYC Foodscape Navigator

- **Tags:** MCP, Data
- **What changed:** The first version. It answers questions about the NYC Foodscape Navigator, the Mayor's Office of Food Policy's public food dashboard: its pages and charts, every table behind them, what the data says about one neighborhood, district or borough, and which food pantries and soup kitchens are open near a place on a given day. Every answer names the Mayor's Office of Food Policy, the date the dashboard was refreshed, a link to it, and where each table first came from.
- **MCP version:** [nyc-foodscape-mcp 0.1.0](CHANGELOG.md)
- **More detail:** [Where the data comes from](DATA-SOURCES.json)
