# terraprint

Frame any place on a map and export a 3D-printable model of it, with terrain, buildings, roads and water. You can export one solid STL or a multi-colour 3MF for AMS/MMU printers.

This is an early prototype. [docs/feature-map.md](docs/feature-map.md) lists the full feature set we are aiming for, where each piece of data comes from, and the roadmap.

## Run it

Requires [Bun](https://bun.sh) 1.3+.

```bash
bun install
bun run dev        # http://localhost:3000 (Next.js on the Bun runtime)
bun test           # mesh/model tests
bun run typecheck
bun run lint
```

## How it works

Everything runs in the browser except place search.

| Step | Code | Data |
|---|---|---|
| Pick an area | `src/components/MapView.tsx` (MapLibre GL) | OpenFreeMap base map |
| Elevation | `src/lib/dem.ts` | [Mapterhorn](https://mapterhorn.com) terrain tiles |
| Buildings, roads, water | `src/lib/features.ts` | OpenFreeMap vector tiles (OpenStreetMap) |
| Rasterise and build meshes | `src/lib/raster.ts`, `src/lib/model.ts`, `src/lib/mesh.ts` | — |
| Preview | `src/components/Preview3D.tsx` (three.js) | — |
| Export STL / 3MF / ZIP | `src/lib/export.ts` (fflate) | — |
| Place search | `src/app/api/geocode/route.ts` | Nominatim |
| Shareable links | `src/lib/urlState.ts` | — |

The model is built on a regular grid of 0.35–0.8 mm cells. Where buildings, roads, water and the outline meet, the grid corners move onto the real map shapes, so edges are straight and buildings get vertical walls and sharp corners. The single-colour STL is one closed block. The 3MF splits that same block into a base and one solid part each for terrain, water, roads and buildings. The parts fit together exactly, so you can give each one its own filament in the slicer.

Pick a rectangle shape and pan the map under the frame, or choose **Custom** and click your own outline on the map. The model is then cut to that outline.

The address bar always holds the current area and settings, so a copied link reopens the same view, and rebuilds the same model if one was generated. Vertical exaggeration is automatic by default: it aims for a relief of about 15% of the model's longest side. "Limit total height" lowers it so the whole model fits under a chosen height.

## Attribution

- Elevation © [Mapterhorn](https://mapterhorn.com/attribution) and its sources.
- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, served by [OpenFreeMap](https://openfreemap.org) using the OpenMapTiles schema.
