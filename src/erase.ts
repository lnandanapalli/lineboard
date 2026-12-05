import type { Stroke } from './types';
import { byPressure, flatten, lineLength, MAX_STROKE_POINTS, pressureFactor } from './ink';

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
  return pieces.filter((p) => p.length >= 6 && lineLength(p) >= MIN_PIECE);
}


/** How a dashed or dotted line is drawn: its dash and gap lengths, and below what length a side stays solid. */
export function dashPattern(dash: 'dashed' | 'dotted', width: number) {
  const pattern = dash === 'dotted' ? [0, width * 1.8 + 2] : [width * 2.5 + 4, width * 2 + 3];
  // Short sides (arrowheads, the sides of a tiny shape) stay solid rather than breaking up.
  return { pattern, solidBelow: Math.max(30, pattern[0] * 2 + pattern[1]) };
}

/** A dashed line's sides: a repeated point marks a corner, and each side starts its pattern afresh. */
export function dashSides(p: number[]): number[][] {
  const out: number[][] = [];
  let start = 0;
  const n = p.length / 3;
  for (let i = 1; i <= n; i++) {
    const corner = i === n || (p[i * 3] === p[(i - 1) * 3] && p[i * 3 + 1] === p[(i - 1) * 3 + 1]);
    if (!corner) continue;
    if (i - start >= 2) out.push(p.slice(start * 3, i * 3));
    start = i;
  }
  return out;
}

/**
 * Cut a dashed or dotted line, leaving exactly the ink that was outside the eraser. Sides it does not
 * touch stay one dashed line (each still starts its pattern where it did). On a side it touches,
 * every dash (or dot) left is its own solid line, so none of them moves or joins up.
 * Null when the eraser does not touch the line.
 */
export function cutDashed(pts: number[], dash: 'dashed' | 'dotted', width: number, cx: number, cy: number, r: number): { dashed: number[][]; solid: number[][] } | null {
  const sides = dashSides(pts);
  const { pattern, solidBelow } = dashPattern(dash, width);
  const out = { dashed: [] as number[][], solid: [] as number[][] };
  let run: number[] | null = null;
  let touched = false;
  for (const drawn of sides) {
    // Each side is drawn as a curve through its points: cut that.
    const side = flatten(drawn);
    const cut = cutPoints(side, cx, cy, r);
    if (cut === null) {
      // Untouched: joined to the untouched sides around it (its first point repeats the last: a corner).
      run = run ? run.concat(drawn) : drawn.slice();
      continue;
    }
    touched = true;
    if (run) out.dashed.push(run);
    run = null;
    if (lineLength(side) < solidBelow) {
      out.solid.push(...cut); // drawn solid: cut like any line
      continue;
    }
    for (const d of dashesOf(side, pattern[0], pattern[0] + pattern[1])) {
      if (d.length === 3) {
        if ((d[0] - cx) ** 2 + (d[1] - cy) ** 2 > r * r) out.solid.push(d); // a dot
        continue;
      }
      const left = cutPoints(d, cx, cy, r);
      if (left === null) out.solid.push(d);
      else out.solid.push(...left);
    }
  }
  if (!touched) return null;
  if (run) out.dashed.push(run);
  return out;
}


/** The dashes drawn along a line: from each multiple of `period`, `on` long (a dot when 0). */
function dashesOf(p: number[], on: number, period: number): number[][] {
  const out: number[][] = [];
  const total = lineLength(p);
  // Where along the line each point is.
  const along: number[] = [0];
  for (let i = 3; i < p.length; i += 3) along.push(along[along.length - 1] + Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2]));
  const pointAt = (d: number) => {
    let k = 1;
    while (k < along.length - 1 && along[k] < d) k++;
    const seg = along[k] - along[k - 1];
    const t = seg ? (d - along[k - 1]) / seg : 0;
    const i = (k - 1) * 3;
    return [round(p[i] + t * (p[i + 3] - p[i]), 10), round(p[i + 1] + t * (p[i + 4] - p[i + 1]), 10), round(p[i + 2] + t * (p[i + 5] - p[i + 2]), 100)];
  };
  for (let s = 0; s <= total; s += period) {
    const e = Math.min(total, s + on);
    if (on === 0) {
      out.push(pointAt(s));
      continue;
    }
    const d = [...pointAt(s)];
    for (let k = 1; k < along.length - 1; k++) if (along[k] > s && along[k] < e) d.push(p[k * 3], p[k * 3 + 1], p[k * 3 + 2]);
    d.push(...pointAt(e));
    out.push(d);
  }
  return out;
}

/**
 * What is left of a line after the eraser (a circle of radius r at x, y): pieces that look exactly as
 * those parts did, each with a new id. Null when the eraser does not touch it.
 */
export function cutStroke(s: Stroke, x: number, y: number, r: number, newId: () => string): Stroke[] | null {
  const { dash, ...plain } = s;
  if (dash) {
    const cut = cutDashed(s.points, dash, s.width, x, y, r);
    if (!cut) return null;
    return [...cut.dashed.map((points) => ({ ...s, id: newId(), points })), ...cut.solid.flatMap(limit).map((points) => ({ ...plain, id: newId(), points }))];
  }
  // Drawn by pressure: straight segments between its points. Otherwise as smooth curves: cut those.
  const varied = byPressure(s.tool, s.points);
  const cut = cutPoints(varied ? s.points : flatten(s.points), x, y, r);
  if (!cut) return null;
  return cut.flatMap(limit).map((points) => {
    const st: Stroke = { ...s, id: newId(), points };
    // Drawn by pressure, and a piece too even to be: its width is the width its pressure gave it.
    if (varied && !byPressure(s.tool, points)) {
      let sum = 0;
      for (let i = 2; i < points.length; i += 3) sum += points[i];
      st.width = Math.round(s.width * pressureFactor(sum / (points.length / 3)) * 100) / 100;
    }
    return st;
  });
}

/** A line of more points than a stroke may have, as strokes that join up (each starts where the last ended). */
function limit(p: number[]): number[][] {
  const max = MAX_STROKE_POINTS * 3;
  if (p.length <= max) return [p];
  const out: number[][] = [];
  for (let i = 0; i < p.length - 3; i += max - 3) out.push(p.slice(i, i + max));
  return out;
}
