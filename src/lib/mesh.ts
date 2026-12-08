/** Watertight mesh builder on a (possibly deformed) regular grid.
 *
 * Corner (i, j) is row i, column j (row 0 = north edge). Its position is given explicitly, so
 * corners can be moved onto real feature outlines without changing the topology.
 *
 * Every non-empty cell is a column from a bottom surface up to the top of its "level". Where two
 * neighbouring cells have different tops (or one is empty) a vertical wall closes the gap. Levels
 * are things like land, water, roads, or one particular building; heights are given per corner.
 *
 * All solids are closed, consistently wound (outward normals), and every edge is shared by exactly
 * two faces. Where cells touch only along a corner (e.g. diagonally), the vertices there are
 * duplicated per connected piece and each copy is pulled a hair (`pinch`) into its own cell. An STL
 * has no shared vertices, so a slicer merges vertices by position; without the pinch the copies
 * would merge again and the edge between them would have four faces. */

import earcut from "earcut";

export interface Mesh {
  positions: Float32Array; // xyz per vertex, millimetres
  indices: Uint32Array; // 3 per triangle
}

export interface Grid {
  nx: number;
  ny: number;
  cx: number; // cell width in mm
  cy: number; // cell height in mm
}

export interface Columns {
  grid: Grid;
  /** Corner positions in mm, x and y interleaved, (nx+1)*(ny+1) corners. */
  xy: Float32Array;
  /** Per cell: level id, or -1 for empty. */
  level: Int32Array;
  /** Top of `level` at corner v. Two levels that meet must keep the same order along their shared edges. */
  top(level: number, v: number): number;
  /** Bottom of every column: per corner, or one constant (then the bottom is a single flat face). */
  bottom: Float32Array | number;
  /** Per cell: 1 = split along the TL-BR diagonal, 0 = along TR-BL. Shared by all solids of a model so
   * stacked parts meet exactly. */
  diag: Uint8Array;
  /** How far (mm) to pull apart columns that touch only along a corner. Default 0.01; 0 keeps the
   * copies on the same spot (still manifold by index, but not once merged by position). */
  pinch?: number;
}

class MeshBuilder {
  pos: number[] = [];
  idx: number[] = [];
  vertex(x: number, y: number, z: number): number {
    this.pos.push(x, y, z);
    return this.pos.length / 3 - 1;
  }
  tri(a: number, b: number, c: number) {
    this.idx.push(a, b, c);
  }
  build(): Mesh {
    return { positions: new Float32Array(this.pos), indices: new Uint32Array(this.idx) };
  }
}

/** Default diagonals: all TL-BR (what an undeformed grid would use). */
export const defaultDiag = (g: Grid) => new Uint8Array(g.nx * g.ny).fill(1);

/** Corner positions of an undeformed grid. */
export function gridXY(g: Grid): Float32Array {
  const { nx, ny, cx, cy } = g;
  const xy = new Float32Array(2 * (nx + 1) * (ny + 1));
  for (let i = 0; i <= ny; i++) {
    for (let j = 0; j <= nx; j++) {
      const v = i * (nx + 1) + j;
      xy[2 * v] = j * cx;
      xy[2 * v + 1] = (ny - i) * cy;
    }
  }
  return xy;
}

// Quadrants around a corner, in cyclic order: NW, NE, SE, SW. Octant 2q = above a height, 2q+1 = below.
const QUAD: [number, number][] = [[-1, -1], [-1, 0], [0, 0], [0, -1]];

export function columnSolid(c: Columns): Mesh {
  const { nx, ny } = c.grid;
  const w = nx + 1;
  const { level, xy, diag } = c;
  const flat = typeof c.bottom === "number";
  const bottomArr = flat ? null : (c.bottom as Float32Array);
  const bottomVal = flat ? (c.bottom as number) : 0;
  // heights as stored in the output (float32), so two heights that would round to the same value
  // become one vertex instead of two on the same spot
  const bot = (v: number) => Math.fround(bottomArr ? bottomArr[v] : bottomVal);
  const top = (l: number, v: number) => Math.fround(c.top(l, v));
  const pinch = c.pinch ?? 0.01;
  const lv = (i: number, j: number) => (i >= 0 && j >= 0 && i < ny && j < nx ? level[i * nx + j] : -1);
  const mb = new MeshBuilder();

  // --- vertices: per corner, one per (distinct height, connected group of solid octants), made on
  // first use so the mesh holds no unused vertices
  const heightsAt: (Float64Array | undefined)[] = new Array(w * (ny + 1));
  /** per (height k, octant): its group (root octant), or -1 if that octant is empty */
  const groupAt: (Int8Array | undefined)[] = new Array(w * (ny + 1));
  /** per (height k, group): vertex id once made, else -1 */
  const idsAt: (Int32Array | undefined)[] = new Array(w * (ny + 1));
  const parent = new Int8Array(8);
  const occ = new Uint8Array(8);
  const find = (a: number): number => {
    while (parent[a] !== a) a = parent[a] = parent[parent[a]];
    return a;
  };
  const corner = (ci: number, cj: number): number => {
    const v = ci * w + cj;
    if (heightsAt[v]) return v;
    const b = bot(v);
    const L = QUAD.map(([di, dj]) => lv(ci + di, cj + dj));
    const t = L.map((l) => (l >= 0 ? top(l, v) : 0));
    const list: number[] = [];
    for (let q = 0; q < 4; q++) if (L[q] >= 0) list.push(b, t[q]);
    list.sort((x, y) => x - y);
    const hs = Float64Array.from(list.filter((h, k) => k === 0 || h !== list[k - 1]));
    const groups = new Int8Array(hs.length * 8).fill(-1);
    for (let k = 0; k < hs.length; k++) {
      const h = hs[k];
      for (let q = 0; q < 4; q++) {
        occ[2 * q] = L[q] >= 0 && b <= h && h < t[q] ? 1 : 0;
        occ[2 * q + 1] = L[q] >= 0 && b < h && h <= t[q] ? 1 : 0;
      }
      for (let a = 0; a < 8; a++) parent[a] = a;
      for (let q = 0; q < 4; q++) {
        const r = (q + 1) % 4;
        if (occ[2 * q] && occ[2 * q + 1]) parent[find(2 * q)] = find(2 * q + 1);
        if (occ[2 * q] && occ[2 * r]) parent[find(2 * q)] = find(2 * r);
        if (occ[2 * q + 1] && occ[2 * r + 1]) parent[find(2 * q + 1)] = find(2 * r + 1);
      }
      for (let a = 0; a < 8; a++) if (occ[a]) groups[k * 8 + a] = find(a);
    }
    heightsAt[v] = hs;
    groupAt[v] = groups;
    idsAt[v] = new Int32Array(hs.length * 8).fill(-1);
    return v;
  };
  /** Vertex at corner (ci, cj), height h, touching the solid of quadrant q above or below h. */
  const vid = (ci: number, cj: number, h: number, q: number, above: boolean): number => {
    const v = corner(ci, cj);
    const hs = heightsAt[v]!;
    let k = 0;
    while (k < hs.length && hs[k] !== h) k++;
    const group = k < hs.length ? groupAt[v]![k * 8 + 2 * q + (above ? 0 : 1)] : -1;
    if (group < 0) throw new Error(`columnSolid: no solid at corner ${ci},${cj} height ${h}`);
    const ids = idsAt[v]!;
    if (ids[k * 8 + group] < 0) {
      let x = xy[2 * v], y = xy[2 * v + 1];
      const gs = groupAt[v]!.subarray(k * 8, k * 8 + 8);
      if (pinch > 0 && gs.some((r) => r >= 0 && r !== group)) {
        // another piece touches this spot: move this copy toward the centre of its own cell(s)
        let dx = 0, dy = 0;
        for (let qq = 0; qq < 4; qq++) {
          if (gs[2 * qq] !== group && gs[2 * qq + 1] !== group) continue;
          const tl = (ci + QUAD[qq][0]) * w + cj + QUAD[qq][1];
          dx += (xy[2 * tl] + xy[2 * tl + 2] + xy[2 * (tl + w)] + xy[2 * (tl + w) + 2]) / 4 - x;
          dy += (xy[2 * tl + 1] + xy[2 * tl + 3] + xy[2 * (tl + w) + 1] + xy[2 * (tl + w) + 3]) / 4 - y;
        }
        const len = Math.hypot(dx, dy);
        if (len > 0) {
          const f = Math.min(pinch, 0.1 * len) / len;
          x += dx * f;
          y += dy * f;
        }
      }
      ids[k * 8 + group] = mb.vertex(x, y, h);
    }
    return ids[k * 8 + group];
  };

  // --- top (and, for a non-flat bottom, bottom) faces
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < nx; j++) {
      const L = level[i * nx + j];
      if (L < 0) continue;
      const vTL = i * w + j, vTR = vTL + 1, vBL = vTL + w, vBR = vBL + 1;
      // the cell is the SE quadrant of its TL corner, SW of TR, NE of BL, NW of BR
      const TL = vid(i, j, top(L, vTL), 2, false), TR = vid(i, j + 1, top(L, vTR), 3, false);
      const BL = vid(i + 1, j, top(L, vBL), 1, false), BR = vid(i + 1, j + 1, top(L, vBR), 0, false);
      if (diag[i * nx + j]) { mb.tri(TL, BL, BR); mb.tri(TL, BR, TR); }
      else { mb.tri(TL, BL, TR); mb.tri(TR, BL, BR); }
    }
  }

  // --- walls, one per grid edge whose two sides differ
  const Ph: number[] = [], Pv: number[] = [], Qh: number[] = [], Qv: number[] = [];
  const ring = new Map<number, number>(); // flat bottom outline: vertex -> next vertex, inside on the left
  const end = (ci: number, cj: number, LA: number, LB: number) => {
    const v = ci * w + cj;
    if (LA >= 0 && LB >= 0) {
      const ta = top(LA, v), tb = top(LB, v);
      return ta === tb ? { lo: ta, hi: ta, side: 0 } : ta > tb ? { lo: tb, hi: ta, side: 1 } : { lo: ta, hi: tb, side: 2 };
    }
    return LA >= 0 ? { lo: bot(v), hi: top(LA, v), side: 1 } : { lo: bot(v), hi: top(LB, v), side: 2 };
  };
  const chain = (ci: number, cj: number, lo: number, hi: number, q: number, hs: number[], vs: number[]) => {
    hs.length = 0;
    vs.length = 0;
    const heights = heightsAt[corner(ci, cj)]!;
    for (const h of heights) {
      if (h < lo || h > hi) continue;
      hs.push(h);
      vs.push(vid(ci, cj, h, q, h < hi));
    }
  };
  /** Edge from corner p to corner q between cells A and B. qa/qb: quadrant of A/B seen from p and from q.
   * bRight: B lies to the right when walking from p to q. */
  const wall = (
    pi: number, pj: number, qi: number, qj: number,
    LA: number, LB: number, qpA: number, qpB: number, qqA: number, qqB: number, bRight: boolean,
  ) => {
    if ((LA < 0 && LB < 0) || LA === LB) return;
    const ep = end(pi, pj, LA, LB), eq = end(qi, qj, LA, LB);
    const side = ep.side || eq.side;
    if (!side) return; // same height all along
    if (ep.side && eq.side && ep.side !== eq.side) throw new Error("columnSolid: levels cross along an edge");
    chain(pi, pj, ep.lo, ep.hi, side === 1 ? qpA : qpB, Ph, Pv);
    chain(qi, qj, eq.lo, eq.hi, side === 1 ? qqA : qqB, Qh, Qv);
    // normal points to the empty / lower side
    const normalRight = bRight ? side === 1 : side === 2;
    const emit = (a: number, b: number, d: number) => (normalRight ? mb.tri(a, b, d) : mb.tri(a, d, b));
    let a = 0, b = 0;
    while (a < Pv.length - 1 || b < Qv.length - 1) {
      if (b >= Qv.length - 1 || (a < Pv.length - 1 && Ph[a + 1] <= Qh[b + 1])) { emit(Pv[a], Qv[b], Pv[a + 1]); a++; }
      else { emit(Pv[a], Qv[b], Qv[b + 1]); b++; }
    }
    if (flat && (LA < 0 || LB < 0)) {
      // the wall reaches the flat bottom: remember its bottom edge for the bottom face
      if (normalRight) ring.set(Pv[0], Qv[0]);
      else ring.set(Qv[0], Pv[0]);
    }
  };
  for (let ci = 0; ci <= ny; ci++) {
    for (let cj = 0; cj < nx; cj++) {
      // horizontal edge: A north, B south; walking east, B is on the right
      wall(ci, cj, ci, cj + 1, lv(ci - 1, cj), lv(ci, cj), 1, 2, 0, 3, true);
    }
  }
  for (let cj = 0; cj <= nx; cj++) {
    for (let ci = 0; ci < ny; ci++) {
      // vertical edge: A west, B east; walking south, A is on the right
      wall(ci, cj, ci + 1, cj, lv(ci, cj - 1), lv(ci, cj), 3, 2, 0, 1, false);
    }
  }

  // --- bottom
  if (!flat || !flatBottom(mb, ring)) {
    for (let i = 0; i < ny; i++) {
      for (let j = 0; j < nx; j++) {
        if (level[i * nx + j] < 0) continue;
        const vTL = i * w + j, vTR = vTL + 1, vBL = vTL + w, vBR = vBL + 1;
        const TL = vid(i, j, bot(vTL), 2, true), TR = vid(i, j + 1, bot(vTR), 3, true);
        const BL = vid(i + 1, j, bot(vBL), 1, true), BR = vid(i + 1, j + 1, bot(vBR), 0, true);
        if (diag[i * nx + j]) { mb.tri(TL, BR, BL); mb.tri(TL, TR, BR); }
        else { mb.tri(TL, TR, BL); mb.tri(TR, BR, BL); }
      }
    }
  }
  return mb.build();
}

/** A flat bottom as a few large triangles: trace the outline rings and triangulate them with earcut.
 * Returns false (adding nothing) if the rings don't close or the triangulation doesn't cover them,
 * so the caller can fall back to one bottom face per cell. */
function flatBottom(mb: MeshBuilder, next: Map<number, number>): boolean {
  const P = mb.pos;
  const rings: number[][] = [];
  const seen = new Set<number>();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const r: number[] = [];
    let v = start;
    while (!seen.has(v)) {
      seen.add(v);
      r.push(v);
      const n = next.get(v);
      if (n === undefined) return false;
      v = n;
    }
    if (v !== start) return false;
    rings.push(r);
  }
  const area = (r: number[]) => {
    let s = 0;
    for (let k = 0; k < r.length; k++) {
      const a = r[k], b = r[(k + 1) % r.length];
      s += P[3 * a] * P[3 * b + 1] - P[3 * b] * P[3 * a + 1];
    }
    return s / 2;
  };
  const inRing = (x: number, y: number, r: number[]) => {
    let inside = false;
    for (let k = 0, m = r.length - 1; k < r.length; m = k++) {
      const xa = P[3 * r[k]], ya = P[3 * r[k] + 1], xb = P[3 * r[m]], yb = P[3 * r[m] + 1];
      if (ya > y !== yb > y && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) inside = !inside;
    }
    return inside;
  };
  const outers = rings.map((r) => ({ r, a: area(r), holes: [] as number[][] })).filter((o) => o.a > 0);
  for (const r of rings) {
    if (area(r) > 0) continue;
    let best: (typeof outers)[number] | null = null;
    for (const o of outers) if (inRing(P[3 * r[0]], P[3 * r[0] + 1], o.r) && (!best || o.a < best.a)) best = o;
    if (!best) return false;
    best.holes.push(r);
  }
  const tris: number[] = [];
  let want = 0, got = 0;
  for (const o of outers) {
    const verts = [o.r, ...o.holes].flat();
    const coords: number[] = [];
    for (const v of verts) coords.push(P[3 * v], P[3 * v + 1]);
    const holeIdx: number[] = [];
    let n = o.r.length;
    for (const h of o.holes) { holeIdx.push(n); n += h.length; }
    want += o.a + o.holes.reduce((s, h) => s + area(h), 0);
    const t = earcut(coords, holeIdx, 2);
    for (let k = 0; k < t.length; k += 3) {
      const a = verts[t[k]], b = verts[t[k + 1]], d = verts[t[k + 2]];
      const s = ((P[3 * b] - P[3 * a]) * (P[3 * d + 1] - P[3 * a + 1]) - (P[3 * b + 1] - P[3 * a + 1]) * (P[3 * d] - P[3 * a])) / 2;
      got += Math.abs(s);
      // facing down = clockwise seen from above
      if (s > 0) tris.push(a, d, b);
      else tris.push(a, b, d);
    }
  }
  if (Math.abs(got - want) > 1e-6 * Math.max(want, 1)) return false;
  for (let k = 0; k < tris.length; k += 3) mb.tri(tris[k], tris[k + 1], tris[k + 2]);
  return true;
}

export function triangleCount(m: Mesh): number {
  return m.indices.length / 3;
}

/** Sanity check used by tests: every undirected edge must be used by exactly two faces,
 * once in each direction. Returns the number of offending edges. */
export function badEdges(m: Mesh): number {
  const key = (a: number, b: number) => a * 4294967296 + b;
  const dir = new Map<number, number>();
  const idx = m.indices;
  for (let t = 0; t < idx.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + ((e + 1) % 3)];
      dir.set(key(a, b), (dir.get(key(a, b)) ?? 0) + 1);
    }
  }
  let bad = 0;
  for (const [k, c] of dir) {
    const a = Math.floor(k / 4294967296), b = k % 4294967296;
    if (c !== 1 || dir.get(key(b, a)) !== 1) bad++;
  }
  return bad;
}

/** Merge vertices with the same position, as a slicer does when it reads an STL (which has no shared
 * vertices). A mesh only prints cleanly if `badEdges(weld(m))` is 0 too. */
export function weld(m: Mesh): Mesh {
  const p = m.positions;
  const map = new Map<string, number>();
  const remap = new Uint32Array(p.length / 3);
  const out: number[] = [];
  for (let v = 0; v < remap.length; v++) {
    const key = `${p[3 * v]},${p[3 * v + 1]},${p[3 * v + 2]}`;
    let id = map.get(key);
    if (id === undefined) {
      id = out.length / 3;
      map.set(key, id);
      out.push(p[3 * v], p[3 * v + 1], p[3 * v + 2]);
    }
    remap[v] = id;
  }
  return { positions: new Float32Array(out), indices: m.indices.map((v) => remap[v]) };
}

/** Signed volume (mm^3); positive when normals point outwards. */
export function volume(m: Mesh): number {
  const p = m.positions, idx = m.indices;
  let v = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
       - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c])
       + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return v / 6;
}
