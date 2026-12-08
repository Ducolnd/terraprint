import { describe, expect, test } from "bun:test";
import { chooseExaggeration, DEFAULT_SETTINGS } from "./model";
import { decodeState, encodeState, type EditorState } from "./urlState";

const colors = { terrain: "#a9b58f", water: "#4f8fc0", roads: "#404040", buildings: "#f4f0e8" };
const defaults = { shape: 0, shapes: 4, colors };

describe("url state", () => {
  test("defaults produce a short link", () => {
    const st: EditorState = { box: null, outline: null, shape: 0, place: "", settings: { ...DEFAULT_SETTINGS }, colors, model: false };
    expect(encodeState(st, defaults)).toBe("v=1");
  });

  test("round-trips everything that was changed", () => {
    const st: EditorState = {
      box: [7.735123, 46.011, 7.765, 46.031],
      outline: null,
      shape: 2,
      place: "Zermatt & co",
      settings: { ...DEFAULT_SETTINGS, widthMm: 200, autoExaggeration: false, exaggeration: 2.3, maxHeightMm: 60, roads: false, cellMm: 0.35 },
      colors: { ...colors, water: "#123abc" },
      model: true,
    };
    const qs = encodeState(st, defaults);
    expect(qs).toContain("box=7.735123,46.011,7.765,46.031");
    expect(decodeState(qs, defaults)).toEqual(st);
  });

  test("round-trips a custom outline at 5 decimals", () => {
    const st: EditorState = {
      box: null,
      outline: [[5.1, 52.08], [5.13, 52.081234], [5.12, 52.1]],
      shape: 4,
      place: "",
      settings: { ...DEFAULT_SETTINGS },
      colors,
      model: true,
    };
    const qs = encodeState(st, { shape: 0, colors });
    expect(qs).toBe("v=1&poly=5.1,52.08,5.13,52.08123,5.12,52.1&shape=4&m=1");
    expect(decodeState(qs, { ...defaults, shapes: 5 }).outline).toEqual([[5.1, 52.08], [5.13, 52.08123], [5.12, 52.1]]);
    expect(decodeState(qs, { ...defaults, shapes: 5 }).model).toBe(true);
  });

  test("drops broken outlines", () => {
    for (const poly of ["1,2,3,4", "1,2,3,4,5", "1,2,3,4,5,99", "a,b,c,d,e,f"]) {
      const st = decodeState(`v=1&poly=${poly}&m=1`, defaults);
      expect(st.outline).toBeNull();
      expect(st.model).toBe(false);
    }
  });

  test("ignores junk and out-of-range values", () => {
    const st = decodeState("v=1&box=1,2,3&w=99999&ex=abc&shape=9&col=zzz&rd=yes&m=1&maxh=-5", defaults);
    expect(st.box).toBeNull();
    expect(st.model).toBe(false);
    expect(st.settings).toEqual(DEFAULT_SETTINGS);
    expect(st.shape).toBe(0);
    expect(st.colors).toEqual(colors);
  });
});

describe("auto exaggeration", () => {
  const s = { ...DEFAULT_SETTINGS };
  test("flat areas are exaggerated towards the target relief, capped at 10x", () => {
    expect(chooseExaggeration(4.5, 150, 0, s).exaggeration).toBeCloseTo(22.5 / 4.5, 5);
    expect(chooseExaggeration(0.3, 150, 0, s).exaggeration).toBe(10);
  });
  test("steep areas stay at true scale", () => {
    expect(chooseExaggeration(60, 150, 0, s).exaggeration).toBe(1);
  });
  test("a perfectly flat area does not divide by zero", () => {
    expect(chooseExaggeration(0, 150, 0, s).exaggeration).toBe(1);
  });
  test("height cap lowers the exaggeration to fit base + relief + tallest feature", () => {
    const r = chooseExaggeration(60, 150, 5, { ...s, maxHeightMm: 40 });
    expect(r.limited).toBe(true);
    expect(s.baseMm + 60 * r.exaggeration + 5).toBeCloseTo(40, 5);
  });
  test("manual exaggeration is used as-is when Auto is off", () => {
    expect(chooseExaggeration(60, 150, 0, { ...s, autoExaggeration: false, exaggeration: 1.7 }).exaggeration).toBe(1.7);
  });
});
