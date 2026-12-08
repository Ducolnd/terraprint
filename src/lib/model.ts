/** Turn elevation + OSM features into printable meshes.
 *
 * Everything is a heightfield on one regular grid:
 *   T  = terrain surface (per corner)
 *   H  = final top surface: terrain, minus water depth, plus road height, buildings as flat roofs
 *   B  = T - colourDepth, the interface between the base slab and the coloured top layer
 *
 * Single-colour export is one closed heightfield block with top H.
 * Multi-colour export partitions that same block: a base slab (0..B) plus, per cell class,
 * a "carpet" from B up to H. The parts share their boundary faces exactly, so together they
 * reproduce the single-colour block and can be assigned a filament each in the slicer. */

import type { Features } from "./features";
import { type MercBounds, groundSize } from "./geo";
import { type Grid, type Mesh, drapedSolid, heightfieldBox } from "./mesh";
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
  counts: { buildings: number; roads: number; waterAreas: number; waterLines: number };
}

const LAND = 0, WATER = 1, ROAD = 2, BUILDING = 3;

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

export function buildModel(bounds: MercBounds, elevation: Float32Array, features: Features | null, s: ModelSettings): ModelResult {
  const grid = gridFor(bounds, s);
  const { nx, ny } = grid;
  const w = nx + 1;
  const nV = w * (ny + 1);
  const nC = nx * ny;
  if (elevation.length !== nV) throw new Error(`elevation has ${elevation.length} samples, expected ${nV}`);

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
    if (z < eMin) eMin = z;
    if (z > eMax) eMax = z;
  }

  // --- classify cells
  const toGrid = ([mx, my]: [number, number]): Pt => [
    ((mx - bounds.x0) / (bounds.x1 - bounds.x0)) * nx,
    ((bounds.y1 - my) / (bounds.y1 - bounds.y0)) * ny,
  ];
  const cls = new Uint8Array(nC);
  const roof = new Float32Array(nC);
  const counts = { buildings: 0, roads: 0, waterAreas: 0, waterLines: 0 };

  if (features && s.water) {
    for (const a of features.waterAreas) {
      if (fillRings(a.rings.map((r) => r.map(toGrid)), nx, ny, (c) => { cls[c] = WATER; }) > 0) counts.waterAreas++;
    }
    for (const l of features.waterLines) {
      strokeLine(l.line.map(toGrid), halfWidthCells(Math.max(l.widthM * mmPerM, s.minRoadWidthMm)), nx, ny, (c) => { cls[c] = WATER; });
      counts.waterLines++;
    }
  }
  if (features && s.roads) {
    for (const r of features.roads) {
      strokeLine(r.line.map(toGrid), halfWidthCells(Math.max(r.widthM * mmPerM, s.minRoadWidthMm)), nx, ny, (c) => { cls[c] = ROAD; });
      counts.roads++;
    }
  }
  // Buildings: rasterise first, roofs later (they need the terrain, which needs the exaggeration,
  // which under a height cap depends on the tallest building).
  const blds: { cells: number[]; hMm: number }[] = [];
  if (features && s.buildings) {
    for (const b of features.buildings) {
      const cells: number[] = [];
      const rings = b.rings.map((r) => r.map(toGrid));
      fillRings(rings, nx, ny, (c) => { cells.push(c); });
      if (!cells.length) {
        // Smaller than a cell: keep it as a single dot so villages don't vanish.
        const r0 = rings[0];
        let sx = 0, sy = 0;
        for (const [x, y] of r0) { sx += x; sy += y; }
        const j = Math.floor(sx / r0.length), i = Math.floor(sy / r0.length);
        if (i >= 0 && j >= 0 && i < ny && j < nx) cells.push(i * nx + j);
      }
      if (!cells.length) continue;
      const hMm = Math.max((b.heightM || s.defaultBuildingHeightM) * mmPerM * s.buildingExaggeration, s.minBuildingMm);
      blds.push({ cells, hMm });
    }
    counts.buildings = blds.length;
  }

  // --- terrain surface
  let featureMm = counts.roads > 0 ? s.roadHeightMm : 0;
  for (const b of blds) featureMm = Math.max(featureMm, b.hMm);
  const longest = Math.max(grid.widthMm, grid.heightMm);
  const { exaggeration, limited } = chooseExaggeration((eMax - eMin) * mmPerM, longest, featureMm, s);
  const zPerM = mmPerM * exaggeration;
  const T = new Float32Array(nV);
  for (let v = 0; v < nV; v++) T[v] = s.baseMm + (e[v] - eMin) * zPerM;

  for (const { cells, hMm } of blds) {
    // Flat roof: building height above the average ground, but never below the uphill side.
    let maxGround = -Infinity, sumGround = 0;
    for (const c of cells) {
      const i = (c / nx) | 0, j = c % nx, v = i * w + j;
      sumGround += (T[v] + T[v + 1] + T[v + w] + T[v + w + 1]) / 4;
      maxGround = Math.max(maxGround, T[v], T[v + 1], T[v + w], T[v + w + 1]);
    }
    const top = Math.max(sumGround / cells.length + hMm, maxGround + s.minBuildingMm);
    for (const c of cells) {
      if (cls[c] !== BUILDING || roof[c] < top) { cls[c] = BUILDING; roof[c] = top; }
    }
  }

  // --- final surface: every corner takes the highest of its neighbouring cells
  const H = new Float32Array(nV).fill(-Infinity);
  const raise = [0, -waterDepth, s.roadHeightMm, 0];
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < nx; j++) {
      const c = i * nx + j, k = cls[c], v = i * w + j;
      for (const u of [v, v + 1, v + w, v + w + 1]) {
        const top = k === BUILDING ? roof[c] : T[u] + raise[k];
        if (top > H[u]) H[u] = top;
      }
    }
  }
  let maxZ = 0;
  for (let v = 0; v < nV; v++) if (H[v] > maxZ) maxZ = H[v];

  // --- colour classes: a raised building also lifts the corners of its 8 neighbours, so those
  // sloped cells belong to the building part (otherwise walls would print in terrain colour).
  const part = cls.slice();
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < nx; j++) {
      if (cls[i * nx + j] === BUILDING) continue;
      search: for (let di = -1; di <= 1; di++) {
        for (let dj = -1; dj <= 1; dj++) {
          const a = i + di, b = j + dj;
          if (a >= 0 && b >= 0 && a < ny && b < nx && cls[a * nx + b] === BUILDING) { part[i * nx + j] = BUILDING; break search; }
        }
      }
    }
  }

  const Bsurf = new Float32Array(nV);
  for (let v = 0; v < nV; v++) Bsurf[v] = T[v] - colorDepth;

  const parts: ModelPart[] = [{ id: "base", mesh: heightfieldBox(grid, Bsurf) }];
  const classes: [number, PartId][] = [[LAND, "terrain"], [WATER, "water"], [ROAD, "roads"], [BUILDING, "buildings"]];
  for (const [k, id] of classes) {
    const mask = new Uint8Array(nC);
    let any = false;
    for (let c = 0; c < nC; c++) if (part[c] === k) { mask[c] = 1; any = true; }
    if (any) parts.push({ id, mesh: drapedSolid(grid, mask, H, Bsurf) });
  }

  return {
    grid,
    parts,
    combined: heightfieldBox(grid, H),
    maxZ,
    mmPerM,
    elevationRange: [eMin, eMax],
    exaggeration,
    heightLimited: limited,
    counts,
  };
}
