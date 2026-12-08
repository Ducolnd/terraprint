/** Elevation from Mapterhorn (https://mapterhorn.com): open terrain tiles that merge ~150 national
 * LiDAR/DEM datasets with global Copernicus-based coverage. Terrarium-encoded 512 px WebP, CORS
 * enabled, no key. Depth varies by place (z17 in Switzerland, z12 in parts of Africa, nothing over
 * open ocean), so a missing tile falls back to its nearest ancestor, upsampled; no data at all = 0 m. */

import { MERC_MAX, type MercBounds, groundScale } from "./geo";

const URL_TEMPLATE = "https://tiles.mapterhorn.com/{z}/{x}/{y}.webp";
const TILE = 512;
const MAX_ZOOM = 17;
const MAX_TILES = 36;
const MAX_FALLBACK_LEVELS = 8;

export interface DemResult {
  /** Elevation in metres at every grid corner, row 0 = north, (nx+1)*(ny+1). */
  elevation: Float32Array;
  zoom: number;
  /** Lowest zoom actually used after fallbacks (equals `zoom` when all tiles existed). */
  minZoomUsed: number;
  tiles: number;
  /** Ground metres per DEM pixel at the requested zoom. */
  resolution: number;
}

function mercToPixel(x: number, y: number, z: number): [number, number] {
  const world = TILE * 2 ** z;
  return [((x + MERC_MAX) / (2 * MERC_MAX)) * world, ((MERC_MAX - y) / (2 * MERC_MAX)) * world];
}

function tileCount(b: MercBounds, z: number): number {
  const [px0, py0] = mercToPixel(b.x0, b.y1, z);
  const [px1, py1] = mercToPixel(b.x1, b.y0, z);
  return (Math.floor(px1 / TILE) - Math.floor(px0 / TILE) + 1) * (Math.floor(py1 / TILE) - Math.floor(py0 / TILE) + 1);
}

/** Highest zoom whose pixels are not much finer than the grid needs, within the tile budget. */
export function pickZoom(b: MercBounds, targetGroundRes: number): number {
  const k = groundScale(b);
  for (let z = MAX_ZOOM; z > 0; z--) {
    const pixRes = ((2 * MERC_MAX) / (TILE * 2 ** z)) * k;
    if (tileCount(b, z) <= MAX_TILES && pixRes >= targetGroundRes * 0.5) return z;
  }
  return 0;
}

async function decode(blob: Blob): Promise<Float32Array> {
  const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  const out = new Float32Array(bmp.width * bmp.height);
  for (let i = 0; i < out.length; i++) out[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
  return out;
}

class TileSource {
  private cache = new Map<string, Promise<Float32Array | null>>();
  constructor(private signal?: AbortSignal) {}

  raw(z: number, x: number, y: number): Promise<Float32Array | null> {
    const key = `${z}/${x}/${y}`;
    let p = this.cache.get(key);
    if (!p) {
      const url = URL_TEMPLATE.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
      p = fetch(url, { signal: this.signal }).then((r) => (r.ok ? r.blob().then(decode) : null));
      this.cache.set(key, p);
    }
    return p;
  }

  /** Tile (z, x, y) as TILE x TILE elevations, from an ancestor if needed. */
  async tile(z: number, x: number, y: number): Promise<{ data: Float32Array; zoom: number } | null> {
    const n = 2 ** z;
    if (y < 0 || y >= n) return null;
    x = ((x % n) + n) % n;
    for (let k = 0; k <= Math.min(MAX_FALLBACK_LEVELS, z); k++) {
      const src = await this.raw(z - k, x >> k, y >> k);
      if (!src) continue;
      if (k === 0) return { data: src, zoom: z };
      // upsample the matching sub-square of the ancestor (bilinear)
      const span = TILE / 2 ** k;
      const ox = (x % 2 ** k) * span, oy = (y % 2 ** k) * span;
      const out = new Float32Array(TILE * TILE);
      for (let r = 0; r < TILE; r++) {
        const fy = Math.min(Math.max(oy + ((r + 0.5) * span) / TILE - 0.5, 0), TILE - 1.001);
        const y0 = Math.floor(fy), ay = fy - y0;
        for (let c = 0; c < TILE; c++) {
          const fx = Math.min(Math.max(ox + ((c + 0.5) * span) / TILE - 0.5, 0), TILE - 1.001);
          const x0 = Math.floor(fx), ax = fx - x0, p = y0 * TILE + x0;
          out[r * TILE + c] =
            (src[p] * (1 - ax) + src[p + 1] * ax) * (1 - ay) + (src[p + TILE] * (1 - ax) + src[p + TILE + 1] * ax) * ay;
        }
      }
      return { data: out, zoom: z - k };
    }
    return null;
  }
}

/** Bilinearly sample elevation at the (nx+1) x (ny+1) grid corners covering `b`. */
export async function sampleElevation(
  b: MercBounds,
  nx: number,
  ny: number,
  targetGroundRes: number,
  signal?: AbortSignal,
): Promise<DemResult> {
  const z = pickZoom(b, targetGroundRes);
  const [px0, py0] = mercToPixel(b.x0, b.y1, z);
  const [px1, py1] = mercToPixel(b.x1, b.y0, z);
  const tx0 = Math.floor(px0 / TILE), ty0 = Math.floor(py0 / TILE);
  const tx1 = Math.floor(px1 / TILE), ty1 = Math.floor(py1 / TILE);
  const W = (tx1 - tx0 + 1) * TILE, H = (ty1 - ty0 + 1) * TILE;
  const mosaic = new Float32Array(W * H); // missing everywhere = 0 m (open ocean)
  const source = new TileSource(signal);
  let minZoomUsed = z;

  const jobs: Promise<void>[] = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      jobs.push(
        source.tile(z, tx, ty).then((t) => {
          if (!t) return;
          minZoomUsed = Math.min(minZoomUsed, t.zoom);
          const ox = (tx - tx0) * TILE, oy = (ty - ty0) * TILE;
          for (let r = 0; r < TILE; r++) mosaic.set(t.data.subarray(r * TILE, (r + 1) * TILE), (oy + r) * W + ox);
        }),
      );
    }
  }
  await Promise.all(jobs);

  const elevation = new Float32Array((nx + 1) * (ny + 1));
  const oxPix = tx0 * TILE, oyPix = ty0 * TILE;
  for (let i = 0; i <= ny; i++) {
    const my = b.y1 - ((b.y1 - b.y0) * i) / ny;
    for (let j = 0; j <= nx; j++) {
      const mx = b.x0 + ((b.x1 - b.x0) * j) / nx;
      const [gx, gy] = mercToPixel(mx, my, z);
      const fx = Math.min(Math.max(gx - oxPix - 0.5, 0), W - 1.001);
      const fy = Math.min(Math.max(gy - oyPix - 0.5, 0), H - 1.001);
      const x0 = Math.floor(fx), y0 = Math.floor(fy);
      const ax = fx - x0, ay = fy - y0;
      const p = y0 * W + x0;
      const top = mosaic[p] * (1 - ax) + mosaic[p + 1] * ax;
      const bot = mosaic[p + W] * (1 - ax) + mosaic[p + W + 1] * ax;
      elevation[i * (nx + 1) + j] = top * (1 - ay) + bot * ay;
    }
  }
  const resolution = ((2 * MERC_MAX) / (TILE * 2 ** z)) * groundScale(b);
  return { elevation, zoom: z, minZoomUsed, tiles: (tx1 - tx0 + 1) * (ty1 - ty0 + 1), resolution };
}
