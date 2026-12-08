/** Turn elevation + OSM features into printable meshes.
 *
 * Everything lives on one regular grid (0.35-0.8 mm cells). Each cell gets a level: water, land,
 * road, or one particular building. Each level has a top surface:
 *   T            terrain, per corner
 *   water        T - water depth          land  T
 *   road         T + road height          building b: one flat roof
 * Neighbouring cells with different tops meet at a vertical wall, so buildings get straight walls
 * and flat roofs, and roads and water have crisp steps.
 *
 * Straight edges: the grid corners on a boundary between levels (or on a custom outline) are moved
 * onto the real outline from the map data: building outlines, road and river edges, shores. The
 * topology stays the same, so the solids stay closed; a guard undoes any move that would fold a cell.
 *
 * Single-colour export is one closed solid from 0 up to the tops. Multi-colour export partitions
 * that same solid: a base slab (0..B, with B = T - colour depth) plus one part per colour from B up
 * to the tops. The parts share their boundary faces exactly, so together they reproduce the
 * single-colour solid and can be assigned a filament each in the slicer.
 *
 * With a custom outline the grid covers the outline's bounding box and only the cells whose
 * centre lies inside the outline are kept. */

import type { Features } from "./features";
import { type MercBounds, groundSize } from "./geo";
import { columnSolid, type Grid, type Mesh } from "./mesh";
import type { MercRing } from "./geo";
import { fillRings, type Pt, strokeLine } from "./raster";

export type PartId = "base" | "terrain" | "water" | "roads" | "buildings";

export interface ModelSettings {
  widthMm: number; // physical east-west size; north-south follows the selection's aspect
  baseMm: number; // thickness under the lowest terrain point
  exaggeration: number; // vertical exaggeration of the terrain (used when autoExaggeration is off)
  autoExaggeration: boolean; // pick the exaggeration from the relief (see chooseExaggeration)
  maxHeightMm: number; // cap on total model height; 0 = no cap
  cellMm: number; // grid resolution
  flattenBelowSea: boolean;
  buildings: boolean;
  buildingExaggeration: number; // extra vertical scale for buildings (on top of true scale)
  defaultBuildingHeightM: number;
  minBuildingMm: number;
  roads: boolean;
  roadHeightMm: number;
  minRoadWidthMm: number;
  water: boolean;
  waterDepthMm: number;
  colorDepthMm: number; // how deep each coloured part reaches into the model
}

export const DEFAULT_SETTINGS: ModelSettings = {
  widthMm: 150,
  baseMm: 3,
  exaggeration: 1.5,
  autoExaggeration: true,
  maxHeightMm: 0,
  cellMm: 0.5,
  flattenBelowSea: true,
  buildings: true,
  buildingExaggeration: 1.5,
  defaultBuildingHeightM: 8,
  minBuildingMm: 0.6,
  roads: true,
  roadHeightMm: 0.3,
  minRoadWidthMm: 0.6,
  water: true,
  waterDepthMm: 0.6,
  colorDepthMm: 1.0,
};

export interface ModelGrid extends Grid {
  widthMm: number;
  heightMm: number;
}

export function gridFor(bounds: MercBounds, s: Pick<ModelSettings, "widthMm" | "cellMm">): ModelGrid {
  const g = groundSize(bounds);
  const heightMm = (s.widthMm * g.height) / g.width;
  const nx = Math.max(8, Math.round(s.widthMm / s.cellMm));
  const ny = Math.max(8, Math.round(heightMm / s.cellMm));
  return { nx, ny, cx: s.widthMm / nx, cy: heightMm / ny, widthMm: s.widthMm, heightMm };
}

export interface ModelPart {
  id: PartId;
  mesh: Mesh;
}

export interface ModelResult {
  grid: ModelGrid;
  parts: ModelPart[];
  combined: Mesh;
  maxZ: number;
  mmPerM: number;
  elevationRange: [number, number];
  /** Exaggeration actually applied (after Auto and the height cap). */
  exaggeration: number;
  /** True when the height cap lowered the exaggeration. */
  heightLimited: boolean;
  /** Number of grid cells inside the model (all of them for a rectangle). */
  cells: number;
  counts: { buildings: number; roads: number; waterAreas: number; waterLines: number };
}

const WATER = 1, ROAD = 2, BUILDING = 3; // cell classes; 0 = land

/** Auto aims the terrain relief at 15% of the model's longest side (8–40 mm), never flattening
 * below true scale and never exaggerating more than 10x. */
export const AUTO_RELIEF = { ratio: 0.15, minMm: 8, maxMm: 40, minEx: 1, maxEx: 10 };
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** @param trueReliefMm terrain relief at 1x, in model millimetres
 *  @param sizeMm longest side of the model
 *  @param featureMm tallest feature standing on the terrain (building, road) in mm */
export function chooseExaggeration(
  trueReliefMm: number,
  sizeMm: number,
  featureMm: number,
  s: Pick<ModelSettings, "exaggeration" | "autoExaggeration" | "maxHeightMm" | "baseMm">,
): { exaggeration: number; limited: boolean } {
  const flat = trueReliefMm < 1e-6;
  let ex = s.exaggeration;
  if (s.autoExaggeration) {
    const target = clamp(sizeMm * AUTO_RELIEF.ratio, AUTO_RELIEF.minMm, AUTO_RELIEF.maxMm);
    ex = flat ? 1 : clamp(target / trueReliefMm, AUTO_RELIEF.minEx, AUTO_RELIEF.maxEx);
  }
  if (s.maxHeightMm > 0 && !flat) {
    const budget = Math.max(s.maxHeightMm - s.baseMm - featureMm, 0.5);
    if (trueReliefMm * ex > budget) return { exaggeration: budget / trueReliefMm, limited: true };
  }
  return { exaggeration: ex, limited: false };
}

// Levels: per cell, what its top surface is. Buildings get one level each (LV_BUILDING + index).
const LV_WATER = 0, LV_LAND = 1, LV_ROAD = 2, LV_BUILDING = 3;
/** Corners only move onto an outline this close (in cells); farther means the outline isn't the one
 * that put the cells there (e.g. a building smaller than a cell). */
const MAX_SNAP = 0.75;
/** After moving corners, every cell's triangles must keep at least this share of a cell's area. Thin
 * triangles are normal where a stair step collapses onto a shallow line; this only catches folds. */
const MIN_TRI_AREA = 0.002;

type Shape = { rings: Pt[][] } | { line: Pt[]; hw: number };

function nearestOnSegment(p: Pt, a: Pt, b: Pt): Pt {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return [a[0] + t * dx, a[1] + t * dy];
}
const dist2 = (a: Pt, b: Pt) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;

/** Nearest point to p on the boundary of a shape: a polygon's rings, or the edge of a buffered line. */
function nearestOnShape(p: Pt, s: Shape): Pt | null {
  let best: Pt | null = null, bd = Infinity;
  if ("rings" in s) {
    for (const r of s.rings) {
      for (let k = 0; k < r.length; k++) {
        const q = nearestOnSegment(p, r[k], r[(k + 1) % r.length]);
        const d = dist2(p, q);
        if (d < bd) { bd = d; best = q; }
      }
    }
    return best;
  }
  for (let k = 0; k + 1 < s.line.length; k++) {
    const q = nearestOnSegment(p, s.line[k], s.line[k + 1]);
    const d = dist2(p, q);
    if (d < bd) { bd = d; best = q; }
  }
  if (!best || bd < 1e-12) return null;
  const d = Math.sqrt(bd);
  return [best[0] + ((p[0] - best[0]) / d) * s.hw, best[1] + ((p[1] - best[1]) / d) * s.hw];
}

/** @param outline optional closed ring (Mercator metres, no repeated end point) inside `bounds`;
 *  when given, the model is cut to it. */
export function buildModel(
  bounds: MercBounds,
  elevation: Float32Array,
  features: Features | null,
  s: ModelSettings,
  outline: MercRing | null = null,
): ModelResult {
  const grid = gridFor(bounds, s);
  const { nx, ny, cx, cy } = grid;
  const w = nx + 1;
  const nV = w * (ny + 1);
  const nC = nx * ny;
  if (elevation.length !== nV) throw new Error(`elevation has ${elevation.length} samples, expected ${nV}`);

  const toGrid = ([mx, my]: [number, number]): Pt => [
    ((mx - bounds.x0) / (bounds.x1 - bounds.x0)) * nx,
    ((bounds.y1 - my) / (bounds.y1 - bounds.y0)) * ny,
  ];
  // OSM rings repeat their first point at the end; the snapping code wants them open.
  const open = (r: Pt[]) => (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1] ? r.slice(0, -1) : r);

  // --- which cells belong to the model, and which corners they use
  const inside = new Uint8Array(nC);
  let cells = nC;
  const outlineG = outline ? outline.map(toGrid) : null;
  if (outlineG) {
    cells = fillRings([outlineG], nx, ny, (c) => { inside[c] = 1; });
    if (cells === 0) throw new Error("The outline is too small for the model grid. Draw a larger area.");
  } else {
    inside.fill(1);
  }
  const used = new Uint8Array(nV);
  for (let c = 0; c < nC; c++) {
    if (!inside[c]) continue;
    const v = ((c / nx) | 0) * w + (c % nx);
    used[v] = used[v + 1] = used[v + w] = used[v + w + 1] = 1;
  }

  const mmPerM = s.widthMm / groundSize(bounds).width;
  const minCellHalf = 0.75; // half-width in cells that keeps thin lines 4-connected
  const halfWidthCells = (mm: number) => Math.max(mm / grid.cx / 2, minCellHalf);

  // Layer depths must nest: water < colour depth < base thickness.
  const waterDepth = Math.max(0, Math.min(s.waterDepthMm, s.baseMm - 0.8));
  const colorDepth = Math.min(Math.max(s.colorDepthMm, waterDepth + 0.3), s.baseMm - 0.4);

  // --- terrain
  let eMin = Infinity, eMax = -Infinity;
  const e = new Float32Array(nV);
  for (let v = 0; v < nV; v++) {
    const z = s.flattenBelowSea ? Math.max(elevation[v], 0) : elevation[v];
    e[v] = z;
    if (!used[v]) continue; // relief only counts inside the outline
    if (z < eMin) eMin = z;
    if (z > eMax) eMax = z;
  }

  // --- classify cells, remembering which feature put each one there
  const cls = new Uint8Array(nC);
  const owner = new Int32Array(nC).fill(-1);
  const waterShapes: Shape[] = [];
  const roadShapes: Shape[] = [];
  const counts = { buildings: 0, roads: 0, waterAreas: 0, waterLines: 0 };

  if (features && s.water) {
    for (const a of features.waterAreas) {
      const k = waterShapes.push({ rings: a.rings.map((r) => open(r.map(toGrid))) }) - 1;
      if (fillRings(a.rings.map((r) => r.map(toGrid)), nx, ny, (c) => { cls[c] = WATER; owner[c] = k; }) > 0) counts.waterAreas++;
    }
    for (const l of features.waterLines) {
      const line = l.line.map(toGrid);
      const hw = halfWidthCells(Math.max(l.widthM * mmPerM, s.minRoadWidthMm));
      const k = waterShapes.push({ line, hw }) - 1;
      strokeLine(line, hw, nx, ny, (c) => { cls[c] = WATER; owner[c] = k; });
      counts.waterLines++;
    }
  }
  if (features && s.roads) {
    for (const r of features.roads) {
      const line = r.line.map(toGrid);
      const hw = halfWidthCells(Math.max(r.widthM * mmPerM, s.minRoadWidthMm));
      const k = roadShapes.push({ line, hw }) - 1;
      strokeLine(line, hw, nx, ny, (c) => { cls[c] = ROAD; owner[c] = k; });
      counts.roads++;
    }
  }
  // Buildings: rasterise now, roofs later (they need the terrain, which needs the exaggeration,
  // which under a height cap depends on the tallest building).
  const blds: { shape: Shape & { rings: Pt[][] }; hMm: number }[] = [];
  if (features && s.buildings) {
    for (const b of features.buildings) {
      const cellsOf: number[] = [];
      const rings = b.rings.map((r) => r.map(toGrid));
      fillRings(rings, nx, ny, (c) => { if (inside[c]) cellsOf.push(c); });
      if (!cellsOf.length) {
        // Smaller than a cell: keep it as a single dot so villages don't vanish.
        const r0 = rings[0];
        let sx = 0, sy = 0;
        for (const [x, y] of r0) { sx += x; sy += y; }
        const j = Math.floor(sx / r0.length), i = Math.floor(sy / r0.length);
        if (i >= 0 && j >= 0 && i < ny && j < nx && inside[i * nx + j]) cellsOf.push(i * nx + j);
      }
      if (!cellsOf.length) continue;
      const hMm = Math.max((b.heightM || s.defaultBuildingHeightM) * mmPerM * s.buildingExaggeration, s.minBuildingMm);
      const k = blds.push({ shape: { rings: rings.map(open) }, hMm }) - 1;
      // where buildings overlap, the taller one wins
      for (const c of cellsOf) {
        if (cls[c] !== BUILDING || blds[owner[c]].hMm < hMm) { cls[c] = BUILDING; owner[c] = k; }
      }
    }
    counts.buildings = blds.length;
  }

  const level = new Int32Array(nC);
  for (let c = 0; c < nC; c++) {
    level[c] = !inside[c] ? -1 : cls[c] === BUILDING ? LV_BUILDING + owner[c] : cls[c] === WATER ? LV_WATER : cls[c] === ROAD ? LV_ROAD : LV_LAND;
  }

  // --- exaggeration
  let featureMm = counts.roads > 0 ? s.roadHeightMm : 0;
  for (const b of blds) featureMm = Math.max(featureMm, b.hMm);
  const longest = Math.max(grid.widthMm, grid.heightMm);
  const { exaggeration, limited } = chooseExaggeration((eMax - eMin) * mmPerM, longest, featureMm, s);
  const zPerM = mmPerM * exaggeration;

  // --- straight edges: move boundary corners onto the real outlines (grid units, x = column, y = row)
  const px = new Float64Array(nV), py = new Float64Array(nV);
  for (let v = 0; v < nV; v++) { px[v] = v % w; py[v] = (v / w) | 0; }
  const cellsAround = (i: number, j: number) => [(i - 1) * nx + j - 1, (i - 1) * nx + j, i * nx + j, i * nx + j - 1];
  const nearestOf = (p: Pt, shapes: Shape[], ids: Iterable<number>) => {
    let best: Pt | null = null, bd = Infinity;
    for (const k of ids) {
      const q = nearestOnShape(p, shapes[k]);
      if (q && dist2(p, q) < bd) { bd = dist2(p, q); best = q; }
    }
    return best;
  };
  const bldShapes = blds.map((b) => b.shape);
  for (let i = 1; i < ny; i++) {
    for (let j = 1; j < nx; j++) {
      const cs = cellsAround(i, j);
      const L = cs.map((c) => level[c]);
      if (L[0] === L[1] && L[1] === L[2] && L[2] === L[3]) continue;
      const p: Pt = [j, i];
      const ownersOf = (lv: (l: number) => boolean) => new Set(cs.filter((_, q) => lv(L[q])).map((c) => owner[c]));
      let target: Pt | null;
      // the most visible boundary wins: outline, then buildings, roads, water
      if (outlineG && L.some((l) => l < 0)) target = nearestOnShape(p, { rings: [outlineG] });
      else if (L.some((l) => l >= LV_BUILDING)) target = nearestOf(p, bldShapes, ownersOf((l) => l >= LV_BUILDING));
      else if (L.includes(LV_ROAD)) target = nearestOf(p, roadShapes, ownersOf((l) => l === LV_ROAD));
      else target = nearestOf(p, waterShapes, ownersOf((l) => l === LV_WATER));
      if (target && dist2(p, target) <= MAX_SNAP * MAX_SNAP) {
        const v = i * w + j;
        px[v] = target[0];
        py[v] = target[1];
      }
    }
  }
  // Sharp corners of buildings and of the outline: pull the nearest boundary corner exactly onto them.
  const snapCorners = (rings: Pt[][], accepts: (L: number[]) => boolean) => {
    for (const r of rings) {
      for (let k = 0; k < r.length; k++) {
        const P = r[k], A = r[(k + r.length - 1) % r.length], C = r[(k + 1) % r.length];
        const ux = P[0] - A[0], uy = P[1] - A[1], vx = C[0] - P[0], vy = C[1] - P[1];
        const turn = Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
        if (turn < Math.PI / 9) continue; // nearly straight: edge snapping already handles it
        // the nearest corner of the cell holding P that lies on this boundary
        const i0 = Math.floor(P[1]), j0 = Math.floor(P[0]);
        const options: [number, number][] = [[i0, j0], [i0, j0 + 1], [i0 + 1, j0], [i0 + 1, j0 + 1]];
        options.sort((a, b) => dist2(P, [a[1], a[0]]) - dist2(P, [b[1], b[0]]));
        for (const [i, j] of options) {
          if (i < 1 || j < 1 || i >= ny || j >= nx) continue;
          const L = cellsAround(i, j).map((c) => level[c]);
          if (L[0] === L[1] && L[1] === L[2] && L[2] === L[3]) continue;
          if (!accepts(L)) continue;
          px[i * w + j] = P[0];
          py[i * w + j] = P[1];
          break;
        }
      }
    }
  };
  blds.forEach((b, k) => snapCorners(b.shape.rings, (L) => L.includes(LV_BUILDING + k) && !(outlineG && L.some((l) => l < 0))));
  if (outlineG) snapCorners([outlineG], (L) => L.some((l) => l < 0) && L.some((l) => l >= 0));

  // Guard: a cell whose moved corners would fold it (or squash it flat) gets its corners back.
  const diag = new Uint8Array(nC).fill(1);
  const X = (v: number) => px[v] * cx, Y = (v: number) => (ny - py[v]) * cy;
  const area2 = (a: number, b: number, d: number) => (X(b) - X(a)) * (Y(d) - Y(a)) - (Y(b) - Y(a)) * (X(d) - X(a));
  const minArea2 = 2 * MIN_TRI_AREA * cx * cy;
  for (let pass = 0; pass < 50; pass++) {
    let reverted = 0;
    for (let c = 0; c < nC; c++) {
      if (!inside[c]) continue;
      const i = (c / nx) | 0, j = c % nx;
      const TL = i * w + j, TR = TL + 1, BL = TL + w, BR = BL + 1;
      const d1 = Math.min(area2(TL, BL, BR), area2(TL, BR, TR));
      const d0 = Math.min(area2(TL, BL, TR), area2(TR, BL, BR));
      diag[c] = d1 >= d0 ? 1 : 0;
      if (Math.max(d0, d1) >= minArea2) continue;
      for (const v of [TL, TR, BL, BR]) {
        if (px[v] !== v % w || py[v] !== ((v / w) | 0)) { px[v] = v % w; py[v] = (v / w) | 0; reverted++; }
      }
    }
    if (!reverted) break;
  }

  // --- terrain surface, resampled where corners moved
  const sampleE = (x: number, y: number) => {
    const j0 = Math.min(Math.max(Math.floor(x), 0), nx - 1), i0 = Math.min(Math.max(Math.floor(y), 0), ny - 1);
    const fx = x - j0, fy = y - i0, v = i0 * w + j0;
    const z = e[v] * (1 - fx) * (1 - fy) + e[v + 1] * fx * (1 - fy) + e[v + w] * (1 - fx) * fy + e[v + w + 1] * fx * fy;
    return Math.min(Math.max(z, eMin), eMax);
  };
  const T = new Float32Array(nV);
  for (let v = 0; v < nV; v++) {
    const moved = px[v] !== v % w || py[v] !== ((v / w) | 0);
    T[v] = s.baseMm + ((moved ? sampleE(px[v], py[v]) : e[v]) - eMin) * zPerM;
  }

  // --- roofs: building height above its average ground, but never below its uphill side
  const roofs = new Float64Array(blds.length);
  const sum = new Float64Array(blds.length), n = new Float64Array(blds.length), hi = new Float64Array(blds.length).fill(-Infinity);
  for (let c = 0; c < nC; c++) {
    if (level[c] < LV_BUILDING) continue;
    const b = level[c] - LV_BUILDING, i = (c / nx) | 0, j = c % nx, v = i * w + j;
    for (const u of [v, v + 1, v + w, v + w + 1]) { sum[b] += T[u]; hi[b] = Math.max(hi[b], T[u]); }
    n[b] += 4;
  }
  // roofs stay above any road next to them, so levels keep their order along every wall
  const clearance = Math.max(s.minBuildingMm, s.roadHeightMm + 0.1);
  blds.forEach((b, k) => { if (n[k]) roofs[k] = Math.max(sum[k] / n[k] + b.hMm, hi[k] + clearance); });

  const top = (L: number, v: number) =>
    L === LV_LAND ? T[v] : L === LV_WATER ? T[v] - waterDepth : L === LV_ROAD ? T[v] + s.roadHeightMm : roofs[L - LV_BUILDING];
  const Bsurf = new Float32Array(nV);
  for (let v = 0; v < nV; v++) Bsurf[v] = T[v] - colorDepth;

  const xy = new Float32Array(2 * nV);
  for (let v = 0; v < nV; v++) { xy[2 * v] = X(v); xy[2 * v + 1] = Y(v); }
  const solid = (lv: Int32Array, topOf: (L: number, v: number) => number, bottom: Float32Array | number) =>
    columnSolid({ grid, xy, level: lv, top: topOf, bottom, diag });

  const combined = solid(level, top, 0);
  const parts: ModelPart[] = [{ id: "base", mesh: solid(level.map((l) => (l < 0 ? -1 : 0)), (_, v) => Bsurf[v], 0) }];
  const partOf = (l: number): PartId => (l === LV_WATER ? "water" : l === LV_LAND ? "terrain" : l === LV_ROAD ? "roads" : "buildings");
  for (const id of ["terrain", "water", "roads", "buildings"] as const) {
    const lv = level.map((l) => (l >= 0 && partOf(l) === id ? l : -1));
    if (lv.some((l) => l >= 0)) parts.push({ id, mesh: solid(lv, top, Bsurf) });
  }

  let maxZ = 0;
  for (let k = 2; k < combined.positions.length; k += 3) if (combined.positions[k] > maxZ) maxZ = combined.positions[k];

  return {
    grid,
    parts,
    combined,
    maxZ,
    mmPerM,
    elevationRange: [eMin, eMax],
    exaggeration,
    heightLimited: limited,
    cells,
    counts,
  };
}
