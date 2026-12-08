/** Rasterise vector features onto the model grid.
 * Grid coordinates: x = column (east), y = row (south), both in cell units.
 * Cell (i, j) covers [j, j+1) x [i, i+1); a cell is "inside" when its centre is. */

export type Pt = [number, number];

/** Even-odd fill of one or more rings (outer + holes). Calls `set` for every covered cell. */
export function fillRings(rings: Pt[][], nx: number, ny: number, set: (cell: number) => void): number {
  let minY = Infinity, maxY = -Infinity;
  for (const r of rings) for (const [, y] of r) { if (y < minY) minY = y; if (y > maxY) maxY = y; }
  const i0 = Math.max(0, Math.ceil(minY - 0.5));
  const i1 = Math.min(ny - 1, Math.floor(maxY - 0.5));
  let count = 0;
  const xs: number[] = [];
  for (let i = i0; i <= i1; i++) {
    const yc = i + 0.5;
    xs.length = 0;
    for (const r of rings) {
      for (let k = 0, n = r.length; k < n; k++) {
        const [xa, ya] = r[k];
        const [xb, yb] = r[(k + 1) % n];
        if ((ya <= yc && yc < yb) || (yb <= yc && yc < ya)) {
          xs.push(xa + ((yc - ya) * (xb - xa)) / (yb - ya));
        }
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const j0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const j1 = Math.min(nx - 1, Math.ceil(xs[k + 1] - 0.5) - 1);
      for (let j = j0; j <= j1; j++) { set(i * nx + j); count++; }
    }
  }
  return count;
}

/** Mark every cell whose centre lies within `halfWidth` cells of the polyline. */
export function strokeLine(pts: Pt[], halfWidth: number, nx: number, ny: number, set: (cell: number) => void) {
  const hw2 = halfWidth * halfWidth;
  for (let k = 0; k + 1 < pts.length; k++) {
    const [ax, ay] = pts[k];
    const [bx, by] = pts[k + 1];
    const j0 = Math.max(0, Math.floor(Math.min(ax, bx) - halfWidth));
    const j1 = Math.min(nx - 1, Math.ceil(Math.max(ax, bx) + halfWidth));
    const i0 = Math.max(0, Math.floor(Math.min(ay, by) - halfWidth));
    const i1 = Math.min(ny - 1, Math.ceil(Math.max(ay, by) + halfWidth));
    if (j0 > j1 || i0 > i1) continue;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-12;
    for (let i = i0; i <= i1; i++) {
      const cy = i + 0.5;
      for (let j = j0; j <= j1; j++) {
        const cx = j + 0.5;
        let t = ((cx - ax) * dx + (cy - ay) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = ax + t * dx - cx, ey = ay + t * dy - cy;
        if (ex * ex + ey * ey <= hw2) set(i * nx + j);
      }
    }
  }
}
