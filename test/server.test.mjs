// Server tests on the small fixture SQLite (made-up values, the harvester's real layout).
// Never calls Power BI. Fixture: python3 -I harvester/test_harvest.py --write-fixture
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

process.env.FOODSCAPE_DB = fileURLToPath(new URL("./fixtures/foodscape-fixture.sqlite", import.meta.url));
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
                   "food_profile", "find_food_help", "about_data", "whats_changed", "about_betanyc"]) {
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
