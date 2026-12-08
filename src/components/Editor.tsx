"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sampleElevation } from "@/lib/dem";
import { type FeatureRequest, type Features, fetchFeatures } from "@/lib/features";
import { download, to3mf, toBinaryStl, toStlZip } from "@/lib/export";
import { type LonLat, type MercBounds, type MercRing, boundsToLonLatBox, groundSize, mercToLonLat, ringBounds, ringToMerc } from "@/lib/geo";
import { badEdges, triangleCount, volume } from "@/lib/mesh";
import { AUTO_RELIEF, buildModel, gridFor, type ModelResult, type ModelSettings, type PartId } from "@/lib/model";
import { type ColorKey, decodeState, encodeState } from "@/lib/urlState";
import MapView, { type MapController } from "./MapView";
import Preview3D from "./Preview3D";

const SHAPES = [
  { label: "1:1", aspect: 1, custom: false },
  { label: "3:2", aspect: 3 / 2, custom: false },
  { label: "2:3", aspect: 2 / 3, custom: false },
  { label: "16:9", aspect: 16 / 9, custom: false },
  { label: "Custom", aspect: 1, custom: true },
];
const DETAIL = [
  { label: "Draft", cellMm: 0.8 },
  { label: "Normal", cellMm: 0.5 },
  { label: "Fine", cellMm: 0.35 },
];
/** Longest side of the selection, in km, up to which each layer is fetched. */
const LIMITS = { area: 50, buildings: 5, roads: 25, minorRoads: 8, water: 50 };
const DEFAULT_COLORS: Record<ColorKey, string> = {
  terrain: "#a9b58f",
  water: "#4f8fc0",
  roads: "#404040",
  buildings: "#f4f0e8",
};
const PART_LABEL: Record<PartId, string> = {
  base: "Base",
  terrain: "Terrain",
  water: "Water",
  roads: "Roads",
  buildings: "Buildings",
};

type Status = { kind: "idle" } | { kind: "busy"; msg: string } | { kind: "error"; msg: string };

/** What gets modelled: a rectangle, or the bounding box of a drawn outline plus the outline. */
interface Area {
  bounds: MercBounds;
  outline: MercRing | null;
}

interface Generated {
  result: ModelResult;
  area: Area;
  demZoom: number;
  demMinZoom: number;
  demRes: number;
  warning: string | null;
}

interface SearchResult { name: string; lon: number; lat: number; bbox: [number, number, number, number] }

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
/** Equal up to link rounding (6 decimals) and map-fit jitter. */
const sameBounds = (a: MercBounds | null, b: MercBounds | null) => {
  if (!a || !b) return false;
  const tol = (a.x1 - a.x0) * 2e-4;
  return Math.abs(a.x0 - b.x0) < tol && Math.abs(a.x1 - b.x1) < tol && Math.abs(a.y0 - b.y0) < tol && Math.abs(a.y1 - b.y1) < tol;
};
const sameRing = (a: MercRing | null, b: MercRing | null) =>
  a === b || (!!a && !!b && a.length === b.length && a.every(([x, y], k) => x === b[k][0] && y === b[k][1]));
const sameArea = (a: Area | null, b: Area | null) =>
  !!a && !!b && sameBounds(a.bounds, b.bounds) && sameRing(a.outline, b.outline);
const URL_DEFAULTS = { shape: 0, shapes: SHAPES.length, colors: DEFAULT_COLORS };
const DEFAULT_MAX_HEIGHT = 40;

function availability(b: MercBounds | null) {
  const longest = b ? Math.max(groundSize(b).width, groundSize(b).height) / 1000 : 0;
  return {
    longest,
    area: longest <= LIMITS.area,
    buildings: longest <= LIMITS.buildings,
    roads: longest <= LIMITS.roads,
    majorRoadsOnly: longest > LIMITS.minorRoads,
    water: longest <= LIMITS.water,
  };
}

export default function Editor() {
  const [selection, setSelection] = useState<MercBounds | null>(null);
  // The editor only renders in the browser (ssr: false), so the link can be read on first render.
  const [initial] = useState(() => {
    const st = decodeState(window.location.search, URL_DEFAULTS);
    // a custom shape can only be rebuilt from its outline
    return { ...st, model: st.model && (!SHAPES[st.shape].custom || !!st.outline) };
  });
  const [shape, setShape] = useState(initial.shape);
  const [outline, setOutline] = useState<LonLat[] | null>(initial.outline);
  const [settings, setSettings] = useState<ModelSettings>(initial.settings);
  const [colors, setColors] = useState(initial.colors);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [generated, setGenerated] = useState<Generated | null>(null);
  const [tab, setTab] = useState<"map" | "preview">("map");
  const [placeName, setPlaceName] = useState(initial.box ? initial.place : "Zermatt");
  const [copied, setCopied] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);

  const mapCtl = useRef<MapController | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const demCache = useRef<{ key: string; elevation: Float32Array; zoom: number; minZoomUsed: number; resolution: number } | null>(null);
  const featureCache = useRef<{ key: string; req: FeatureRequest; data: Features } | null>(null);
  /** True while a link with m=1 is being regenerated, so the URL keeps saying so. */
  const restoringRef = useRef(initial.model);

  const custom = SHAPES[shape].custom;
  const area = useMemo<Area | null>(() => {
    if (!custom) return selection && { bounds: selection, outline: null };
    if (!outline) return null;
    const ring = ringToMerc(outline);
    return { bounds: ringBounds(ring), outline: ring };
  }, [custom, outline, selection]);
  const avail = availability(area?.bounds ?? null);
  const set = <K extends keyof ModelSettings>(k: K, v: ModelSettings[K]) => setSettings((s) => ({ ...s, [k]: v }));

  const generate = useCallback(
    async (area: Area, s: ModelSettings) => {
      const b = area.bounds;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const a = availability(b);
      if (!a.area) {
        setStatus({ kind: "error", msg: `Area too large: max ${LIMITS.area} km per side. Zoom in on the map.` });
        return;
      }
      const g = gridFor(b, s);
      const size = groundSize(b);
      const req: FeatureRequest = {
        buildings: s.buildings && a.buildings,
        roads: s.roads && a.roads,
        water: s.water && a.water,
      };
      const boundsKey = `${b.x0},${b.y0},${b.x1},${b.y1}`;
      const demKey = `${boundsKey}|${g.nx}x${g.ny}`;
      let warning: string | null = null;
      try {
        setStatus({ kind: "busy", msg: "Fetching elevation and map data…" });
        const demP =
          demCache.current?.key === demKey
            ? Promise.resolve(demCache.current)
            : sampleElevation(b, g.nx, g.ny, size.width / g.nx, ac.signal).then((d) => (demCache.current = { key: demKey, ...d }));
        // Reuse fetched tiles when the area is the same and they already contain every layer we need.
        const c = featureCache.current;
        const cacheHit =
          c?.key === boundsKey && (c.req.buildings || !req.buildings) && (c.req.roads || !req.roads) && (c.req.water || !req.water);
        const featuresP: Promise<Features | null> =
          !req.buildings && !req.roads && !req.water
            ? Promise.resolve(null)
            : cacheHit
              ? Promise.resolve(c.data)
              : fetchFeatures(b, req, ac.signal)
                  .then((data) => { featureCache.current = { key: boundsKey, req, data }; return data; })
                  .catch((err: Error) => {
                    if (ac.signal.aborted) throw err;
                    warning = `Map features unavailable (${err.message}); terrain only.`;
                    return null;
                  });
        const [dem, features] = await Promise.all([demP, featuresP]);
        if (ac.signal.aborted) return;
        setStatus({ kind: "busy", msg: "Building mesh…" });
        await nextFrame();
        const result = buildModel(b, dem.elevation, features, { ...s, buildings: req.buildings, roads: req.roads, water: req.water }, area.outline);
        if (ac.signal.aborted) return;
        setGenerated({ result, area, demZoom: dem.zoom, demMinZoom: dem.minZoomUsed, demRes: dem.resolution, warning });
        if (process.env.NODE_ENV === "development") {
          // dev-only hook for checking real-data meshes from the browser console
          Object.assign(window, { __terraprint: { result, badEdges, volume, to3mf, toBinaryStl } });
        }
        setTab("preview");
        setStatus({ kind: "idle" });
        restoringRef.current = false;
      } catch (err) {
        if (ac.signal.aborted) return;
        restoringRef.current = false;
        setStatus({ kind: "error", msg: (err as Error).message });
      }
    },
    [],
  );

  // Live update: once a model exists, setting changes rebuild it for the same area.
  const generatedArea = generated?.area ?? null;
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) { firstRun.current = false; return; }
    if (!generatedArea) return;
    const t = setTimeout(() => generate(generatedArea, settings), 300);
    return () => clearTimeout(t);
    // only settings changes should trigger this, not a new model
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  // Reopening a link that had a model: rebuild it once the map has framed the link's box (or
  // straight away for an outline). Using the frame, not the raw box, keeps model and selection
  // identical even when a hand-written box has a different aspect ratio than the chosen shape.
  const restored = useRef(false);
  useEffect(() => {
    if (!initial.model || restored.current || !area) return;
    const a = area;
    const t = setTimeout(() => {
      restored.current = true;
      generate(a, initial.settings);
    }, 0);
    return () => clearTimeout(t);
  }, [initial, area, generate]);

  // Keep the address bar in sync, so the current state can be shared or bookmarked.
  useEffect(() => {
    const t = setTimeout(() => {
      const qs = encodeState(
        {
          box: custom && outline ? null : selection ? boundsToLonLatBox(selection) : initial.box,
          outline: custom ? outline : null,
          shape,
          place: placeName,
          settings,
          colors,
          model: restoringRef.current || (!!generated && sameArea(generated.area, area)),
        },
        URL_DEFAULTS,
      );
      const url = `${window.location.pathname}?${qs}`;
      if (url !== window.location.pathname + window.location.search) window.history.replaceState(null, "", url);
    }, 400);
    return () => clearTimeout(t);
  }, [selection, custom, outline, area, shape, placeName, settings, colors, generated, status.kind, initial.box]);

  const copyLink = async () => {
    await navigator.clipboard.writeText(window.location.href);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    const res = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`);
    const json = (await res.json()) as { results: SearchResult[] };
    setResults(json.results ?? []);
  };

  const pick = (r: SearchResult) => {
    setPlaceName(r.name.split(",")[0]);
    setResults([]);
    setQuery(r.name.split(",")[0]);
    setTab("map");
    if (custom) setOutline(null); // a new place needs a new outline
    mapCtl.current?.fitBox(r.bbox);
  };

  const fileBase = () => {
    const slug = placeName.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (slug) return `terraprint-${slug}`;
    const b = generated!.area.bounds;
    const [lon, lat] = mercToLonLat((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
    return `terraprint-${lat.toFixed(3)}_${lon.toFixed(3)}`;
  };
  const named = () =>
    generated!.result.parts.map((p) => ({ name: PART_LABEL[p.id], color: colors[p.id === "base" ? "terrain" : p.id], mesh: p.mesh }));

  const r = generated?.result;
  const busy = status.kind === "busy";
  const stale = !!generated && !sameArea(generated.area, area);
  const previewColors = { ...colors, base: colors.terrain };

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-slate-100 text-slate-900">
      <aside className="flex w-[340px] shrink-0 flex-col border-r border-slate-200 bg-white">
        <header className="border-b border-slate-200 px-5 py-4">
          <h1 className="text-lg font-semibold tracking-tight">
            terra<span className="text-emerald-600">print</span>
          </h1>
          <p className="text-xs text-slate-500">Frame a place on the map, get a 3D-printable model.</p>
        </header>

        <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
          <Section title="Place">
            <form onSubmit={search} className="flex gap-2">
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search a town, mountain, lake…"
                className="min-w-0 flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm outline-none focus:border-emerald-500"
              />
              <button className="rounded-md bg-slate-900 px-3 text-sm text-white hover:bg-slate-700">Go</button>
            </form>
            {results.length > 0 && (
              <ul className="mt-2 divide-y divide-slate-100 rounded-md border border-slate-200 text-sm">
                {results.map((res) => (
                  <li key={`${res.lat},${res.lon},${res.name}`}>
                    <button onClick={() => pick(res)} className="w-full px-3 py-2 text-left hover:bg-slate-50">
                      {res.name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Area" hint={custom ? "Draw your own outline on the map." : "Pan and zoom the map to frame your area."}>
            <Segmented
              options={SHAPES.map((s) => s.label)}
              value={shape}
              onChange={(i) => {
                setShape(i);
                setTab("map");
              }}
            />
            {custom && (
              <div className="mt-2 rounded-md bg-slate-50 px-3 py-2 text-[11px] leading-4 text-slate-600">
                {outline ? (
                  <div className="flex items-start justify-between gap-3">
                    <p>Drag a point to move it, drag a midpoint to add one, right-click a point to delete it.</p>
                    <button
                      onClick={() => setOutline(null)}
                      className="shrink-0 rounded border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700 hover:border-slate-400"
                    >
                      Redraw
                    </button>
                  </div>
                ) : (
                  <p>
                    Click on the map to place points. Click the first point, double-click or press Enter to finish.
                    Backspace removes the last point, Esc starts over.
                  </p>
                )}
              </div>
            )}
            <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
              <Badge ok={avail.buildings}>Buildings ≤ {LIMITS.buildings} km</Badge>
              <Badge ok={avail.roads}>{avail.majorRoadsOnly ? "Major roads only" : "All roads"}</Badge>
              <Badge ok={avail.area}>Max {LIMITS.area} km</Badge>
            </div>
          </Section>

          <Section title="Print size">
            <Slider label="Width" unit="mm" min={50} max={300} step={5} value={settings.widthMm} onChange={(v) => set("widthMm", v)} />
            <Slider label="Base thickness" unit="mm" min={1.5} max={10} step={0.5} value={settings.baseMm} onChange={(v) => set("baseMm", v)} />
            <div className="mt-3">
              <Label>Detail</Label>
              <Segmented
                options={DETAIL.map((d) => `${d.label} · ${d.cellMm}mm`)}
                value={DETAIL.findIndex((d) => d.cellMm === settings.cellMm)}
                onChange={(i) => set("cellMm", DETAIL[i].cellMm)}
              />
            </div>
          </Section>

          <Section title="Terrain">
            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700">Vertical exaggeration</span>
                <span className="flex items-center gap-3">
                  <label className="flex items-center gap-1 text-slate-600">
                    <input
                      type="checkbox"
                      checked={settings.autoExaggeration}
                      onChange={(e) => {
                        const auto = e.target.checked;
                        // switching to manual starts from the value Auto picked, so the model doesn't jump
                        const last = r ? Math.min(Math.max(Math.round(r.exaggeration * 10) / 10, 0.5), 10) : settings.exaggeration;
                        setSettings((s) => ({ ...s, autoExaggeration: auto, exaggeration: auto ? s.exaggeration : last }));
                      }}
                      className="accent-emerald-600"
                    />
                    Auto
                  </label>
                  <span className="w-10 text-right tabular-nums text-slate-500">
                    {settings.autoExaggeration ? (r ? `${r.exaggeration.toFixed(1)}×` : "—") : `${settings.exaggeration}×`}
                  </span>
                </span>
              </div>
              <input
                type="range"
                min={0.5}
                max={10}
                step={0.1}
                disabled={settings.autoExaggeration}
                value={settings.autoExaggeration && r ? Math.min(Math.max(r.exaggeration, 0.5), 10) : settings.exaggeration}
                onChange={(e) => set("exaggeration", Number(e.target.value))}
                className="w-full accent-emerald-600 disabled:opacity-50"
              />
              {settings.autoExaggeration && (
                <p className="text-[11px] text-slate-500">
                  Aims for {Math.round(AUTO_RELIEF.ratio * 100)}% of the longest side in relief, never below true scale.
                </p>
              )}
            </div>
            <Toggle
              label="Limit total height"
              checked={settings.maxHeightMm > 0}
              onChange={(v) => set("maxHeightMm", v ? DEFAULT_MAX_HEIGHT : 0)}
            />
            {settings.maxHeightMm > 0 && (
              <Slider label="Max height" unit="mm" min={10} max={150} step={1} value={settings.maxHeightMm} onChange={(v) => set("maxHeightMm", v)} />
            )}
            <Toggle label="Flatten below sea level" checked={settings.flattenBelowSea} onChange={(v) => set("flattenBelowSea", v)} />
            <ColorRow label="Terrain colour" value={colors.terrain} onChange={(v) => setColors((c) => ({ ...c, terrain: v }))} />
          </Section>

          <Section title="Layers">
            <LayerRow
              label="Buildings"
              checked={settings.buildings}
              disabled={!avail.buildings}
              onToggle={(v) => set("buildings", v)}
              color={colors.buildings}
              onColor={(v) => setColors((c) => ({ ...c, buildings: v }))}
            />
            {settings.buildings && (
              <Slider label="Building height boost" unit="×" min={1} max={5} step={0.25} value={settings.buildingExaggeration} onChange={(v) => set("buildingExaggeration", v)} />
            )}
            <LayerRow
              label="Roads & rail"
              checked={settings.roads}
              disabled={!avail.roads}
              onToggle={(v) => set("roads", v)}
              color={colors.roads}
              onColor={(v) => setColors((c) => ({ ...c, roads: v }))}
            />
            <LayerRow
              label="Water"
              checked={settings.water}
              disabled={!avail.water}
              onToggle={(v) => set("water", v)}
              color={colors.water}
              onColor={(v) => setColors((c) => ({ ...c, water: v }))}
            />
          </Section>
        </div>

        <footer className="space-y-3 border-t border-slate-200 px-5 py-4">
          <button
            disabled={!area || busy}
            onClick={() => area && generate(area, settings)}
            className="w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {busy ? status.msg : !area && custom ? "Draw an area on the map first" : generated ? "Regenerate from map selection" : "Generate 3D model"}
          </button>
          {status.kind === "error" && <p className="text-xs text-red-600">{status.msg}</p>}
          {generated?.warning && <p className="text-xs text-amber-700">{generated.warning}</p>}
          {r && (
            <div className="grid grid-cols-3 gap-2">
              <ExportButton label="STL" sub="single colour" onClick={() => download(toBinaryStl([r.combined], placeName), `${fileBase()}.stl`, "model/stl")} />
              <ExportButton label="3MF" sub="multi-colour" onClick={() => download(to3mf(named(), placeName || "terraprint"), `${fileBase()}.3mf`, "model/3mf")} />
              <ExportButton label="ZIP" sub="STL per part" onClick={() => download(toStlZip(named()), `${fileBase()}-parts.zip`, "application/zip")} />
            </div>
          )}
        </footer>
      </aside>

      <main className="relative flex-1 overflow-hidden">
        <div className="absolute left-4 top-4 z-10 flex rounded-lg bg-white p-1 shadow-md">
          <TabButton active={tab === "map"} onClick={() => setTab("map")}>Map</TabButton>
          <TabButton active={tab === "preview"} disabled={!generated} onClick={() => setTab("preview")}>3D preview</TabButton>
          <span className="mx-1 w-px bg-slate-200" />
          <button onClick={copyLink} className="rounded-md px-3 py-1.5 text-sm font-medium text-slate-600 hover:text-slate-900">
            {copied ? "Copied!" : "Copy link"}
          </button>
        </div>

        <div className={tab === "map" ? "absolute inset-0" : "invisible absolute inset-0"}>
          <MapView
            aspect={SHAPES[shape].aspect}
            mode={custom ? "draw" : "frame"}
            outline={outline}
            onOutline={setOutline}
            initialCenter={[7.7491, 46.0207]}
            initialZoom={13.4}
            initialBox={initial.outline ? boundsToLonLatBox(ringBounds(ringToMerc(initial.outline))) : initial.box}
            onSelection={setSelection}
            controllerRef={mapCtl}
          />
        </div>

        {generated && r && (
          <div className={tab === "preview" ? "absolute inset-0" : "invisible absolute inset-0"}>
            <Preview3D model={r} colors={previewColors} />
            <div className="absolute bottom-4 left-4 rounded-lg bg-white/90 px-4 py-3 text-xs leading-5 text-slate-600 shadow-md backdrop-blur">
              <div className="font-medium text-slate-900">
                {r.grid.widthMm.toFixed(0)} × {r.grid.heightMm.toFixed(0)} × {r.maxZ.toFixed(1)} mm
              </div>
              <div>Scale 1:{Math.round(1000 / r.mmPerM).toLocaleString()} · elevation {Math.round(r.elevationRange[0])}–{Math.round(r.elevationRange[1])} m</div>
              <div>
                Exaggeration {r.exaggeration.toFixed(2)}× ({settings.autoExaggeration ? "auto" : "manual"}
                {r.heightLimited ? `, capped at ${settings.maxHeightMm} mm` : ""})
              </div>
              <div>
                {(triangleCount(r.combined) / 1000).toFixed(0)}k triangles · elevation z{generated.demZoom} (~{generated.demRes.toFixed(1)} m/px)
                {generated.demMinZoom < generated.demZoom && ` · some areas only z${generated.demMinZoom}`}
              </div>
              <div>
                {r.counts.buildings} buildings · {r.counts.roads} roads · {r.counts.waterAreas + r.counts.waterLines} water features
              </div>
              <div className="mt-1 text-[10px] text-slate-400">
                Elevation © <a className="underline" href="https://mapterhorn.com/attribution" target="_blank" rel="noreferrer">Mapterhorn</a> · Features ©{" "}
                <a className="underline" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors via OpenFreeMap
              </div>
            </div>
            {stale && (
              <div className="absolute right-4 top-4 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 shadow">
                Map selection changed since this model was generated.
              </div>
            )}
            {busy && (
              <div className="absolute right-4 bottom-4 rounded-lg bg-slate-900/85 px-3 py-2 text-xs text-white">{status.msg}</div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">{title}</h2>
      {hint && <p className="-mt-1 mb-2 text-xs text-slate-500">{hint}</p>}
      {children}
    </section>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return <div className="mb-1 text-xs font-medium text-slate-700">{children}</div>;
}

function Slider(props: { label: string; unit: string; min: number; max: number; step: number; value: number; onChange(v: number): void }) {
  const { label, unit, min, max, step, value, onChange } = props;
  return (
    <label className="mt-3 block first:mt-0">
      <div className="mb-1 flex justify-between text-xs">
        <span className="font-medium text-slate-700">{label}</span>
        <span className="tabular-nums text-slate-500">
          {value}
          {unit === "×" ? "×" : ` ${unit}`}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-emerald-600"
      />
    </label>
  );
}

function Segmented({ options, value, onChange }: { options: string[]; value: number; onChange(i: number): void }) {
  return (
    <div className="flex rounded-md bg-slate-100 p-0.5">
      {options.map((o, i) => (
        <button
          key={o}
          onClick={() => onChange(i)}
          className={`flex-1 rounded px-2 py-1.5 text-xs font-medium ${i === value ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-800"}`}
        >
          {o}
        </button>
      ))}
    </div>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange(v: boolean): void }) {
  return (
    <label className="mt-3 flex items-center gap-2 text-xs font-medium text-slate-700">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="accent-emerald-600" />
      {label}
    </label>
  );
}

function ColorRow({ label, value, onChange }: { label: string; value: string; onChange(v: string): void }) {
  return (
    <label className="mt-3 flex items-center justify-between text-xs font-medium text-slate-700">
      {label}
      <input type="color" value={value} onChange={(e) => onChange(e.target.value)} className="h-6 w-10 cursor-pointer rounded border border-slate-300" />
    </label>
  );
}

function LayerRow(props: { label: string; checked: boolean; disabled: boolean; onToggle(v: boolean): void; color: string; onColor(v: string): void }) {
  const { label, checked, disabled, onToggle, color, onColor } = props;
  return (
    <div className={`mt-3 flex items-center justify-between first:mt-0 ${disabled ? "opacity-50" : ""}`}>
      <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
        <input type="checkbox" checked={checked && !disabled} disabled={disabled} onChange={(e) => onToggle(e.target.checked)} className="accent-emerald-600" />
        {label}
        {disabled && <span className="text-[11px] font-normal text-slate-500">area too large</span>}
      </label>
      <input type="color" value={color} onChange={(e) => onColor(e.target.value)} className="h-6 w-10 cursor-pointer rounded border border-slate-300" />
    </div>
  );
}

function Badge({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <span className={`rounded-full px-2 py-0.5 ${ok ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-400 line-through"}`}>{children}</span>
  );
}

function TabButton({ active, disabled, onClick, children }: { active: boolean; disabled?: boolean; onClick(): void; children: React.ReactNode }) {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      className={`rounded-md px-3 py-1.5 text-sm font-medium ${active ? "bg-slate-900 text-white" : "text-slate-600 hover:text-slate-900"} disabled:opacity-40`}
    >
      {children}
    </button>
  );
}

function ExportButton({ label, sub, onClick }: { label: string; sub: string; onClick(): void }) {
  return (
    <button onClick={onClick} className="rounded-lg border border-slate-300 px-2 py-2 text-center hover:border-emerald-500 hover:bg-emerald-50">
      <div className="text-sm font-semibold">{label}</div>
      <div className="text-[10px] text-slate-500">{sub}</div>
    </button>
  );
}
