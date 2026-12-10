// The tools. Every answer is JSON with a `source` block (see Store.source): MOFP and the
// dashboard, the refresh date, the link, each table's original source, and "BetaNYC modified
// this data" whenever a tool filtered, combined or reshaped what the dashboard holds.
import { z } from "zod";
import { annotateTools, createBetanycTools, errorSummary, FRESHNESS_NOT_FETCHED, toolError } from "./betanyc-tools.js";
import { clean, quote, resolveDbPath, Store, type Row, type TableInfo } from "./store.js";
import { addressFile, addressSource } from "./address.js";
import { findFoodHelp, foodHelpTable, foodProfile, mapLayerMatches, parseDay, parseTime, resolvePlace } from "./place.js";
import { features, findLayer, layerSource, layerTitle, mapLayers } from "./layers.js";

export const PACKAGE_VERSION = "0.1.0";
export const REPO_URL = "https://github.com/BetaNYC/nyc-foodscape-mcp";

let store: Store | null | undefined;
let storeError = "";
/** The harvested file, opened once. Tests call setStore. */
export function getStore(): Store | null {
  if (store === undefined) {
    const p = resolveDbPath();
    try {
      store = p ? new Store(p) : null;
      if (!p) storeError = "No harvested data file was found.";
    } catch (e) {
      store = null;
      storeError = `The data file ${p} could not be opened: ${errorSummary(e)}.`;
    }
  }
  return store;
}
export function setStore(s: Store | null) {
  store = s;
}

const TYPE_NAMES: Record<number, string> = { 1: "text", 2: "decimal", 3: "number", 4: "whole number", 5: "true/false", 7: "date-time" };
const DECOR = new Set(["shape", "image", "actionButton", "pageNavigator", "bookmarkNavigator", "group"]);

// --------------------------------------------------------------------------- inputs

const str = z.string().trim().min(1).max(300);
const SCHEMAS = {
  list_pages: z.object({}).strict(),
  get_page: z.object({ page: str, rows_per_visual: z.number().int().min(0).max(200).optional() }).strict(),
  get_visual: z.object({ page: str, visual: str, limit: z.number().int().min(1).max(2000).optional() }).strict(),
  list_tables: z.object({ search: str.optional() }).strict(),
  describe_table: z.object({ table: str }).strict(),
  query_table: z.object({
    table: str,
    columns: z.array(str).max(200).optional(),
    filters: z.array(z.object({
      column: str,
      op: z.enum(["=", "!=", "<", "<=", ">", ">=", "contains", "in", "is_null", "not_null"]).optional(),
      value: z.union([z.string().max(300), z.number(), z.boolean(), z.array(z.union([z.string().max(300), z.number()])).max(200)]).optional(),
    }).strict()).max(20).optional(),
    order_by: str.optional(),
    descending: z.boolean().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    offset: z.number().int().min(0).optional(),
  }).strict(),
  source_of: z.object({ name: str }).strict(),
  food_profile: z.object({ place: str, rows_per_table: z.number().int().min(1).max(50).optional() }).strict(),
  find_food_help: z.object({
    place: str,
    day: str.optional(),
    time: str.optional(),
    service: z.enum(["food pantry", "soup kitchen"]).optional(),
    radius_miles: z.number().min(0.1).max(5).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  list_map_layers: z.object({}).strict(),
  get_map_layer: z.object({
    layer: str,
    filters: z.array(z.object({
      field: str,
      op: z.enum(["=", "!=", "<", "<=", ">", ">=", "contains", "in"]).optional(),
      value: z.union([z.string().max(300), z.number(), z.boolean(), z.array(z.union([z.string().max(300), z.number()])).max(200)]),
    }).strict()).max(20).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    include_geometry: z.boolean().optional(),
  }).strict(),
} as const;
type ToolName = keyof typeof SCHEMAS;

const S = (description: string) => ({ type: "string", description });
const I = (description: string, minimum: number, maximum: number) => ({ type: "integer", description, minimum, maximum });
const obj = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object" as const, properties, required, additionalProperties: false });

const OWN_TOOLS = [
  { name: "list_pages", title: "List the dashboard's pages",
    description: "The NYC Foodscape Navigator's pages in order (food insecurity, SNAP, affordability, access, health, climate and more), with how many charts each has and the tables they draw on.",
    inputSchema: obj({}) },
  { name: "get_page", title: "Every chart on one page",
    description: "Every visual on one dashboard page, in order: its title, type, the text of text boxes, and the numbers each chart shows (first rows_per_visual rows, default 20).",
    inputSchema: obj({ page: S("Page name (\"Food Assistance\") or number from list_pages."),
                       rows_per_visual: I("Rows of each chart to include (0 for none). Default 20.", 0, 200) }, ["page"]) },
  { name: "get_visual", title: "One chart's data",
    description: "One chart, card, table or map on a page: the data behind it, as one flat table, with the filters the page opens with.",
    inputSchema: obj({ page: S("Page name or number."), visual: S("The visual's title (or part of it) or its id from get_page."),
                       limit: I("Most rows to return. Default 200.", 1, 2000) }, ["page", "visual"]) },
  { name: "list_tables", title: "List the dashboard's tables",
    description: "The tables in the dashboard's data model, with row counts, the pages that use them, and where each one comes from (BetaNYC's source register). Includes tables that are not published anywhere else.",
    inputSchema: obj({ search: S("Only tables whose name, source or publisher contains this.") }) },
  { name: "describe_table", title: "One table's columns and source",
    description: "One table's columns (type and how many rows have a value), its measures, BetaNYC's row-count check against the dashboard's model, its original source, and five sample rows.",
    inputSchema: obj({ table: S("Table name, from list_tables.") }, ["table"]) },
  { name: "query_table", title: "Rows from one table",
    description: "Rows from any table (text longer than 300 characters, such as map shapes, is cut), with optional columns, filters (=, !=, <, <=, >, >=, contains, in, is_null, not_null), sort, limit and offset. Text comparison ignores case.",
    inputSchema: obj({
      table: S("Table name, from list_tables."),
      columns: { type: "array", items: { type: "string" }, description: "Columns to return. Default: all." },
      filters: { type: "array", description: "All must match.", items: obj({
        column: S("Column name."),
        op: { type: "string", enum: ["=", "!=", "<", "<=", ">", ">=", "contains", "in", "is_null", "not_null"], description: "Default =." },
        value: { description: "A value, or a list of values for \"in\"." } }, ["column"]) },
      order_by: S("Column to sort by."),
      descending: { type: "boolean", description: "Sort high to low." },
      limit: I("Most rows. Default 50.", 1, 1000),
      offset: { type: "integer", minimum: 0, description: "Rows to skip, for paging." },
    }, ["table"]) },
  { name: "source_of", title: "Where a table or chart comes from",
    description: "The original publisher and dataset of a table or a chart's tables (BetaNYC's register), whether it is public elsewhere, and how sure the match is.",
    inputSchema: obj({ name: S("A table name, or a chart's title or id.") }, ["name"]) },
  { name: "food_profile", title: "A place's food profile",
    description: "Everything the dashboard's tables say about one borough, community district, neighborhood (NTA, always shown with its borough) or ZIP code: each table that has rows for it, with the first rows. A street address, corner or named place (with BetaNYC's address file on this computer) gives its ZIP code's rows and the map areas it falls in.",
    inputSchema: obj({ place: S("A borough (\"Bronx\"), community district (\"Bronx 1\", \"BX01\", \"201\"), neighborhood name or NTA code (\"BX0101\"), ZIP code, or a street address, corner or named place (include the borough)."),
                       rows_per_table: I("Rows per table. Default 3.", 1, 50) }, ["place"]) },
  { name: "find_food_help", title: "Food pantries and soup kitchens near a place",
    description: "Food pantries and soup kitchens from the dashboard's food help list (hours by day), in a borough or ZIP code, or near a neighborhood, community district, street address, street corner or named place. Give a day, and a time too, to see only sites open then. Addresses are looked up in BetaNYC's address file on this computer; if it is not installed, ask for the borough, ZIP code, neighborhood or community district. Hours change: tell people to call ahead.",
    inputSchema: obj({
      place: S("Borough, community district, neighborhood or NTA code, ZIP code, or a street address (\"125 Worth St, Manhattan\"), street corner (\"E 161 St & Grand Concourse, Bronx\") or named place (\"Penn Station\"). Include the borough with an address."),
      day: S("Day of the week, e.g. \"Saturday\"."),
      time: S("Time of day, e.g. \"10:30 AM\" or \"14:00\". Needs a day."),
      service: { type: "string", enum: ["food pantry", "soup kitchen"], description: "Only this kind of site." },
      radius_miles: { type: "number", minimum: 0.1, maximum: 5, description: "For a neighborhood, address or corner: how far from it. Default 1." },
      limit: I("Most sites. Default 25.", 1, 100),
    }, ["place"]) },
  { name: "list_map_layers", title: "List the dashboard's map layers",
    description: "The public ArcGIS map layers the dashboard's maps draw (boundaries, food insecurity by census tract, SNAP by district, farmers markets, WIC sites and stores, Shop Healthy stores, food scrap drop-offs, food help programs and more): each layer's name, the pages that show it, its fields, how many features BetaNYC copied, and its own ArcGIS link.",
    inputSchema: obj({}) },
  { name: "get_map_layer", title: "Features from one map layer",
    description: "Features from one map layer, as rows of their fields, with optional filters (=, !=, <, <=, >, >=, contains, in; text comparison ignores case). Shapes are left out unless include_geometry is true, then each feature carries its GeoJSON geometry (longitude, latitude).",
    inputSchema: obj({
      layer: S("Layer name, service name or part of either, from list_map_layers."),
      filters: { type: "array", description: "All must match.", items: obj({
        field: S("Field name, from list_map_layers."),
        op: { type: "string", enum: ["=", "!=", "<", "<=", ">", ">=", "contains", "in"], description: "Default =." },
        value: { description: "A value, or a list of values for \"in\"." } }, ["field", "value"]) },
      limit: I("Most features. Default 50.", 1, 500),
      include_geometry: { type: "boolean", description: "Include each feature's GeoJSON geometry. Default false." },
    }, ["layer"]) },
];

// --------------------------------------------------------------------------- shared tools

const betanyc = createBetanycTools({
  serverName: "nyc-foodscape-mcp",
  version: PACKAGE_VERSION,
  repoUrl: REPO_URL,
  whatsChangedPath: new URL("../WHATS-CHANGED.md", import.meta.url),
  dataSourcesPath: new URL("../DATA-SOURCES.json", import.meta.url),
  freshness: {
    // The dashboard's own LastRefreshTime, as recorded in the harvested file.
    foodscape_refresh: () => (getStore()?.refreshedIso() ?? FRESHNESS_NOT_FETCHED),
    // When BetaNYC last copied the map layers (the newest layer's fetched_at).
    map_layers_copied: () => {
      const s = getStore();
      const dates = s ? mapLayers(s).map((l) => l.fetched_at).filter((x): x is string => !!x).sort() : [];
      return dates.at(-1) ?? null;
    },
    // When BetaNYC built the address file on this computer, if there is one.
    address_file_built: () => addressFile()?.meta.built ?? null,
  },
});

export const TOOLS = annotateTools([...OWN_TOOLS, ...betanyc.tools] as any, false);
export const INSTRUCTIONS =
  "Answers questions about the NYC Foodscape Navigator, the NYC Mayor's Office of Food Policy's public food dashboard, " +
  "from a copy BetaNYC harvests when the dashboard is refreshed. It never contacts the dashboard while answering. " +
  "Always pass on each answer's source line: the publisher, the refresh date, the dashboard link, the table's original source, " +
  "and, when the source line says 'BetaNYC modified this data', repeat that sentence word for word, never paraphrased. Food pantry hours change: tell people to call ahead or check https://foodhelp.nyc.gov/. " +
  "find_food_help and food_profile take a street address, street corner or named place when BetaNYC's address file is on this computer; " +
  "the lookup never leaves the computer. Without the file, ask for the borough, ZIP code, neighborhood or community district instead. " +
  "Never name an official neighborhood from memory.\n\n" +
  betanyc.instructions;

// --------------------------------------------------------------------------- handlers

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (body: unknown): Result => ({ content: [{ type: "text", text: JSON.stringify(body, null, 1) }] });

export async function callTool(name: string, args: unknown): Promise<Result> {
  if (betanyc.handles(name)) return (await betanyc.callAsync(name, args ?? {})) as Result;
  if (!(name in SCHEMAS)) return toolError(`There is no tool named ${name}.`) as Result;
  const parsed = SCHEMAS[name as ToolName].safeParse(args ?? {});
  if (!parsed.success) {
    return toolError(`The settings for ${name} are not right: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}.`) as Result;
  }
  const s = getStore();
  if (!s) {
    return toolError(`${storeError} Run the harvester first (python3 -I harvester/harvest.py), or point the server at a file with --db PATH or FOODSCAPE_DB.`) as Result;
  }
  try {
    return HANDLERS[name as ToolName](s, parsed.data as any);
  } catch (e) {
    return toolError(`${name} failed: ${errorSummary(e)}`) as Result;
  }
}

const HANDLERS: Record<ToolName, (s: Store, a: any) => Result> = {
  list_pages(s) {
    const visuals = s.db.prepare("select page_id, columns, fields from visuals").all() as Row[];
    const pages = (s.db.prepare("select * from pages order by ord").all() as Row[]).map((p) => {
      const mine = visuals.filter((v) => v.page_id === p.id);
      const tables = new Set(mine.flatMap((v) => tablesIn(s, JSON.parse(String(v.fields ?? "[]")))));
      return { number: Number(p.ord) + 1, name: p.name, hidden_in_view: !!p.hidden, visuals: p.visual_count,
               data_visuals: mine.filter((v) => v.columns).length, tables: [...tables].sort() };
    });
    return ok({ dashboard: "NYC Foodscape Navigator", pages, source: s.source([]) });
  },

  get_page(s, a: { page: string; rows_per_visual?: number }) {
    const found = findPage(s, a.page);
    if ("error" in found) return toolError(found.error) as Result;
    const page = found.page;
    const n = a.rows_per_visual ?? 20;
    const texts = pageTexts(s, String(page.id));
    const out = [];
    let decor = 0;
    const tables = new Set<string>();
    for (const v of s.db.prepare("select * from visuals where page_id = ? order by ord").all(String(page.id)) as Row[]) {
      const text = texts.get(String(v.id));
      if (!v.columns && !text && (DECOR.has(String(v.type)) || !v.title)) { decor++; continue; }
      const fields = JSON.parse(String(v.fields ?? "[]"));
      tablesIn(s, fields).forEach((t) => tables.add(t));
      const rows = v.rows ? JSON.parse(String(v.rows)) : null;
      out.push({ id: v.id, type: v.type, title: v.title, ...(text ? { text } : {}),
                 ...(v.columns ? { columns: JSON.parse(String(v.columns)), row_count: v.row_count, rows: rows.slice(0, n),
                                   filters_applied: JSON.parse(String(v.filters_applied ?? "[]")), ...visualNotes(v) } : {}),
                 ...(v.error ? { error: "The dashboard could not answer this chart's query when BetaNYC copied it." } : {}) });
    }
    return ok({ page: page.name, visuals: out, decorative_items_left_out: decor,
                note: "Each chart's numbers are its own query, re-run as one flat table with the filters the page opens with; a slicer someone changes on the live page would change them.",
                source: s.source([...tables], "each chart's query re-run as one flat table, with the filters the page opens with") });
  },

  get_visual(s, a: { page: string; visual: string; limit?: number }) {
    const found = findPage(s, a.page);
    if ("error" in found) return toolError(found.error) as Result;
    const page = found.page;
    const all = s.db.prepare("select * from visuals where page_id = ? order by ord").all(String(page.id)) as Row[];
    const q = a.visual.toLowerCase();
    let hits = all.filter((v) => String(v.id).toLowerCase() === q || String(v.title ?? "").toLowerCase() === q);
    if (!hits.length) hits = all.filter((v) => String(v.title ?? "").toLowerCase().includes(q));
    if (hits.length !== 1) {
      return toolError(hits.length ? `"${a.visual}" matches ${hits.length} visuals on ${page.name}: ${hits.slice(0, 20).map((v) => `${v.title} (id ${v.id})`).join("; ")}. Ask again with the id.`
                                    : `No visual on ${page.name} matches "${a.visual}". Use get_page to see them.`) as Result;
    }
    const v = hits[0];
    const fields = JSON.parse(String(v.fields ?? "[]"));
    const rows = v.rows ? JSON.parse(String(v.rows)) : null;
    return ok({ page: page.name, id: v.id, type: v.type, title: v.title, fields,
                filters_applied: JSON.parse(String(v.filters_applied ?? "[]")), ...visualNotes(v),
                columns: v.columns ? JSON.parse(String(v.columns)) : null, row_count: v.row_count,
                rows: rows ? rows.slice(0, a.limit ?? 200) : null,
                ...(v.error ? { error: "The dashboard could not answer this chart's query when BetaNYC copied it." } : {}),
                ...(rows ? {} : { note: "This visual has no data query (text, image, button or map layer)." }),
                source: s.source(tablesIn(s, fields), "the chart's query re-run as one flat table, with the filters the page opens with") });
  },

  list_tables(s, a: { search?: string }) {
    const q = a.search?.toLowerCase();
    const tables = s.tables.map((t) => {
      const r = s.register.get(t.name.toLowerCase());
      return { name: t.name, rows: t.rows_saved ?? t.model_rows, columns: t.columns.length, pages: t.pages,
               source: r?.source ?? null, publisher: r?.publisher ?? null, where_public: r?.where_public ?? null,
               kind: r?.category_label ?? null, ...(t.error ? { problem: t.error } : {}) };
    }).filter((t) => !q || [t.name, t.source, t.publisher, t.where_public].some((x) => String(x ?? "").toLowerCase().includes(q)));
    return ok({ count: tables.length, tables, source: s.source([]) });
  },

  describe_table(s, a: { table: string }) {
    const t = s.table(a.table);
    if (!t) return noTable(s, a.table);
    return ok({
      table: t.name, hidden_in_model: !!t.hidden, pages: t.pages,
      columns: t.columns.map((c) => ({ name: c.name, type: TYPE_NAMES[c.type ?? 0] ?? c.type, rows_with_value: t.nonnull?.[c.name] ?? null,
                                       ...(t.broken_columns?.[c.name] ? { problem: "the dashboard's model could not serve this column" } : {}) })),
      measures: t.measure_values ?? t.measures,
      row_check: t.rows_saved === null ? null : { rows_copied: t.rows_saved, rows_in_model: t.model_rows, match: !!t.rows_match_model,
                                                 distinct_rows: t.groups_saved },
      ...(t.error ? { problem: t.error } : {}),
      sample_rows: s.rows(t, "limit 5").map(clean),
      source: s.source([t.name]),
    });
  },

  query_table(s, a) {
    const t = s.table(a.table);
    if (!t) return noTable(s, a.table);
    if (!t.sqlite_name) return toolError(`BetaNYC could not copy the rows of "${t.name}": ${t.error ?? "no rows"}.`) as Result;
    const names = new Set(t.columns.map((c) => c.name));
    const check = (c: string) => { if (!names.has(c)) throw new Error(`"${t.name}" has no column "${c}". Its columns: ${[...names].join(", ")}`); return quote(c); };
    const cols = a.columns?.length ? a.columns.map(check).join(", ") + ", __rows" : "*";
    const where: string[] = [];
    const params: (string | number | null)[] = [];
    const val = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number));
    for (const f of a.filters ?? []) {
      const c = check(f.column);
      const op = f.op ?? "=";
      if (op === "is_null") { where.push(`${c} is null`); continue; }
      if (op === "not_null") { where.push(`${c} is not null`); continue; }
      if (f.value === undefined) throw new Error(`the filter on "${f.column}" needs a value`);
      if (op === "in") {
        const list = Array.isArray(f.value) ? f.value : [f.value];
        where.push(`${textish(c)} in (${list.map(() => "lower(?)").join(", ")})`);
        params.push(...list.map((x: unknown) => String(x)));
      } else if (op === "contains") {
        where.push(`lower(${c}) like ?`);
        params.push(`%${String(f.value).toLowerCase().replace(/[%_]/g, "")}%`);
      } else if (typeof f.value === "string" && (op === "=" || op === "!=")) {
        where.push(`${textish(c)} ${op} lower(?)`);
        params.push(f.value);
      } else {
        where.push(`${c} ${op} ?`);
        params.push(val(f.value));
      }
    }
    const tail = `${where.length ? `where ${where.join(" and ")}` : ""} ${a.order_by ? `order by ${check(a.order_by)} ${a.descending ? "desc" : "asc"}` : ""}`;
    const total = Number((s.db.prepare(`select count(*) n from ${quote(t.sqlite_name)} ${where.length ? `where ${where.join(" and ")}` : ""}`).get(...params) as Row).n);
    const limit = a.limit ?? 50;
    const rows = s.db.prepare(`select ${cols} from ${quote(t.sqlite_name)} ${tail} limit ? offset ?`).all(...params, limit, a.offset ?? 0) as Row[];
    const shaped = !!(a.filters?.length || a.columns?.length || a.order_by);
    return ok({ table: t.name, matching_rows: total, returned: rows.length, offset: a.offset ?? 0, rows: rows.map(clean),
                note: "Rows that are identical in every column are stored once, with identical_rows saying how many there are.",
                source: s.source([t.name], shaped ? "rows filtered, sorted or narrowed to some columns for this question" : undefined) });
  },

  source_of(s, a: { name: string }) {
    const t = s.table(a.name);
    if (t) return ok({ table: t.name, source: s.source([t.name]) });
    const q = a.name.toLowerCase();
    const vs = (s.db.prepare("select v.*, p.name page from visuals v join pages p on p.id = v.page_id").all() as Row[])
      .filter((v) => String(v.id).toLowerCase() === q || String(v.title ?? "").toLowerCase().includes(q));
    if (!vs.length) return noTable(s, a.name);
    return ok({ visuals: vs.slice(0, 10).map((v) => {
      const tables = tablesIn(s, JSON.parse(String(v.fields ?? "[]")));
      return { page: v.page, id: v.id, title: v.title, tables, source: s.source(tables) };
    }) });
  },

  food_profile(s, a: { place: string; rows_per_table?: number }) {
    const r = resolvePlace(s, a.place);
    if ("error" in r) return toolError(r.error + (r.candidates ? `\n${r.candidates.join("\n")}` : "")) as Result;
    const { tables, used } = foodProfile(s, r.place, a.rows_per_table ?? 3);
    const maps = mapLayerMatches(s, r.place, a.rows_per_table ?? 3);
    return ok({ place: r.place.label, kind: r.place.kind, tables_with_rows: tables.length, tables,
                ...(tables.length ? {} : { note: "No table in the dashboard has rows for this place at this level. Try its borough." }),
                coverage: "Only tables with a column for this kind of place are searched; tables that report only citywide numbers are not included.",
                ...(maps.layers.length ? { map_layers: maps.layers, map_layers_matched_by: maps.how } : {}),
                source: s.source(used, `rows for one place picked out of several tables and shown together`),
                ...(r.place.kind === "point" ? { address_source: addressSource(addressFile()!), ...(r.place.note ? { address_note: r.place.note } : {}) } : {}),
                ...(maps.used.length ? { map_layer_source: layerSource(s, maps.used, "map features picked by whether they fall inside the place's boundary, using BetaNYC's point-in-polygon check") } : {}) });
  },

  find_food_help(s, a: { place: string; day?: string; time?: string; service?: string; radius_miles?: number; limit?: number }) {
    const t = foodHelpTable(s);
    if (!t) return toolError("The harvested data has no food help table.") as Result;
    const r = resolvePlace(s, a.place);
    if ("error" in r) return toolError(r.error + (r.candidates ? `\n${r.candidates.join("\n")}` : "")) as Result;
    const day = a.day ? parseDay(a.day) : null;
    if (a.day && day === null) return toolError(`"${a.day}" is not a day of the week.`) as Result;
    const time = a.time ? parseTime(a.time) : null;
    if (a.time && time === null) return toolError(`"${a.time}" is not a time of day. Try "10:30 AM" or "14:00".`) as Result;
    if (time !== null && day === null) return toolError("Give a day as well as a time.") as Result;
    const out = findFoodHelp(s, t, r.place, { day, time, radius: a.radius_miles ?? 1, limit: a.limit ?? 25,
                                              service: a.service === "food pantry" ? "fp" : a.service === "soup kitchen" ? "sk" : undefined });
    if ("error" in out) return toolError(out.error!) as Result;
    return ok({ place: r.place.label, searched: out.how, ...(a.day ? { day: a.day } : {}), ...(a.time ? { time: a.time } : {}),
                sites_found: out.total, sites: out.sites,
                call_ahead: "Hours change. Call the site before going, or check the City's live list at https://foodhelp.nyc.gov/ or call 311.",
                source: s.source([t.name], "sites picked by place, day and time, and hours rewritten as plain times"),
                ...(r.place.kind === "point" ? { address_source: addressSource(addressFile()!), ...(r.place.note ? { address_note: r.place.note } : {}) } : {}),
                ...(out.boundaryLayer ? { boundary_source: layerSource(s, [out.boundaryLayer], "sites picked by whether they fall inside this boundary, using BetaNYC's point-in-polygon check") } : {}) });
  },

  list_map_layers(s) {
    const layers = mapLayers(s);
    if (!layers.length) return toolError("This data file has no map layers. Re-run the harvester with --layers-only.") as Result;
    return ok({ count: layers.length, layers: layers.map((l) => ({
      name: layerTitle(l), service_name: l.service_name, other_titles_in_dashboard: l.dashboard_titles.slice(1),
      dashboard_pages: l.pages, geometry: l.geometry_type?.replace("esriGeometry", "").toLowerCase() ?? null,
      fields: l.fields.map((f) => f.name), features: l.features_saved, count_check: l.count_match === null ? null : !!l.count_match,
      status: l.status, ...(l.reason ? { reason: l.reason } : {}), url: l.url, fetched_at: l.fetched_at })),
      note: "These layers are read by the dashboard's ArcGIS maps straight from ArcGIS; they are not in the dashboard's data model.",
      source: layerSource(s, layers) });
  },

  get_map_layer(s, a: { layer: string; filters?: { field: string; op?: string; value: unknown }[]; limit?: number; include_geometry?: boolean }) {
    const found = findLayer(s, a.layer);
    if ("error" in found) return toolError(found.error) as Result;
    const l = found.layer;
    if (l.status !== "ok") return toolError(`BetaNYC did not copy "${layerTitle(l)}": ${l.status}${l.reason ? ` (${l.reason})` : ""}.`) as Result;
    const names = new Set(l.fields.map((f) => f.name));
    for (const f of a.filters ?? []) {
      if (!names.has(f.field)) return toolError(`"${layerTitle(l)}" has no field "${f.field}". Its fields: ${[...names].join(", ")}`) as Result;
    }
    const hits = features(s, l, { geometry: !!a.include_geometry }).filter((x) => (a.filters ?? []).every((f) => test(x.properties[f.field], f.op ?? "=", f.value)));
    const limit = a.limit ?? 50;
    return ok({ layer: layerTitle(l), service_name: l.service_name, matching_features: hits.length, returned: Math.min(limit, hits.length),
                features: hits.slice(0, limit).map((x) => ({ ...x.properties, ...(a.include_geometry ? { geometry: x.geometry } : {}) })),
                ...(a.include_geometry ? { geometry_note: "GeoJSON, longitude then latitude (WGS84)." } : {}),
                source: layerSource(s, [l], a.filters?.length ? "features filtered for this question" : undefined) });
  },
};

/** One filter on one feature field. Text compares without case. */
function test(v: unknown, op: string, want: unknown): boolean {
  const low = (x: unknown) => (typeof x === "string" ? x.toLowerCase() : x);
  if (op === "in") return (Array.isArray(want) ? want : [want]).some((w) => low(v) === low(w) || String(low(v)) === String(low(w)));
  if (op === "contains") return String(v ?? "").toLowerCase().includes(String(want).toLowerCase());
  if (op === "=") return low(v) === low(want) || (v !== null && String(low(v)) === String(low(want)));
  if (op === "!=") return !test(v, "=", want);
  if (v === null || v === undefined) return false;
  const [x, y] = typeof want === "number" ? [Number(v), want] : [v as any, want as any];
  return op === "<" ? x < y : op === "<=" ? x <= y : op === ">" ? x > y : x >= y;
}

// --------------------------------------------------------------------------- helpers

function visualNotes(v: Row) {
  const notes = v.notes ? JSON.parse(String(v.notes)) : [];
  return notes.length ? { notes } : {};
}

function textish(c: string) {
  return `lower(cast(${c} as text))`;
}

function noTable(s: Store, name: string): Result {
  const q = name.toLowerCase();
  const near = s.tables.filter((t) => t.name.toLowerCase().includes(q) || q.includes(t.name.toLowerCase())).map((t) => t.name);
  return toolError(`No table or chart is named "${name}".${near.length ? ` Did you mean: ${near.slice(0, 10).join("; ")}?` : " Use list_tables to see them."}`) as Result;
}

/** The model tables a visual's fields name ("Sum(Table.Column)" or "Table.Column"). */
function tablesIn(s: Store, fields: string[]): string[] {
  return s.tables.map((t) => t.name).filter((n) => fields.some((f) => f.includes(`${n}.`)));
}

function findPage(s: Store, q: string): { page: Row } | { error: string } {
  const pages = s.db.prepare("select * from pages order by ord").all() as Row[];
  const lq = q.trim().toLowerCase();
  const num = Number(lq);
  if (Number.isInteger(num) && num >= 1 && num <= pages.length) return { page: pages[num - 1] };
  const exact = pages.filter((p) => String(p.name).toLowerCase() === lq || String(p.id).toLowerCase() === lq);
  const hits = exact.length ? exact : pages.filter((p) => String(p.name).toLowerCase().includes(lq));
  if (hits.length === 1) return { page: hits[0] };
  return { error: hits.length ? `"${q}" matches ${hits.length} pages: ${hits.map((p) => p.name).join("; ")}.`
                              : `No page is named "${q}". Pages: ${pages.map((p) => p.name).join("; ")}.` };
}

/** Text box contents on a page, by visual id, from the saved layout. */
function pageTexts(s: Store, pageId: string): Map<string, string> {
  const out = new Map<string, string>();
  const page = s.layout()?.pages?.pages?.find((p: any) => p.content?.name === pageId);
  for (const vc of page?.visualContainers ?? []) {
    const paras = vc.content?.visual?.objects?.general?.[0]?.properties?.paragraphs;
    if (!Array.isArray(paras)) continue;
    const text = paras.map((p: any) => (p.textRuns ?? []).map((r: any) => r.value ?? "").join("")).filter((x: string) => x.trim()).join("\n");
    if (text) out.set(vc.content.name, text);
  }
  return out;
}

export type { TableInfo };
