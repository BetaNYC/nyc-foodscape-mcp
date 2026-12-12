// COPY of BetaNYC/nyc-address-lookup addressfile/find_address.ts (above the line marked END COPY).
// Change it there first, then copy it here.
// find_address: where is this NYC address, street corner or named place? Reads only the local
// address file built by addressfile/build.py (no server, no Docker, nothing leaves the computer).
// Plain TypeScript with erasable types only, so `node find_address.ts` runs it as-is.
// BetaNYC MCP servers copy this file; change it here first, then copy.
import { existsSync } from "node:fs";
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
// Units, floors and shop words after the street: "APT 4B", "1ST FL", "STORE 2", "AKA 12 MAIN ST".
const NUMBER_WORDS = ["ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE", "TEN"];
const UNIT = /\s*-?\s+(APT|APARTMENT|UNIT|UNITS|FL|FLR|FLOOR|FLOORS|SUITE|STE|RM|ROOM|STORE|SPACE|SPC|BASEMENT|LOBBY|MEZZ|AKA|#)\b.*$|\s+#\S*.*$|\s*-?\s*\b(\d+(ST|ND|RD|TH)|GROUND|GRND)\s*(FL|FLR|FLOOR)S?\b.*$/;

export class AddressFile {
  db: DatabaseSync;
  words = new Map<string, string>();
  meta: Record<string, string> = {};

  constructor(path: string) {
    if (!existsSync(path)) throw new Error(`No address file at ${path}. The file is not in the repo: download it with addressfile/get.sh (from https://github.com/BetaNYC/nyc-address-lookup/releases/latest) or build it with addressfile/make.sh`);
    this.db = new DatabaseSync(path, { readOnly: true });
    for (const r of this.db.prepare("select long, short from word").all() as any[]) this.words.set(r.long, r.short);
    for (const r of this.db.prepare("select key, value from meta").all() as any[]) this.meta[r.key] = r.value;
    if (this.meta.format !== "2") throw new Error(`${path} is an older address file. Get a new one: addressfile/get.sh or addressfile/make.sh`);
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
    head = head.replace(UNIT, "").replace(/\s+1\/2\b/, "").replace(/(\d[A-Z]?)(\/\d+[A-Z]?)+\b/g, "$1") // 273 1/2; 110-40/44
      .replace(/^(\d+)\s*-\s+(\d)/, "$1-$2") // "1134- 1136"
      .replace(/^(ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN)\s/, (w) => `${NUMBER_WORDS.indexOf(w.trim()) + 1} `).trim();
    const where = boro ? ` in ${BOROUGHS[boro]}` : "";

    const corner = head.split(/\s+(?:AND|&|AT)\s+|\s*[&\/@]\s*/).map((s) => s.trim()).filter(Boolean);
    if (corner.length === 2) {
      const [a, b] = corner.map((s) => this.norm(s));
      const q = (bo?: number) => dedupe(this.db.prepare(`select c.* from corner c
          where c.node in (select node from corner_name where street = ?) and c.node in (select node from corner_name where street = ?)
          ${bo ? "and (c.boro = ? or c.boro is null)" : ""}`).all(...[a, b, ...(bo ? [bo] : [])]) as any[]);
      let rows = q(boro), note: string | undefined;
      if (!rows.length && boro) { // a wrong borough (Marble Hill again): only a single crossing elsewhere counts
        rows = q(); if (rows.length !== 1) rows = [];
        else note = `Not found in ${BOROUGHS[boro]}; found in ${BOROUGHS[rows[0].boro] ?? "another borough"}.`;
      }
      const found = rows.map((r) => ({ kind: "corner" as const, label: `${a} & ${b}`, borough: BOROUGHS[r.boro] ?? "on a borough line",
        boro: r.boro, lat: r.lat, lon: r.lon, zip: null, bin: null, bbl: null }));
      return answer(found, `the corner of ${a} and ${b}${where}`,
        note ?? (found.length > 1 ? "These streets meet more than once. Ask which crossing, or a borough." : undefined));
    }

    const m = head.match(/^(\d+[A-Z]?(?:-\d+[A-Z]?)?)\s+(\d+[A-Z]?\s+)?(.+)$/);
    if (m) {
      const tries = readings(m[1], m[2]?.trim(), m[3], boro).map(([n, st]) => [n, this.norm(st)]);
      // A ZIP match anywhere first: a record's borough is sometimes wrong (Marble Hill is in
      // Manhattan, north of the Harlem River). Then the borough given, or anywhere without one.
      const q = (number: string, street: string) => this.db.prepare(`select a.boro, a.zip, a.lat / 1e6 lat, a.lon / 1e6 lon, a.bin, a.bbl
          from address a where a.street = (select id from street where name = ?) and a.number = ?`).all(street, number) as any[];
      const passes: ((r: any) => boolean)[] = [...(zip ? [(r: any) => String(r.zip) === zip] : []), (r) => !boro || r.boro === boro];
      for (const keep of passes) {
        for (const [number, street] of tries) {
          const rows = q(number, street).filter(keep);
          if (!rows.length) continue;
          const found = rows.map((r) => row("address", `${number} ${street}`, r));
          const note = boro && !found.some((f) => f.boro === boro) ? `Not found in ${BOROUGHS[boro]}; found in ${found.map((f) => f.borough).join(" and ")} at ZIP ${zip}.`
            : found.length > 1 ? "This address is in more than one borough. Ask which one." : undefined;
          return answer(found, `${number} ${street} in ${[...new Set(found.map((f) => f.borough))].join(" and ")}`, note);
        }
      }
      return answer([], `${tries[0][0]} ${tries[0][1]}${where}`);
    }

    // A place: its name as written, then shorter and shorter ("PIER 83 W 42 ST" -> "PIER 83",
    // "JFK INTL AIRPT TERM 7" -> "JFK"). PAD knows the airport, not each terminal.
    const words = this.norm(head.replace(/\bJOHN F\.? KENNEDY\b/, "JOHN KENNEDY").replace(/\b(INTERNATIONAL|INTL|INT'L)\b/g, " ")
      .replace(/\b(AIRPT|ARPT|APT)\b/g, "AIRPORT")).split(" ");
    for (let n = words.length; n >= 1; n--) {
      const name = words.slice(0, n).join(" ");
      if (name.length < 3) break;
      // ponytail: a shortened name counts only if it names one spot (PIER 83, JFK, PENN STATION), not "E RIVER"
      if (n < words.length && !/\d|AIRPORT|STATION|TERMINAL|TERM$|^[A-Z]{3}$/.test(name)) continue;
      let rows = this.db.prepare(`select * from place where name = ? ${boro ? "and boro = ?" : ""}`).all(...[name, ...(boro ? [boro] : [])]) as any[];
      if (zip && rows.some((r) => r.zip === zip)) rows = rows.filter((r) => r.zip === zip);
      if (rows.length) return answer(rows.map((r) => row("place", name, r)), `the place named ${name}${where}`,
        n < words.length ? `Read as ${name}; the rest of the name ("${words.slice(n).join(" ")}") is not in the address file.` : undefined);
    }
    return answer([], `the place named ${words.join(" ")}${where}`);
  }
}

/** House numbers to try, in order: as written, then cleaned up. Each rule comes from text in
 * public records that PAD has no row for; tests/referee.ts measures what they add. */
export function readings(n: string, n2: string | undefined, street: string, boro?: number): [string, string][] {
  const out: [string, string][] = [];
  if (n2) out.push([`${n}-${n2}`, street], [n, `${n2} ${street}`]); // Queens "104 30 ROOSEVELT"; or "11 7 AVE"
  else out.push([n, street]);
  const [num] = out[0];
  const bare = num.replace(/(\d)[A-Z]$/, "$1"); // 3411A -> 3411; 132-07A -> 132-07
  out.push([bare, street]);
  const r = bare.match(/^(\d+)-(\d+)$/);
  // A range, "2261-2263": outside Queens, or a second part too long to be a Queens number
  if (r && ((boro && boro !== 4) || r[2].length >= 3)) out.push([r[1], street]);
  if (boro === 4 && /^\d{4,5}$/.test(bare)) out.push([`${bare.slice(0, -2)}-${bare.slice(-2)}`, street]); // 8312 -> 83-12
  return out.filter(([a, b], i) => out.findIndex(([c, d]) => a === c && b === d) === i);
}

const row = (kind: "address" | "place", label: string, r: any): Found => ({
  kind, label, borough: BOROUGHS[r.boro], boro: r.boro, lat: r.lat, lon: r.lon, zip: r.zip ? String(r.zip) : null,
  bin: r.bin && r.bin % 1000000 !== 0 ? r.bin : null, bbl: r.bbl || null,
});

function answer(found: Found[], read_as: string, note?: string): Answer {
  return note ? { found, read_as, note } : found.length ? { found, read_as } : { found, read_as, note: "Not found in the address file." };
}

// One crossing can be several LION nodes: a wide street drawn as two roadbeds, or one crossing
// drawn as two nodes (LION trap 6). Nodes under 300 ft from one already kept are the same crossing.
// Tried on the test sets: 300 ft left the fewest "which crossing?" answers with no wrong ones;
// averaging the nodes moved the point off the corner. ponytail: O(n²), n is tiny
function dedupe(rows: any[]): any[] {
  const out: any[] = [];
  for (const r of rows) if (!out.some((o) => feet(o, r) < 300)) out.push(r);
  return out;
}
export function feet(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  return Math.hypot((a.lon - b.lon) * Math.cos((a.lat * Math.PI) / 180) * 364000, (a.lat - b.lat) * 364000);
}

// END COPY ------------------------------------------------------------------------------------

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
