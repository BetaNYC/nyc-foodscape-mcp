// The dashboard's ArcGIS map layers: public FeatureServer layers its map visuals read straight from
// ArcGIS, outside the Power BI model. The harvester copies them into the same SQLite file
// (map_layers, map_features); the server never calls ArcGIS while answering.
import { provenance } from "./betanyc-tools.js";
import { DASHBOARD_NAME, PUBLISHER, type Row, type Store } from "./store.js";

export interface MapLayer {
  url: string;
  service_name: string;
  layer_name: string | null;
  dashboard_titles: string[];
  pages: string[];
  geometry_type: string | null;
  fields: { name: string; alias: string | null; type: string | null }[];
  count_expected: number | null;
  features_saved: number | null;
  count_match: number | null;
  last_edit_date: number | null;
  status: string;
  reason: string | null;
  fetched_at: string | null;
  copyright_text: string | null;
}

export type Geometry = { type: string; coordinates: any } | null;
export interface Feature { oid: unknown; properties: Row; geometry?: Geometry }

const hasTable = (s: Store, name: string) =>
  !!s.db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name);

const cache = new WeakMap<Store, MapLayer[]>();
/** Every map layer the harvested file holds (empty for a file harvested before layers were added). */
export function mapLayers(s: Store): MapLayer[] {
  let out = cache.get(s);
  if (!out) {
    out = hasTable(s, "map_layers")
      ? (s.db.prepare("select * from map_layers order by service_name").all() as Row[]).map((r) => ({
          ...(r as any),
          dashboard_titles: JSON.parse(String(r.dashboard_titles ?? "[]")),
          pages: JSON.parse(String(r.pages ?? "[]")),
          fields: JSON.parse(String(r.fields ?? "[]")),
        }))
      : [];
    cache.set(s, out);
  }
  return out;
}

/** Plain name for a layer: the dashboard's title for it when it has just one, else the layer's own name. */
export const layerTitle = (l: MapLayer) =>
  (l.dashboard_titles.length === 1 ? l.dashboard_titles[0] : null) ?? l.layer_name ?? l.service_name;

export function findLayer(s: Store, q: string): { layer: MapLayer } | { error: string } {
  const all = mapLayers(s);
  if (!all.length) return { error: "This data file has no map layers. Re-run the harvester (python3 -I harvester/harvest.py --layers-only)." };
  const key = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, ""); // "Farmers Markets" finds NYC_Farmers_Markets_...
  const n = key(q);
  const names = (l: MapLayer) => [l.service_name, l.layer_name ?? "", l.url, ...l.dashboard_titles].map(key);
  const exact = all.filter((l) => names(l).includes(n));
  const hits = exact.length ? exact : all.filter((l) => names(l).some((x) => x.includes(n)));
  if (hits.length === 1) return { layer: hits[0] };
  return { error: hits.length ? `"${q}" matches ${hits.length} map layers: ${hits.map((l) => l.service_name).join("; ")}.`
                              : `No map layer matches "${q}". Layers: ${all.map((l) => l.service_name).join("; ")}.` };
}

export function features(s: Store, l: MapLayer, opts: { geometry?: boolean; bbox?: [number, number, number, number] } = {}): Feature[] {
  const cols = `oid, properties${opts.geometry ? ", geometry" : ""}`;
  const b = opts.bbox;
  const rows = (b
    ? s.db.prepare(`select ${cols} from map_features where layer_url = ? and max_lon >= ? and min_lon <= ? and max_lat >= ? and min_lat <= ?`)
        .all(l.url, b[0], b[2], b[1], b[3])
    : s.db.prepare(`select ${cols} from map_features where layer_url = ?`).all(l.url)) as Row[];
  return rows.map((r) => ({
    oid: r.oid,
    properties: JSON.parse(String(r.properties)),
    ...(opts.geometry ? { geometry: r.geometry ? JSON.parse(String(r.geometry)) : null } : {}),
  }));
}

/** A layer URL as a valid link: some ArcGIS service names carry an en dash, which provenance() rejects raw. */
const href = (u: string) => new URL(u).href;

/** The source block for an answer from map layers: each layer's own URL and name, as used in the dashboard. */
export function layerSource(s: Store, layers: MapLayer[], modified?: string) {
  const uniq = [...new Map(layers.map((l) => [l.url, l])).values()];
  const lines = uniq.map((l) =>
    `Source: ${layerTitle(l)} (ArcGIS layer ${l.service_name}), ${href(l.url)}, as used in ${PUBLISHER}, ${DASHBOARD_NAME}. ` +
    `BetaNYC copied it on ${String(l.fetched_at ?? "").slice(0, 10) || "an unknown date"}` +
    `${l.copyright_text ? `; the layer credits: ${l.copyright_text.trim().replace(/\.+$/, "")}` : ""}.`);
  const first = uniq[0];
  const base = first && modified
    ? provenance({ sourceName: layerTitle(first), publisher: `ArcGIS layer as used in ${PUBLISHER}, ${DASHBOARD_NAME}`,
                   sourceUrl: href(first.url), kind: "snapshot", asOf: first.fetched_at,
                   changedByBetanyc: { kind: "modified-by-betanyc", detail: modified } })
    : null;
  return {
    text: [...(base ? [base.text] : []), ...lines].join("\n"),
    layers: uniq.map((l) => ({ name: layerTitle(l), service_name: l.service_name, url: href(l.url), fetched_at: l.fetched_at,
                               as_used_in: `${PUBLISHER}, ${DASHBOARD_NAME}` })),
    ...(base ? { provenance: base.provenance } : {}),
  };
}

// --------------------------------------------------------------------------- geometry

type Pt = [number, number]; // [lon, lat], as GeoJSON has it

// ponytail: plain even-odd ray casting on lon/lat, no library. Fine for city-scale polygons and points
// well inside them; a point exactly on an edge may land on either side, and nothing here handles
// shapes crossing the antimeridian. Swap in a geometry library if edge-exact answers ever matter.
function inRings(p: Pt, rings: Pt[][]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Is the point inside a GeoJSON Polygon or MultiPolygon (holes count as outside)? */
export function pointInGeometry(p: Pt, g: Geometry): boolean {
  if (!g) return false;
  if (g.type === "Polygon") return inRings(p, g.coordinates);
  if (g.type === "MultiPolygon") return g.coordinates.some((poly: Pt[][]) => inRings(p, poly));
  return false;
}

export function geometryBbox(g: Geometry): [number, number, number, number] | null {
  const xs: number[] = [];
  const ys: number[] = [];
  const walk = (c: any) => (typeof c?.[0] === "number" ? (xs.push(c[0]), ys.push(c[1])) : c?.forEach(walk));
  walk(g?.coordinates);
  return xs.length ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] : null;
}

/** One point standing for a feature: the point itself, or the vertex average of a polygon's biggest outer ring. */
// ponytail: vertex average, not a true centroid; it can fall outside a very concave or C-shaped
// polygon, which would drop that feature from a place's list. Use a pole-of-inaccessibility if that bites.
export function representativePoint(g: Geometry): Pt | null {
  if (!g) return null;
  if (g.type === "Point") return g.coordinates as Pt;
  const rings: Pt[][] = g.type === "Polygon" ? [g.coordinates[0]] : g.type === "MultiPolygon" ? g.coordinates.map((p: Pt[][]) => p[0]) : [];
  const ring = rings.sort((a, b) => b.length - a.length)[0];
  if (!ring?.length) return null;
  return [ring.reduce((a, p) => a + p[0], 0) / ring.length, ring.reduce((a, p) => a + p[1], 0) / ring.length];
}
