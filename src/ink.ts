/** How pen ink is drawn, shared by the board and the eraser. */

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
