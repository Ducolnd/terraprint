"use client";

import {
  type GeoJSONSource,
  type MapLayerMouseEvent,
  type MapLayerTouchEvent,
  Map as MlMap,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import { type LonLat, type MercBounds, groundSize, lonLatToMerc, ringBounds, ringToMerc } from "@/lib/geo";

setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url).toString());

const STYLE = "https://tiles.openfreemap.org/styles/liberty";
const MARGIN = 56; // px between frame and map edge
const SRC = "tp-draw";
const WORLD: LonLat[] = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]];

export interface MapController {
  fitBox(bbox: [number, number, number, number]): void;
}

interface Props {
  aspect: number; // width / height of the printed rectangle
  /** "frame": a fixed rectangle and the map moves under it. "draw": the user clicks an outline. */
  mode: "frame" | "draw";
  /** The closed outline in draw mode (no repeated end point), or null while none is drawn. */
  outline: LonLat[] | null;
  onOutline(ring: LonLat[] | null): void;
  initialCenter: [number, number];
  initialZoom: number;
  /** [west, south, east, north]: when given, the map opens with this box in view. */
  initialBox?: [number, number, number, number] | null;
  onSelection(bounds: MercBounds): void;
  controllerRef?: React.RefObject<MapController | null>;
}

function frameRect(w: number, h: number, aspect: number) {
  const aw = Math.max(w - 2 * MARGIN, 40), ah = Math.max(h - 2 * MARGIN, 40);
  const fw = Math.min(aw, ah * aspect), fh = fw / aspect;
  return { left: (w - fw) / 2, top: (h - fh) / 2, width: fw, height: fh };
}

const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.round(m)} m`);
const sizeLabel = (b: MercBounds) => {
  const g = groundSize(b);
  return `${km(g.width)} × ${km(g.height)}`;
};

type Feature = GeoJSON.Feature<GeoJSON.Geometry, { kind: string; i?: number; first?: boolean }>;

export default function MapView(props: Props) {
  const { aspect, mode, outline, onOutline, initialCenter, initialZoom, initialBox, onSelection, controllerRef } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const aspectRef = useRef(aspect);
  const modeRef = useRef(mode);
  const outlineRef = useRef(outline);
  const onSelectionRef = useRef(onSelection);
  const onOutlineRef = useRef(onOutline);
  /** Points placed so far while drawing a new outline. */
  const draftRef = useRef<LonLat[]>([]);
  const cursorRef = useRef<LonLat | null>(null);
  /** A vertex being dragged: works on a copy of the outline until the mouse is released. */
  const dragRef = useRef<{ ring: LonLat[]; index: number } | null>(null);
  const hoverRef = useRef(false);
  const renderRef = useRef<() => void>(() => {});
  const [frame, setFrame] = useState({ left: 0, top: 0, width: 0, height: 0 });
  const [label, setLabel] = useState("");
  const [hint, setHint] = useState("");

  useEffect(() => {
    onSelectionRef.current = onSelection;
    onOutlineRef.current = onOutline;
  }, [onSelection, onOutline]);

  useEffect(() => {
    const el = containerRef.current!;
    const f0 = frameRect(el.clientWidth, el.clientHeight, aspectRef.current);
    const pad =
      modeRef.current === "frame"
        ? { left: f0.left, right: f0.left, top: f0.top, bottom: f0.top }
        : { left: MARGIN * 1.5, right: MARGIN * 1.5, top: MARGIN * 1.5, bottom: MARGIN * 1.5 };
    const map = new MlMap({
      container: el,
      style: STYLE,
      center: initialCenter,
      zoom: initialZoom,
      ...(initialBox && {
        bounds: [[initialBox[0], initialBox[1]], [initialBox[2], initialBox[3]]] as [[number, number], [number, number]],
        fitBoundsOptions: { padding: pad },
      }),
      dragRotate: false,
      pitchWithRotate: false,
      maxPitch: 0,
      attributionControl: { compact: true },
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    map.addControl(new ScaleControl({ unit: "metric" }), "bottom-left");
    mapRef.current = map;
    if (process.env.NODE_ENV === "development") Object.assign(window, { __map: map }); // console debugging
    const canvas = map.getCanvasContainer();

    // --- frame mode: the selection is whatever sits under the fixed rectangle
    const update = () => {
      if (modeRef.current !== "frame") return;
      const { clientWidth: w, clientHeight: h } = map.getContainer();
      const f = frameRect(w, h, aspectRef.current);
      setFrame(f);
      const nw = map.unproject([f.left, f.top]);
      const se = map.unproject([f.left + f.width, f.top + f.height]);
      const [x0, y1] = lonLatToMerc(nw.lng, nw.lat);
      const [x1, y0] = lonLatToMerc(se.lng, se.lat);
      const b = { x0, y0, x1, y1 };
      setLabel(sizeLabel(b));
      onSelectionRef.current(b);
    };
    map.on("move", update);
    map.on("resize", update);
    map.on("load", update);

    // --- draw mode: outline, vertices and midpoint handles live in one GeoJSON source
    const render = () => {
      const draw = modeRef.current === "draw";
      const ring = dragRef.current?.ring ?? outlineRef.current;
      const draft = draftRef.current;
      const features: Feature[] = [];
      const point = (p: LonLat, kind: string, i: number, first = false): Feature => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: p },
        properties: { kind, i, first },
      });
      if (draw && ring && ring.length >= 3) {
        const closed = [...ring, ring[0]];
        features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [WORLD, closed] }, properties: { kind: "mask" } });
        features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closed] }, properties: { kind: "area" } });
        ring.forEach((p, i) => {
          const q = ring[(i + 1) % ring.length];
          features.push(point([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], "mid", i));
        });
        ring.forEach((p, i) => features.push(point(p, "vertex", i)));
        setHint(`${sizeLabel(ringBounds(ringToMerc(ring)))} · drag points to adjust`);
      } else if (draw) {
        const line = cursorRef.current && draft.length ? [...draft, cursorRef.current] : draft;
        if (line.length >= 2) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: line }, properties: { kind: "draft" } });
        draft.forEach((p, i) => features.push(point(p, "vertex", i, i === 0 && draft.length >= 3)));
        setHint(
          draft.length === 0
            ? "Click on the map to place the first point"
            : draft.length < 3
              ? "Keep clicking to add points"
              : "Click the first point or double-click to finish",
        );
      }
      (map.getSource(SRC) as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features });
      canvas.style.cursor = !draw
        ? ""
        : dragRef.current
          ? "grabbing"
          : outlineRef.current
            ? hoverRef.current ? "move" : ""
            : "crosshair";
    };
    renderRef.current = render;

    // style.load, not load: load waits for every base-map tile, which can take seconds
    map.on("style.load", () => {
      map.addSource(SRC, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      const round = { "line-join": "round", "line-cap": "round" } as const;
      const kind = (k: string) => ["==", ["get", "kind"], k] as ["==", ["get", string], string];
      map.addLayer({ id: "tp-mask", type: "fill", source: SRC, filter: kind("mask"), paint: { "fill-color": "#0f172a", "fill-opacity": 0.38 } });
      map.addLayer({
        id: "tp-casing",
        type: "line",
        source: SRC,
        filter: ["in", ["get", "kind"], ["literal", ["area", "draft"]]],
        layout: round,
        paint: { "line-color": "#0f172a", "line-width": 4, "line-opacity": 0.35 },
      });
      map.addLayer({ id: "tp-area", type: "line", source: SRC, filter: kind("area"), layout: round, paint: { "line-color": "#ffffff", "line-width": 2 } });
      map.addLayer({
        id: "tp-draft",
        type: "line",
        source: SRC,
        filter: kind("draft"),
        layout: round,
        paint: { "line-color": "#ffffff", "line-width": 2, "line-dasharray": [2, 1.5] },
      });
      map.addLayer({
        id: "tp-mid",
        type: "circle",
        source: SRC,
        filter: kind("mid"),
        paint: { "circle-radius": 4, "circle-color": "#ffffff", "circle-opacity": 0.75, "circle-stroke-color": "#059669", "circle-stroke-width": 1 },
      });
      map.addLayer({
        id: "tp-vertex",
        type: "circle",
        source: SRC,
        filter: kind("vertex"),
        paint: {
          "circle-radius": ["case", ["get", "first"], 8, 6],
          "circle-color": ["case", ["get", "first"], "#10b981", "#ffffff"],
          "circle-stroke-color": "#059669",
          "circle-stroke-width": 2,
        },
      });
      render();
    });

    const near = (p: LonLat, at: { x: number; y: number }, px: number) => {
      const q = map.project(p);
      return Math.hypot(q.x - at.x, q.y - at.y) <= px;
    };
    const drawing = () => modeRef.current === "draw" && !outlineRef.current;
    const finish = () => {
      const d = draftRef.current;
      if (d.length < 3) return;
      draftRef.current = [];
      cursorRef.current = null;
      outlineRef.current = d; // show the closed outline right away; the prop catches up
      onOutlineRef.current(d);
      render();
    };

    map.on("click", (e) => {
      if (!drawing()) return;
      const d = draftRef.current;
      if (d.length >= 3 && near(d[0], e.point, 10)) return finish();
      if (d.length && near(d[d.length - 1], e.point, 4)) return; // second click of a double-click
      d.push([e.lngLat.lng, e.lngLat.lat]);
      render();
    });
    map.on("dblclick", (e) => {
      if (modeRef.current !== "draw") return;
      e.preventDefault();
      if (drawing()) finish();
    });

    const startDrag = (e: MapLayerMouseEvent | MapLayerTouchEvent, insert: boolean) => {
      const ring = outlineRef.current;
      const i = e.features?.[0]?.properties?.i;
      if (modeRef.current !== "draw" || !ring || dragRef.current || typeof i !== "number") return;
      if ("points" in e && e.points.length !== 1) return;
      // left button only: on macOS a right-click's contextmenu fires before mouseup, and a drag
      // started here would put the point the context menu just deleted back on release
      if (e.originalEvent instanceof MouseEvent && e.originalEvent.button !== 0) return;
      e.preventDefault(); // keeps the map from panning
      const copy = ring.slice();
      let index = i;
      if (insert) copy.splice(++index, 0, [e.lngLat.lng, e.lngLat.lat]);
      dragRef.current = { ring: copy, index };
      render();
    };
    const move = (e: { lngLat: { lng: number; lat: number } }) => {
      const drag = dragRef.current;
      if (drag) {
        drag.ring[drag.index] = [e.lngLat.lng, e.lngLat.lat];
        render();
      } else if (drawing()) {
        cursorRef.current = [e.lngLat.lng, e.lngLat.lat];
        render();
      }
    };
    const endDrag = () => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      outlineRef.current = drag.ring;
      onOutlineRef.current(drag.ring);
      render();
    };
    map.on("mousedown", "tp-vertex", (e) => startDrag(e, false));
    map.on("mousedown", "tp-mid", (e) => startDrag(e, true));
    map.on("touchstart", "tp-vertex", (e) => startDrag(e, false));
    map.on("touchstart", "tp-mid", (e) => startDrag(e, true));
    map.on("mousemove", move);
    map.on("touchmove", move);
    map.on("mouseup", endDrag);
    map.on("touchend", endDrag);
    map.on("mouseout", () => {
      cursorRef.current = null;
      if (drawing()) render();
    });
    for (const layer of ["tp-vertex", "tp-mid"]) {
      map.on("mouseenter", layer, () => { hoverRef.current = true; render(); });
      map.on("mouseleave", layer, () => { hoverRef.current = false; render(); });
    }
    map.on("contextmenu", "tp-vertex", (e) => {
      const ring = outlineRef.current;
      const i = e.features?.[0]?.properties?.i;
      if (modeRef.current !== "draw" || !ring || typeof i !== "number") return;
      e.originalEvent.preventDefault();
      if (ring.length <= 3) return;
      const next = ring.filter((_, k) => k !== i);
      outlineRef.current = next;
      onOutlineRef.current(next);
      render();
    });

    const onKey = (ev: KeyboardEvent) => {
      if (!drawing() || (ev.target as HTMLElement | null)?.closest?.("input, textarea, select")) return;
      if (ev.key === "Enter") finish();
      else if (ev.key === "Escape") draftRef.current = [];
      else if (ev.key === "Backspace") draftRef.current.pop();
      else return;
      render();
    };
    window.addEventListener("keydown", onKey);

    const ro = new ResizeObserver(() => map.resize());
    ro.observe(containerRef.current!);
    if (controllerRef) {
      controllerRef.current = {
        fitBox([w, s, e, n]) {
          const { clientWidth: cw, clientHeight: ch } = map.getContainer();
          const f = frameRect(cw, ch, aspectRef.current);
          map.fitBounds([[w, s], [e, n]], {
            padding: { left: f.left, right: f.left, top: f.top, bottom: f.top },
            maxZoom: 15,
            duration: 1200,
          });
        },
      };
    }
    return () => {
      window.removeEventListener("keydown", onKey);
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
    // map is created once; later prop changes are pushed through refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    aspectRef.current = aspect;
    mapRef.current?.fire("move");
  }, [aspect]);

  useEffect(() => {
    outlineRef.current = outline;
    if (outline) draftRef.current = [];
    renderRef.current();
  }, [outline]);

  useEffect(() => {
    modeRef.current = mode;
    const map = mapRef.current;
    if (!map) return;
    if (mode === "draw") map.doubleClickZoom.disable();
    else map.doubleClickZoom.enable();
    draftRef.current = [];
    renderRef.current();
    map.fire("move"); // frame mode reports its selection again
  }, [mode]);

  const chip = "whitespace-nowrap rounded bg-slate-900/85 px-2 py-1 text-xs font-medium text-white";
  return (
    <div className="relative h-full w-full">
      {/* inline style: maplibre-gl.css (unlayered) would override Tailwind's layered `absolute` */}
      <div ref={containerRef} style={{ position: "absolute", inset: 0 }} />
      {mode === "frame" && frame.width > 0 && (
        <div
          className="pointer-events-none absolute rounded-sm border-2 border-white"
          style={{
            left: frame.left,
            top: frame.top,
            width: frame.width,
            height: frame.height,
            boxShadow: "0 0 0 9999px rgba(15, 23, 42, 0.38)",
          }}
        >
          <span className={`absolute -top-8 left-1/2 -translate-x-1/2 ${chip}`}>{label}</span>
        </div>
      )}
      {mode === "draw" && hint && <span className={`pointer-events-none absolute left-1/2 top-16 -translate-x-1/2 ${chip}`}>{hint}</span>}
    </div>
  );
}
