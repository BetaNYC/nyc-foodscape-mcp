# nyc-foodscape-mcp

An MCP server for the **NYC Foodscape Navigator**, the NYC Mayor's Office of Food Policy's public food dashboard. It lets AI assistants answer questions about the dashboard's pages and charts, every table behind them, what the data says about one neighborhood, community district or borough, the public map layers its maps draw, and which food pantries and soup kitchens are open near a place on a given day.

Built by [BetaNYC](https://beta.nyc). It is not an official City service. [What's changed](WHATS-CHANGED.md) · [Where the data comes from](DATA-SOURCES.json)

**Status:** early. Not published to npm yet. The data file is attached to GitHub releases.

## How it works

1. **A harvester** (`harvester/harvest.py`, Python standard library only) checks whether the dashboard was refreshed. Only when it was, it copies every table and re-runs every chart's query through the same public calls a visitor's browser makes: one request at a time, at least 2.5 seconds apart, with a User-Agent that names BetaNYC and this repo. It writes one SQLite file per refresh, plus the raw responses (gzipped) and a manifest. It checks each table's row count against the dashboard's own count, and stops if the dashboard's tables or columns change shape.
   The dashboard's maps also read 14 public ArcGIS map layers (boundaries, food insecurity by census tract, farmers markets, WIC sites and more) straight from ArcGIS, outside its data model. The harvester finds their links in the dashboard's own saved layout and copies every feature through Esri's documented ArcGIS REST API, at the same pace, checking the count against each layer's own. A layer that asks for a login or token is skipped and recorded. `--layers-only` refreshes just the layers into an existing run.
2. **The server** reads that SQLite file only. **It never contacts the dashboard while answering a question.**

Every answer names the NYC Mayor's Office of Food Policy and the NYC Foodscape Navigator, the date the dashboard was refreshed, a link to it, and where each table first came from (BetaNYC's register of the dashboard's tables, `data/table-register.csv`). When a tool filters, combines or reshapes the data, the answer says "BetaNYC modified this data" and how. Answers from a map layer name the layer, its own ArcGIS link, that it is as used in the NYC Foodscape Navigator, and the date BetaNYC copied it.

## Tools

| Tool | What it answers |
|---|---|
| `list_pages` | The dashboard's pages, how many charts each has, and the tables they use |
| `get_page` | Every chart on a page: title, type, text, and the numbers it shows |
| `get_visual` | One chart's data, as one flat table, with the filters the page opens with |
| `list_tables` | Every table, with row counts, pages, and where it comes from |
| `describe_table` | One table's columns, measures, row-count check, source and sample rows |
| `query_table` | Rows from any table, with filters, columns, sort, limit and offset |
| `source_of` | The original publisher and dataset of a table or chart |
| `food_profile` | Everything the tables say about a borough, community district, neighborhood (shown with its borough) or ZIP code, plus the map features inside it (by its real boundary). An address gives its ZIP code's rows and the map areas it falls in |
| `find_food_help` | Food pantries and soup kitchens in a borough or ZIP, inside a community district's boundary, or near a neighborhood, street address, street corner or named place, open on a day and time |
| `list_map_layers` | The dashboard's map layers: name, pages, fields, features copied, and each layer's own ArcGIS link |
| `get_map_layer` | Features from one map layer, with filters; shapes as GeoJSON when asked |
| `about_data`, `whats_changed`, `about_betanyc` | Where the data comes from, what changed in this server, and who built it |

## Try it

You need Node.js 22.13 or later and Python 3.9 or later.

```bash
git clone https://github.com/BetaNYC/nyc-foodscape-mcp.git
cd nyc-foodscape-mcp
npm install && npm run build
```

Get a data file. Download the newest one (about 23 MB, from this repo's GitHub releases):

```bash
sh ops/get-data.sh    # writes ~/Data/nyc-foodscape/<harvest date>/foodscape.sqlite
```

or harvest one yourself (it takes a while and is gentle on purpose):

```bash
npm run harvest -- --out ~/Data/nyc-foodscape
npm run harvest -- --out ~/Data/nyc-foodscape --layers-only   # only the map layers, into the newest run
``` Then add the server to an MCP client. For a command-line client that takes `mcp add`:

```bash
claude mcp add nyc-foodscape -- node "$PWD/dist/index.js" --db ~/Data/nyc-foodscape/2026-12-08/foodscape.sqlite
```

For a client configured with JSON:

```json
{
  "mcpServers": {
    "nyc-foodscape": {
      "command": "node",
      "args": ["/path/to/nyc-foodscape-mcp/dist/index.js", "--db", "/path/to/foodscape.sqlite"]
    }
  }
}
```

Without `--db`, the server uses `FOODSCAPE_DB`, then the newest `~/Data/nyc-foodscape/<date>/foodscape.sqlite`.

### Street addresses (optional)

To search near an address, a street corner or a named place, put BetaNYC's address file on your computer. It is built from NYC Planning's address directory (PAD) and LION street map, and it is read only on your computer: an address you type is never sent anywhere.

```bash
git clone https://github.com/BetaNYC/nyc-address-lookup.git
sh nyc-address-lookup/addressfile/get.sh    # downloads the ready-made file, about 52 MB
sh nyc-address-lookup/addressfile/make.sh   # or build it yourself: needs uv and about 750 MB of downloads
```

It reads messy text the way people and public records write it: `3411A Boston Rd`, `2261-2263 Jerome Ave`, `One East 161st Street`, `JFK Terminal 7` (read as JFK).

The server finds it at `~/.cache/betanyc/address/nyc-addresses.sqlite`, or wherever `--address-file PATH` or `NYC_ADDRESS_FILE` points. Without it, the server asks for a borough, ZIP code, neighborhood or community district.

### Questions to try

1. "What pages does the NYC Foodscape Navigator have, and what does the SNAP page show?" (`list_pages`, `get_page`)
2. "What is the food profile of Mott Haven in the Bronx?" (`food_profile`)
3. "Which food pantries near Bronx Community District 1 are open on Saturday at 10 AM?" (`find_food_help`)
4. "Which SNAP tables in the dashboard are not published anywhere else, and where does the SNAP monthly table come from?" (`list_tables`, `source_of`)
5. "Show me the Farmers Markets table for Brooklyn, and describe its columns." (`describe_table`, `query_table`)
6. "Which map layers does the dashboard draw, and which WIC program sites are in Queens?" (`list_map_layers`, `get_map_layer`)
7. "Which farmers markets and WIC-authorized stores are inside Brooklyn Community District 2?" (`food_profile`)

## Development

```bash
npm test                                   # builds, runs the server tests and the harvester tests
python3 -I harvester/test_harvest.py --write-fixture   # rebuild the test fixture
```

Tests use a small fixture with made-up values. CI never calls the dashboard.

`src/betanyc-tools.ts` is a copy of BetaNYC's shared module. Never edit it here.

Running the harvest every day, and publishing a data file: [ops/README.md](ops/README.md).

`src/address.ts` is a copy of `addressfile/find_address.ts` from [nyc-address-lookup](https://github.com/BetaNYC/nyc-address-lookup), above the line marked END COPY. Change it there first, then copy it here. The test fixture `test/fixtures/addresses-fixture.sqlite` holds a few real rows from that file.

## AI use in this project

BetaNYC uses AI tools openly and with human accountability. The code, tests and documentation here were written by AI agents (Anthropic's Claude) working under the direction and review of BetaNYC staff. A staff member set the plan (epic #5 and issues #1 to #4), approved every commit and pull request, and decided every merge.

What that means for the answers:

- **No answer is AI-generated.** The server answers by reading the harvested SQLite file with plain queries written in the code. No AI model runs inside the server, and nothing guesses a number.
- **The data is copied, not written.** The harvester copies the dashboard's tables and map layers as they are and checks each row count against the dashboard's own. When a tool filters, combines or reshapes the data, the answer says "BetaNYC modified this data" and how.
- **The AI assistant you use is separate.** It reads these answers and writes its own reply. Check that reply against the source line each answer carries.
- **Test data is made up.** The test fixture uses invented values, plus a few public rows from BetaNYC's address file.

Questions about our approach: lab@beta.nyc.

## Credits and terms

Data: NYC Mayor's Office of Food Policy, NYC Foodscape Navigator, and the original publishers named in each answer. The decoder for Power BI's compressed responses is ported from BetaNYC's archive of NYPD's public Power BI dashboards.

## License

- **Code**: [MIT](LICENSE), BetaNYC, a project of the Fund for the City of New York.
- **Documentation and BetaNYC's table register** (`data/table-register.csv`): [Creative Commons Attribution-ShareAlike 4.0](LICENSE-DATA). Reuse and adapt with credit to BetaNYC, and share adaptations under the same license.

The dashboard's data belongs to the NYC Mayor's Office of Food Policy and the publishers named in each answer. These licenses cover BetaNYC's work on top of it.

Questions: lab@beta.nyc.
