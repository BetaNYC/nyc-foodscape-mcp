// Places (borough, community district, neighborhood, ZIP) and the two place tools.
// Neighborhoods (NTAs) are always shown with their borough.
import { clean, type Row, type Store, type TableInfo } from "./store.js";
import { addressFile, type Found } from "./address.js";
import { features, geometryBbox, layerTitle, mapLayers, pointInGeometry, representativePoint,
         type Geometry, type MapLayer } from "./layers.js";

export const BOROUGHS = [
  { name: "Manhattan", code: 1, abbr: "MN", aliases: ["manhattan", "mn", "newyork", "newyorkcounty"] },
  { name: "Bronx", code: 2, abbr: "BX", aliases: ["bronx", "thebronx", "bx", "bronxcounty"] },
  { name: "Brooklyn", code: 3, abbr: "BK", aliases: ["brooklyn", "bk", "kings", "kingscounty"] },
  { name: "Queens", code: 4, abbr: "QN", aliases: ["queens", "qn", "queenscounty"] },
  { name: "Staten Island", code: 5, abbr: "SI", aliases: ["statenisland", "si", "richmond", "richmondcounty"] },
] as const;
type Borough = (typeof BOROUGHS)[number];

export type Place =
  | { kind: "borough"; label: string; borough: Borough }
  | { kind: "cd"; label: string; borough: Borough; district: number }
  | { kind: "nta"; label: string; borough: Borough | null; code: string; name: string }
  | { kind: "zip"; label: string; zip: string }
  | { kind: "point"; label: string; found: Found; note?: string };

export const norm = (v: unknown): string =>
  typeof v === "number" && Number.isInteger(v) ? String(v) : String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

const boroughByWord = (w: string): Borough | undefined => BOROUGHS.find((b) => (b.aliases as readonly string[]).includes(norm(w)));
const boroughByAbbr = (w: string): Borough | undefined => BOROUGHS.find((b) => b.abbr === w.toUpperCase());

/** The tables that name neighborhoods (NTA code, name and borough), found by their columns. */
function ntaRows(store: Store): { code: string; name: string; borough: Borough | null }[] {
  for (const t of store.tables) {
    const cols = new Set(t.columns.map((c) => c.name));
    if (!t.sqlite_name || !cols.has("NTA2020") || !cols.has("NTAName")) continue;
    const seen = new Map<string, { code: string; name: string; borough: Borough | null }>();
    for (const r of store.rows(t)) {
      const code = String(r.NTA2020 ?? "");
      if (!code || seen.has(code)) continue;
      const b = (r.BoroName ? boroughByWord(String(r.BoroName)) : undefined) ?? boroughByAbbr(code.slice(0, 2)) ?? null;
      seen.set(code, { code, name: String(r.NTAName ?? code), borough: b });
    }
    if (seen.size) return [...seen.values()];
  }
  return [];
}

export type Resolved = { place: Place } | { error: string; candidates?: string[] };

export function resolvePlace(store: Store, input: string): Resolved {
  const s = input.trim();
  if (/^\d{5}$/.test(s)) return { place: { kind: "zip", label: `ZIP code ${s}`, zip: s } };
  const b = boroughByWord(s);
  if (b) return { place: { kind: "borough", label: b.name, borough: b } };
  let m = s.match(/^([1-5])(\d{2})$/);
  if (m) return cd(BOROUGHS[Number(m[1]) - 1], Number(m[2]));
  m = s.match(/^(MN|BX|BK|QN|SI)\s*-?\s*(\d{1,2})$/i);
  if (m) return cd(boroughByAbbr(m[1])!, Number(m[2]));
  m = s.match(/^(.+?)\s+(?:community\s+(?:district|board)\s*|cd\s*|cb\s*)?#?0?(\d{1,2})$/i);
  if (m && boroughByWord(m[1])) return cd(boroughByWord(m[1])!, Number(m[2]));
  const ntas = ntaRows(store);
  const code = ntas.find((n) => n.code.toUpperCase() === s.toUpperCase());
  if (code) return { place: nta(code) };
  const q = norm(s);
  const exact = ntas.filter((n) => norm(n.name) === q);
  const hits = exact.length ? exact : ntas.filter((n) => norm(n.name).includes(q));
  if (hits.length === 1) return { place: nta(hits[0]) };
  if (hits.length > 1) {
    return { error: `"${s}" matches ${hits.length} neighborhoods. Ask again with one of these.`,
             candidates: hits.slice(0, 25).map((n) => `${ntaLabel(n)}, code ${n.code}`) };
  }
  const f = addressFile();
  if (f) {
    const a = f.find(s);
    if (a.found.length === 1) {
      const x = a.found[0];
      return { place: { kind: "point", label: `${x.label} (${x.borough})`, found: x, ...(a.note ? { note: a.note } : {}) } };
    }
    if (a.found.length > 1) {
      return { error: `"${s}" was read as ${a.read_as}. ${a.note}`,
               candidates: a.found.slice(0, 25).map((x) => `${x.label}, ${x.borough}${x.zip ? ` ${x.zip}` : ""}`) };
    }
    if (/\d/.test(s) || /\s(&|and|at)\s/i.test(s)) {
      return { error: `"${s}" was read as ${a.read_as}, which is not in the address file. Check the spelling, add the borough, or try a ZIP code or neighborhood.` };
    }
  }
  return { error: `No borough, community district, neighborhood (NTA)${f ? ", address, street corner, named place" : ""} or ZIP code matches "${s}". ` +
    (f ? "" : "Street addresses need BetaNYC's address file on this computer (see the README). ") +
    "Try a borough (\"Bronx\"), a community district (\"Bronx 1\", \"BX01\" or \"201\"), a neighborhood name or NTA code (\"BX0101\"), or a ZIP code." };
}

function cd(b: Borough, district: number): Resolved {
  if (district < 1 || district > 18) return { error: `${b.name} has no community district ${district}.` };
  return { place: { kind: "cd", label: `${b.name} Community District ${district}`, borough: b, district } };
}
const ntaLabel = (n: { name: string; borough: Borough | null }) => `${n.name} (${n.borough?.name ?? "borough unknown"})`;
const nta = (n: { code: string; name: string; borough: Borough | null }): Place =>
  ({ kind: "nta", label: ntaLabel(n), borough: n.borough, code: n.code, name: n.name });

// --------------------------------------------------------------------------- matching rows to a place

const COLS: Record<string, RegExp> = {
  nta: /^(nta|nta2020|ntacode|nta_code|district\.nta)$/i,
  ntaName: /^(ntaname|nta_name|district\.ntaname)$/i,
  cd: /^(borocd|boro_cd|district\.boro_cd|community_district|communitydistrict|community_board|cd_code)$/i,
  borough: /^(borough|boro|distboro|boroname|borough display|primary borough|.*\.primary borough|geography)$/i,
  zip: /^(zip|zip_code|zipcode|distzip|zip code)$/i,
};

/** The normalized values a row's place column may hold for this place. */
function aliases(place: Place): { kinds: string[]; values: Set<string> } {
  const v = new Set<string>();
  if (place.kind === "borough") {
    place.borough.aliases.forEach((a) => v.add(a));
    return { kinds: ["borough"], values: v };
  }
  if (place.kind === "zip") return { kinds: ["zip"], values: new Set([place.zip]) };
  if (place.kind === "point") return { kinds: ["zip"], values: new Set(place.found.zip ? [place.found.zip] : []) };
  if (place.kind === "nta") {
    v.add(norm(place.code));
    v.add(norm(place.name));
    return { kinds: ["nta", "ntaName"], values: v };
  }
  const { borough: b, district: n } = place;
  const p2 = String(n).padStart(2, "0");
  for (const w of [b.aliases[0], b.abbr.toLowerCase()]) {
    for (const d of [p2, String(n)]) {
      v.add(`${w}${d}`);
      v.add(`${w}cd${d}`);
      v.add(`${w}communitydistrict${d}`);
      v.add(`${w}communityboard${d}`);
      v.add(`${w}cb${d}`);
    }
  }
  v.add(`${b.code}${p2}`);
  return { kinds: ["cd"], values: v };
}

export function placeColumns(t: TableInfo, kinds: string[]): string[] {
  return t.columns.map((c) => c.name).filter((c) => kinds.some((k) => COLS[k].test(c)));
}

export function foodProfile(store: Store, place: Place, rowsPerTable: number) {
  const { kinds, values } = aliases(place);
  const tables: Row[] = [];
  const used: string[] = [];
  for (const t of store.tables) {
    if (!t.sqlite_name) continue;
    const cols = placeColumns(t, kinds);
    if (!cols.length) continue;
    const all = store.rows(t);
    for (const c of cols) {
      const hits = all.filter((r) => values.has(norm(r[c])));
      if (!hits.length) continue;
      used.push(t.name);
      tables.push({ table: t.name, dashboard_pages: t.pages, matched_column: c, matching_rows: hits.length,
                    rows: hits.slice(0, rowsPerTable).map(clean) });
      break;
    }
  }
  return { tables, used };
}

// --------------------------------------------------------------------------- food help

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const SERVICES = [
  { key: "fp", label: "food pantry" },
  { key: "sk", label: "soup kitchen" },
] as const;

export function parseDay(s: string): number | null {
  const i = DAYS.indexOf(s.trim().toLowerCase().slice(0, 3) as (typeof DAYS)[number]);
  return i >= 0 ? i : null;
}

/** Minutes after midnight from "9:00 AM", "09:00", "0900", "9am", "17:30", or epoch-ms/ISO date-times. */
export function parseTime(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return null; // ponytail: no numeric hour encoding seen in the data; add if one appears
  const s = String(v).trim();
  const iso = s.match(/T(\d{2}):(\d{2})/);
  if (iso) return Number(iso[1]) * 60 + Number(iso[2]);
  const m = s.match(/^(\d{1,2})(?::?(\d{2}))?\s*([ap])\.?\s*m?\.?$/i) || s.match(/^(\d{1,2}):?(\d{2})$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (m[3]) {
    const pm = m[3].toLowerCase() === "p";
    if (h === 12) h = pm ? 12 : 0;
    else if (pm) h += 12;
  }
  return h < 24 && min < 60 ? h * 60 + min : null;
}

const fmt = (m: number) => `${((Math.floor(m / 60) + 11) % 12) + 1}:${String(m % 60).padStart(2, "0")} ${m < 720 ? "AM" : "PM"}`;

/** Opening windows for one service on one day, from the open1..3 / close1..3 columns. */
export function windows(r: Row, svc: string, day: number): { open: number; close: number; text: string }[] {
  const d = DAYS[day];
  const out = [];
  for (const i of [1, 2, 3]) {
    const o = parseTime(r[`${svc}_${d}_open${i}`]);
    const c = parseTime(r[`${svc}_${d}_close${i}`]);
    if (o !== null && c !== null) out.push({ open: o, close: c, text: `${fmt(o)} to ${fmt(c)}` });
  }
  return out;
}

const miles = (a: [number, number], b: [number, number]) => {
  const r = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(r(b[0] - a[0]) / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(r(b[1] - a[1]) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
};

/** A place's center point, from the dashboard's own NTA and community district location tables. */
export function centroid(store: Store, place: Place): [number, number] | null {
  const find = (cols: [string, string, string], match: (v: unknown) => boolean) => {
    for (const t of store.tables) {
      const names = new Set(t.columns.map((c) => c.name));
      if (!t.sqlite_name || !cols.every((c) => names.has(c))) continue;
      const r = store.rows(t).find((x) => match(x[cols[0]]));
      if (r && Number.isFinite(Number(r[cols[1]])) && Number.isFinite(Number(r[cols[2]]))) {
        return [Number(r[cols[1]]), Number(r[cols[2]])] as [number, number];
      }
    }
    return null;
  };
  if (place.kind === "point") return [place.found.lat, place.found.lon];
  if (place.kind === "nta") return find(["NTA2020", "NTALatitude", "NTALongitude"], (v) => String(v) === place.code);
  if (place.kind === "cd") {
    const code = place.borough.code * 100 + place.district;
    return find(["boro_cd", "CDLatitude", "CDLongitude"], (v) => Number(v) === code);
  }
  return null;
}

// --------------------------------------------------------------------------- map layer boundaries

/** A place's real edges from the dashboard's map layers: community district (or, failing that, its CDTA) or borough. */
export function placeBoundary(store: Store, place: Place): { geometry: Geometry; layer: MapLayer } | null {
  const ok = mapLayers(store).filter((l) => l.status === "ok" && /Polygon/.test(l.geometry_type ?? ""));
  const has = (l: MapLayer, f: string) => l.fields.some((x) => x.name === f);
  const pick = (layer: MapLayer | undefined, match: (p: Row) => boolean) => {
    if (!layer) return null;
    const f = features(store, layer, { geometry: true }).find((x) => match(x.properties));
    return f?.geometry ? { geometry: f.geometry, layer } : null;
  };
  if (place.kind === "cd") {
    const code = place.borough.code * 100 + place.district;
    const cdta = `${place.borough.abbr}${String(place.district).padStart(2, "0")}`;
    return pick(ok.find((l) => has(l, "BoroCD")), (p) => Number(p.BoroCD) === code) ??
      pick(ok.find((l) => has(l, "CDTA2020")), (p) => String(p.CDTA2020).toUpperCase() === cdta);
  }
  if (place.kind === "borough") {
    return pick(ok.find((l) => has(l, "BoroCode") && !has(l, "CDTA2020")), (p) => Number(p.BoroCode) === place.borough.code);
  }
  return null;
}

/**
 * Map layer features in a place. With a boundary (district, borough): points inside it, and polygons
 * whose representative point is inside it. Without one (neighborhood): polygons containing its center point.
 */
export function mapLayerMatches(store: Store, place: Place, perLayer: number) {
  const boundary = placeBoundary(store, place);
  const center = boundary ? null : centroid(store, place);
  if (!boundary && !center) return { boundary: null, how: null, layers: [] as Row[], used: [] as MapLayer[] };
  const pt: [number, number] | null = center ? [center[1], center[0]] : null; // centroid is [lat, lon]
  const box = boundary ? geometryBbox(boundary.geometry) : [pt![0], pt![1], pt![0], pt![1]] as [number, number, number, number];
  const out: Row[] = [];
  const used: MapLayer[] = boundary ? [boundary.layer] : [];
  for (const l of mapLayers(store)) {
    if (l.status !== "ok" || l.url === boundary?.layer.url) continue;
    const polygon = /Polygon/.test(l.geometry_type ?? "");
    if (!boundary && !polygon) continue;
    const hits = features(store, l, { geometry: true, bbox: box ?? undefined }).filter((f) => {
      if (!boundary) return pointInGeometry(pt!, f.geometry ?? null);
      const rp = representativePoint(f.geometry ?? null);
      return !!rp && pointInGeometry(rp, boundary.geometry);
    });
    if (!hits.length) continue;
    used.push(l);
    out.push({ layer: layerTitle(l), service_name: l.service_name, dashboard_pages: l.pages,
               geometry: polygon ? "areas" : "points", matching_features: hits.length,
               features: hits.slice(0, perLayer).map((f) => clean(f.properties)) });
  }
  const how = boundary
    ? `points inside ${place.label}'s boundary (from the map layer ${boundary.layer.service_name}), and areas whose middle point is inside it`
    : place.kind === "point" ? `areas that contain ${place.label}` : `areas that contain ${place.label}'s center point`;
  return { boundary, how, layers: out, used };
}

export function foodHelpTable(store: Store): TableInfo | undefined {
  return store.table("D - CFC_FoodHelp_Sites") ??
    store.tables.find((t) => t.sqlite_name && ["program", "fp_mon", "lat", "lon"].every((c) => t.columns.some((x) => x.name === c)));
}

export function findFoodHelp(store: Store, t: TableInfo, place: Place,
                             opts: { day: number | null; time: number | null; radius: number; limit: number; service?: "fp" | "sk" }) {
  let center: [number, number] | null = null;
  let match: (r: Row) => boolean;
  let how: string;
  let boundary: ReturnType<typeof placeBoundary> = null;
  if (place.kind === "borough") {
    match = (r) => [r.distboro, r.Borough].some((v) => (place.borough.aliases as readonly string[]).includes(norm(v)));
    how = `sites whose address is in ${place.borough.name}`;
  } else if (place.kind === "zip") {
    match = (r) => norm(r.distzip).slice(0, 5) === place.zip;
    how = `sites whose address is in ZIP code ${place.zip}`;
  } else if ((boundary = placeBoundary(store, place))) {
    const g = boundary.geometry;
    center = centroid(store, place);
    match = (r) => Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lon)) && pointInGeometry([Number(r.lon), Number(r.lat)], g);
    how = `sites inside the boundary of ${place.label} (from the map layer ${boundary.layer.service_name})` +
      (center ? "; distance is from its center point" : "");
  } else {
    center = centroid(store, place);
    if (!center) return { error: `The dashboard's data has no center point for ${place.label}, so distance cannot be measured. Try its borough or a ZIP code.` };
    match = (r) => Number.isFinite(Number(r.lat)) && miles(center!, [Number(r.lat), Number(r.lon)]) <= opts.radius;
    how = `sites within ${opts.radius} mile${opts.radius === 1 ? "" : "s"} of ${place.kind === "point" ? "" : "the center point of "}${place.label}, as the crow flies`;
  }
  const services = SERVICES.filter((s) => !opts.service || s.key === opts.service);
  const sites = [];
  for (const r of store.rows(t)) {
    if (!match(r)) continue;
    const offered = services.filter((s) => r[`type_${s.key}`] !== null && r[`type_${s.key}`] !== undefined && r[`type_${s.key}`] !== "" && r[`type_${s.key}`] !== 0);
    const hours: Record<string, Record<string, string[]>> = {};
    let openAtTime = false;
    for (const s of offered.length ? offered : services) {
      const days = opts.day === null ? DAYS.map((_, i) => i) : [opts.day];
      for (const d of days) {
        const w = windows(r, s.key, d);
        if (!w.length) continue;
        (hours[s.label] ??= {})[DAY_NAMES[d]] = w.map((x) => x.text);
        if (opts.time !== null && w.some((x) => x.open <= opts.time! && opts.time! < x.close)) openAtTime = true;
      }
    }
    if (opts.day !== null && !Object.keys(hours).length) continue;
    if (opts.time !== null && !openAtTime) continue;
    sites.push({
      name: r.program ?? null,
      type: r["Site Type"] ?? r.program_type ?? null,
      address: r.distadd ?? null,
      borough: r.Borough ?? r.distboro ?? null,
      zip: r.distzip ?? null,
      phone: r.org_phone ?? null,
      location_note: r.dist_location_info ?? null,
      status: r.status ?? null,
      distance_miles: center && Number.isFinite(Number(r.lat)) ? Math.round(miles(center, [Number(r.lat), Number(r.lon)]) * 100) / 100 : null,
      hours: Object.keys(hours).length ? hours : "No hours listed for this day in the dashboard's data.",
      hours_as_listed: [["food pantry", r.fp_days_orig, r.fp_hours_orig], ["soup kitchen", r.sk_days_orig, r.sk_hours_orig]]
        .filter(([, d, h]) => d || h).map(([k, d, h]) => `${k}: ${d ?? ""} ${h ?? ""}`.trim()),
      notes: [r.fp_notes, r.sk_notes].filter((x) => x) as string[],
    });
  }
  if (center) sites.sort((a, b) => (a.distance_miles ?? 1e9) - (b.distance_miles ?? 1e9));
  return { how, total: sites.length, sites: sites.slice(0, opts.limit), boundaryLayer: boundary?.layer ?? null };
}
