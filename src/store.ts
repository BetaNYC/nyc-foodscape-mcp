// The harvested SQLite file, opened read-only, and the source line every answer carries.
// The server never calls Power BI: it answers only from this file (see harvester/harvest.py).
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { provenance } from "./betanyc-tools.js";

export const PUBLISHER = "NYC Mayor's Office of Food Policy";
export const DASHBOARD_NAME = "NYC Foodscape Navigator";
export const DEFAULT_ROOT = join(homedir(), "Data", "nyc-foodscape");

export type Row = Record<string, unknown>;

export interface TableInfo {
  name: string;
  sqlite_name: string | null;
  hidden: number;
  columns: { name: string; type: number | null }[];
  measures: string[];
  measure_values: Record<string, unknown> | null;
  nonnull: Record<string, number> | null;
  model_rows: number | null;
  rows_saved: number | null;
  groups_saved: number | null;
  rows_match_model: number | null;
  broken_columns: Record<string, string> | null;
  error: string | null;
  pages: string[];
}

export interface RegisterRow {
  table_name: string;
  category: string;
  category_label: string;
  source: string;
  publisher: string;
  public_copy: string;
  confidence: string;
  evidence: string;
  dashboard_pages: string;
  where_public: string;
  notes: string;
}

/** Where the SQLite file is: --db, then FOODSCAPE_DB, then the newest run under ~/Data/nyc-foodscape/. */
export function resolveDbPath(argv = process.argv, env = process.env): string | null {
  const i = argv.indexOf("--db");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  if (env.FOODSCAPE_DB) return env.FOODSCAPE_DB;
  const root = env.FOODSCAPE_DATA_ROOT || DEFAULT_ROOT;
  if (!existsSync(root)) return null;
  const runs = readdirSync(root).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse();
  for (const d of runs) {
    const p = join(root, d, "foodscape.sqlite");
    if (existsSync(p)) return p;
  }
  return null;
}

const json = <T>(v: unknown, fallback: T): T => (typeof v === "string" ? (JSON.parse(v) as T) : fallback);

export class Store {
  readonly db: DatabaseSync;
  readonly meta: Record<string, string>;
  readonly tables: TableInfo[];
  readonly register = new Map<string, RegisterRow>();
  private layoutCache: any;

  constructor(readonly path: string) {
    this.db = new DatabaseSync(path, { readOnly: true });
    this.meta = Object.fromEntries(
      (this.db.prepare("select key, value from meta").all() as Row[]).map((r) => [String(r.key), String(r.value)]),
    );
    this.tables = (this.db.prepare("select * from tables order by name").all() as Row[]).map((r) => ({
      ...(r as any),
      columns: json(r.columns, []),
      measures: json(r.measures, []),
      measure_values: json(r.measure_values, null),
      nonnull: json(r.nonnull, null),
      broken_columns: json(r.broken_columns, null),
      pages: json(r.pages, []),
    }));
    for (const r of this.db.prepare("select * from register").all() as unknown as RegisterRow[]) {
      this.register.set(r.table_name.toLowerCase(), r);
    }
  }

  table(name: string): TableInfo | undefined {
    const n = name.trim().toLowerCase();
    return this.tables.find((t) => t.name.toLowerCase() === n);
  }

  /** Every row of a harvested table, as objects, without the harvester's __rows count. */
  rows(t: TableInfo, sql = "", params: (string | number | null)[] = []): Row[] {
    if (!t.sqlite_name) return [];
    return this.db.prepare(`select * from ${quote(t.sqlite_name)} ${sql}`).all(...params) as Row[];
  }

  layout(): any {
    if (this.layoutCache === undefined) {
      const r = this.db.prepare("select json from blobs where name = 'layout'").get() as Row | undefined;
      this.layoutCache = r ? JSON.parse(String(r.json)) : null;
    }
    return this.layoutCache;
  }

  /** LastRefreshTime as ISO with a zone. Power BI gives it in UTC with no zone. */
  refreshedIso(): string | null {
    const v = this.meta.last_refresh_time;
    if (!v) return null;
    return /[zZ]|[+-]\d\d:\d\d$/.test(v) ? v : v.replace(/\.\d+$/, "") + "Z";
  }

  /**
   * The source block for an answer: MOFP and the dashboard, the refresh date, each table's original
   * source from BetaNYC's register, and "BetaNYC modified this data" when `modified` says what changed.
   */
  source(tableNames: string[], modified?: string) {
    const base = provenance({
      sourceName: DASHBOARD_NAME,
      publisher: PUBLISHER,
      sourceUrl: this.meta.dashboard_url,
      kind: "snapshot",
      asOf: this.refreshedIso(),
      ...(modified ? { changedByBetanyc: { kind: "modified-by-betanyc" as const, detail: modified } } : {}),
    });
    const original = [...new Set(tableNames)].map((name) => {
      const r = this.register.get(name.toLowerCase());
      return r
        ? { table: name, source: r.source, publisher: r.publisher, public_copy: r.public_copy || null,
            where_public: r.where_public || null, confidence: r.confidence }
        : { table: name, source: null, publisher: null, public_copy: null, where_public: null,
            confidence: "not in BetaNYC's register" };
    });
    const lines = original.map((o) =>
      o.source
        ? `Original source of "${o.table}": ${o.source} (${o.publisher})${o.public_copy ? `, ${o.public_copy}` : ""}` +
          `${o.where_public ? `; where public: ${o.where_public}` : ""} [match ${o.confidence}].`
        : `Original source of "${o.table}": not identified in BetaNYC's register.`,
    );
    const refreshed = this.meta.last_refresh_time ? this.meta.last_refresh_time.slice(0, 10) : "unknown";
    const text = [
      `Source: ${PUBLISHER}, ${DASHBOARD_NAME}, refreshed ${refreshed}. Dashboard: ${this.meta.dashboard_url}`,
      ...(modified ? [base.text] : []),
      `BetaNYC copied the dashboard's data on ${String(this.meta.harvested_at ?? "").slice(0, 10)}.`,
      ...lines,
    ].join("\n");
    return { text, provenance: base.provenance, original_sources: original };
  }
}

export function quote(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Drop the harvester's per-row count column from a row for display, keeping it only when it is not 1. */
/** Long text (map shapes as WKT, mostly) is cut to LONG_TEXT characters, saying how long it was. */
export function clean(row: Row): Row {
  const { __rows, ...rest } = row;
  for (const [k, v] of Object.entries(rest)) {
    if (typeof v === "string" && v.length > LONG_TEXT) rest[k] = `${v.slice(0, LONG_TEXT)}… (${v.length} characters; cut here)`;
  }
  return __rows === 1 || __rows === undefined ? rest : { ...rest, identical_rows: __rows };
}
export const LONG_TEXT = 300;
