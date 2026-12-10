// COPY of BetaNYC/nyc-address-lookup addressfile/find_address.ts (above the line marked END COPY).
// Change it there first, then copy it here.
// find_address: where is this NYC address, street corner or named place? Reads only the local
// address file built by addressfile/build.py (no server, no Docker, nothing leaves the computer).
// Plain TypeScript with erasable types only, so `node find_address.ts` runs it as-is.
// BetaNYC MCP servers copy this file; change it here first, then copy.
import { DatabaseSync } from "node:sqlite";

export type Found = {
  kind: "address" | "corner" | "place";
  label: string;
  borough: string;
  boro: number;
  lat: number;
  lon: number;
  zip: string | null;
  bin: number | null; // null when PAD gives only a placeholder (x000000)
  bbl: number | null;
};
export type Answer = { found: Found[]; read_as: string; note?: string };

export const BOROUGHS: Record<number, string> = { 1: "Manhattan", 2: "Bronx", 3: "Brooklyn", 4: "Queens", 5: "Staten Island" };
const BORO_WORDS: [RegExp, number][] = [
  [/\b(MANHATTAN|NEW YORK CITY|NEW YORK|NYC|MN)\b/, 1], [/\b(THE BRONX|BRONX|BX)\b/, 2],
  [/\b(BROOKLYN|BK|BKLYN)\b/, 3], [/\b(QUEENS|QN)\b/, 4], [/\b(STATEN ISLAND|SI)\b/, 5],
];
const UNIT = /\s+(APT|APARTMENT|UNIT|FL|FLOOR|SUITE|STE|RM|ROOM|#)\b.*$|\s+#\S*.*$/;

export class AddressFile {
  db: DatabaseSync;
  words = new Map<string, string>();
  meta: Record<string, string> = {};

  constructor(path: string) {
    this.db = new DatabaseSync(path, { readOnly: true });
    for (const r of this.db.prepare("select long, short from word").all() as any[]) this.words.set(r.long, r.short);
    for (const r of this.db.prepare("select key, value from meta").all() as any[]) this.meta[r.key] = r.value;
  }

  /** The same shortening build.py applies to PAD and LION street names. */
  norm(s: string): string {
    return s.toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean)
      .map((w) => w.replace(/^(\d+)(ST|ND|RD|TH)$/, "$1")).map((w) => this.words.get(w) ?? w).join(" ");
  }

  /** Text as a person types it: "125 Worth St, Manhattan", "126 St and Roosevelt Ave, Queens",
   * "Penn Station". `boro` (1-5) narrows it when the text has no borough or ZIP. */
  find(text: string, boro?: number): Answer {
    let t = text.toUpperCase().replace(/\s+/g, " ").trim();
    let zip: string | null = null;
    const z = t.match(/\b(1[01]\d{3})(-\d{4})?\s*$/) ?? t.match(/,\s*(1[01]\d{3})\b/);
    if (z) { zip = z[1]; t = t.replace(z[0], " "); }
    const parts = t.split(",").map((p) => p.trim()).filter(Boolean);
    let head = parts.shift() ?? "";
    for (const p of parts) for (const [re, b] of BORO_WORDS) if (re.test(p.replace(/\bNY\b$/, "").trim() || "x") && !boro) boro = b;
    if (!parts.length) { // no commas: a borough or "NY" at the end belongs to the place, not the street
      head = head.replace(/\b(NY|NEW YORK|USA)\s*$/, "").trim();
      for (const [re, b] of BORO_WORDS) {
        const m = head.match(new RegExp(re.source + "\\s*$"));
        if (m && head.length > m[0].length) { boro ??= b; head = head.slice(0, -m[0].length).trim(); break; }
      }
    }
    head = head.replace(UNIT, "").trim();
    const where = boro ? ` in ${BOROUGHS[boro]}` : "";

    const corner = head.split(/\s+(?:AND|&|AT)\s+|\s*[&\/@]\s*/).map((s) => s.trim()).filter(Boolean);
    if (corner.length === 2) {
      const [a, b] = corner.map((s) => this.norm(s));
      const rows = this.db.prepare(`select c.* from corner c
          where c.node in (select node from corner_name where street = ?) and c.node in (select node from corner_name where street = ?)
          ${boro ? "and c.boro = ?" : ""}`).all(...[a, b, ...(boro ? [boro] : [])]) as any[];
      const found = dedupe(rows).map((r) => ({ kind: "corner" as const, label: `${a} & ${b}`, borough: BOROUGHS[r.boro] ?? "on a borough line",
        boro: r.boro, lat: r.lat, lon: r.lon, zip: null, bin: null, bbl: null }));
      return answer(found, `the corner of ${a} and ${b}${where}`,
        found.length > 1 ? "These streets meet more than once. Ask which crossing, or a borough." : undefined);
    }

    const m = head.match(/^(\d+[A-Z]?(?:-\d+[A-Z]?)?)\s+(\d+[A-Z]?\s+)?(.+)$/);
    if (m) {
      const street = this.norm(m[3]);
      // "104 30 Roosevelt Ave" is Queens' 104-30; "11 7 Ave" is 11 Seventh Ave. Try both.
      const numbers = m[2] ? [`${m[1]}-${m[2].trim()}`] : [m[1]];
      const streets = m[2] ? [street] : [street];
      if (m[2]) { numbers.push(m[1]); streets.push(this.norm(m[2] + m[3])); }
      for (let i = 0; i < numbers.length; i++) {
        let rows = this.db.prepare(`select * from address where street = ? and number = ? ${boro ? "and boro = ?" : ""}`)
          .all(...[streets[i], numbers[i], ...(boro ? [boro] : [])]) as any[];
        if (zip && rows.some((r) => r.zip === zip)) rows = rows.filter((r) => r.zip === zip);
        if (rows.length) {
          const found = rows.map((r) => row("address", `${numbers[i]} ${streets[i]}`, r));
          return answer(found, `${numbers[i]} ${streets[i]}${where}`,
            found.length > 1 ? "This address is in more than one borough. Ask which one." : undefined);
        }
      }
      return answer([], `${numbers[0]} ${streets[0]}${where}`);
    }

    const name = this.norm(head);
    const rows = this.db.prepare(`select * from place where name = ? ${boro ? "and boro = ?" : ""}`).all(...[name, ...(boro ? [boro] : [])]) as any[];
    return answer(rows.map((r) => row("place", name, r)), `the place named ${name}${where}`);
  }
}

const row = (kind: "address" | "place", label: string, r: any): Found => ({
  kind, label, borough: BOROUGHS[r.boro], boro: r.boro, lat: r.lat, lon: r.lon, zip: r.zip || null,
  bin: r.bin && r.bin % 1000000 !== 0 ? r.bin : null, bbl: r.bbl || null,
});

function answer(found: Found[], read_as: string, note?: string): Answer {
  return note ? { found, read_as, note } : found.length ? { found, read_as } : { found, read_as, note: "Not found in the address file." };
}

// ponytail: corners closer than 150 ft are one crossing drawn as two nodes (LION trap 6); O(n²), n is tiny
function dedupe(rows: any[]): any[] {
  const out: any[] = [];
  for (const r of rows) if (!out.some((o) => feet(o, r) < 150)) out.push(r);
  return out;
}
export function feet(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  return Math.hypot((a.lon - b.lon) * Math.cos((a.lat * Math.PI) / 180) * 364000, (a.lat - b.lat) * 364000);
}

// END COPY ------------------------------------------------------------------------------------

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where the address file is: --address-file, then NYC_ADDRESS_FILE, then ~/.cache/betanyc/address/. */
export function resolveAddressPath(argv = process.argv, env = process.env): string | null {
  const i = argv.indexOf("--address-file");
  const p = i >= 0 && argv[i + 1] ? argv[i + 1] : env.NYC_ADDRESS_FILE || join(homedir(), ".cache", "betanyc", "address", "nyc-addresses.sqlite");
  return existsSync(p) ? p : null;
}

let file: AddressFile | null | undefined;
export function addressFile(): AddressFile | null {
  if (file === undefined) {
    const p = resolveAddressPath();
    try { file = p ? new AddressFile(p) : null; } catch { file = null; }
  }
  return file;
}

/** The source line for an answer that used the address file. */
export function addressSource(f: AddressFile): string {
  return `Address found in BetaNYC's address file, on this computer (nothing was sent anywhere), built from ` +
    `${f.meta.pad_source} (release ${f.meta.pad_release}) and ${f.meta.lion_source} (release ${f.meta.lion_release}). ` +
    `${f.meta.modified} Built ${f.meta.built}.`;
}
