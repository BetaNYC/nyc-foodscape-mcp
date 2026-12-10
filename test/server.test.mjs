// Server tests on the small fixture SQLite (made-up values, the harvester's real layout).
// Never calls Power BI. Fixture: python3 -I harvester/test_harvest.py --write-fixture
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

process.env.FOODSCAPE_DB = fileURLToPath(new URL("./fixtures/foodscape-fixture.sqlite", import.meta.url));
process.env.NYC_ADDRESS_FILE = fileURLToPath(new URL("./fixtures/addresses-fixture.sqlite", import.meta.url)); // a few real PAD/LION rows
const { callTool, TOOLS } = await import("../dist/tools.js");
const { assertEveryToolAnnotated } = await import("../dist/betanyc-tools.js");
const { parseTime, resolvePlace } = await import("../dist/place.js");

const call = async (name, args = {}) => {
  const r = await callTool(name, args);
  return { r, text: r.content[0].text, json: r.isError ? null : JSON.parse(r.content[0].text) };
};
const SOURCE = "Source: NYC Mayor's Office of Food Policy, NYC Foodscape Navigator, refreshed 2026-01-02";

test("every tool is annotated read-only and the list has the planned tools", () => {
  assertEveryToolAnnotated(TOOLS);
  const names = TOOLS.map((t) => t.name).sort();
  for (const n of ["list_pages", "get_page", "get_visual", "list_tables", "describe_table", "query_table", "source_of",
                   "food_profile", "find_food_help", "list_map_layers", "get_map_layer", "about_data", "whats_changed", "about_betanyc"]) {
    assert.ok(names.includes(n), n);
  }
});

test("every data answer names MOFP, the refresh date and the dashboard link", async () => {
  for (const [n, a] of [["list_pages", {}], ["list_tables", {}], ["describe_table", { table: "S - SNAP by District" }],
                        ["get_page", { page: "Food Assistance" }], ["food_profile", { place: "Bronx" }]]) {
    const { json } = await call(n, a);
    assert.ok(json.source.text.startsWith(SOURCE), n);
    assert.match(json.source.text, /app\.powerbi\.com\/view\?r=/, n);
  }
});

test("reshaped answers say BetaNYC modified this data; plain table reads do not", async () => {
  assert.match((await call("get_visual", { page: "1", visual: "SNAP recipients" })).json.source.text, /BetaNYC modified this data/);
  assert.match((await call("food_profile", { place: "Brooklyn" })).json.source.text, /BetaNYC modified this data/);
  assert.match((await call("query_table", { table: "S - SNAP by District", filters: [{ column: "Borough", value: "bronx" }] })).json.source.text,
               /BetaNYC modified this data/);
  assert.doesNotMatch((await call("query_table", { table: "S - SNAP by District" })).json.source.text, /modified/);
});

test("original source comes from the register", async () => {
  const { json } = await call("source_of", { name: "D - CFC_FoodHelp_Sites" });
  assert.equal(json.source.original_sources[0].table, "D - CFC_FoodHelp_Sites");
  assert.ok(json.source.original_sources[0].source, "register row found");
});

test("query_table filters, rejects unknown columns, and pages", async () => {
  const { json } = await call("query_table", { table: "S - SNAP by District", filters: [{ column: "Year", op: ">=", value: 2025 }],
                                               order_by: "SNAP Recipients", descending: true, limit: 1 });
  assert.equal(json.matching_rows, 2);
  assert.equal(json.rows[0]["SNAP Recipients"], 100);
  assert.ok(!("__rows" in json.rows[0]));
  const bad = await call("query_table", { table: "S - SNAP by District", filters: [{ column: "nope; drop table x", value: 1 }] });
  assert.equal(bad.r.isError, true);
  const unknown = await call("query_table", { table: "S - SNAP by District", wat: 1 });
  assert.equal(unknown.r.isError, true);
});

test("pages and visuals", async () => {
  const pages = (await call("list_pages")).json.pages;
  assert.deepEqual(pages.map((p) => p.name), ["Food Assistance", "SNAP"]);
  const page = (await call("get_page", { page: "food assistance" })).json;
  assert.equal(page.visuals.length, 2);
  assert.deepEqual(page.visuals[1].filters_applied, ["Year in (2025)"]);
  const v = (await call("get_visual", { page: "Food Assistance", visual: "v1" })).json;
  assert.deepEqual(v.rows, [[3]]);
  assert.equal((await call("get_page", { page: "Nowhere" })).r.isError, true);
});

test("describe_table reports the row check and problem tables", async () => {
  const d = (await call("describe_table", { table: "s - snap by district" })).json;
  assert.deepEqual(d.row_check, { rows_copied: 2, rows_in_model: 2, match: true, distinct_rows: 2 });
  assert.equal((await call("describe_table", { table: "Helper Labels" })).json.problem, "no column could be queried");
});

test("places resolve, and neighborhoods carry their borough", async () => {
  const { getStore } = await import("../dist/tools.js");
  const s = getStore();
  assert.equal(resolvePlace(s, "Bronx").place.kind, "borough");
  for (const q of ["201", "BX01", "Bronx 1", "bronx community district 1"]) {
    assert.equal(resolvePlace(s, q).place.label, "Bronx Community District 1", q);
  }
  assert.equal(resolvePlace(s, "BX0101").place.label, "Mott Haven-Port Morris (Bronx)");
  assert.equal(resolvePlace(s, "mott haven").place.label, "Mott Haven-Port Morris (Bronx)");
  assert.equal(resolvePlace(s, "10451").place.kind, "zip");
  assert.ok("error" in resolvePlace(s, "Atlantis"));
});

test("food_profile matches rows by community district and neighborhood", async () => {
  const cd = (await call("food_profile", { place: "BK02" })).json;
  assert.ok(cd.tables.some((t) => t.table === "S - SNAP by District" && t.matching_rows === 1));
  const nta = (await call("food_profile", { place: "BX0101" })).json;
  assert.equal(nta.place, "Mott Haven-Port Morris (Bronx)");
  assert.ok(nta.tables.length >= 1);
});

test("find_food_help filters by place, day and time", async () => {
  const bk = (await call("find_food_help", { place: "Brooklyn" })).json;
  assert.equal(bk.sites_found, 2);
  assert.match(bk.call_ahead, /foodhelp\.nyc\.gov/);
  const fri = (await call("find_food_help", { place: "Brooklyn", day: "Friday", time: "5:00 PM" })).json;
  assert.deepEqual(fri.sites.map((x) => x.name), ["Example Pantry Three"]);
  const near = (await call("find_food_help", { place: "BK0202", radius_miles: 2 })).json;
  assert.ok(near.sites.every((x) => typeof x.distance_miles === "number"));
  assert.equal((await call("find_food_help", { place: "Brooklyn", time: "5 PM" })).r.isError, true);
});

test("list_map_layers names each layer's own URL, as used in the dashboard", async () => {
  const { json } = await call("list_map_layers");
  assert.equal(json.count, 3);
  const cd = json.layers.find((l) => l.service_name === "Example_Community_Districts");
  assert.equal(cd.features, 2);
  assert.equal(cd.count_check, true);
  assert.match(json.source.text, /ArcGIS layer Example_Markets\), https:\/\/services\.example\.com\/.*Example_Markets_%E2%80%93_NYC\/FeatureServer\/0, as used in NYC Mayor's Office of Food Policy, NYC Foodscape Navigator\. BetaNYC copied it on 2026-01-03/);
});

test("get_map_layer filters, leaves geometry out by default, and gives GeoJSON when asked", async () => {
  const all = (await call("get_map_layer", { layer: "example markets" })).json;
  assert.equal(all.matching_features, 2);
  assert.ok(!("geometry" in all.features[0]));
  assert.doesNotMatch(all.source.text, /modified/);
  const f = (await call("get_map_layer", { layer: "Example_Markets", filters: [{ field: "Borough", value: "brooklyn" }], include_geometry: true })).json;
  assert.deepEqual(f.features.map((x) => x.Name), ["Example Market Inside"]);
  assert.deepEqual(f.features[0].geometry, { type: "Point", coordinates: [-73.98, 40.685] });
  assert.match(f.source.text, /BetaNYC modified this data/);
  const tr = (await call("get_map_layer", { layer: "Example_Tracts", filters: [{ field: "Rate", op: ">", value: 0.25 }] })).json;
  assert.deepEqual(tr.features.map((x) => x.GEOID), ["36005000200"]);
  assert.equal((await call("get_map_layer", { layer: "Example_Markets", filters: [{ field: "nope", value: 1 }] })).r.isError, true);
  assert.equal((await call("get_map_layer", { layer: "Atlantis" })).r.isError, true);
});

test("point-in-polygon: edges, holes and multipolygons", async () => {
  const { pointInGeometry, representativePoint } = await import("../dist/layers.js");
  const sq = { type: "Polygon", coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]], [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]]] };
  assert.equal(pointInGeometry([1, 1], sq), true);
  assert.equal(pointInGeometry([5, 5], sq), false, "inside the hole");
  assert.equal(pointInGeometry([11, 1], sq), false);
  assert.equal(pointInGeometry([21, 1], { type: "MultiPolygon", coordinates: [sq.coordinates, [[[20, 0], [22, 0], [22, 2], [20, 0]]]] }), true);
  assert.equal(pointInGeometry([1, 1], null), false);
  assert.deepEqual(representativePoint({ type: "Polygon", coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2]]] }), [1, 1]);
});

test("find_food_help uses the district's real boundary, not a radius", async () => {
  const { json } = await call("find_food_help", { place: "BK02", radius_miles: 5 });
  assert.deepEqual(json.sites.map((x) => x.name), ["Example Kitchen Two"]);
  assert.match(json.searched, /inside the boundary of Brooklyn Community District 2/);
  assert.match(json.boundary_source.text, /Example_Community_Districts\/FeatureServer\/0, as used in NYC Mayor's Office of Food Policy/);
  assert.match(json.boundary_source.text, /BetaNYC modified this data/);
});

test("food_profile adds map features inside the place", async () => {
  const cd = (await call("food_profile", { place: "BK02" })).json;
  const markets = cd.map_layers.find((l) => l.service_name === "Example_Markets");
  assert.deepEqual(markets.features.map((x) => x.Name), ["Example Market Inside"]);
  assert.deepEqual(cd.map_layers.find((l) => l.service_name === "Example_Tracts").features.map((x) => x.GEOID), ["36047000100"]);
  assert.ok(cd.source.text.startsWith(SOURCE));
  assert.match(cd.map_layer_source.text, /ArcGIS layer Example_Markets/);
  // A neighborhood has no boundary layer: areas containing its center point.
  const nta = (await call("food_profile", { place: "BX0101" })).json;
  assert.match(nta.map_layers_matched_by, /contain Mott Haven-Port Morris \(Bronx\)'s center point/);
});

test("time parsing", () => {
  assert.equal(parseTime("9:00 AM"), 540);
  assert.equal(parseTime("12:30 PM"), 750);
  assert.equal(parseTime("12:00 AM"), 0);
  assert.equal(parseTime("17:30"), 1050);
  assert.equal(parseTime("5pm"), 1020);
  assert.equal(parseTime("lunch"), null);
});

test("about_data and whats_changed work", async () => {
  assert.match((await callTool("about_data", {})).content[0].text, /NYC Mayor's Office of Food Policy/);
  const wc = await callTool("whats_changed", {});
  assert.ok(!wc.isError);
});

test("addresses, corners and named places resolve from the local address file, with its own source line", async () => {
  for (const [place, label] of [["125 Worth St, Manhattan", "125 WORTH ST (Manhattan)"], ["104 30 Roosevelt Avenue, Queens", "104-30 ROOSEVELT AVE (Queens)"],
                                ["E 161st Street and Grand Concourse", "E 161 ST & GRAND CONC (Bronx)"], ["Penn Station", "PENN STATION (Manhattan)"]]) {
    const { r, json } = await call("find_food_help", { place });
    assert.ok(!r.isError, place);
    assert.equal(json.place, label);
    assert.match(json.searched, /^sites within 1 mile of /);
    assert.match(json.address_source, /nothing was sent anywhere/);
    assert.match(json.address_source, /BetaNYC modified this data/);
  }
  const messy = await call("find_food_help", { place: "PENN STATION-MAIN CONCOURSE" });
  assert.equal(messy.json.place, "PENN STATION (Manhattan)");
  assert.match(messy.json.address_note, /MAIN CONC/, "the answer says what part of the name it dropped");
  const { r, text } = await call("find_food_help", { place: "99 Nowhere St, Bronx" });
  assert.ok(r.isError);
  assert.match(text, /not in the address file/);
  assert.ok(!(await callTool("about_data", { topic: "nyc-address-file" })).isError, "the address file's DATA-SOURCES entry loads");
});
