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
  exaggeration: number; // vertical exaggeration of the terrain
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
  cellMm: 0.4,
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
  counts: { buildings: number; roads: number; waterAreas: number; waterLines: number };
}

const LAND = 0, WATER = 1, ROAD = 2, BUILDING = 3;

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
  const zPerM = mmPerM * s.exaggeration;
  const T = new Float32Array(nV);
  for (let v = 0; v < nV; v++) T[v] = s.baseMm + (e[v] - eMin) * zPerM;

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
  if (features && s.buildings) {
    const cells: number[] = [];
    for (const b of features.buildings) {
      cells.length = 0;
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
      // Flat roof: building height above the average ground, but never below the uphill side.
      let maxGround = -Infinity, sumGround = 0;
      for (const c of cells) {
        const i = (c / nx) | 0, j = c % nx, v = i * w + j;
        const g4 = (T[v] + T[v + 1] + T[v + w] + T[v + w + 1]) / 4;
        sumGround += g4;
        maxGround = Math.max(maxGround, T[v], T[v + 1], T[v + w], T[v + w + 1]);
      }
      const hMm = Math.max((b.heightM || s.defaultBuildingHeightM) * mmPerM * s.buildingExaggeration, s.minBuildingMm);
      const top = Math.max(sumGround / cells.length + hMm, maxGround + s.minBuildingMm);
      for (const c of cells) {
        if (cls[c] !== BUILDING || roof[c] < top) { cls[c] = BUILDING; roof[c] = top; }
      }
      counts.buildings++;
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
    counts,
  };
}
