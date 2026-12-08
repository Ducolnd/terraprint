"use client";

import { Map as MlMap, NavigationControl, ScaleControl, setWorkerUrl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import { type MercBounds, groundSize, lonLatToMerc } from "@/lib/geo";

setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url).toString());

const STYLE = "https://tiles.openfreemap.org/styles/liberty";
const MARGIN = 56; // px between frame and map edge

export interface MapController {
  fitBox(bbox: [number, number, number, number]): void;
}

interface Props {
  aspect: number; // width / height of the printed rectangle
  initialCenter: [number, number];
  initialZoom: number;
  /** [west, south, east, north]: when given, the map opens with this box filling the frame. */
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

export default function MapView({ aspect, initialCenter, initialZoom, initialBox, onSelection, controllerRef }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const aspectRef = useRef(aspect);
  const onSelectionRef = useRef(onSelection);
  const [frame, setFrame] = useState({ left: 0, top: 0, width: 0, height: 0 });
  const [label, setLabel] = useState("");

  useEffect(() => {
    onSelectionRef.current = onSelection;
  }, [onSelection]);

  useEffect(() => {
    const el = containerRef.current!;
    const f0 = frameRect(el.clientWidth, el.clientHeight, aspectRef.current);
    const map = new MlMap({
      container: el,
      style: STYLE,
      center: initialCenter,
      zoom: initialZoom,
      ...(initialBox && {
        bounds: [[initialBox[0], initialBox[1]], [initialBox[2], initialBox[3]]] as [[number, number], [number, number]],
        fitBoundsOptions: { padding: { left: f0.left, right: f0.left, top: f0.top, bottom: f0.top } },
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

    const update = () => {
      const { clientWidth: w, clientHeight: h } = map.getContainer();
      const f = frameRect(w, h, aspectRef.current);
      setFrame(f);
      const nw = map.unproject([f.left, f.top]);
      const se = map.unproject([f.left + f.width, f.top + f.height]);
      const [x0, y1] = lonLatToMerc(nw.lng, nw.lat);
      const [x1, y0] = lonLatToMerc(se.lng, se.lat);
      const b = { x0, y0, x1, y1 };
      const g = groundSize(b);
      setLabel(`${km(g.width)} × ${km(g.height)}`);
      onSelectionRef.current(b);
    };
    map.on("move", update);
    map.on("resize", update);
    map.on("load", update);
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
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
    // map is created once; later prop changes are pushed through refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    aspectRef.current = aspect;
    const map = mapRef.current;
    if (map) map.fire("move");
  }, [aspect]);

  return (
    <div className="relative h-full w-full">
      {/* inline style: maplibre-gl.css (unlayered) would override Tailwind's layered `absolute` */}
      <div ref={containerRef} style={{ position: "absolute", inset: 0 }} />
      {frame.width > 0 && (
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
          <span className="absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-slate-900/85 px-2 py-1 text-xs font-medium text-white">
            {label}
          </span>
        </div>
      )}
    </div>
  );
}
