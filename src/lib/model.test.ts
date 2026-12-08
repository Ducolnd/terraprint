import { describe, expect, test } from "bun:test";
import { lonLatToMerc, type MercBounds } from "./geo";
import { badEdges, type Mesh, volume, weld } from "./mesh";
import { buildModel, DEFAULT_SETTINGS, gridFor } from "./model";
import type { Features } from "./features";
import { toBinaryStl, to3mf } from "./export";
import { unzipSync, strFromU8 } from "fflate";

/** Read a binary STL back the way a slicer does: a triangle soup, then vertices merged by position. */
function stlRoundTrip(m: Mesh): Mesh {
  const bytes = toBinaryStl([m]);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = dv.getUint32(80, true);
  const positions = new Float32Array(n * 9);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) positions[t * 9 + k] = dv.getFloat32(84 + t * 50 + 12 + k * 4, true);
  return weld({ positions, indices: Uint32Array.from({ length: n * 3 }, (_, k) => k) });
}

describe("buildModel", () => {
  // ~1.2 km square around Zermatt
  const [cxm, cym] = lonLatToMerc(7.748, 46.02);
  const half = 800;
  const bounds: MercBounds = { x0: cxm - half, y0: cym - half, x1: cxm + half, y1: cym + half };
  const s = { ...DEFAULT_SETTINGS, widthMm: 60, cellMm: 0.5 };
  const g = gridFor(bounds, s);
  const elevation = new Float32Array((g.nx + 1) * (g.ny + 1)).map((_, v) => 1600 + 40 * Math.sin(v / 37) + (v % (g.nx + 1)));
  const ll = (fx: number, fy: number): [number, number] => [bounds.x0 + fx * 2 * half, bounds.y1 - fy * 2 * half];
  // a 0.16 x 0.07 rectangle turned 30 degrees, centred at (0.45, 0.38)
  const rot = (u: number, v: number): [number, number] => {
    const c = Math.cos(Math.PI / 6), s30 = Math.sin(Math.PI / 6);
    return ll(0.45 + u * c - v * s30, 0.38 + u * s30 + v * c);
  };
  const rotated = [rot(-0.08, -0.035), rot(0.08, -0.035), rot(0.08, 0.035), rot(-0.08, 0.035), rot(-0.08, -0.035)];
  const osm: Features = {
    zoom: 14,
    tiles: 1,
    buildings: [
      { rings: [[ll(0.2, 0.2), ll(0.3, 0.2), ll(0.3, 0.3), ll(0.2, 0.3), ll(0.2, 0.2)]], heightM: 20 },
      { rings: [[ll(0.31, 0.2), ll(0.4, 0.2), ll(0.4, 0.25), ll(0.31, 0.25), ll(0.31, 0.2)]], heightM: 0 },
      { rings: [[ll(0.6, 0.6), ll(0.6005, 0.6), ll(0.6005, 0.6005), ll(0.6, 0.6)]], heightM: 5 }, // sub-cell
      { rings: [rotated], heightM: 12 }, // 30 degrees off the grid
      // two buildings that touch only at one corner (on a grid corner)
      { rings: [[ll(0.7, 0.2), ll(0.8, 0.2), ll(0.8, 0.3), ll(0.7, 0.3), ll(0.7, 0.2)]], heightM: 15 },
      { rings: [[ll(0.8, 0.3), ll(0.9, 0.3), ll(0.9, 0.4), ll(0.8, 0.4), ll(0.8, 0.3)]], heightM: 25 },
    ],
    roads: [{ line: [ll(0, 0.5), ll(1, 0.55)], widthM: 6, kind: "residential" }],
    waterAreas: [{ rings: [[ll(0.6, 0.7), ll(0.9, 0.7), ll(0.9, 0.95), ll(0.6, 0.95), ll(0.6, 0.7)]] }],
    waterLines: [{ line: [ll(0.1, 1), ll(0.5, 0.6), ll(0.7, 0.75)], widthM: 10, kind: "river" }],
  };
  const r = buildModel(bounds, elevation, osm, s);

  test("all parts and the combined body are watertight", () => {
    expect(r.parts.map((p) => p.id)).toEqual(["base", "terrain", "water", "roads", "buildings"]);
    for (const p of r.parts) {
      expect({ id: p.id, bad: badEdges(p.mesh), stl: badEdges(stlRoundTrip(p.mesh)) }).toEqual({ id: p.id, bad: 0, stl: 0 });
      expect(volume(p.mesh)).toBeGreaterThan(0);
    }
    expect(badEdges(r.combined)).toBe(0);
    expect(badEdges(stlRoundTrip(r.combined))).toBe(0);
  });

  test("parts partition the single-colour body", () => {
    const sum = r.parts.reduce((a, p) => a + volume(p.mesh), 0);
    expect(Math.abs(sum - volume(r.combined)) / volume(r.combined)).toBeLessThan(1e-4);
    expect(r.counts.buildings).toBe(6);
  });

  test("model has the requested footprint", () => {
    const p = r.combined.positions;
    let maxX = 0, maxY = 0;
    for (let i = 0; i < p.length; i += 3) { maxX = Math.max(maxX, p[i]); maxY = Math.max(maxY, p[i + 1]); }
    expect(maxX).toBeCloseTo(60, 3);
    expect(maxY).toBeCloseTo(60, 0);
  });

  // model mm from Mercator: x east, y north
  const toMm = ([mx, my]: [number, number]): [number, number] => [
    ((mx - bounds.x0) / (bounds.x1 - bounds.x0)) * r.grid.widthMm,
    ((my - bounds.y0) / (bounds.y1 - bounds.y0)) * r.grid.heightMm,
  ];
  const distToRing = (x: number, y: number, ring: [number, number][]) => {
    let best = Infinity;
    for (let k = 0; k + 1 < ring.length; k++) {
      const [ax, ay] = ring[k], [bx, by] = ring[k + 1];
      const dx = bx - ax, dy = by - ay;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
      best = Math.min(best, Math.hypot(ax + t * dx - x, ay + t * dy - y));
    }
    return best;
  };
  /** Vertices at the top of a wall: same x,y as a lower vertex of the same mesh. */
  const wallTops = (m: Float32Array, zMin: number) => {
    const lowest = new Map<string, number>();
    for (let k = 0; k < m.length; k += 3) {
      const key = `${m[k]},${m[k + 1]}`;
      lowest.set(key, Math.min(lowest.get(key) ?? Infinity, m[k + 2]));
    }
    const out: [number, number][] = [];
    for (let k = 0; k < m.length; k += 3) {
      if (m[k + 2] >= zMin && lowest.get(`${m[k]},${m[k + 1]}`)! < m[k + 2] - 0.01) out.push([m[k], m[k + 1]]);
    }
    return out;
  };

  test("building walls follow the real outline, also when it is not aligned with the grid", () => {
    const ring = rotated.map(toMm);
    const [cxMm, cyMm] = toMm(rot(0, 0));
    const m = r.combined.positions;
    // its roof: the highest point near its centre
    let roof = 0;
    for (let k = 0; k < m.length; k += 3) if (Math.hypot(m[k] - cxMm, m[k + 1] - cyMm) < 2) roof = Math.max(roof, m[k + 2]);
    const tops = wallTops(m, roof - 1e-3).filter(([x, y]) => Math.hypot(x - cxMm, y - cyMm) < 8);
    expect(tops.length).toBeGreaterThan(20);
    const off = tops.map(([x, y]) => distToRing(x, y, ring));
    // on the outline (to float precision), not on a staircase up to half a cell away
    expect(Math.max(...off)).toBeLessThan(0.01);
    // and its four corners are kept sharp
    for (const [x, y] of ring.slice(0, 4)) {
      expect(Math.min(...tops.map(([a, b]) => Math.hypot(a - x, b - y)))).toBeLessThan(0.01);
    }
  });

  test("the flat bottom is a few large triangles, not two per cell", () => {
    const p = r.combined.positions, idx = r.combined.indices;
    let bottom = 0;
    for (let k = 0; k < idx.length; k += 3) if (p[idx[k] * 3 + 2] === 0 && p[idx[k + 1] * 3 + 2] === 0 && p[idx[k + 2] * 3 + 2] === 0) bottom++;
    expect(bottom).toBeLessThan(0.05 * r.cells);
  });

  describe("with a custom outline", () => {
    // concave "L" covering 3/4 of the square, plus a slanted edge
    const ring_: [number, number][] = [ll(0.05, 0.05), ll(0.95, 0.05), ll(0.95, 0.5), ll(0.5, 0.55), ll(0.5, 0.95), ll(0.05, 0.95)];
    const ro = buildModel(bounds, elevation, osm, s, ring_);

    test("every part and the combined body stay watertight", () => {
      for (const p of ro.parts) {
        expect({ id: p.id, bad: badEdges(p.mesh), stl: badEdges(stlRoundTrip(p.mesh)) }).toEqual({ id: p.id, bad: 0, stl: 0 });
      }
      expect(badEdges(ro.combined)).toBe(0);
      expect(badEdges(stlRoundTrip(ro.combined))).toBe(0);
    });

    test("parts still partition the body, which is cut to the outline", () => {
      const sum = ro.parts.reduce((a, p) => a + volume(p.mesh), 0);
      expect(Math.abs(sum - volume(ro.combined)) / volume(ro.combined)).toBeLessThan(1e-4);
      // area of the L in grid cells: 0.9*0.45 + 0.45*0.45 (+ the sliver under the slanted edge)
      const expected = (0.9 * 0.45 + 0.45 * 0.45 + 0.5 * 0.45 * 0.05) * ro.grid.nx * ro.grid.ny;
      expect(Math.abs(ro.cells - expected) / expected).toBeLessThan(0.02);
      expect(volume(ro.combined)).toBeLessThan(volume(r.combined) * 0.75);
      // nothing outside the outline's corner region
      const p = ro.combined.positions;
      for (let i = 0; i < p.length; i += 3) {
        const fx = p[i] / ro.grid.widthMm, fy = 1 - p[i + 1] / ro.grid.heightMm;
        expect(fx > 0.52 && fy > 0.57).toBe(false);
      }
    });

    test("the model's edge follows the outline", () => {
      const ring = [...ring_, ring_[0]].map(toMm);
      const p = ro.combined.positions;
      let maxOff = 0;
      for (let k = 0; k < p.length; k += 3) if (p[k + 2] === 0) maxOff = Math.max(maxOff, distToRing(p[k], p[k + 1], ring));
      expect(maxOff).toBeLessThan(0.01); // every bottom vertex is on the outline, none on a staircase
    });

    test("an outline smaller than a cell is rejected", () => {
      const tiny: [number, number][] = [ll(0.5, 0.5), ll(0.5001, 0.5), ll(0.5001, 0.5001)];
      expect(() => buildModel(bounds, elevation, osm, s, tiny)).toThrow(/too small/);
    });
  });

  test("exports are well-formed", () => {
    const stl = toBinaryStl([r.combined]);
    expect(stl.length).toBe(84 + 50 * (r.combined.indices.length / 3));
    const files = unzipSync(to3mf(r.parts.map((p) => ({ name: p.id, color: "#336699", mesh: p.mesh })), "test & co"));
    expect(Object.keys(files).sort()).toEqual(["3D/3dmodel.model", "[Content_Types].xml", "_rels/.rels"]);
    const model = strFromU8(files["3D/3dmodel.model"]);
    expect(model).toContain("<components>");
    expect(model).toContain("test &amp; co");
  });
});
