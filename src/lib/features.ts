/** Map features from OpenFreeMap vector tiles (OpenMapTiles schema, built from OpenStreetMap).
 * Same data the base map shows; served from a CDN with CORS, no key, no rate limits.
 * Layers used: building (render_height), transportation (class, brunnel), water (polygons incl.
 * ocean), waterway (river/canal/stream lines). All coordinates are returned in Web Mercator metres. */

import { classifyRings, VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { MERC_MAX, type MercBounds } from "./geo";

export type MercPt = [number, number];

export interface Features {
  buildings: { rings: MercPt[][]; heightM: number }[];
  roads: { line: MercPt[]; widthM: number; kind: string }[];
  waterAreas: { rings: MercPt[][] }[];
  waterLines: { line: MercPt[]; widthM: number; kind: string }[];
  zoom: number;
  tiles: number;
}

export interface FeatureRequest {
  buildings: boolean;
  roads: boolean;
  water: boolean;
}

const TILEJSON = "https://tiles.openfreemap.org/planet";
const MAX_ZOOM = 14;
const MAX_TILES = 64;

/** Typical carriageway widths in metres per OpenMapTiles transportation class. */
const ROAD_WIDTH: Record<string, number> = {
  motorway: 16, trunk: 14, primary: 12, secondary: 10, tertiary: 8, minor: 6,
  service: 4, track: 3, path: 2, raceway: 6, busway: 6, rail: 4,
};
const WATERWAY_WIDTH: Record<string, number> = { river: 15, canal: 10, stream: 3 };
const SKIP_WATER = new Set(["swimming_pool"]);

let templatePromise: Promise<string> | null = null;
function tileTemplate(): Promise<string> {
  templatePromise ??= fetch(TILEJSON)
    .then((r) => r.json())
    .then((j: { tiles: string[] }) => j.tiles[0])
    .catch((err) => {
      templatePromise = null;
      throw err;
    });
  return templatePromise;
}

function tileRange(b: MercBounds, z: number) {
  const n = 2 ** z;
  const t = (2 * MERC_MAX) / n;
  return {
    x0: Math.floor((b.x0 + MERC_MAX) / t),
    x1: Math.floor((b.x1 + MERC_MAX) / t),
    y0: Math.floor((MERC_MAX - b.y1) / t),
    y1: Math.floor((MERC_MAX - b.y0) / t),
  };
}

/** Highest zoom (≤ 14) whose tile count fits the budget. */
export function featureZoom(b: MercBounds): number {
  for (let z = MAX_ZOOM; z > 0; z--) {
    const r = tileRange(b, z);
    if ((r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1) <= MAX_TILES) return z;
  }
  return 0;
}

export async function fetchFeatures(b: MercBounds, req: FeatureRequest, signal?: AbortSignal): Promise<Features> {
  const z = featureZoom(b);
  const r = tileRange(b, z);
  const template = await tileTemplate();
  const out: Features = { buildings: [], roads: [], waterAreas: [], waterLines: [], zoom: z, tiles: 0 };
  const tileSize = (2 * MERC_MAX) / 2 ** z;

  const jobs: Promise<void>[] = [];
  for (let ty = r.y0; ty <= r.y1; ty++) {
    for (let tx = r.x0; tx <= r.x1; tx++) {
      const url = template.replace("{z}", String(z)).replace("{x}", String(tx)).replace("{y}", String(ty));
      jobs.push(
        fetch(url, { signal }).then(async (res) => {
          if (!res.ok) return; // empty tiles can 404
          const tile = new VectorTile(new PbfReader(new Uint8Array(await res.arrayBuffer())));
          out.tiles++;
          const conv = (extent: number) => (p: { x: number; y: number }): MercPt => [
            -MERC_MAX + (tx + p.x / extent) * tileSize,
            MERC_MAX - (ty + p.y / extent) * tileSize,
          ];

          const bl = tile.layers.building;
          if (req.buildings && bl) {
            const c = conv(bl.extent);
            for (let i = 0; i < bl.length; i++) {
              const f = bl.feature(i);
              if (f.type !== 3 || f.properties.hide_3d) continue;
              const h = Number(f.properties.render_height) || 0;
              // OpenMapTiles groups many buildings of equal height into one multipolygon: split them.
              for (const poly of classifyRings(f.loadGeometry())) {
                out.buildings.push({ rings: poly.map((ring) => ring.map(c)), heightM: h });
              }
            }
          }
          const tl = tile.layers.transportation;
          if (req.roads && tl) {
            const c = conv(tl.extent);
            for (let i = 0; i < tl.length; i++) {
              const f = tl.feature(i);
              const kind = String(f.properties.class ?? "");
              if (f.type !== 2 || !(kind in ROAD_WIDTH) || f.properties.brunnel === "tunnel") continue;
              const widthM = kind === "rail" && f.properties.subclass === "tram" ? 2 : ROAD_WIDTH[kind];
              for (const line of f.loadGeometry()) out.roads.push({ line: line.map(c), widthM, kind });
            }
          }
          const wl = tile.layers.water;
          if (req.water && wl) {
            const c = conv(wl.extent);
            for (let i = 0; i < wl.length; i++) {
              const f = wl.feature(i);
              if (f.type !== 3 || SKIP_WATER.has(String(f.properties.class)) || f.properties.brunnel === "tunnel") continue;
              out.waterAreas.push({ rings: f.loadGeometry().map((ring) => ring.map(c)) });
            }
          }
          const ww = tile.layers.waterway;
          if (req.water && ww) {
            const c = conv(ww.extent);
            for (let i = 0; i < ww.length; i++) {
              const f = ww.feature(i);
              const kind = String(f.properties.class ?? "");
              if (f.type !== 2 || !(kind in WATERWAY_WIDTH) || f.properties.brunnel === "tunnel") continue;
              for (const line of f.loadGeometry()) out.waterLines.push({ line: line.map(c), widthM: WATERWAY_WIDTH[kind], kind });
            }
          }
        }),
      );
    }
  }
  await Promise.all(jobs);
  return out;
}
