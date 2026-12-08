# Feature map and data sources

The reference is [maps3d.io](https://maps3d.io/editor/3d), researched on 2026-12-08 by clicking through its editor. No account was created and nothing was paid for. This file lists what such a tool does, where each piece of data can come from, and how far terraprint has got.

**Status:** ✅ in the prototype · 🟡 next up · ⚪ later · ✖ not planned

## 1. Workflow and UX

| Feature | What it does | terraprint |
|---|---|---|
| Two-step flow | Pick an area on a 2D map, then refine it in a 3D editor with live preview | ✅ Map tab → 3D preview tab |
| Place search | Geocoder autocomplete, biased to the user's location | ✅ Nominatim search (no autocomplete yet) |
| Style presets | Modal after picking the area: terrain only / imagery / topographic / 3D printing; presets row with reset | 🟡 |
| Live preview | 3D view that updates as settings change | ✅ three.js, rebuilds ~300 ms after a change |
| Details card | Print size in mm, scale 1:N, terrain resolution, tile parts | ✅ size, scale, elevation zoom/res, feature counts |
| State in the URL | Every setting is a query parameter (versioned), so links reopen the exact model; project Open/Save | ✅ versioned query string (`v=1`, only non-defaults), Copy link button, links with `m=1` rebuild the model on open · ⚪ Open/Save |
| Undo / redo | | ⚪ |
| 2D view | Top-down render of the model's own layers, used for 2D exports (PDF/SVG/PNG) | ⚪ |
| Section view | Draw a line, get a terrain profile with cut buildings | ⚪ |
| Accuracy readout | Names the elevation dataset and its error ("3.2 m grid, within 2.6 m") | 🟡 zoom and m/px shown; dataset name per pixel needs Mapterhorn's coverage file |

## 2. Area selection

| Feature | Notes | terraprint |
|---|---|---|
| Rectangle | Corner and rotation handles; numeric width/height in km | ✅ fixed frame, aspect 1:1 / 3:2 / 2:3 / 16:9, pan and zoom to frame |
| Rotation | Rotated rectangle, "straighten for printing" on export | ⚪ |
| Circle, hexagon | Drawn centre to edge | 🟡 easy now: generate the outline and reuse the custom-outline path |
| Custom polygon | Click to add points | ✅ "Custom" shape: click points, finish on the first point / double-click / Enter; drag points, drag midpoints to add, right-click to delete; the model is cut to the outline, with straight side walls along it |
| Admin boundary pick | Country / region / county / city / neighbourhood | ⚪ needs boundary polygons (see data) |
| GeoJSON upload | Up to 10 MB | ⚪ |
| Coastline clip | Cut the model to land | ⚪ |
| Size limits | No hard limit; large areas are simplified | ✅ 50 km max; buildings ≤ 5 km; road detail drops with zoom |

## 3. Terrain

| Feature | Notes | terraprint |
|---|---|---|
| Elevation dataset picker | High-res LiDAR mix, 15 m global, 30 m global, legacy 30 m | ✅ Mapterhorn with fallback to parent tiles; ⚪ picker |
| Ground resolution | Tile zoom 6–16 | ✅ automatic from detail setting (z ≤ 17, ≤ 36 tiles) |
| Vertical exaggeration | 0–15, with Auto | ✅ 0.5–10 manual; Auto (default) aims for relief of 15% of the longest side, 8–40 mm, at 1–10× |
| Mesh simplification | TIN with error bound ("vertical resolution"), triangle count, wireframe | ⚪ Delatin-style TIN; we use a regular grid (0.35–0.8 mm cells) |
| Terrain colour bands | Solid or colour by elevation % | ⚪ fits the parts model (one part per band) |
| Flatten below sea level | | ✅ |

## 4. Map layers

| Layer | Options in the reference | terraprint |
|---|---|---|
| Buildings | Simple extrusions or LOD2 roof shapes; height from LOD2 → OSM → Google 2.5D → estimate; exaggeration 0.1–5, offset, randomness, hide small | ✅ extruded footprints with vertical walls and sharp corners on the real outline, OSM `render_height`, height boost, flat roof above mean ground; ⚪ LOD2 |
| Roads & rail | Painted or extruded and inlaid; per-class widths | ✅ raised strips, class-based widths with a printable minimum; tunnels skipped |
| Water | Surface or extruded; raised / recessed / cut-through; inlay depth | ✅ recessed (0.6 mm), lakes, rivers, ocean from the same tiles |
| Land cover | 8 classes (wood, grass, farmland, wetland, sand, ice, rock, urban), each with height and colour | 🟡 data already in the tiles (`landcover`, `landuse`, `park`) |
| Trees | Canopy height, OSM trees, forest fill; 4 styles | ⚪ |
| Contour lines | | ⚪ computed from the DEM (marching squares) |
| Cadastral parcels | Per country | ✖ |
| Imagery | Satellite or aerial drape, texture resolution | ⚪ only for GLB/OBJ or full-colour printers |

## 5. User data

| Feature | terraprint |
|---|---|
| GPX/KML track as a raised or engraved line | 🟡 rasterise like a road, own part/colour |
| Markers (pin, flag, cylinder, cube) with optional socket | ⚪ |
| Own GLB models (≤ 64 MB) | ⚪ |
| GeoJSON polygons as lines / paint / slabs | ⚪ |

## 6. Model and print settings

| Feature | Notes | terraprint |
|---|---|---|
| Print size | Largest side 10–500 mm, or set a scale 1:N | ✅ width 50–300 mm |
| Real-world scale mode | Metres in UTM / national grids, for CAD use | ⚪ |
| Base thickness | 0–100 mm | ✅ 1.5–10 mm |
| Lock model height | Cap total height 4–100 mm | ✅ "Limit total height" 10–150 mm: lowers the exaggeration so base + relief + tallest feature fits |
| Split into tiles | Fit a print bed (50–500 mm) or N×M tiles, zipped | 🟡 grid slicing is straightforward |
| Frame | Square/rounded, width/height, fused or separate tray with clearance | 🟡 |
| Text | Title, subtitle or coordinates; fonts or uploaded TTF; raised / recessed / cut | ⚪ needs glyph outlines and booleans |
| Side texture | Texture on the base walls | ✖ |

## 7. Colours and multi-material

| Feature | terraprint |
|---|---|
| Per-layer colours, print-friendly palette | ✅ colour per part |
| Each layer a separate solid body (AMS / MMU) | ✅ 3MF with base, terrain, water, roads and buildings as parts of one object. The parts share boundaries exactly, so together they rebuild the single-colour solid. Each colour part reaches 1 mm into the model |
| Bambu Studio project metadata | 🟡 filament per part pre-assigned on import |
| Painted (per-triangle) colours | ⚪ |

## 8. Export

| Format | terraprint |
|---|---|
| STL (single body) | ✅ binary, watertight |
| 3MF (multi-part, coloured) | ✅ |
| ZIP of STL per part | ✅ |
| Tiled export (ZIP) | 🟡 |
| GLB / OBJ (with imagery texture) | ⚪ |
| DXF / 3DM / SKP / IFC (CAD) | ✖ for now |
| 2D: PNG / SVG / PDF | ⚪ |
| Attribution text with every download | 🟡 |

## 9. Accounts and monetisation (reference)

- **Free:** the whole editor and preview. You pay to export.
- **Prices:** one map for about $5 one-time (no account; an emailed link to re-edit it, tied to that area); about $20/month for individuals; team plans. Paddle is the merchant of record.
- **terraprint:** ✖ for now. If needed later, use pay-per-export through a merchant of record, with the purchase tied to the area.

## Data sources

What terraprint uses now, plus the options for features not built yet.

| Data | Source | Access | Licence / terms | Used |
|---|---|---|---|---|
| Elevation, high-res | [Mapterhorn](https://mapterhorn.com): about 150 national LiDAR/DEM sets merged, Copernicus fallback | `tiles.mapterhorn.com/{z}/{x}/{y}.webp`, Terrarium, 512 px, CORS | Attribution required; licences differ per source ([list](https://mapterhorn.com/attribution)) | ✅ |
| Elevation, global fallback | [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Mapzen): SRTM, 3DEP, ETOPO1 | `s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`, z ≤ 15 | Attribution per source | was used before Mapterhorn; still a good fallback |
| Elevation, national | swissALTI3D (STAC, 0.5/2 m COG), AHN (NL), Copernicus GLO-30 COG on AWS | COG via HTTP range requests | Open government licences | in the Python scripts next door |
| Buildings, roads, water, land cover | [OpenFreeMap](https://openfreemap.org) vector tiles (OpenMapTiles schema, from OSM) | TileJSON `tiles.openfreemap.org/planet`, MVT z ≤ 14, CORS, no key | OSM data ODbL; free public service | ✅ |
| Full OSM tags | Overpass API | POST query | ODbL; public instances are rate-limited and were failing during testing | ✖ dropped from the prototype |
| More building footprints and heights | [Overture Maps](https://overturemaps.org) buildings (OSM, Microsoft, Google, Esri), Google Open Buildings 2.5D | GeoParquet on S3/Azure, or self-built PMTiles | ODbL / CDLA (check per theme) | ⚪ |
| LOD2 buildings (roof shapes) | 3DBAG (NL), swissBUILDINGS3D (CH), German state LoD2, PLATEAU (JP) | OGC 3D Tiles / CityJSON | Open data | ⚪ |
| Tree canopy height | Meta / WRI global canopy height (1 m) | Cloud-optimised rasters | CC BY 4.0 | ⚪ |
| Land cover | OpenMapTiles `landcover` / `landuse`; ESA WorldCover 10 m | In the vector tiles already; COGs | ODbL; CC BY 4.0 | 🟡 |
| Imagery | EOX Sentinel-2 cloudless (10 m), PDOK luchtfoto (NL), basemap.at (AT) | WMTS / XYZ | Check per year and provider (newer s2cloudless is non-commercial) | ⚪ |
| Geocoding | Nominatim | Proxied through `/api/geocode` with a User-Agent | ODbL; max 1 request/s; no heavy production use | ✅ |
| Geocoding, production | Photon (self-hostable), Stadia Maps, MapTiler | REST | Paid or self-hosted | ⚪ |
| Admin boundaries | Overture `divisions`; OSM boundaries via Nominatim `polygon_geojson` | GeoParquet / REST | ODbL | ⚪ |
| Base map | OpenFreeMap "liberty" style | Style URL | ODbL data, free service | ✅ |
| Fonts for text | Google Fonts (OFL) + opentype.js glyph outlines | npm / static | OFL | ⚪ |

## How the prototype builds a model

1. **Selection.** For a rectangle, the map keeps the frame fixed and the user pans and zooms. The frame corners give Web Mercator bounds, so the printed rectangle matches the map exactly. A custom outline uses its bounding box. True ground size = Mercator size × cos(latitude).
2. **Grid.** `widthMm / cellMm` columns; rows follow the aspect ratio. Detail is 0.8, 0.5 or 0.35 mm per cell. With a custom outline, only cells whose centre lies inside it are kept, and the relief (for Auto exaggeration) is measured inside it only.
3. **Elevation.** The loader picks the Mapterhorn zoom whose pixels match the cell size (within the tile budget). A missing tile falls back to its nearest ancestor, upsampled. The grid corners are sampled bilinearly.
4. **Features.** OpenFreeMap tiles at the highest zoom that fits 64 tiles. Building multipolygons are split into single buildings. Polygons and buffered lines are rasterised onto the grid, so each cell gets one class: land, water, road or building. Where footprints overlap, the taller building wins.
5. **Straight edges.** Rasterising alone gives stair-stepped edges, one cell per step. So each grid corner where different classes (or different buildings) meet moves onto the nearest point of the real shape, by at most 0.75 cell. The order is the custom outline, then building footprints, road edges (centreline ± half width), then shorelines. Sharp corners of a shape (building corners, outline points) pull the nearest suitable grid corner exactly onto them. A guard undoes any move that would fold a cell, and each cell takes the diagonal that gives the best-shaped triangles. Terrain is sampled again at the moved corners.
6. **Surface.** Each cell is a column. Its top is the terrain `T` for land, below `T` for water, above `T` for roads, or a flat roof for a building: its height (with the boost) above the mean ground under it, and always clear of the highest ground and roads under it. Where neighbouring tops differ, the mesh gets a vertical wall, so buildings, roads and water have straight, upright sides.
7. **Meshes.**
   - The STL is one closed solid. With a custom outline, its side walls follow the outline.
   - The 3MF is a base slab (0 → `T −` colour depth) plus one solid part per class, from there up to the surface.
   - At each corner, vertices are split by which of the surrounding columns touch them, so no edge is shared by more than two faces, even where two buildings meet only at a corner. Those copies are pulled 0.01 mm into their own cells: an STL has no shared vertices, so a slicer merges vertices by position, and copies on the same spot would merge back into a non-manifold edge.
   - The flat bottom is a few large triangles (earcut) instead of two per cell.
   - Unit tests (random synthetic grids and a rotated building) and a dev-mode browser check (real Utrecht and Zermatt data) confirm that every part has zero bad edges, also after an STL round trip (vertices merged by position, as a slicer does), that the parts' volumes add up to the single body, and that building walls lie on the real footprint.

## Suggested roadmap

1. **Make it nicer to use:** ~~state in the URL, Auto exaggeration, model-height lock, custom outline, straight edges~~ (done), circle and hexagon shapes, mesh building in a Web Worker with progress, a land cover / forest layer, GPX tracks.
2. **Print features:** split into tiles for the print bed, a frame with a title (manifold-3d WASM for the booleans), Bambu Studio 3MF metadata, attribution file in exports.
3. **Fidelity:** TIN simplification (Delatin), LOD2 buildings for NL/CH/DE, building heights from Overture, contour lines.
4. **Product:** accounts, saved projects, pay-per-export.
