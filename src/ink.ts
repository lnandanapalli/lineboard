/** How pen ink is drawn, shared by the board and the eraser. */

/** Most points in one stroke (what the database and files accept). */
export const MAX_STROKE_POINTS = 20_000;

/** A pen line's width at a pressure (0..1), as a factor of its nominal width (p = 0.5: 1). */
export function pressureFactor(p: number): number {
  return 0.4 + p * 1.2;
}

/** A pen line whose pressure varies is drawn segment by segment at its pressure; others at their width. */
export function byPressure(tool: string, points: number[]): boolean {
  if (tool !== 'pen') return false;
  let lo = Infinity,
    hi = -Infinity;
  for (let i = 2; i < points.length; i += 3) {
    if (points[i] < lo) lo = points[i];
    if (points[i] > hi) hi = points[i];
  }
  return hi - lo > 0.05;
}

/** A line's length along its points. */
export function lineLength(p: number[]): number {
  let n = 0;
  for (let i = 3; i < p.length; i += 3) n += Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2]);
  return n;
}

/**
 * The line as it is drawn (see buildPath in board.ts: smooth curves through the midpoints between
 * points, sharp at right-angle or reversing turns), as points close enough together that a line
 * through them is drawn the same, within 0.05 page units. Pressure is carried along.
 */
export function flatten(p: number[]): number[] {
  const n = p.length / 3;
  if (n <= 2) return p.slice();
  const out = [p[0], p[1], p[2]];
  let cx = p[0],
    cy = p[1],
    cp = p[2];
  for (let i = 1; i < n - 1; i++) {
    const x = p[i * 3],
      y = p[i * 3 + 1],
      pr = p[i * 3 + 2];
    const nx = p[(i + 1) * 3],
      ny = p[(i + 1) * 3 + 1],
      np = p[(i + 1) * 3 + 2];
    const mx = (x + nx) / 2,
      my = (y + ny) / 2,
      mp = (pr + np) / 2;
    const dx = x - p[(i - 1) * 3],
      dy = y - p[(i - 1) * 3 + 1];
    if (dx * (nx - x) + dy * (ny - y) <= 0) {
      out.push(x, y, pr, mx, my, mp);
    } else {
      // A quadratic curve from the current point, bent towards (x, y), to the midpoint. It strays from
      // its chord by at most a quarter of the control's distance from the chord's middle.
      const dev = Math.hypot(x - (cx + mx) / 2, y - (cy + my) / 2) / 2;
      const steps = dev < 0.05 ? 1 : Math.min(16, Math.ceil(Math.sqrt(dev / 0.05)));
      for (let k = 1; k <= steps; k++) {
        const t = k / steps,
          u = 1 - t;
        out.push(
          Math.round((u * u * cx + 2 * u * t * x + t * t * mx) * 10) / 10,
          Math.round((u * u * cy + 2 * u * t * y + t * t * my) * 10) / 10,
          Math.round((u * cp + t * mp) * 100) / 100,
        );
      }
    }
    (cx = mx), (cy = my), (cp = mp);
  }
  out.push(p[(n - 1) * 3], p[(n - 1) * 3 + 1], p[(n - 1) * 3 + 2]);
  return out;
}
