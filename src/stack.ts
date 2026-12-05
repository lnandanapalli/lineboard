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
 * A saved list (an imported file, a version) in stacking order. When every stroke has a time, the
 * times give the order: files and versions made before the list order was kept may list strokes in
 * storage order, where an edited stroke moved to the end. Equal times keep their list order. Without
 * times for all (files made elsewhere), the list's order is the stacking order.
 */
export function inStackOrder<T extends { created_at?: string }>(strokes: T[]): T[] {
  const times = strokes.map((s) => Date.parse(s.created_at ?? ''));
  if (!times.every(Number.isFinite)) return strokes;
  return strokes
    .map((s, i) => ({ s, t: times[i], i }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map((o) => o.s);
}

/**
 * Strokes made again from a list (an imported file, a version restored or copied): put in stacking
 * order (see inStackOrder), each with a time after the one before it. With `keepGood`, times that
 * already increase are kept; otherwise all get times one millisecond apart from `start`.
 */
export function timedInOrder<T extends { created_at?: string }>(strokes: T[], start: number, keepGood = false): (T & { created_at: string })[] {
  const ordered = inStackOrder(strokes);
  const t = (s: T) => Date.parse(s.created_at ?? '');
  if (keepGood && ordered.every((s, k) => Number.isFinite(t(s)) && (k === 0 || t(s) > t(ordered[k - 1])))) {
    return ordered as (T & { created_at: string })[];
  }
  return ordered.map((s, k) => ({ ...s, created_at: new Date(start + k).toISOString() }));
}
