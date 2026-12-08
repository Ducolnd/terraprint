/** Shareable links: the selection, every setting and the colours live in the query string.
 * Only values that differ from the defaults are written, so links stay short. Unknown or
 * out-of-range values are dropped on read, so a hand-edited or old link never breaks the editor. */

import { DEFAULT_SETTINGS, type ModelSettings, type PartId } from "./model";

export const URL_VERSION = 1;

export type ColorKey = Exclude<PartId, "base">;
export const COLOR_KEYS: ColorKey[] = ["terrain", "water", "roads", "buildings"];

export interface EditorState {
  /** Selection as [west, south, east, north] in degrees. */
  box: [number, number, number, number] | null;
  /** Custom outline as [lon, lat] points (closed, no repeated end point). */
  outline: [number, number][] | null;
  shape: number;
  place: string;
  settings: ModelSettings;
  colors: Record<ColorKey, string>;
  /** A model was generated for exactly this box or outline: reopening the link regenerates it. */
  model: boolean;
}

type NumKey = "widthMm" | "baseMm" | "exaggeration" | "maxHeightMm" | "buildingExaggeration" | "cellMm";
type BoolKey = "autoExaggeration" | "flattenBelowSea" | "buildings" | "roads" | "water";

/** query key -> setting, with the accepted range (matching the UI sliders). */
const NUMBERS: Record<string, { key: NumKey; min: number; max: number }> = {
  w: { key: "widthMm", min: 20, max: 500 },
  base: { key: "baseMm", min: 1, max: 20 },
  ex: { key: "exaggeration", min: 0.1, max: 20 },
  maxh: { key: "maxHeightMm", min: 0, max: 300 },
  bx: { key: "buildingExaggeration", min: 0.5, max: 10 },
  cell: { key: "cellMm", min: 0.2, max: 2 },
};
const BOOLS: Record<string, BoolKey> = {
  auto: "autoExaggeration",
  sea: "flattenBelowSea",
  bld: "buildings",
  rd: "roads",
  wat: "water",
};

const round = (v: number, d: number) => String(Number(v.toFixed(d)));
/** Outline points are written with 5 decimals (about 1 m), which keeps long outlines short. */
const MAX_OUTLINE_POINTS = 200;
const validLonLat = (lon: number, lat: number) => Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 85;

export function encodeState(st: EditorState, defaults: { shape: number; colors: Record<ColorKey, string> }): string {
  const q = new URLSearchParams();
  q.set("v", String(URL_VERSION));
  if (st.box) q.set("box", st.box.map((v) => round(v, 6)).join(","));
  if (st.outline) q.set("poly", st.outline.flatMap(([lon, lat]) => [round(lon, 5), round(lat, 5)]).join(","));
  if (st.shape !== defaults.shape) q.set("shape", String(st.shape));
  if (st.place) q.set("place", st.place);
  for (const [k, { key }] of Object.entries(NUMBERS)) {
    if (st.settings[key] !== DEFAULT_SETTINGS[key]) q.set(k, round(st.settings[key], 3));
  }
  for (const [k, key] of Object.entries(BOOLS)) {
    if (st.settings[key] !== DEFAULT_SETTINGS[key]) q.set(k, st.settings[key] ? "1" : "0");
  }
  if (COLOR_KEYS.some((c) => st.colors[c].toLowerCase() !== defaults.colors[c].toLowerCase())) {
    q.set("col", COLOR_KEYS.map((c) => st.colors[c].replace("#", "").toLowerCase()).join(","));
  }
  if (st.model && (st.box || st.outline)) q.set("m", "1");
  return q.toString().replaceAll("%2C", ",");
}

export function decodeState(
  search: string,
  defaults: { shape: number; shapes: number; colors: Record<ColorKey, string> },
): EditorState {
  const q = new URLSearchParams(search);
  const settings: ModelSettings = { ...DEFAULT_SETTINGS };
  for (const [k, { key, min, max }] of Object.entries(NUMBERS)) {
    const raw = q.get(k);
    if (raw === null) continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v >= min && v <= max) settings[key] = v;
  }
  for (const [k, key] of Object.entries(BOOLS)) {
    const raw = q.get(k);
    if (raw === "1" || raw === "0") settings[key] = raw === "1";
  }

  let box: EditorState["box"] = null;
  const b = q.get("box")?.split(",").map(Number);
  if (b?.length === 4 && b.every(Number.isFinite)) {
    const [w, s, e, n] = b;
    if (w < e && s < n && w >= -180 && e <= 180 && s >= -85 && n <= 85) box = [w, s, e, n];
  }

  let outline: EditorState["outline"] = null;
  const p = q.get("poly")?.split(",").map(Number);
  if (p && p.length % 2 === 0 && p.length >= 6 && p.length <= 2 * MAX_OUTLINE_POINTS) {
    const pts: [number, number][] = [];
    for (let k = 0; k < p.length; k += 2) pts.push([p[k], p[k + 1]]);
    if (pts.every(([lon, lat]) => validLonLat(lon, lat))) outline = pts;
  }

  const shapeRaw = Number(q.get("shape"));
  const shape = q.has("shape") && Number.isInteger(shapeRaw) && shapeRaw >= 0 && shapeRaw < defaults.shapes ? shapeRaw : defaults.shape;

  const colors = { ...defaults.colors };
  const col = q.get("col")?.split(",");
  if (col?.length === COLOR_KEYS.length && col.every((c) => /^[0-9a-f]{6}$/i.test(c))) {
    COLOR_KEYS.forEach((k, i) => { colors[k] = `#${col[i].toLowerCase()}`; });
  }

  return {
    box,
    outline,
    shape,
    place: (q.get("place") ?? "").slice(0, 100),
    settings,
    colors,
    model: q.get("m") === "1" && (box !== null || outline !== null),
  };
}
