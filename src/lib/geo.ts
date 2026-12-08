/** Web Mercator helpers. All selection math happens in EPSG:3857 metres so the
 * printed rectangle matches the rectangle drawn on the (Mercator) map exactly. */

export const EARTH_RADIUS = 6378137;
export const MERC_MAX = Math.PI * EARTH_RADIUS; // 20037508.34 m

export type LonLat = [number, number];

/** Selection rectangle in Web Mercator metres (y grows northwards). */
export interface MercBounds {
  x0: number; // west
  y0: number; // south
  x1: number; // east
  y1: number; // north
}

export function lonLatToMerc(lon: number, lat: number): [number, number] {
  const x = (EARTH_RADIUS * lon * Math.PI) / 180;
  const y = EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  return [x, y];
}

export function mercToLonLat(x: number, y: number): LonLat {
  const lon = (x / EARTH_RADIUS) * (180 / Math.PI);
  const lat = (2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2) * (180 / Math.PI);
  return [lon, lat];
}

/** [west, south, east, north] in degrees. */
export function boundsToLonLatBox(b: MercBounds): [number, number, number, number] {
  const [w, s] = mercToLonLat(b.x0, b.y0);
  const [e, n] = mercToLonLat(b.x1, b.y1);
  return [w, s, e, n];
}

/** Mercator stretches distances by 1/cos(lat); this undoes it at the centre. */
export function groundScale(b: MercBounds): number {
  const [, lat] = mercToLonLat((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
  return Math.cos((lat * Math.PI) / 180);
}

/** True ground size of the selection in metres. */
export function groundSize(b: MercBounds): { width: number; height: number } {
  const k = groundScale(b);
  return { width: (b.x1 - b.x0) * k, height: (b.y1 - b.y0) * k };
}

/** Closed ring in Mercator metres, without a repeated end point. */
export type MercRing = [number, number][];

export function ringToMerc(ring: LonLat[]): MercRing {
  return ring.map(([lon, lat]) => lonLatToMerc(lon, lat));
}

export function ringBounds(ring: MercRing): MercBounds {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of ring) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { x0, y0, x1, y1 };
}
