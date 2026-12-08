import { describe, expect, test } from "bun:test";
import { badEdges, columnSolid, defaultDiag, type Grid, gridXY, volume, weld } from "./mesh";

/** Small deterministic PRNG so failures can be reproduced. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

const g: Grid = { nx: 9, ny: 7, cx: 1, cy: 1.2 };
const w = g.nx + 1;

/** Expected volume of cell columns with heights linear over each triangle of the cell. */
function expectedVolume(xy: Float32Array, level: Int32Array, diag: Uint8Array, top: (l: number, v: number) => number, bot: (v: number) => number) {
  let sum = 0;
  const tri = (a: number, b: number, c: number, L: number) => {
    const area = Math.abs((xy[2 * b] - xy[2 * a]) * (xy[2 * c + 1] - xy[2 * a + 1]) - (xy[2 * b + 1] - xy[2 * a + 1]) * (xy[2 * c] - xy[2 * a])) / 2;
    const h = (v: number) => top(L, v) - bot(v);
    sum += (area * (h(a) + h(b) + h(c))) / 3;
  };
  for (let i = 0; i < g.ny; i++) {
    for (let j = 0; j < g.nx; j++) {
      const L = level[i * g.nx + j];
      if (L < 0) continue;
      const TL = i * w + j, TR = TL + 1, BL = TL + w, BR = BL + 1;
      if (diag[i * g.nx + j]) { tri(TL, BL, BR, L); tri(TL, BR, TR, L); }
      else { tri(TL, BL, TR, L); tri(TR, BL, BR, L); }
    }
  }
  return sum;
}

describe("columnSolid", () => {
  test("random level maps (incl. diagonal contacts) are closed and have the right volume", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed);
      const level = new Int32Array(g.nx * g.ny).map(() => Math.floor(r() * 6) - 1); // -1..4
      const heights = [2, 3, 3.5, 6, 8];
      // sloped tops: every level follows the same ramp, offset by its own height (so levels never cross)
      const ramp = new Float32Array(w * (g.ny + 1)).map((_, v) => (v % w) * 0.13 + r() * 0.05);
      const top = (l: number, v: number) => heights[l] + ramp[v];
      // jitter the corners a little, and use random diagonals
      const xy = gridXY(g);
      for (let k = 0; k < xy.length; k++) xy[k] += (r() - 0.5) * 0.4;
      const diag = new Uint8Array(g.nx * g.ny).map(() => (r() < 0.5 ? 1 : 0));
      for (const bottom of [0, new Float32Array(w * (g.ny + 1)).map(() => 0.5 + r() * 0.3)]) {
        const bot = (v: number) => (typeof bottom === "number" ? bottom : bottom[v]);
        const want = expectedVolume(xy, level, diag, top, bot);
        // without the pinch: exact volume, manifold by index
        const exact = columnSolid({ grid: g, xy, level, top, bottom, diag, pinch: 0 });
        expect({ seed, bad: badEdges(exact) }).toEqual({ seed, bad: 0 });
        expect(Math.abs(volume(exact) - want) / want).toBeLessThan(1e-5);
        // as exported: still manifold once a slicer merges vertices by position (STL)
        const m = columnSolid({ grid: g, xy, level, top, bottom, diag });
        expect({ seed, bad: badEdges(m), welded: badEdges(weld(m)) }).toEqual({ seed, bad: 0, welded: 0 });
        expect(weld(m).positions.length).toBe(m.positions.length);
        expect(Math.abs(volume(m) - want) / want).toBeLessThan(1e-2);
      }
    }
  });

  test("a full rectangle with a flat bottom uses a few large bottom triangles", () => {
    const level = new Int32Array(g.nx * g.ny).fill(0);
    const m = columnSolid({ grid: g, xy: gridXY(g), level, top: () => 2, bottom: 0, diag: defaultDiag(g) });
    expect(badEdges(m)).toBe(0);
    expect(volume(m)).toBeCloseTo(g.nx * g.ny * g.cx * g.cy * 2, 4);
    // top 2 per cell + walls 2 per border edge + bottom (earcut over the border ring)
    const topAndWalls = 2 * g.nx * g.ny + 2 * 2 * (g.nx + g.ny);
    expect(m.indices.length / 3 - topAndWalls).toBeLessThan(2 * (g.nx + g.ny));
  });

  test("columns touching only at a corner are pulled apart a hair, so an STL stays manifold", () => {
    // checkerboard of two buildings and land: every inner corner is a diagonal contact
    const level = new Int32Array(g.nx * g.ny).map((_, c) => ((Math.floor(c / g.nx) + (c % g.nx)) % 2 ? 0 : 1 + (c % 2)));
    const top = (l: number) => [2, 6, 7][l];
    for (const pinch of [0, undefined]) {
      const m = columnSolid({ grid: g, xy: gridXY(g), level, top, bottom: 0, diag: defaultDiag(g), pinch });
      expect(badEdges(m)).toBe(0);
      if (pinch === 0) expect(badEdges(weld(m))).toBeGreaterThan(0);
      else expect(badEdges(weld(m))).toBe(0);
    }
    // the copies move 0.01 mm, never more
    const m = columnSolid({ grid: g, xy: gridXY(g), level, top, bottom: 0, diag: defaultDiag(g) });
    const p = m.positions;
    let moved = 0;
    for (let k = 0; k < p.length; k += 3) {
      const dx = p[k] - Math.round(p[k] / g.cx) * g.cx, dy = p[k + 1] - Math.round(p[k + 1] / g.cy) * g.cy;
      const d = Math.hypot(dx, dy);
      if (d > 1e-5) { moved++; expect(d).toBeCloseTo(0.01, 4); }
    }
    expect(moved).toBeGreaterThan(0);
  });

  test("steps between levels are vertical walls", () => {
    const level = new Int32Array(g.nx * g.ny).map((_, c) => (c % g.nx < 4 ? 0 : 1));
    const m = columnSolid({ grid: g, xy: gridXY(g), level, top: (l) => (l ? 5 : 2), bottom: 0, diag: defaultDiag(g) });
    expect(badEdges(m)).toBe(0);
    // every vertex on the step line x = 4 sits at x = 4 exactly: no sloped band next to the step
    const p = m.positions;
    let onStep = 0;
    for (let k = 0; k < p.length; k += 3) if (Math.abs(p[k] - 4) < 1e-6 && p[k + 2] === 5) onStep++;
    expect(onStep).toBe(g.ny + 1);
  });
});

test("columnSolid leaves no unused vertices", () => {
  const level = new Int32Array(g.nx * g.ny).map((_, c) => (c % 3 === 0 ? -1 : c % 2));
  for (const bottom of [0, new Float32Array(w * (g.ny + 1)).fill(0.5)]) {
    const m = columnSolid({ grid: g, xy: gridXY(g), level, top: (l) => 2 + l, bottom, diag: defaultDiag(g) });
    const usedV = new Set(m.indices);
    expect(usedV.size).toBe(m.positions.length / 3);
  }
});
