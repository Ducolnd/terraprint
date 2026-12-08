/** Watertight mesh builders on a regular grid.
 *
 * Corner (i, j) sits at x = j*cx, y = (ny - i)*cy (row 0 = north edge, y up = north).
 * Heights are given per corner: arrays of length (nx+1)*(ny+1).
 * All solids are closed and consistently wound (outward normals, CCW seen from outside). */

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

/** Solid block: top = heightfield, vertical walls, flat bottom at z = 0 (fan from the centre). */
export function heightfieldBox(g: Grid, top: Float32Array): Mesh {
  const { nx, ny, cx, cy } = g;
  const w = nx + 1;
  const n = w * (ny + 1);
  const pos = new Float32Array((n + 2 * (nx + ny) + 1) * 3);
  for (let i = 0; i <= ny; i++) {
    for (let j = 0; j <= nx; j++) {
      const v = i * w + j;
      pos[v * 3] = j * cx;
      pos[v * 3 + 1] = (ny - i) * cy;
      pos[v * 3 + 2] = top[v];
    }
  }
  const tris: number[] = [];
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < nx; j++) {
      const TL = i * w + j, TR = TL + 1, BL = TL + w, BR = BL + 1;
      tris.push(TL, BL, BR, TL, BR, TR);
    }
  }
  // Boundary loop, counter-clockwise seen from above: south W->E, east S->N, north E->W, west N->S.
  const loop: number[] = [];
  for (let j = 0; j < nx; j++) loop.push(ny * w + j);
  for (let i = ny; i > 0; i--) loop.push(i * w + nx);
  for (let j = nx; j > 0; j--) loop.push(j);
  for (let i = 0; i < ny; i++) loop.push(i * w);
  const nb = loop.length;
  for (let k = 0; k < nb; k++) {
    const v = loop[k];
    const o = (n + k) * 3;
    pos[o] = pos[v * 3];
    pos[o + 1] = pos[v * 3 + 1];
    pos[o + 2] = 0;
  }
  const centre = n + nb;
  pos[centre * 3] = (nx * cx) / 2;
  pos[centre * 3 + 1] = (ny * cy) / 2;
  pos[centre * 3 + 2] = 0;
  for (let k = 0; k < nb; k++) {
    const at = loop[k], bt = loop[(k + 1) % nb];
    const ab = n + k, bb = n + ((k + 1) % nb);
    tris.push(bt, at, ab, bt, ab, bb); // wall
    tris.push(centre, bb, ab); // bottom
  }
  return { positions: pos, indices: new Uint32Array(tris) };
}

/** Closed "carpet" over the cells where mask = 1: top surface `top`, bottom surface `bot`
 * (both per corner, top > bot), with vertical walls along the mask boundary.
 * Corners where two mask cells touch only diagonally get a duplicated vertex so every
 * edge keeps exactly two faces (no non-manifold edges). */
export function drapedSolid(g: Grid, mask: Uint8Array, top: Float32Array, bot: Float32Array): Mesh {
  const { nx, ny, cx, cy } = g;
  const w = nx + 1;
  const nCorners = w * (ny + 1);
  const inMask = (i: number, j: number) => i >= 0 && j >= 0 && i < ny && j < nx && mask[i * nx + j] === 1;

  const topId = new Int32Array(nCorners * 2).fill(-1);
  const botId = new Int32Array(nCorners * 2).fill(-1);
  const mb = new MeshBuilder();

  // Which copy of corner (ci, cj) does the cell at quadrant q use? q: 0=SE of corner (corner is the
  // cell's TL), 1=SW (corner is TR), 2=NE (BL), 3=NW (BR).
  const copyFor = (ci: number, cj: number, q: number): number => {
    const nw = inMask(ci - 1, cj - 1), ne = inMask(ci - 1, cj);
    const sw = inMask(ci, cj - 1), se = inMask(ci, cj);
    if (nw && se && !ne && !sw) return q === 0 ? 1 : 0; // SE cell takes the copy
    if (ne && sw && !nw && !se) return q === 1 ? 1 : 0; // SW cell takes the copy
    return 0;
  };
  const vid = (ids: Int32Array, heights: Float32Array, ci: number, cj: number, copy: number) => {
    const k = (ci * w + cj) * 2 + copy;
    if (ids[k] < 0) ids[k] = mb.vertex(cj * cx, (ny - ci) * cy, heights[ci * w + cj]);
    return ids[k];
  };

  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < nx; j++) {
      if (mask[i * nx + j] !== 1) continue;
      const cTL = copyFor(i, j, 0), cTR = copyFor(i, j + 1, 1), cBL = copyFor(i + 1, j, 2), cBR = copyFor(i + 1, j + 1, 3);
      const TL = vid(topId, top, i, j, cTL), TR = vid(topId, top, i, j + 1, cTR);
      const BL = vid(topId, top, i + 1, j, cBL), BR = vid(topId, top, i + 1, j + 1, cBR);
      const tl = vid(botId, bot, i, j, cTL), tr = vid(botId, bot, i, j + 1, cTR);
      const bl = vid(botId, bot, i + 1, j, cBL), br = vid(botId, bot, i + 1, j + 1, cBR);
      mb.tri(TL, BL, BR); mb.tri(TL, BR, TR); // top, normal up
      mb.tri(br, bl, tl); mb.tri(tr, br, tl); // bottom, normal down
      // walls: [V, U, Ub], [V, Ub, Vb] for each open side
      const wall = (U: number, V: number, Ub: number, Vb: number) => { mb.tri(V, U, Ub); mb.tri(V, Ub, Vb); };
      if (!inMask(i - 1, j)) wall(TR, TL, tr, tl); // north
      if (!inMask(i + 1, j)) wall(BL, BR, bl, br); // south
      if (!inMask(i, j - 1)) wall(TL, BL, tl, bl); // west
      if (!inMask(i, j + 1)) wall(BR, TR, br, tr); // east
    }
  }
  return mb.build();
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
