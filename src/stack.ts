import type { Stroke } from './types';

/**
 * Which stroke is drawn first (further back) on a page: the older one. Moving, resizing or
 * restyling keeps a stroke's age, so it keeps its place in the stack (as on other whiteboards, where
 * only "bring to front" changes it); new strokes and copies are on top. Times are compared as
 * instants: the server may write the same time in another form.
 */
export function strokeTime(s: Pick<Stroke, 'created_at'>): number {
  const t = Date.parse(s.created_at ?? '');
  return Number.isFinite(t) ? t : 0;
}

export function stackOrder(a: Pick<Stroke, 'created_at' | 'id'>, b: Pick<Stroke, 'created_at' | 'id'>): number {
  return strokeTime(a) - strokeTime(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Strokes in stacking order (a copy; storage on this device may keep them in another order). */
export const stacked = <T extends Pick<Stroke, 'created_at' | 'id'>>(strokes: T[]): T[] => [...strokes].sort(stackOrder);

/**
 * Strokes made again from a list (an imported file, a version restored or copied): the list's order
 * is the stacking order, so each gets a time after the one before it. Times already in that order
 * are kept; otherwise (missing, equal or out of order, as in files made elsewhere) all are given
 * times one millisecond apart from `start`.
 */
export function timedInOrder<T extends { created_at?: string }>(strokes: T[], start: number, keepGood = false): (T & { created_at: string })[] {
  if (keepGood) {
    let prev = -Infinity;
    const good = strokes.every((s) => {
      const t = Date.parse(s.created_at ?? '');
      const ok = Number.isFinite(t) && t > prev;
      prev = t;
      return ok;
    });
    if (good) return strokes as (T & { created_at: string })[];
  }
  return strokes.map((s, i) => ({ ...s, created_at: new Date(start + i).toISOString() }));
}
