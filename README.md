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

The model is a heightfield on a regular grid, with 0.35–0.8 mm cells. The single-colour STL is one closed block. The 3MF splits that same block into a base and one solid part each for terrain, water, roads and buildings. The parts fit together exactly, so you can give each one its own filament in the slicer.

## Attribution

- Elevation © [Mapterhorn](https://mapterhorn.com/attribution) and its sources.
- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, served by [OpenFreeMap](https://openfreemap.org) using the OpenMapTiles schema.
