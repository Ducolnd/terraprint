import { describe, expect, test } from "bun:test";
import { lonLatToMerc, type MercBounds } from "./geo";
import { badEdges, drapedSolid, heightfieldBox, volume } from "./mesh";
import { buildModel, DEFAULT_SETTINGS, gridFor } from "./model";
import type { Features } from "./features";
import { toBinaryStl, to3mf } from "./export";
import { unzipSync, strFromU8 } from "fflate";

const grid = { nx: 6, ny: 5, cx: 1, cy: 1 };

describe("mesh builders", () => {
  test("heightfield box is closed with positive volume", () => {
    const top = new Float32Array(7 * 6).map((_, i) => 2 + (i % 3));
    const m = heightfieldBox(grid, top);
    expect(badEdges(m)).toBe(0);
    expect(volume(m)).toBeGreaterThan(0);
  });

  test("draped solid survives diagonal-only contacts", () => {
    // checkerboard mask = worst case for non-manifold corners
    const mask = new Uint8Array(30).map((_, c) => ((((c / 6) | 0) + (c % 6)) % 2 === 0 ? 1 : 0));
    const top = new Float32Array(42).fill(3);
    const bot = new Float32Array(42).fill(1);
    const m = drapedSolid(grid, mask, top, bot);
    expect(badEdges(m)).toBe(0);
    expect(volume(m)).toBeCloseTo(15 * 2, 3);
  });
});

describe("buildModel", () => {
  // ~1.2 km square around Zermatt
  const [cxm, cym] = lonLatToMerc(7.748, 46.02);
  const half = 800;
  const bounds: MercBounds = { x0: cxm - half, y0: cym - half, x1: cxm + half, y1: cym + half };
  const s = { ...DEFAULT_SETTINGS, widthMm: 60, cellMm: 0.5 };
  const g = gridFor(bounds, s);
  const elevation = new Float32Array((g.nx + 1) * (g.ny + 1)).map((_, v) => 1600 + 40 * Math.sin(v / 37) + (v % (g.nx + 1)));
  const ll = (fx: number, fy: number): [number, number] => [bounds.x0 + fx * 2 * half, bounds.y1 - fy * 2 * half];
  const osm: Features = {
    zoom: 14,
    tiles: 1,
    buildings: [
      { rings: [[ll(0.2, 0.2), ll(0.3, 0.2), ll(0.3, 0.3), ll(0.2, 0.3), ll(0.2, 0.2)]], heightM: 20 },
      { rings: [[ll(0.31, 0.2), ll(0.4, 0.2), ll(0.4, 0.25), ll(0.31, 0.25), ll(0.31, 0.2)]], heightM: 0 },
      { rings: [[ll(0.6, 0.6), ll(0.6005, 0.6), ll(0.6005, 0.6005), ll(0.6, 0.6)]], heightM: 5 }, // sub-cell
    ],
    roads: [{ line: [ll(0, 0.5), ll(1, 0.55)], widthM: 6, kind: "residential" }],
    waterAreas: [{ rings: [[ll(0.6, 0.7), ll(0.9, 0.7), ll(0.9, 0.95), ll(0.6, 0.95), ll(0.6, 0.7)]] }],
    waterLines: [{ line: [ll(0.1, 1), ll(0.5, 0.6), ll(0.7, 0.75)], widthM: 10, kind: "river" }],
  };
  const r = buildModel(bounds, elevation, osm, s);

  test("all parts and the combined body are watertight", () => {
    expect(r.parts.map((p) => p.id)).toEqual(["base", "terrain", "water", "roads", "buildings"]);
    for (const p of r.parts) {
      expect({ id: p.id, bad: badEdges(p.mesh) }).toEqual({ id: p.id, bad: 0 });
      expect(volume(p.mesh)).toBeGreaterThan(0);
    }
    expect(badEdges(r.combined)).toBe(0);
  });

  test("parts partition the single-colour body", () => {
    const sum = r.parts.reduce((a, p) => a + volume(p.mesh), 0);
    expect(Math.abs(sum - volume(r.combined)) / volume(r.combined)).toBeLessThan(1e-4);
    expect(r.counts.buildings).toBe(3);
  });

  test("model has the requested footprint", () => {
    const p = r.combined.positions;
    let maxX = 0, maxY = 0;
    for (let i = 0; i < p.length; i += 3) { maxX = Math.max(maxX, p[i]); maxY = Math.max(maxY, p[i + 1]); }
    expect(maxX).toBeCloseTo(60, 3);
    expect(maxY).toBeCloseTo(60, 0);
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
