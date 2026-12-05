/**
 * The partial eraser: cut the part of a line that lies under the eraser, keeping the rest as pieces.
 *
 * Points are a flat list x0, y0, p0, x1, y1, p1, ... (p = pressure). Each segment is clipped against
 * the eraser's circle exactly, so a long straight segment (a shape's side) is cut where the eraser
 * crosses it, not at its nearest point.
 */

/** Pieces shorter than this (page units) are dropped: specks left at the edge of the eraser. */
const MIN_PIECE = 1;

const round = (v: number, k: number) => Math.round(v * k) / k;

/**
 * The parts of a line outside a circle at (cx, cy) of radius r. Null when the circle does not touch
 * it; otherwise the pieces left (none when it is all erased), each with at least two points.
 */
export function cutPoints(pts: number[], cx: number, cy: number, r: number): number[][] | null {
  const r2 = r * r;
  const inside = (i: number) => (pts[i] - cx) ** 2 + (pts[i + 1] - cy) ** 2 <= r2;
  if (pts.length < 6) return pts.length >= 3 && inside(0) ? [] : null;

  const pieces: number[][] = [];
  let cur: number[] | null = inside(0) ? null : pts.slice(0, 3);
  let touched = !cur;
  const at = (i: number, t: number) => [
    round(pts[i] + t * (pts[i + 3] - pts[i]), 10),
    round(pts[i + 1] + t * (pts[i + 4] - pts[i + 1]), 10),
    round(pts[i + 2] + t * (pts[i + 5] - pts[i + 2]), 100),
  ];
  for (let i = 0; i + 5 < pts.length; i += 3) {
    // Where the segment from point i to the next is inside the circle: t in [lo, hi].
    const ax = pts[i] - cx,
      ay = pts[i + 1] - cy;
    const vx = pts[i + 3] - pts[i],
      vy = pts[i + 4] - pts[i + 1];
    const a = vx * vx + vy * vy;
    const b = 2 * (ax * vx + ay * vy);
    const c = ax * ax + ay * ay - r2;
    let lo = 1,
      hi = 0;
    if (a === 0) {
      if (c <= 0) (lo = 0), (hi = 1);
    } else {
      const d = b * b - 4 * a * c;
      if (d >= 0) {
        const s = Math.sqrt(d);
        lo = Math.max(0, (-b - s) / (2 * a));
        hi = Math.min(1, (-b + s) / (2 * a));
      }
    }
    if (lo > hi) {
      // Not under the eraser: the line goes on.
      if (cur) cur.push(pts[i + 3], pts[i + 4], pts[i + 5]);
      else cur = pts.slice(i, i + 6);
      continue;
    }
    touched = true;
    if (cur) {
      if (lo > 0) cur.push(...at(i, lo));
      pieces.push(cur);
      cur = null;
    }
    if (hi < 1) cur = [...at(i, hi), pts[i + 3], pts[i + 4], pts[i + 5]];
  }
  if (!touched) return null;
  if (cur) pieces.push(cur);
  return pieces.filter((p) => p.length >= 6 && length(p) >= MIN_PIECE);
}

function length(p: number[]) {
  let n = 0;
  for (let i = 3; i < p.length; i += 3) n += Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2]);
  return n;
}
