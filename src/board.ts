import type { Settings, Stroke, Tool } from './types';
import { cutUnits, uuid } from './util';
import { stackOrder, strokeTime } from './stack';
import { appRect, clientToApp, deltaToApp } from './orientation';
import { shapeStrokes } from './shapes';
import { cutStroke, dashPattern, dashSides } from './erase';
import { byPressure, lineLength, MAX_STROKE_POINTS, pressureFactor } from './ink';
import { cleanStyle, fontCss, isPlain, type TextStyle } from './textStyle';
import { createTextBar, type TextFormatPatch } from './textBar';
import { darkInk } from './theme';
import { PalmLearner } from './palm';

/** The page's own colours (paper, rules, locked strips...), for the light and the dark look. */
const PALETTES = {
  light: { paper: '#ffffff', locked: '#eef0f3', rule: '#dde3ea', stripRule: '#cfd6e0', outline: '#3b82f6', dots: '#c3cbd6', grid: '#e1e6ed', select: '#2563eb', handle: '#ffffff', eraser: '#6b7280', mask: 'rgba(203, 213, 225, 0.55)', divider: '#94a3b8', skeleton: '#eef2f7', skeletonEdge: '#cbd5e1', skeletonText: '#64748b', shine: '255,255,255' },
  dark: { paper: '#16191e', locked: '#0f1115', rule: '#2a3038', stripRule: '#2f3640', outline: '#60a5fa', dots: '#3a414c', grid: '#252b33', select: '#60a5fa', handle: '#16191e', eraser: '#9ca3af', mask: 'rgba(15, 17, 21, 0.6)', divider: '#5b6573', skeleton: '#20252c', skeletonEdge: '#353c46', skeletonText: '#9ca3af', shine: '255,255,255' },
};
type Palette = (typeof PALETTES)['light'];
/** The look in use (one board at a time). Exports always draw with the light one. */
let P: Palette = PALETTES.light;

/** Version history: how removed ink and the glow behind new ink are drawn. */
const REMOVED_INK = '#dc2626';
const ADDED_GLOW = 'rgba(34, 197, 94, 0.35)';
/** How long another device's change stays marked in its colour after it arrives (ms). */
const FLASH_MS = 1800;

/** Ink being drawn on another of the account's devices, shown in that device's colour. */
export interface RemoteInk {
  /** The device's colour, and its name on a tag at the tip of the line. */
  color: string;
  label: string;
  /** Its lines: one, or several for some shapes. */
  lines: Stroke[];
}

/** Points in one stroke, at most (x, y, pressure each): 60,000 numbers, as the database and files accept. */

/** Logical page width. All stroke coordinates live in this space. */
export const PAGE_W = 1000;
/** A stroke that ends within this many ms with almost no movement, via pointercancel, is discarded. */
const SETTLE_MS = 90;
/** A contact that grows into a palm does so right after it lands; later growth is a pressing finger. */
const PALM_SETTLE_MS = 300;
const ERASER_RADIUS = 12;
const MIN_POINT_DIST = 0.6;
/** Keep small handwriting details while still ignoring duplicate and near-identical samples. */
const MIN_INK_POINT_DIST = 0.2;
/** Free mode: two fingers that land within this many ms of each other start a two-finger scroll. */
const PAN_PAIR_MS = 300;
/** ...and a stroke the first finger already started is dropped only if it is this young. */
const PAN_DROP_STROKE_MS = 250;
/** Free mode pinch-zoom range (1 = page fits the width, as in strip mode). */
const MAX_ZOOM = 4;

export interface BoardCallbacks {
  onStrokesAdded(strokes: Stroke[]): void;
  onStrokesRemoved(strokes: Stroke[]): void;
  /** A text box was edited: `before` is replaced by `after`. */
  onStrokesReplaced(before: Stroke[], after: Stroke[]): void;
  /** The text format bar changed the style, size or colour: remember it for the next text box. */
  onTextFormat?(f: { style: TextStyle; size: number; color: string }): void;
  /** Reports every contact that touches the drawing area (used for calibration readout). */
  onContact(size: number, pointerType: string, accepted: boolean): void;
  onUnlockChange(unlocked: number[]): void;
  /** Split mode: the divider was moved (fraction of the board's height). */
  onSplitRatio?(ratio: number): void;
  /** Load a picture referenced by an 'image' stroke. */
  loadImage?(id: string, type: string): Promise<Blob>;
  /** Several touches landed on a locked part of the page: say how to write there. */
  onLockedTouches?(): void;
  /** Automatic palm detection started learning again (the writing contact changed). */
  onPalmRelearn?(): void;
}

interface Cached {
  s: Stroke;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  variable: boolean;
  path: Path2D | null;
  /** Dashed strokes: the outline split at its corners, each piece with its length. */
  pieces?: { path: Path2D; len: number }[];
  /** Text boxes: the lines as shown (wrapped). */
  lines?: string[];
}

interface ActiveInput {
  pointerId: number;
  pointerType: string;
  /** Touch contact size when it went down (CSS px), for automatic palm detection. */
  size?: number;
  kind: 'draw' | 'erase' | 'shape' | 'lasso' | 'move' | 'scale';
  start: number;
  points: number[];
  /** Eraser: strokes taken away (as they were before this gesture). */
  erased: Cached[];
  /** Partial eraser: the pieces left of lines cut in this gesture (by id; a piece may be cut again). */
  pieces?: Map<string, Cached>;
  /** The latest raw (unsmoothed) input point, so the stroke can end exactly where the pen lifted. */
  raw: [number, number, number] | null;
  /** Shape tool: where the drag started, where it is now, and whether Shift is held. */
  shape?: { x0: number; y0: number; x1: number; y1: number; constrain: boolean };
  /** Select tool: the loop being drawn, or how far the selection has been dragged. */
  lasso?: number[];
  /** Select tool, rectangle mode: the box being dragged out. */
  rect?: { x0: number; y0: number; x1: number; y1: number };
  move?: { x0: number; y0: number; dx: number; dy: number };
  /** Text tool, pressed on a text box: a drag moves it, a tap opens it for editing. */
  textPress?: Cached;
  /** Select tool: resizing the selection from its corner handle, about its top-left corner. */
  scale?: { ax: number; ay: number; bx: number; by: number; f: number };
  /** Select tool, one text box selected: resizing the box from an edge or corner (the text keeps its size). */
  textResize?: { c: Cached; edge: BoxEdge; x0: number; y0: number; start: { x: number; y: number; w: number; h: number; height: number | null }; next: Stroke };
}

/** Is (x, y) inside the polygon [x0, y0, x1, y1, ...]? (ray casting) */
function inPolygon(poly: number[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Do segments (a, b) and (c, d) cross? */
function segmentsCross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

/** Does a polyline [x, y, x, y...] cross the closed polygon's outline? */
function crossesOutline(line: number[], poly: number[]): boolean {
  for (let i = 2; i < line.length; i += 2)
    for (let j = 0, k = poly.length - 2; j < poly.length; k = j, j += 2)
      if (segmentsCross(line[i - 2], line[i - 1], line[i], line[i + 1], poly[k], poly[k + 1], poly[j], poly[j + 1])) return true;
  return false;
}

/**
 * Can this stroke be drawn? Strokes come from storage, other devices and older versions of the app;
 * one damaged row (no points, an odd count, NaN) must not stop the rest of the note from showing.
 */
function drawable(s: Stroke | null | undefined): s is Stroke {
  if (!s || typeof s !== 'object' || !['pen', 'highlighter', 'text', 'image'].includes(s.tool)) return false;
  const p = s.points;
  if (!Array.isArray(p) || p.length < 3 || p.length % 3 || !p.every(Number.isFinite)) return false;
  if (!(Number.isFinite(s.width) && s.width > 0)) return false;
  if (s.tool === 'image') return p.length === 6;
  if (s.tool === 'text') return (p.length === 3 || p.length === 6) && (s.text == null || typeof s.text === 'string');
  return true;
}

/** A copy of a stroke scaled by f about (ax, ay). Text grows with it; ink keeps its pen width. */
function scaled(s: Stroke, ax: number, ay: number, f: number): Stroke {
  const p = s.points.slice();
  for (let i = 0; i < p.length; i += 3) {
    p[i] = Math.round((ax + (p[i] - ax) * f) * 10) / 10;
    p[i + 1] = Math.round((ay + (p[i + 1] - ay) * f) * 10) / 10;
  }
  const width = s.tool === 'text' ? Math.min(100, Math.max(4, Math.round(s.width * f * 10) / 10)) : s.width;
  return { ...s, points: p, width };
}

/** A copy of a stroke moved by (dx, dy); `id` defaults to the same one. */
function moved(s: Stroke, dx: number, dy: number, id = s.id): Stroke {
  const p = s.points.slice();
  // Every kind keeps x, y, p triples (text: its corner; pictures: two corners), so one loop moves all.
  for (let i = 0; i < p.length; i += 3) {
    p[i] = Math.round((p[i] + dx) * 10) / 10;
    p[i + 1] = Math.round((p[i + 1] + dy) * 10) / 10;
  }
  return { ...s, id, points: p };
}

interface MarginDrag {
  pointerId: number;
  y0: number;
  scroll0: number;
  moved: boolean;
  /** Split mode: this drag moves the divider (it was activated first) instead of scrolling. */
  divider?: boolean;
}

/** Split mode: the divider's grip in the margin is this tall (px), and it stays within these bounds. */
const SPLIT_GRIP = 30;
const SPLIT_MIN = 0.15;
const SPLIT_MAX = 0.85;

const LOCK_SVG =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
const UNLOCK_SVG =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 15v2" stroke="currentColor" stroke-width="2"/></svg>';

export const TEXT_FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
export const TEXT_LINE = 1.25;
/** Longest text box the database accepts (strokes.text check in supabase/schema.sql). */
export const MAX_TEXT = 10000;
let measureCtx: CanvasRenderingContext2D | null = null;
/** Narrowest a text box can be made (page units, at its font size). */
export const textMinWidth = (size: number) => Math.max(20, size * 1.5);
/**
 * A text box's fixed width, when it has one: its points are then [x, y, 0, x + width, y, 0].
 * Without one ([x, y, 0]) the box is as wide as its longest line, wrapping at the page's right edge.
 */
export function textWrap(s: Pick<Stroke, 'points' | 'width'>): number | null {
  const p = s.points;
  if (p.length < 6) return null;
  const w = p[3] - p[0];
  return Number.isFinite(w) && w > 0 ? Math.max(textMinWidth(s.width), w) : null;
}
/**
 * A text box's set height, when it was made taller than its text: its points are then
 * [x, y, 0, x + width, y + height, 0] (only boxes with a fixed width have one). The box is never
 * shorter than its text: the text is at its top, and the box grows as more is typed.
 */
export function textHeight(s: Pick<Stroke, 'points'>): number | null {
  const p = s.points;
  if (p.length < 6) return null;
  const h = p[4] - p[1];
  return Number.isFinite(h) && h > 0 ? h : null;
}
/** A text box's points: its corner and (fixed width) its far corner. */
function textPoints(x: number, y: number, wrap: number | null, height: number | null = null): number[] {
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return wrap == null ? [r1(x), r1(y), 0] : [r1(x), r1(y), 0, r1(x + wrap), r1(y + (height ?? 0)), 0];
}

/** Which edge or corner of a text box is being dragged. */
type BoxEdge = 'l' | 'r' | 't' | 'b' | 'tl' | 'tr' | 'bl' | 'br';
const BOX_EDGES: BoxEdge[] = ['l', 'r', 't', 'b', 'tl', 'tr', 'bl', 'br'];
const EDGE_CURSOR: Record<BoxEdge, string> = { l: 'ew-resize', r: 'ew-resize', t: 'ns-resize', b: 'ns-resize', tl: 'nwse-resize', br: 'nwse-resize', tr: 'nesw-resize', bl: 'nesw-resize' };
const EDGE_NAME: Record<BoxEdge, string> = { l: 'left edge', r: 'right edge', t: 'top edge', b: 'bottom edge', tl: 'top-left corner', tr: 'top-right corner', bl: 'bottom-left corner', br: 'bottom-right corner' };

/**
 * A text box resized from an edge or corner, as in other apps: the opposite edges stay where they
 * are and the text keeps its size (it wraps to the new width, at the top of the box). The box is
 * never narrower than the minimum, wider than the page, or shorter than its text. `start` is the
 * box when the drag began (`height`: its set height, if any); `textH` is the text's height at a width.
 */
function resizeTextBox(
  start: { x: number; y: number; w: number; h: number; height: number | null },
  edge: BoxEdge,
  dx: number,
  dy: number,
  minW: number,
  textH: (w: number) => number,
): { x: number; y: number; wrap: number; height: number | null } {
  const r1 = (v: number) => Math.round(v * 10) / 10;
  let { x, y, w } = start;
  // Never past the page's sides (nothing can be scrolled to there).
  if (edge.includes('r')) w = Math.min(PAGE_W - Math.max(0, start.x), Math.max(minW, start.w + dx));
  if (edge.includes('l')) {
    const right = start.x + start.w;
    x = Math.min(right - minW, Math.max(right - PAGE_W, 0, start.x + dx));
    w = right - x;
  }
  const th = textH(w);
  let h: number;
  if (edge.includes('b')) h = Math.max(th, start.h + dy);
  else if (edge.includes('t')) {
    const bottom = start.y + start.h;
    y = Math.max(Math.min(0, start.y), Math.min(start.y + dy, bottom - th));
    h = bottom - y;
  } else h = Math.max(th, start.height ?? 0); // only the width changed: the height stays as it was set
  return { x: r1(x), y: r1(y), wrap: r1(w), height: h > th + 0.5 ? r1(h) : null };
}
/** Where a box without a fixed width wraps: at the page's right edge (never narrower than the minimum). */
const autoWrap = (x: number, size: number) => Math.max(textMinWidth(size) * 2, PAGE_W - x - size * 0.4);

/** Split one line of text so that no piece is wider than maxW: at spaces, else (one long word) between characters. */
function wrapLine(ctx: CanvasRenderingContext2D, line: string, maxW: number): string[] {
  const width = (t: string) => ctx.measureText(t).width;
  if (width(line) <= maxW) return [line];
  const out: string[] = [];
  let cur = '';
  // A word and the spaces after it: spaces hang at the end of a line, as in the browser.
  for (const tok of line.match(/\s+|\S+\s*/g) ?? []) {
    if (cur && width((cur + tok).trimEnd()) > maxW) {
      out.push(cur.trimEnd());
      cur = '';
    }
    if (!cur && width(tok.trimEnd()) > maxW) {
      // Too long for a line by itself (a link, a long number): break it between characters.
      let piece = '';
      for (const ch of Array.from(tok)) {
        if (piece && /\S/.test(ch) && width(piece + ch) > maxW) {
          out.push(piece);
          piece = '';
        }
        piece += ch;
      }
      cur = piece;
      continue;
    }
    cur += tok;
  }
  out.push(cur.trimEnd());
  return out;
}

let mirror: HTMLDivElement | null = null;
/**
 * Break one line where the browser breaks it in the text box being typed (its own rules: after
 * spaces, hyphens, question marks..., and anywhere in a word too long for a line), so the page shows
 * the same lines as the editor. Null when the browser cannot lay it out (then wrapLine decides).
 */
function browserWrap(line: string, size: number, style: TextStyle | undefined, maxW: number): string[] | null {
  if (!document.body) return null;
  if (!mirror) {
    mirror = document.createElement('div');
    mirror.setAttribute('aria-hidden', 'true');
    Object.assign(mirror.style, {
      position: 'absolute', left: '-100000px', top: '0', visibility: 'hidden', pointerEvents: 'none',
      whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'normal', padding: '0', border: '0',
      boxSizing: 'content-box', letterSpacing: 'normal', textTransform: 'none',
    });
    document.body.append(mirror);
  }
  Object.assign(mirror.style, { font: fontCss(style, size), lineHeight: String(TEXT_LINE), width: `${maxW}px` });
  mirror.textContent = line;
  const node = mirror.firstChild;
  if (!node) return null;
  const range = document.createRange();
  const out: string[] = [];
  let start = 0;
  let top: number | null = null;
  for (let i = 0; i < line.length; ) {
    const n = line.codePointAt(i)! > 0xffff ? 2 : 1;
    range.setStart(node, i);
    range.setEnd(node, i + n);
    const r = range.getClientRects()[0];
    if (r && r.width + r.height > 0) {
      if (top != null && r.top > top + size * 0.5) {
        out.push(line.slice(start, i).trimEnd());
        start = i;
      }
      top = r.top;
    }
    i += n;
  }
  mirror.textContent = '';
  if (top == null) return null;
  out.push(line.slice(start).trimEnd());
  return out;
}

/**
 * The lines of a text box as shown, and its size (page units). The box is `wrap` wide when it has a
 * fixed width; otherwise as wide as its longest line, up to the page's right edge, where it wraps.
 */
let lastLayout: { key: string; out: ReturnType<typeof layoutUncached> } | null = null;
/** layoutText for the box being typed is asked for on every frame: remember the last answer. */
function layoutText(text: string, size: number, style: TextStyle | undefined, x: number, wrap: number | null) {
  const key = JSON.stringify([text, size, cleanStyle(style), x, wrap]);
  if (lastLayout?.key !== key) lastLayout = { key, out: layoutUncached(text, size, style, x, wrap) };
  return lastLayout.out;
}
function layoutUncached(text: string, size: number, style: TextStyle | undefined, x: number, wrap: number | null) {
  measureCtx ??= document.createElement('canvas').getContext('2d')!;
  measureCtx.font = fontCss(style, size);
  const limit = wrap ?? autoWrap(x, size);
  const lines: string[] = [];
  let wrapped = false;
  for (const l of text.split('\n')) {
    const parts = measureCtx.measureText(l).width <= limit ? [l] : (browserWrap(l, size, style, limit) ?? wrapLine(measureCtx, l, limit));
    if (parts.length > 1) wrapped = true;
    lines.push(...parts);
  }
  let w = 0;
  for (const l of lines) w = Math.max(w, measureCtx.measureText(l).width);
  // A wrapped box is exactly as wide as its limit, so the editor wraps where the page does.
  if (wrap != null || wrapped) w = limit;
  return { lines, w: Math.max(w, size * 0.3), h: lines.length * size * TEXT_LINE, wrapped: wrap != null || wrapped };
}

const GRIP_SVG =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M5 9h14M5 15h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

function contactSize(e: PointerEvent): number {
  return Math.max(e.width || 0, e.height || 0);
}


export class Board {
  readonly el: HTMLElement;
  private margin: HTMLElement;
  private area: HTMLElement;
  private bg: HTMLCanvasElement;
  private ink: HTMLCanvasElement;
  private live: HTMLCanvasElement;
  private bgCtx: CanvasRenderingContext2D;
  private inkCtx: CanvasRenderingContext2D;
  private liveCtx: CanvasRenderingContext2D;

  private strokes: Cached[] = [];
  private byId = new Map<string, Cached>();
  private noteId = '';
  /** A note's strokes are still loading: ink would be overwritten by them, so input waits. */
  private loading = false;

  private scrollY = 0;
  /** Horizontal scroll, only non-zero when zoomed in (free mode). */
  private scrollX = 0;
  /** Width-fit scale; `scale` = baseScale * zoom. */
  private baseScale = 1;
  private zoom = 1;
  private scale = 1;
  private dpr = 1;
  private viewW = 0;
  private viewH = 0;

  private unlocked = new Set<number>();
  /** Split mode: which panes take ink, and whether the divider is armed for moving. */
  private panes = { top: true, bottom: false };
  private dividerArmed = false;
  tool: Tool = 'pen';
  private penSeen = false;
  /** Automatic palm detection (Settings > Stylus & palm > Automatic): learns each time the app opens. */
  readonly palm = new PalmLearner();
  /** Touches refused because that part of the page is locked (for the "how to write here" hint). */
  private lockedTaps: number[] = [];
  /** Pointers down on the page now. */
  private down = new Set<number>();
  /** A lone touch refused as a palm, watched to see whether it moves like writing. */
  private refusedTouch: { id: number; x: number; y: number; size: number } | null = null;

  /** The biggest touch that still writes: learned, or the manual setting. */
  private get palmLimit() {
    return this.settings.palmMode === 'manual' ? this.settings.touchThreshold : this.palm.threshold;
  }

  private active: ActiveInput | null = null;
  private marginDrag: MarginDrag | null = null;
  /** Free mode: finger-sized touches currently on the page, for two-finger scrolling. */
  private fingers = new Map<number, { x: number; y: number; t: number }>();
  /** Two-finger gesture: the page point under the fingers stays under them while they move and pinch. */
  private pan: { startDist: number; startZoom: number; anchorX: number; anchorY: number } | null = null;
  private eraserCursor: { x: number; y: number } | null = null;
  /** Pictures for 'image' strokes, by image id. */
  private images = new Map<string, ImageBitmap | 'loading' | 'error'>();
  /** Pictures being added (prepared, encrypted, uploaded): a placeholder box shows where each will go. */
  private pending = new Map<number, { l: number; t: number; w: number; h: number; offset: number }>();
  private pendingSeq = 0;
  /** Select tool: the selected strokes, and the Delete / Duplicate bar shown above them. */
  private selection = new Set<Cached>();
  private selectBar: HTMLElement | null = null;
  /** Text box being typed (new, or editing an existing one). */
  private editor: {
    el: HTMLTextAreaElement;
    frame: HTMLElement;
    x: number;
    y: number;
    size: number;
    color: string;
    style: TextStyle;
    /** The box's fixed width (page units), or null: as wide as its text, wrapping at the page edge. */
    wrap: number | null;
    /** The box's set height (page units, taller than its text), or null: as tall as its text. */
    height: number | null;
    original: Cached | null;
    /** The box being edited was deleted (or replaced) on another device meanwhile. */
    gone?: boolean;
  } | null = null;
  /** Where the text box being typed ends (page units; 0 with none), so the page reaches past it. */
  private editorBottom = 0;
  /** Text formatting controls, shown while typing or when only text boxes are selected. */
  private textBar: ReturnType<typeof createTextBar> | null = null;

  /**
   * Version history: another state of the note shown read-only in place of its ink, with what
   * changed marked (new ink highlighted, removed ink faded in red). Null when not previewing.
   */
  private preview: { items: { c: Cached; mark: 'added' | 'removed' | null }[]; drag: { pointerId: number; x0: number; y0: number; sx: number; sy: number } | null } | null = null;

  /** Ink being drawn on the account's other devices. */
  private remote: RemoteInk[] = [];
  /** Another device's change just shown: what it added or changed, and what it took away. */
  private flash: { color: string; at: number; changed: Cached[]; removed: Cached[] } | null = null;
  /** The ink being drawn here, as last reported by liveInk (a new gesture gets a new number). */
  private liveOf: ActiveInput | null = null;
  private liveSeq = 0;

  private dirty = { bg: false, ink: false, live: false, margin: false };
  private rafId = 0;
  private scrollAnim = 0;

  constructor(
    host: HTMLElement,
    private settings: Settings,
    private cb: BoardCallbacks,
  ) {
    this.el = document.createElement('div');
    this.el.className = 'board';
    this.margin = document.createElement('div');
    this.margin.className = 'margin';
    this.area = document.createElement('div');
    this.area.className = 'canvas-area';
    this.bg = document.createElement('canvas');
    this.ink = document.createElement('canvas');
    this.live = document.createElement('canvas');
    this.live.className = 'live';
    this.area.append(this.bg, this.ink, this.live);
    this.el.append(this.margin, this.area);
    host.append(this.el);

    this.settings = { ...settings };
    this.bgCtx = this.bg.getContext('2d')!;
    this.inkCtx = this.ink.getContext('2d')!;
    this.liveCtx = this.live.getContext('2d')!;

    this.applyMarginSide();
    this.bindInput();
    // The browser scrolls the board itself to keep the caret of a text box in view as it grows. The
    // page is drawn by the app, so that scroll becomes the app's own (the page, its margin and the
    // box move together) and the board itself stays put.
    this.area.addEventListener('scroll', () => {
      const dx = this.area.scrollLeft, dy = this.area.scrollTop;
      if (!dx && !dy) return;
      this.area.scrollTop = 0;
      this.area.scrollLeft = 0;
      this.setScroll(this.scrollY + dy / this.scale, this.scrollX + dx / this.scale);
    });
    // Text measured while its font was still loading is measured again once it arrives.
    document.fonts?.addEventListener?.('loadingdone', this.onFonts);
    this.resizer.observe(this.area);
    this.resize();
  }

  private onFonts = () => this.remeasureText();
  private resizer = new ResizeObserver(() => this.resize());

  /** The app is going away (signed out, locked): let go of what outlives the page's elements. */
  destroy() {
    document.fonts?.removeEventListener?.('loadingdone', this.onFonts);
    this.resizer.disconnect();
    this.dropImages([]);
  }

  // ----------------------------- public API -----------------------------

  /**
   * The open note changed elsewhere (another device or tab): show its strokes as they are now, keeping
   * the place on the page, the selection (of strokes still there) and a text box being typed. False,
   * changing nothing, while a stroke, drag or history preview is under way: try again later.
   */
  /** Whether refreshStrokes would show a note's new strokes now (nothing is under way). */
  canRefresh(noteId: string) {
    return noteId === this.noteId && !this.active && !this.preview;
  }

  refreshStrokes(noteId: string, strokes: Stroke[], flash?: string): boolean {
    if (!this.canRefresh(noteId)) return false;
    const fresh = strokes.filter(drawable).sort(stackOrder);
    const key = (x: Stroke) => JSON.stringify(x);
    if (fresh.length === this.strokes.length && fresh.every((x, i) => x.id === this.strokes[i].s.id && key(x) === key(this.strokes[i].s))) return true;
    const old = new Map(this.strokes.map((c) => [c.s.id, c]));
    const kept = new Set(fresh.map((x) => x.id));
    const removed = this.strokes.filter((c) => !kept.has(c.s.id));
    const selected = new Set([...this.selection].map((c) => c.s.id));
    this.strokes = [];
    this.byId.clear();
    for (const x of fresh) {
      const c = old.get(x.id);
      if (c && key(c.s) === key(x)) this.place(c); // unchanged: no need to measure it again
      else this.cache(x);
    }
    this.selection = new Set([...selected].map((id) => this.byId.get(id)).filter((c): c is Cached => !!c));
    // A text box being edited keeps the copy its editing started from, so closing it unchanged saves
    // nothing (another device's change to it stays). Deleted elsewhere: what is typed becomes a new box.
    if (this.editor?.original && !this.byId.has(this.editor.original.s.id)) this.editor.gone = true;
    // Another device's change: mark it in that device's colour for a moment.
    if (flash) {
      const changed = fresh.filter((x) => key(old.get(x.id)?.s ?? ({} as Stroke)) !== key(x)).map((x) => this.byId.get(x.id)!);
      if (changed.length || removed.length) this.flash = { color: flash, at: performance.now(), changed, removed };
    }
    this.invalidate('bg', 'ink', 'live', 'margin');
    return true;
  }

  /**
   * The ink being drawn here now, for the account's other devices to show as it is drawn: a line
   * (its points so far) or a shape being dragged (all its lines). `g` changes with each new line.
   * Null when nothing is being drawn.
   */
  liveInk(): { g: number; note: string; tool: 'pen' | 'highlighter'; color: string; width: number; dash?: 'dashed' | 'dotted'; points: number[] | null; parts: number[][] | null } | null {
    const a = this.active;
    if (!a || this.preview || (a.kind !== 'draw' && !a.shape)) return null;
    if (a !== this.liveOf) {
      this.liveOf = a;
      this.liveSeq++;
    }
    if (a.shape) {
      const st = this.shapeStroke([]);
      return { g: this.liveSeq, note: this.noteId, tool: 'pen', color: st.color, width: st.width, dash: st.dash, points: null, parts: this.shapeOf(a).filter((p) => p.length) };
    }
    const hl = this.tool === 'highlighter';
    return {
      g: this.liveSeq,
      note: this.noteId,
      tool: hl ? 'highlighter' : 'pen',
      color: hl ? this.settings.highlighterColor : this.settings.penColor,
      width: hl ? this.settings.highlighterWidth : this.settings.penWidth,
      points: a.points,
      parts: null,
    };
  }

  /** Show what the account's other devices are drawing on this note now. */
  setRemoteInk(ink: RemoteInk[]) {
    if (!ink.length && !this.remote.length) return;
    this.remote = ink;
    this.invalidate('live');
  }

  setStrokes(noteId: string, strokes: Stroke[]) {
    // The same note reloading (its saved strokes arriving after it opened) keeps a text box being
    // typed; a different note finishes it first.
    const sameNote = noteId === this.noteId && !!this.editor;
    if (!sameNote) this.commitText();
    this.clearSelection();
    this.cancelActive();
    // Placeholders belong to the note they were made in: they do not follow to another note.
    if (noteId !== this.noteId && this.pending.size) {
      this.pending.clear();
      this.updateBusy();
    }
    if (!sameNote) this.dropImages(strokes);
    if (noteId !== this.noteId) {
      // Another note: what the other devices do on the last one is not shown on it.
      this.flash = null;
      this.remote = [];
    }
    this.noteId = noteId;
    this.area.dataset.note = noteId; // which note the board shows (tests wait for it)
    this.strokes = [];
    this.byId.clear();
    // In stacking order, whatever order storage handed them over in (this device's storage keeps
    // a changed stroke at the end of its list).
    for (const s of [...strokes].sort(stackOrder)) if (drawable(s)) this.cache(s);
    if (sameNote) {
      // Keep the place on the page, and point an edit at the freshly loaded copy of its text box.
      const ed = this.editor!;
      if (ed.original) ed.original = this.byId.get(ed.original.s.id) ?? null;
      this.invalidate('bg', 'ink', 'live', 'margin');
      return;
    }
    this.scrollY = 0;
    // Unlock the first empty strip after existing content, so you can continue where you left off.
    const H = this.settings.stripHeight;
    const next = this.strokes.length ? Math.floor(this.contentBottom() / H) + 1 : 0;
    this.unlocked = new Set([next]);
    this.ensureVisible(next, false);
    this.cb.onUnlockChange(this.unlockedList());
    this.invalidate('bg', 'ink', 'live', 'margin');
  }

  /** Re-add strokes (undo of erase / redo of add). */
  addStrokes(strokes: Stroke[]) {
    for (const s of strokes) if (drawable(s) && !this.byId.has(s.id)) this.cache(s);
    this.invalidate('ink', 'bg', 'margin');
  }

  removeStrokes(ids: string[]) {
    const set = new Set(ids);
    for (const c of this.selection) if (set.has(c.s.id)) this.selection.delete(c);
    this.invalidate('live');
    if (this.editor?.original && set.has(this.editor.original.s.id)) this.closeEditor();
    this.strokes = this.strokes.filter((c) => !set.has(c.s.id));
    for (const id of ids) this.byId.delete(id);
    this.invalidate('ink');
  }

  updateSettings(s: Settings) {
    const oldH = this.settings.stripHeight;
    const oldMode = this.settings.mode;
    this.settings = { ...s }; // own copy, so changes can be compared with the previous settings
    if (s.mode !== 'split') this.dividerArmed = false;
    if (oldMode === 'multi' && s.mode === 'strips') {
      // Leaving multi-strip locks everything; unlock one strip again by tapping its lock.
      this.unlocked.clear();
      this.cb.onUnlockChange([]);
    }
    if (s.mode !== 'free') {
      this.fingers.clear();
      this.pan = null;
      if (this.zoom !== 1 || this.scrollX) {
        this.zoom = 1; // back to strips: normal size again
        this.scrollX = 0;
        this.scale = this.baseScale;
      }
    }
    if (s.stripHeight !== oldH) {
      // Keep the same place on the page: map each unlocked strip to the new strip under its centre.
      this.unlocked = new Set([...this.unlocked].map((i) => Math.floor(((i + 0.5) * oldH) / s.stripHeight)));
      this.cb.onUnlockChange(this.unlockedList());
    }
    this.applyMarginSide();
    this.invalidate('bg', 'ink', 'live', 'margin');
  }

  setTool(t: Tool) {
    if (t !== 'text') this.commitText();
    if (t !== 'select') this.clearSelection();
    this.tool = t;
    this.eraserCursor = null;
    this.invalidate('live');
  }

  /** Move the single unlocked strip up/down (dir = +/-1) and scroll it into a comfortable spot. */
  stepLine(dir: 1 | -1) {
    const H = this.settings.stripHeight;
    let i: number;
    if (this.unlocked.size === 0) {
      i = Math.max(0, Math.floor((this.scrollY + (this.viewH / this.scale) * 0.3) / H));
    } else {
      const list = this.unlockedList();
      i = dir > 0 ? list[list.length - 1] + 1 : list[0] - 1;
    }
    i = Math.max(0, i);
    this.unlocked = new Set([i]);
    this.cb.onUnlockChange([i]);
    this.ensureVisible(i, true);
    this.invalidate('bg', 'margin');
  }

  lockAll() {
    this.unlocked.clear();
    this.panes = { top: false, bottom: false };
    this.cb.onUnlockChange([]);
    this.invalidate('bg', 'live', 'margin');
  }

  scrollBy(dyLogical: number) {
    this.setScroll(this.scrollY + dyLogical);
  }

  /** Dark mode: a dark page, ink shown in readable colours (the strokes themselves keep theirs). */
  private dark = false;
  /** Drawing for a picture or PDF: real colours on white, whatever the theme. */
  private exporting = false;
  setDark(on: boolean) {
    this.dark = on;
    P = on ? PALETTES.dark : PALETTES.light;
    this.cursorCache = null;
    this.el.classList.toggle('dark', on);
    if (this.editor) this.positionEditor();
    this.invalidate('bg', 'ink', 'live', 'margin');
  }
  /** An ink colour as it is shown now. */
  shownColor(color: string) {
    return this.dark && !this.exporting ? darkInk(color) : color;
  }

  /** The note's strokes as shown (not a preview). */
  allStrokes(): Stroke[] {
    return this.strokes.map((c) => c.s);
  }

  get previewing() {
    return !!this.preview;
  }

  /**
   * Show strokes read-only instead of the note's own (version history). `marks` says which are new
   * ('added') and which are gone ('removed', drawn faded); unmarked ones are unchanged. The place on
   * the page is kept, so versions can be compared where you are looking.
   */
  showPreview(strokes: { s: Stroke; mark: 'added' | 'removed' | null }[]) {
    this.commitText();
    this.clearSelection();
    this.cancelActive();
    this.eraserCursor = null;
    this.flash = null; // another device's change is not part of the version shown
    // Gone ink first, so what is there now is drawn over it.
    const order = strokes.filter(({ s }) => drawable(s)).sort((a, b) => Number(b.mark === 'removed') - Number(a.mark === 'removed'));
    this.preview = { items: order.map(({ s, mark }) => ({ c: this.measure(s), mark })), drag: null };
    this.el.classList.add('previewing');
    this.invalidate('bg', 'ink', 'live', 'margin');
  }

  endPreview() {
    if (!this.preview) return;
    this.preview = null;
    this.el.classList.remove('previewing');
    this.setScroll(this.scrollY, this.scrollX); // back within the note's own length
    this.invalidate('bg', 'ink', 'live', 'margin');
  }

  /** Render the whole note to a PNG. */
  async exportPNG(): Promise<Blob> {
    const c = await this.renderPage();
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Export failed'))), 'image/png'));
  }

  /** The whole note drawn on a white page (for pictures and PDFs). */
  async renderPage(): Promise<HTMLCanvasElement> {
    const bottom = Math.max(this.contentBottom() + 40, 400);
    let s = 1.6;
    const maxH = 30000;
    if (bottom * s > maxH) s = maxH / bottom;
    const c = document.createElement('canvas');
    c.width = Math.round(PAGE_W * s);
    c.height = Math.round(bottom * s);
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.setTransform(s, 0, 0, s, 0, 0);
    await this.allImagesLoaded();
    const look = P;
    this.exporting = true;
    P = PALETTES.light;
    try {
      for (const pass of [true, false]) for (const cs of this.strokes) if ((cs.s.tool === 'image') === pass) this.drawStroke(ctx, cs);
    } finally {
      this.exporting = false;
      P = look;
    }
    return c;
  }

  isEmpty() {
    return this.strokes.length === 0;
  }

  // ----------------------------- geometry -----------------------------

  private cache(s: Stroke): Cached {
    const c = this.measure(s);
    this.place(c);
    return c;
  }

  /**
   * The time for something added on top now: the clock, or just above the top stroke when that is
   * later (a restore or a duplicate may have timed strokes a little ahead), so it is never underneath.
   */
  topTime(): number {
    const top = this.strokes[this.strokes.length - 1];
    return Math.max(Date.now(), top ? strokeTime(top.s) + 1 : 0);
  }

  /** Put a stroke into the stack at its place by age (usually the top: new strokes are the newest). */
  private place(c: Cached) {
    let i = this.strokes.length;
    while (i > 0 && stackOrder(c.s, this.strokes[i - 1].s) < 0) i--;
    this.strokes.splice(i, 0, c);
    this.byId.set(c.s.id, c);
  }

  /** A stroke's bounds and drawing data. */
  private measure(s: Stroke): Cached {
    if (s.tool === 'image') {
      const [l, t, , r, b] = s.points;
      return { s, minX: Math.min(l, r), minY: Math.min(t, b), maxX: Math.max(l, r), maxY: Math.max(t, b), variable: false, path: null };
    }
    if (s.tool === 'text') {
      // A bundled font (handwriting) may still be loading: measure again once it is in.
      const font = fontCss(s.font, s.width);
      if (s.font?.family && typeof document.fonts?.check === 'function' && !document.fonts.check(font)) void document.fonts.load(font).then(() => this.remeasureText(), () => {});
      const b = layoutText(s.text ?? '', s.width, s.font, s.points[0], textWrap(s));
      return { s, minX: s.points[0], minY: s.points[1], maxX: s.points[0] + b.w, maxY: s.points[1] + Math.max(b.h, textHeight(s) ?? 0), variable: false, path: null, lines: b.lines };
    }
    const p = s.points;
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i],
        y = p[i + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const pad = s.width * pressureFactor(1) * 0.5 + 1;
    return {
      s,
      minX: minX - pad,
      minY: minY - pad,
      maxX: maxX + pad,
      maxY: maxY + pad,
      variable: byPressure(s.tool, p),
      path: null,
    };
  }

  private contentBottom(): number {
    let b = 0;
    for (const c of this.strokes) if (c.maxY > b) b = c.maxY;
    for (const { c } of this.preview?.items ?? []) if (c.maxY > b) b = c.maxY;
    return b;
  }

  private pageHeight(): number {
    const H = this.settings.stripHeight;
    const maxUnlocked = this.unlocked.size ? Math.max(...this.unlocked) : 0;
    // A text box being typed counts too: the page grows as it does.
    const bottom = Math.max(this.contentBottom(), this.editorBottom);
    return Math.max(bottom + H * 8, (maxUnlocked + 6) * H, this.viewH / this.scale + H);
  }

  private setScroll(y: number, x = this.scrollX) {
    const max = Math.max(0, this.pageHeight() - this.viewH / this.scale);
    const ny = Math.min(Math.max(0, y), max);
    const nx = Math.min(Math.max(0, x), Math.max(0, PAGE_W - this.viewW / this.scale));
    if (ny === this.scrollY && nx === this.scrollX) return;
    this.scrollY = ny;
    this.scrollX = nx;
    this.invalidate('bg', 'ink', 'live', 'margin');
  }

  private ensureVisible(i: number, animate: boolean) {
    const H = this.settings.stripHeight;
    const viewLogical = this.viewH / this.scale;
    const top = i * H;
    const bottom = top + H;
    let target = this.scrollY;
    // Keep the active strip in the upper ~60% of the screen so the palm has room below.
    if (bottom > this.scrollY + viewLogical * 0.6) target = bottom - viewLogical * 0.6;
    if (top < this.scrollY) target = top - H * 0.5;
    if (target === this.scrollY) return;
    if (!animate) return this.setScroll(target);
    cancelAnimationFrame(this.scrollAnim);
    const from = this.scrollY;
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 220);
      const e = 1 - Math.pow(1 - k, 3);
      this.setScroll(from + (target - from) * e);
      if (k < 1) this.scrollAnim = requestAnimationFrame(step);
    };
    this.scrollAnim = requestAnimationFrame(step);
  }

  private unlockedList(): number[] {
    return [...this.unlocked].sort((a, b) => a - b);
  }

  private get free(): boolean {
    return this.settings.mode === 'free';
  }

  private get multi(): boolean {
    return this.settings.mode === 'multi';
  }

  private get split(): boolean {
    return this.settings.mode === 'split';
  }

  /** Split mode: the divider's position in board pixels from the top. */
  private get dividerY(): number {
    return this.viewH * Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, this.settings.splitRatio));
  }

  private isUnlockedAt(y: number): boolean {
    if (this.free) return y >= 0; // free whiteboard: the whole page takes ink
    if (this.split) {
      // Panes are fixed on screen; the page scrolls under them.
      const screenY = (y - this.scrollY) * this.scale;
      return y >= 0 && (screenY < this.dividerY ? this.panes.top : this.panes.bottom);
    }
    return y >= 0 && this.unlocked.has(Math.floor(y / this.settings.stripHeight));
  }

  /** Screen coordinates to page units (taking a manually rotated app into account). */
  private toLogical(clientX: number, clientY: number) {
    const p = clientToApp(clientX, clientY);
    return this.appToLogical(p.x, p.y);
  }

  /** App coordinates (see orientation.ts) to page units. */
  private appToLogical(x: number, y: number, r = appRect(this.live)) {
    return { x: (x - r.left) / this.scale + this.scrollX, y: (y - r.top) / this.scale + this.scrollY };
  }

  private toggleStrip(i: number) {
    if (i < 0 || this.free) return;
    if (this.multi) {
      if (this.unlocked.has(i)) this.unlocked.delete(i);
      else this.unlocked.add(i);
    } else if (this.unlocked.has(i)) {
      this.unlocked.clear();
    } else {
      this.unlocked = new Set([i]);
    }
    this.cb.onUnlockChange(this.unlockedList());
    this.invalidate('bg', 'margin');
  }

  private applyMarginSide() {
    this.el.classList.toggle('margin-right', this.settings.marginSide === 'right');
    this.el.classList.toggle('free', this.free);
  }

  // ----------------------------- input -----------------------------

  private bindInput() {
    const L = this.live;
    L.addEventListener('pointerdown', (e) => {
      const previous = this.active;
      // A fresh primary touch can have a new id. Pens and mice usually reuse theirs.
      if (previous?.kind === 'draw' && previous.pointerType === e.pointerType && (e.isPrimary || previous.pointerId === e.pointerId)) {
        this.endContact(previous.pointerId, false);
      }
      this.down.add(e.pointerId);
      this.onDown(e);
    });
    L.addEventListener('pointermove', (e) => this.onMove(e));
    L.addEventListener('pointerup', (e) => this.endContact(e.pointerId, false));
    L.addEventListener('pointercancel', (e) => this.endContact(e.pointerId, true));
    const endUncapturedContact = (e: PointerEvent) => {
      if (!L.hasPointerCapture(e.pointerId)) this.endContact(e.pointerId, false);
    };
    L.addEventListener('lostpointercapture', endUncapturedContact);
    L.addEventListener('pointerleave', (e) => {
      endUncapturedContact(e);
      if (this.eraserCursor && !this.active) {
        this.eraserCursor = null;
        this.invalidate('live');
      }
    });
    L.addEventListener('contextmenu', (e) => e.preventDefault());

    // Touches on the board are fully handled here. Cancelling the touch events stops the browser
    // from treating a sideways stroke as a gesture, such as swipe-to-go-back navigation.
    // (Pointer events, which do the drawing, still arrive.)
    const block = (e: TouchEvent) => {
      // Let the text box (caret, selection) and the selection's buttons take taps.
      if ((e.target as Element | null)?.closest?.('textarea, .select-bar, .text-bar')) return;
      if (e.cancelable) e.preventDefault();
    };
    this.el.addEventListener('touchstart', block, { passive: false });
    this.el.addEventListener('touchmove', block, { passive: false });

    this.el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const mult = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.viewH : 1;
        if (e.ctrlKey && this.free) {
          // Trackpad pinch / Ctrl+wheel: zoom around the pointer.
          const at = this.toLogical(e.clientX, e.clientY);
          this.setZoom(this.zoom * Math.exp(-e.deltaY * mult * 0.002));
          const r = appRect(this.live);
          const p = clientToApp(e.clientX, e.clientY);
          this.setScroll(at.y - (p.y - r.top) / this.scale, at.x - (p.x - r.left) / this.scale);
          return;
        }
        const d = deltaToApp(e.deltaX * mult, e.deltaY * mult);
        this.setScroll(this.scrollY + d.dy / this.scale, this.scrollX + d.dx / this.scale);
      },
      { passive: false },
    );

    const M = this.margin;
    M.addEventListener('pointerdown', (e) => {
      if (this.marginDrag) return;
      e.preventDefault();
      M.setPointerCapture(e.pointerId);
      // Split mode: once the divider was armed by tapping its grip, the next drag moves it.
      this.marginDrag = { pointerId: e.pointerId, y0: clientToApp(e.clientX, e.clientY).y, scroll0: this.scrollY, moved: false, divider: this.split && this.dividerArmed };
    });
    M.addEventListener('pointermove', (e) => {
      const d = this.marginDrag;
      if (!d || d.pointerId !== e.pointerId) return;
      const y = clientToApp(e.clientX, e.clientY).y;
      const dy = y - d.y0;
      if (!d.moved && Math.abs(dy) > 10) d.moved = true;
      if (!d.moved) return;
      if (d.divider) {
        const r = appRect(M);
        this.settings.splitRatio = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, (y - r.top) / this.viewH));
        this.invalidate('bg', 'live', 'margin');
      } else this.setScroll(d.scroll0 - dy / this.scale);
    });
    const endMargin = (e: PointerEvent, cancelled: boolean) => {
      const d = this.marginDrag;
      if (!d || d.pointerId !== e.pointerId) return;
      this.marginDrag = null;
      const r = appRect(M);
      const py = clientToApp(e.clientX, e.clientY).y - r.top;
      if (d.divider && d.moved) {
        // One move per activation, so a later scroll can never shift the divider by accident.
        this.dividerArmed = false;
        this.cb.onSplitRatio?.(this.settings.splitRatio);
        this.invalidate('live', 'margin');
        return;
      }
      if (d.moved || cancelled) return;
      if (this.split) {
        if (Math.abs(py - this.dividerY) <= SPLIT_GRIP / 2 + 4) this.dividerArmed = !this.dividerArmed;
        else if (py < this.dividerY) this.panes.top = !this.panes.top;
        else this.panes.bottom = !this.panes.bottom;
        this.invalidate('bg', 'live', 'margin');
        return;
      }
      this.toggleStrip(Math.floor((py / this.scale + this.scrollY) / this.settings.stripHeight));
    };
    M.addEventListener('pointerup', (e) => endMargin(e, false));
    M.addEventListener('pointercancel', (e) => endMargin(e, true));
    M.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private onDown(e: PointerEvent) {
    if (this.preview) {
      // Read-only: any drag scrolls the page.
      if (this.preview.drag) return;
      e.preventDefault();
      try {
        this.live.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const p = clientToApp(e.clientX, e.clientY);
      this.preview.drag = { pointerId: e.pointerId, x0: p.x, y0: p.y, sx: this.scrollX, sy: this.scrollY };
      return;
    }
    if (e.pointerType === 'pen') this.penSeen = true;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const size = contactSize(e);
    const pt = this.toLogical(e.clientX, e.clientY);
    if (this.free && e.pointerType === 'touch' && size <= this.palmLimit && this.tryStartPan(e)) return;

    let accept = true;
    let palm = false;
    if (this.active) accept = false; // first-touch lock: one stroke at a time
    else if (e.pointerType === 'touch') {
      if (this.settings.penOnlyWhenPenSeen && this.penSeen) accept = false;
      else if (size > this.palmLimit) {
        accept = false; // too big -> palm
        palm = true;
      }
    }
    // Only unlocked strips take input; a selection's resize handles can always be grabbed, wherever
    // the selection reaches.
    const onGrip = this.tool === 'select' && (this.textHandle(pt.x, pt.y) != null || this.onHandle(pt.x, pt.y));
    const locked = !onGrip && !this.isUnlockedAt(pt.y);
    if (accept && locked) accept = false;
    if (!this.noteId || this.loading) accept = false; // no note open yet, or its ink still loading
    this.cb.onContact(size, e.pointerType, accept);
    if (!accept) {
      this.refused(e, size, palm, locked);
      return;
    }

    if (this.tool === 'text') {
      e.preventDefault();
      this.commitText();
      const hit = this.textAt(pt.x, pt.y);
      if (hit) {
        // On a text box: dragging moves it, a tap (see finish) opens it for editing.
        try {
          this.live.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        this.selection = new Set([hit]);
        this.active = { pointerId: e.pointerId, pointerType: e.pointerType, kind: 'move', start: performance.now(), points: [], erased: [], raw: null, move: { x0: pt.x, y0: pt.y, dx: 0, dy: 0 }, textPress: hit };
        this.invalidate('ink', 'live');
        return;
      }
      // The tap marks where the first line is, so the caret sits under the pen.
      this.openEditor(pt.x, pt.y - this.settings.textSize * 0.6, this.settings.textSize, this.settings.penColor, cleanStyle(this.settings.textStyle), null);
      return;
    }

    e.preventDefault();
    try {
      this.live.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const edge = this.tool === 'select' ? this.textHandle(pt.x, pt.y) : null;
    if (edge) {
      const c = this.oneTextBox()!;
      const st = c.s;
      const b = layoutText(st.text ?? '', st.width, st.font, st.points[0], textWrap(st));
      const height = textHeight(st);
      const start = { x: st.points[0], y: st.points[1], w: textWrap(st) ?? b.w, h: Math.max(b.h, height ?? 0), height };
      this.active = { pointerId: e.pointerId, pointerType: e.pointerType, kind: 'scale', start: performance.now(), points: [], erased: [], raw: null, textResize: { c, edge, x0: pt.x, y0: pt.y, start, next: st } };
      this.invalidate('ink', 'live');
      return;
    }
    if (this.tool === 'select' && this.onHandle(pt.x, pt.y)) {
      const b = this.selectionBox()!;
      this.active = { pointerId: e.pointerId, pointerType: e.pointerType, kind: 'scale', start: performance.now(), points: [], erased: [], raw: null, scale: { ax: b.minX, ay: b.minY, bx: b.maxX, by: b.maxY, f: 1 } };
      this.invalidate('ink', 'live');
      return;
    }
    if (this.tool === 'select') {
      // Inside the current selection: drag it. Elsewhere: start a new lasso.
      const b = this.selectionBox();
      const inside = b && pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY;
      if (!inside) this.clearSelection();
      this.active = {
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        kind: inside ? 'move' : 'lasso',
        start: performance.now(),
        points: [],
        erased: [],
        raw: null,
        ...(inside
          ? { move: { x0: pt.x, y0: pt.y, dx: 0, dy: 0 } }
          : this.settings.selectMode === 'rect'
            ? { rect: { x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y } }
            : { lasso: [pt.x, pt.y] }),
      };
      this.invalidate('ink', 'live');
      return;
    }
    this.active = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      kind: this.tool === 'eraser' ? 'erase' : this.tool === 'shape' ? 'shape' : 'draw',
      start: performance.now(),
      points: [],
      erased: [],
      raw: null,
      size,
    };
    if (this.active.kind === 'shape') {
      this.active.shape = { x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y, constrain: e.shiftKey };
      this.invalidate('live');
      return;
    }
    this.addPoint(pt.x, pt.y, this.pressureOf(e));
  }

  /**
   * A press that did not write. Two things people run into, explained instead of looking broken:
   * a lone touch in the writing area refused as a palm (automatic detection learns again: someone
   * is writing with a bigger contact than before), and taps on a locked part of the page.
   */
  private refused(e: PointerEvent, size: number, palm: boolean, locked: boolean) {
    if (!this.noteId || this.loading || this.active) return;
    if (palm && !locked && this.down.size === 1 && this.settings.palmMode !== 'manual') {
      const p = clientToApp(e.clientX, e.clientY);
      this.refusedTouch = { id: e.pointerId, x: p.x, y: p.y, size };
      return;
    }
    if (locked && !palm && !(e.pointerType === 'touch' && this.settings.penOnlyWhenPenSeen && this.penSeen)) {
      const now = Date.now();
      this.lockedTaps = [...this.lockedTaps.filter((t) => now - t < 8000), now];
      if (this.lockedTaps.length >= 3) {
        this.lockedTaps = [];
        this.cb.onLockedTouches?.();
      }
    }
  }

  private onMove(e: PointerEvent) {
    const rt = this.refusedTouch;
    if (rt && rt.id === e.pointerId) {
      // A refused "palm" that moves like writing, alone on the screen: someone writing with a
      // bigger contact than learned. A few of those and detection adjusts to them.
      if (this.down.size !== 1) this.refusedTouch = null;
      else {
        const p = clientToApp(e.clientX, e.clientY);
        if (Math.hypot(p.x - rt.x, p.y - rt.y) >= 25) {
          this.refusedTouch = null;
          if (this.palm.missed(rt.size)) this.cb.onPalmRelearn?.();
        }
      }
      return;
    }
    const pd = this.preview?.drag;
    if (this.preview) {
      if (pd?.pointerId === e.pointerId) {
        const p = clientToApp(e.clientX, e.clientY);
        this.setScroll(pd.sy - (p.y - pd.y0) / this.scale, pd.sx - (p.x - pd.x0) / this.scale);
      }
      return;
    }
    if (this.fingers.has(e.pointerId)) {
      this.fingers.set(e.pointerId, { ...clientToApp(e.clientX, e.clientY), t: this.fingers.get(e.pointerId)!.t });
      if (this.pan) {
        const g = this.fingerGeometry();
        if (this.pan.startDist > 0) this.setZoom((this.pan.startZoom * g.dist) / this.pan.startDist);
        const r = appRect(this.live);
        this.setScroll(this.pan.anchorY - (g.cy - r.top) / this.scale, this.pan.anchorX - (g.cx - r.left) / this.scale);
        return;
      }
    }
    const a = this.active;
    if (!a) this.hoverCursor(e);
    if (!a || a.pointerId !== e.pointerId) {
      if (!a && this.tool === 'eraser' && e.pointerType === 'mouse') {
        this.eraserCursor = this.toLogical(e.clientX, e.clientY);
        this.invalidate('live');
      }
      return;
    }
    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    const list = events.length ? events : [e];
    const rect = appRect(this.live);
    for (const ev of list) {
      if (a.kind === 'draw' && e.pointerType !== 'touch' && ev.buttons === 0) {
        this.endContact(e.pointerId, false);
        return;
      }
      // A contact growing past the palm limit: a palm settling right after it lands (drop the
      // stroke), or a finger or soft stylus widening as it presses or tilts in a stroke that has
      // been going for a while (that is writing: keep it, and let automatic detection widen its
      // limit so strokes like it are safe). Only a sudden huge contact ends an established stroke,
      // keeping what was drawn; nothing written for a while ever vanishes.
      const grown = a.pointerType === 'touch' ? contactSize(ev) : 0;
      if (grown > this.palmLimit) {
        if (performance.now() - a.start < PALM_SETTLE_MS) {
          this.cb.onContact(grown, 'touch', false);
          this.cancelActive();
          return;
        }
        if (grown > this.palmLimit * 2) {
          this.finish();
          return;
        }
        if (this.settings.palmMode !== 'manual') this.palm.widen(grown);
      }
      // Learning takes the biggest the contact gets (a fingertip widens as it presses), so the limit
      // it learns always lets the same strokes through again.
      if (a.pointerType === 'touch' && a.size !== undefined) a.size = Math.max(a.size, contactSize(ev));
      const pos = clientToApp(ev.clientX, ev.clientY);
      const pt = this.appToLogical(pos.x, pos.y, rect);
      if (a.textResize) {
        const t = a.textResize;
        const st = t.c.s;
        const r = resizeTextBox(t.start, t.edge, pt.x - t.x0, pt.y - t.y0, textMinWidth(st.width), (w) => layoutText(st.text ?? '', st.width, st.font, t.start.x, w).h);
        t.next = { ...st, points: textPoints(r.x, r.y, r.wrap, r.height) };
        this.invalidate('live');
        continue;
      }
      if (a.scale) {
        const { ax, ay, bx, by } = a.scale;
        const f = Math.max(0.05, Math.max((pt.x - ax) / Math.max(1, bx - ax), (pt.y - ay) / Math.max(1, by - ay)));
        // Not past the page's right side.
        const right = this.selectionBounds()?.maxX ?? bx;
        a.scale.f = Math.min(f, Math.max(1, (PAGE_W - ax) / Math.max(1, right - ax)));
        this.invalidate('live');
        continue;
      }
      if (a.move) {
        const d = this.keepOnPage(pt.x - a.move.x0, pt.y - a.move.y0);
        a.move.dx = d.dx;
        a.move.dy = d.dy;
        this.invalidate('live');
        continue;
      }
      if (a.rect) {
        a.rect.x1 = pt.x;
        a.rect.y1 = pt.y;
        this.invalidate('live');
        continue;
      }
      if (a.lasso) {
        const n = a.lasso.length;
        if (Math.hypot(pt.x - a.lasso[n - 2], pt.y - a.lasso[n - 1]) >= 2) a.lasso.push(pt.x, pt.y);
        this.invalidate('live');
        continue;
      }
      if (a.shape) {
        // A drag past the board's edge stops at the page's: nothing past it can be scrolled to.
        a.shape.x1 = Math.min(PAGE_W, Math.max(0, pt.x));
        a.shape.y1 = Math.max(0, pt.y);
        a.shape.constrain = ev.shiftKey;
        this.invalidate('live');
      } else this.addPoint(pt.x, pt.y, this.pressureOf(ev));
    }
  }

  private endContact(pointerId: number, cancelled: boolean) {
    this.down.delete(pointerId);
    if (this.refusedTouch?.id === pointerId) this.refusedTouch = null;
    if (this.preview) {
      if (this.preview.drag?.pointerId === pointerId) this.preview.drag = null;
      return;
    }
    if (this.fingers.delete(pointerId) && this.pan) {
      if (this.fingers.size < 2) this.pan = null;
      return;
    }
    const a = this.active;
    if (!a || a.pointerId !== pointerId) return;
    const dur = performance.now() - a.start;
    if (cancelled && dur < SETTLE_MS && a.points.length <= 6) {
      this.cancelActive();
      return;
    }
    // Lift, hover and capture-loss positions can already lie between letters.
    // Finish at the last sample taken while the tip was on the surface.
    this.finish();
  }

  /**
   * Free mode two-finger scroll. Records finger-sized touches; when a second one lands within
   * PAN_PAIR_MS of the first, scrolling starts (and a just-started stroke from the first finger is dropped).
   * A resting palm plus a pen never qualifies: they don't land together. Returns true if this touch now scrolls.
   */
  private tryStartPan(e: PointerEvent): boolean {
    const now = performance.now();
    for (const [id, f] of this.fingers) if (now - f.t > 5000) this.fingers.delete(id); // stale entries
    this.fingers.set(e.pointerId, { ...clientToApp(e.clientX, e.clientY), t: now });
    if (this.pan || this.fingers.size !== 2) return !!this.pan;
    const [a, b] = [...this.fingers.values()];
    if (Math.abs(a.t - b.t) > PAN_PAIR_MS) return false;
    const act = this.active;
    if (act) {
      if (!this.fingers.has(act.pointerId) || now - act.start > PAN_DROP_STROKE_MS) return false;
      this.cancelActive();
    }
    try {
      this.live.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const g = this.fingerGeometry();
    const anchor = this.appToLogical(g.cx, g.cy);
    this.pan = { startDist: g.dist, startZoom: this.zoom, anchorX: anchor.x, anchorY: anchor.y };
    return true;
  }

  /** Centre of the (first two) fingers and the distance between them, in app coordinates. */
  private fingerGeometry() {
    const [a, b] = [...this.fingers.values()];
    if (!b) return { cx: a.x, cy: a.y, dist: 0 };
    return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, dist: Math.hypot(a.x - b.x, a.y - b.y) };
  }

  /** Free mode only: zoom between 1x (page fits the width) and MAX_ZOOM. */
  private setZoom(z: number) {
    const nz = this.free ? Math.min(MAX_ZOOM, Math.max(1, z)) : 1;
    if (nz === this.zoom) return;
    this.zoom = nz;
    this.scale = this.baseScale * nz;
    this.invalidate('bg', 'ink', 'live', 'margin');
  }

  private pressureOf(e: PointerEvent): number {
    if (e.pointerType === 'pen') return e.pressure > 0 ? Math.min(1, e.pressure) : 0.5;
    return 0.5;
  }

  private addPoint(x: number, y: number, p: number) {
    const a = this.active!;
    const pts = a.points;
    const n = pts.length;
    if (a.kind === 'draw') {
      // Ink taken past the board's edge runs along the page's edge (past it, it could never be seen).
      x = Math.min(PAGE_W, Math.max(0, x));
      y = Math.max(0, y);
      a.raw = [x, y, p];
      // Stabilizer: each point moves only part of the way from the previous one towards the pen,
      // which evens out tremor. 0 = off; at 1 the line trails the pen by ~85% per sample.
      const k = Math.min(0.85, Math.max(0, this.settings.smoothing) * 0.85);
      if (n >= 3 && k > 0) {
        x = pts[n - 3] + (x - pts[n - 3]) * (1 - k);
        y = pts[n - 2] + (y - pts[n - 2]) * (1 - k);
        p = pts[n - 1] + (p - pts[n - 1]) * (1 - k);
      }
    }
    if (n >= 3) {
      const dx = x - pts[n - 3],
        dy = y - pts[n - 2];
      const minDist = a.kind === 'draw' ? MIN_INK_POINT_DIST : MIN_POINT_DIST;
      if (dx * dx + dy * dy < minDist * minDist) return;
    }
    pts.push(Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round(p * 100) / 100);
    if (a.kind === 'erase') {
      this.eraserCursor = { x, y };
      // Along the way from the last point too, so a quick stroke of the eraser leaves no bits between.
      if (n >= 3) {
        const px = pts[n - 3],
          py = pts[n - 2];
        const steps = Math.floor(Math.hypot(x - px, y - py) / (ERASER_RADIUS / 2));
        for (let k = 1; k < steps; k++) this.eraseAt(px + ((x - px) * k) / steps, py + ((y - py) * k) / steps, a);
      }
      this.eraseAt(x, y, a);
      // The eraser's path is not kept: only the last few points matter.
      if (pts.length > 30) pts.splice(0, pts.length - 30);
    }
    // A stroke has at most MAX_STROKE_POINTS points (what the database and files accept). A longer
    // one is saved as it reaches the limit and carries on as a new stroke from the same point, so
    // the line looks unbroken and nothing is refused later.
    if (a.kind === 'draw' && pts.length >= MAX_STROKE_POINTS * 3) {
      const last = pts.slice(-3);
      a.raw = null;
      this.finish();
      this.active = { ...a, start: performance.now(), points: last, erased: [], raw: null };
    }
    this.invalidate('live');
  }

  private eraseAt(x: number, y: number, a: ActiveInput) {
    const r = ERASER_RADIUS;
    const hit: Cached[] = [];
    for (const c of this.strokes) {
      if (c.s.tool === 'image') continue; // the eraser removes ink, not pictures (select + Delete does)
      if (x < c.minX - r || x > c.maxX + r || y < c.minY - r || y > c.maxY + r) continue;
      if (this.strokeHit(c, x, y, r)) hit.push(c);
    }
    if (!hit.length) return;
    const partial = this.settings.eraserMode !== 'stroke';
    const pieces: Cached[] = [];
    const gone: Cached[] = [];
    for (const c of hit) {
      // Partial: a line keeps what is outside the eraser (its edge where the ink's edge meets it).
      // Text boxes go whole.
      const cut = partial && c.s.tool !== 'text' ? cutStroke(c.s, x, y, r + c.s.width / 2, uuid) : [];
      if (cut === null) continue; // its bounds were near, its ink was not
      gone.push(c);
      for (const st of cut) pieces.push(this.measure(st));
    }
    if (!gone.length) return;
    const ids = new Set(gone.map((h) => h.s.id));
    this.strokes = this.strokes.filter((c) => !ids.has(c.s.id));
    for (const h of gone) {
      this.byId.delete(h.s.id);
      this.selection.delete(h);
      // A piece made earlier in this gesture is not saved yet: it just goes. Anything else was there before.
      if (a.pieces?.has(h.s.id)) a.pieces.delete(h.s.id);
      else a.erased.push(h);
    }
    if (pieces.length) {
      a.pieces ??= new Map();
      for (const c of pieces) {
        this.place(c);
        a.pieces.set(c.s.id, c);
      }
    }
    this.invalidate('ink');
  }

  private strokeHit(c: Cached, x: number, y: number, r: number): boolean {
    if (c.s.tool === 'text' || c.s.tool === 'image') return x >= c.minX - r && x <= c.maxX + r && y >= c.minY - r && y <= c.maxY + r;
    const p = c.s.points;
    const tol = r + c.s.width / 2;
    const tol2 = tol * tol;
    if (p.length === 3) {
      const dx = p[0] - x,
        dy = p[1] - y;
      return dx * dx + dy * dy <= tol2;
    }
    for (let i = 3; i < p.length; i += 3) {
      const x1 = p[i - 3],
        y1 = p[i - 2],
        x2 = p[i],
        y2 = p[i + 1];
      const vx = x2 - x1,
        vy = y2 - y1;
      const len2 = vx * vx + vy * vy;
      let t = len2 ? ((x - x1) * vx + (y - y1) * vy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const dx = x1 + t * vx - x,
        dy = y1 + t * vy - y;
      if (dx * dx + dy * dy <= tol2) return true;
    }
    return false;
  }

  // ----------------------------- text boxes -----------------------------

  /** The topmost text box under a point. */
  private textAt(x: number, y: number): Cached | undefined {
    return [...this.strokes].reverse().find((c) => c.s.tool === 'text' && this.strokeHit(c, x, y, 2));
  }

  /** The pointer's cursor while hovering: it shows what a press there would do. */
  private hoverCursor(e: PointerEvent) {
    if (e.pointerType === 'touch') return;
    const pt = this.toLogical(e.clientX, e.clientY);
    let cursor = this.tool === 'pen' || this.tool === 'highlighter' ? this.inkCursor(this.tool) : 'crosshair';
    if (this.tool === 'text') cursor = this.textAt(pt.x, pt.y) ? 'move' : 'text';
    else if (this.tool === 'select') {
      const b = this.selectionBox();
      const edge = this.textHandle(pt.x, pt.y);
      if (edge) cursor = EDGE_CURSOR[edge];
      else if (b && this.onHandle(pt.x, pt.y)) cursor = 'nwse-resize';
      else if (b && pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY) cursor = 'move';
    }
    if (this.live.style.cursor !== cursor) this.live.style.cursor = cursor;
  }

  /**
   * The pen and highlighter cursors show the tip about to draw, in its colour and size on screen:
   * a solid dot for the pen, a see-through square marker tip for the highlighter (crosshair for
   * anything else, or when the tip would be too large for a cursor).
   */
  private inkCursor(tool: 'pen' | 'highlighter'): string {
    const hl = tool === 'highlighter';
    const color = hl ? this.settings.highlighterColor : this.shownColor(this.settings.penColor);
    const width = hl ? this.settings.highlighterWidth : this.settings.penWidth;
    if (!/^#[0-9a-f]{3,8}$/i.test(color)) return 'crosshair';
    // Browsers ignore cursor images larger than 128 px; stay well under it.
    const d = Math.round(Math.min(hl ? 64 : 40, Math.max(hl ? 10 : 5, width * this.scale)));
    const size = d + 6;
    const c = size / 2;
    const key = `${tool}${color}${d}`;
    if (this.cursorCache?.key === key) return this.cursorCache.css;
    const mark = hl
      ? `<rect x="3" y="${c - d * 0.3}" width="${d}" height="${d * 0.6}" rx="2" fill="${color}" fill-opacity="0.45" stroke="#111827" stroke-opacity="0.55" stroke-width="1"/>`
      : `<circle cx="${c}" cy="${c}" r="${d / 2}" fill="${color}" stroke="#ffffff" stroke-width="1.5"/><circle cx="${c}" cy="${c}" r="${d / 2 + 1}" fill="none" stroke="#111827" stroke-opacity="0.45" stroke-width="1"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${mark}</svg>`;
    const css = `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${Math.round(c)} ${Math.round(c)}, crosshair`;
    this.cursorCache = { key, css };
    return css;
  }
  private cursorCache: { key: string; css: string } | null = null;

  private openEditor(x: number, y: number, size: number, color: string, style: TextStyle, original: Cached | null) {
    const el = document.createElement('textarea');
    el.className = 'text-editor';
    el.setAttribute('aria-label', 'Text');
    el.spellcheck = true;
    el.maxLength = MAX_TEXT;
    el.value = original?.s.text ?? '';
    // A frame around the box: dragging it moves the box without leaving the text.
    const frame = document.createElement('div');
    frame.className = 'text-frame';
    frame.title = 'Drag to move';
    // Interactive to the browser too, so a finger near the edge is not snapped onto the text instead.
    frame.setAttribute('role', 'button');
    frame.setAttribute('aria-label', 'Move text box');
    frame.addEventListener('click', (e) => e.preventDefault());
    // Its edges and corners resize the box (the text keeps its size and wraps inside it); a double
    // click on one makes the box fit its text again.
    for (const side of BOX_EDGES) {
      const h = document.createElement('div');
      h.className = `text-resize ${side}`;
      h.title = 'Drag to resize the box (double-click: fit the text)';
      h.setAttribute('role', 'button');
      h.setAttribute('aria-label', `Resize text box from the ${EDGE_NAME[side]}`);
      h.dataset.side = side;
      frame.append(h);
    }
    this.bindFrameDrag(frame);
    this.area.append(frame, el);
    this.editor = { el, frame, x, y, size, color, style, wrap: original ? textWrap(original.s) : null, height: original ? textHeight(original.s) : null, original };
    if (original) this.invalidate('ink'); // hide the original while it is being edited
    el.addEventListener('input', () => this.positionEditor());
    el.addEventListener('keydown', (e) => {
      e.stopPropagation(); // typing must not trigger tool shortcuts
      // The usual shortcuts for bold, italic and underline.
      const k = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (k === 'b' || k === 'i' || k === 'u')) {
        e.preventDefault();
        const st = this.editor?.style ?? {};
        this.formatText(k === 'b' ? { bold: !st.bold } : k === 'i' ? { italic: !st.italic } : { underline: !st.underline });
        return;
      }
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
        e.preventDefault();
        this.commitText();
      }
    });
    el.addEventListener('blur', () => {
      // Tapping elsewhere (toolbar, another tool) finishes the text box.
      if (this.editor?.el === el) this.commitText();
    });
    this.positionEditor();
    // Focus inside the tap itself: iPadOS only opens the keyboard for focus during a user gesture.
    el.focus({ preventScroll: true });
    setTimeout(() => {
      if (this.editor?.el === el && document.activeElement !== el) el.focus({ preventScroll: true });
    }, 0);
  }

  private positionEditor() {
    const ed = this.editor;
    if (!ed) return;
    const s = this.scale;
    const st = ed.style;
    const b = layoutText(ed.el.value || ' ', ed.size, st, ed.x, ed.wrap);
    const boxH = Math.max(b.h, ed.height ?? 0);
    this.editorBottom = ed.y + boxH;
    // The text itself is exactly as wide as on the page, so alignment matches. Around it: a margin
    // on both sides, because italic and handwritten letters lean past their measured width (and the
    // box clips whatever is outside it), plus room to type into on the side the text grows towards.
    // A wrapping box needs no room to type into: its text goes onto the next line.
    const room = b.wrapped ? 0 : ed.size;
    const edge = ed.size * 0.4;
    const k = st.align === 'right' ? 1 : st.align === 'center' ? 0.5 : 0;
    const padL = edge + room * k;
    const padR = edge + room * (1 - k);
    Object.assign(ed.el.style, {
      boxSizing: 'content-box',
      left: `${(ed.x - padL - this.scrollX) * s}px`,
      top: `${(ed.y - this.scrollY) * s}px`,
      paddingLeft: `${padL * s}px`,
      paddingRight: `${padR * s}px`,
      font: fontCss(st, ed.size * s),
      lineHeight: String(TEXT_LINE),
      textAlign: st.align ?? 'left',
      textDecoration: st.underline ? 'underline' : 'none',
      color: this.shownColor(ed.color),
      // Unwrapped, nothing may wrap (a rounding error would break a line the page keeps whole);
      // wrapped, the box is exactly the width the page wraps at.
      whiteSpace: b.wrapped ? 'pre-wrap' : 'pre',
      overflowWrap: b.wrapped ? 'anywhere' : 'normal',
      width: `${b.w * s}px`,
      height: `${boxH * s}px`,
    });
    // Should the browser break a line where the page does not, grow rather than hide a line.
    let hPx = boxH * s;
    if (ed.el.scrollHeight > ed.el.clientHeight + 1) {
      hPx = ed.el.scrollHeight;
      ed.el.style.height = `${hPx}px`;
    }
    // The frame: a band just outside the box (the box sits on top, so only the band takes presses).
    const band = 16; // finger-sized
    Object.assign(ed.frame.style, {
      left: `${(ed.x - padL - this.scrollX) * s - band}px`,
      top: `${(ed.y - this.scrollY) * s - band}px`,
      width: `${(b.w + padL + padR) * s + band * 2}px`,
      height: `${hPx + band * 2}px`,
    });
    ed.frame.dataset.fixed = ed.wrap != null ? 'true' : 'false';
    // A box reaching the page's edge keeps its right grips on screen.
    const frameRight = (ed.x - padL - this.scrollX) * s - band + (b.w + padL + padR) * s + band * 2;
    for (const grip of ed.frame.querySelectorAll<HTMLElement>('.text-resize.r, .text-resize.tr, .text-resize.br')) grip.style.right = `${Math.max(0, frameRight - this.viewW)}px`;
    this.showTextBar({ minX: ed.x, minY: ed.y, maxX: ed.x + b.w, maxY: ed.y + boxH }, { style: st, size: ed.size, color: ed.color }, 0);
  }

  /**
   * Drag the frame of the box being typed to move it (the caret stays in the text), or one of its
   * edges or corners to resize the box: the opposite edges stay put and the text keeps its size.
   */
  private bindFrameDrag(frame: HTMLElement) {
    type Start = { x: number; y: number; w: number; h: number; height: number | null };
    let drag: { id: number; x0: number; y0: number; ex: number; ey: number; side: BoxEdge | null; start: Start | null } | null = null;
    // A double tap (or click) on an edge: the box fits its text again. The frame holds the pointer
    // while it is pressed, so the browser's own dblclick would not reach the edge.
    let lastEdgeTap = -Infinity;
    frame.addEventListener('pointerdown', (e) => {
      const ed = this.editor;
      if (!ed || drag) return;
      e.preventDefault(); // keep focus (and the keyboard) in the text
      e.stopPropagation();
      frame.setPointerCapture(e.pointerId);
      const p = this.toLogical(e.clientX, e.clientY);
      const side = ((e.target as HTMLElement | null)?.dataset?.side ?? null) as BoxEdge | null;
      if (side && e.timeStamp - lastEdgeTap < 400) {
        lastEdgeTap = -Infinity;
        ed.wrap = null;
        ed.height = null;
        this.positionEditor();
        return;
      }
      lastEdgeTap = side ? e.timeStamp : -Infinity;
      let start: Start | null = null;
      if (side) {
        // The box as it is on screen now: a box that fits its text has room to type beside it (on
        // the side its alignment grows towards), which becomes part of its width, so nothing moves
        // when the drag starts.
        const b = layoutText(ed.el.value || ' ', ed.size, ed.style, ed.x, ed.wrap);
        if (ed.wrap == null) {
          const room = b.wrapped ? 0 : ed.size;
          const k = ed.style.align === 'right' ? 1 : ed.style.align === 'center' ? 0.5 : 0;
          ed.x -= room * k;
          ed.wrap = Math.min(PAGE_W, b.w + room);
        }
        start = { x: ed.x, y: ed.y, w: ed.wrap, h: Math.max(b.h, ed.height ?? 0), height: ed.height };
      }
      drag = { id: e.pointerId, x0: p.x, y0: p.y, ex: ed.x, ey: ed.y, side, start };
    });
    frame.addEventListener('pointermove', (e) => {
      const ed = this.editor;
      if (!ed || !drag || drag.id !== e.pointerId) return;
      const p = this.toLogical(e.clientX, e.clientY);
      const dx = p.x - drag.x0;
      const dy = p.y - drag.y0;
      if (drag.side && Math.hypot(dx, dy) * this.scale >= 2) lastEdgeTap = -Infinity; // a drag, not a tap
      if (drag.side && drag.start) {
        const text = ed.el.value || ' ';
        const r = resizeTextBox(drag.start, drag.side, dx, dy, textMinWidth(ed.size), (w) => layoutText(text, ed.size, ed.style, drag!.start!.x, w).h);
        ed.x = r.x;
        ed.y = r.y;
        ed.wrap = r.wrap;
        ed.height = r.height;
      } else {
        // Moved, but kept on the page (its sides and top: there is no scrolling past them).
        const r1 = (v: number) => Math.round(v * 10) / 10;
        const w = Math.min(PAGE_W, layoutText(ed.el.value || ' ', ed.size, ed.style, drag.ex, ed.wrap).w);
        ed.x = r1(Math.min(PAGE_W - w, Math.max(0, drag.ex + dx)));
        ed.y = r1(Math.max(0, drag.ey + dy));
      }
      this.positionEditor();
    });
    const end = (e: PointerEvent) => {
      if (drag?.id !== e.pointerId) return;
      drag = null;
      if (this.editor && document.activeElement !== this.editor.el) this.editor.el.focus({ preventScroll: true });
    };
    frame.addEventListener('pointerup', end);
    frame.addEventListener('pointercancel', end);
  }

  /**
   * The format bar above a text box (or above the select bar, for selected text boxes); below them
   * when there is no room above, never over the text itself. `gap` is what sits in between.
   */
  private showTextBar(box: { minX: number; minY: number; maxX: number; maxY: number }, f: { style: TextStyle; size: number; color: string }, gap: number) {
    if (!this.textBar) {
      this.textBar = createTextBar((patch) => this.formatText(patch));
      this.area.append(this.textBar.el);
    }
    this.textBar.update(f);
    const el = this.textBar.el;
    const s = this.scale;
    const w = el.offsetWidth;
    const centre = ((box.minX + box.maxX) / 2 - this.scrollX) * s;
    // Clear of the frame around a box being typed (16 px: its top edge moves and resizes the box).
    const top = (box.minY - this.scrollY) * s - gap - el.offsetHeight - 22;
    el.style.left = `${Math.max(8, Math.min(centre - w / 2, this.viewW - w - 8))}px`;
    // No room above (top of the view): put it below the box instead.
    el.style.top = `${top >= 8 ? top : (box.maxY - this.scrollY) * s + 22 + gap}px`; // clear of the drag frame
  }
  private hideTextBar() {
    this.textBar?.el.remove();
    this.textBar = null;
  }

  /** Selected boxes that are all text (and at least one): the format bar applies to them. */
  private selectedText(): Cached[] | null {
    if (!this.selection.size) return null;
    const list = [...this.selection];
    return list.every((c) => c.s.tool === 'text') ? list : null;
  }

  /**
   * Apply a format change from the bar (or a shortcut): to the text box being typed, or else to the
   * selected text boxes (one undo step). Either way it becomes the style for new text boxes.
   */
  formatText(patch: TextFormatPatch) {
    const { size, color, ...stylePatch } = patch;
    const ed = this.editor;
    if (ed) {
      ed.style = cleanStyle({ ...ed.style, ...stylePatch });
      if (size != null) ed.size = size;
      if (color) ed.color = color;
      this.positionEditor();
      if (document.activeElement !== ed.el) ed.el.focus({ preventScroll: true });
      this.cb.onTextFormat?.({ style: ed.style, size: ed.size, color: ed.color });
      return;
    }
    const sel = this.selectedText();
    if (!sel) return;
    const before = sel.map((c) => c.s);
    const after = before.map((s): Stroke => {
      const font = cleanStyle({ ...s.font, ...stylePatch });
      const { font: _old, ...rest } = s;
      return { ...rest, ...(isPlain(font) ? {} : { font }), width: size ?? s.width, color: color ?? s.color };
    });
    this.replaceCached(before, after);
    this.cb.onStrokesReplaced(before, after);
    const first = after[0];
    this.cb.onTextFormat?.({ style: cleanStyle(first.font), size: first.width, color: first.color });
  }

  /** Text boxes measured before their font had loaded: size them again. */
  private remeasureText() {
    lastLayout = null; // measured with the fallback font
    for (const c of this.strokes) {
      if (c.s.tool !== 'text') continue;
      const b = layoutText(c.s.text ?? '', c.s.width, c.s.font, c.s.points[0], textWrap(c.s));
      c.maxX = c.minX + b.w;
      c.maxY = c.minY + Math.max(b.h, textHeight(c.s) ?? 0);
      c.lines = b.lines;
    }
    this.positionEditor();
    this.invalidate('ink', 'live');
  }

  /** Save a text box that is still being typed (e.g. the page is about to close). */
  finishText() {
    this.commitText();
  }

  /** Remove the editor without saving. */
  private closeEditor() {
    const ed = this.editor;
    if (!ed) return;
    this.editor = null;
    this.editorBottom = 0;
    ed.el.remove();
    ed.frame.remove();
    this.hideTextBar();
    this.invalidate('ink', 'live');
  }

  /** Save what was typed: a new text box, an edit (replace), or a removal when emptied. */
  private commitText() {
    const ed = this.editor;
    if (!ed) return;
    // The database keeps up to MAX_TEXT characters per box; never send more (it would be refused,
    // and an edit would already have queued the old box's removal).
    const text = cutUnits(ed.el.value.replace(/\s+$/, ''), MAX_TEXT);
    this.closeEditor();
    const old = ed.original;
    const style = cleanStyle(ed.style);
    const same = (a: TextStyle, b: TextStyle) => JSON.stringify(cleanStyle(a)) === JSON.stringify(cleanStyle(b));
    const oldWrap = old ? textWrap(old.s) : null;
    const near = (a: number | null, b: number | null) => (a == null ? b == null : b != null && Math.abs(a - b) < 0.05);
    const sameWrap = near(oldWrap, ed.wrap) && near(old ? textHeight(old.s) : null, ed.wrap == null ? null : ed.height);
    const samePlace = old && sameWrap && Math.abs(old.s.points[0] - ed.x) < 0.05 && Math.abs(old.s.points[1] - ed.y) < 0.05;
    // Unchanged here: nothing to save (and a box deleted elsewhere stays deleted).
    if (old && samePlace && text === old.s.text && ed.size === old.s.width && ed.color === old.s.color && same(style, old.s.font ?? {})) return;
    // Changed here, but deleted or replaced on another device meanwhile: what was typed becomes a new box.
    const prev = ed.gone ? null : old;
    if (prev) {
      // By id: the box on the board may be a newer copy of it (changed on another device meanwhile).
      this.strokes = this.strokes.filter((c) => c.s.id !== prev.s.id);
      this.byId.delete(prev.s.id);
    }
    if (!text) {
      if (prev) this.cb.onStrokesRemoved([prev.s]);
      return;
    }
    const stroke: Stroke = {
      id: uuid(),
      note_id: this.noteId,
      tool: 'text',
      color: ed.color,
      width: ed.size,
      points: textPoints(ed.x, ed.y, ed.wrap, ed.height),
      text,
      ...(isPlain(style) ? {} : { font: style }),
      created_at: prev?.s.created_at ?? new Date(this.topTime()).toISOString(),
    };
    this.cache(stroke);
    this.invalidate('ink', 'bg', 'margin');
    if (prev) this.cb.onStrokesReplaced([prev.s], [stroke]);
    else this.cb.onStrokesAdded([stroke]);
  }

  // ----------------------------- selection -----------------------------

  hasSelection() {
    return this.selection.size > 0;
  }

  clearSelection() {
    if (!this.selection.size) return;
    this.selection.clear();
    this.invalidate('ink', 'live');
  }

  private selectionBox() {
    if (!this.selection.size) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const c of this.selection) {
      minX = Math.min(minX, c.minX);
      minY = Math.min(minY, c.minY);
      maxX = Math.max(maxX, c.maxX);
      maxY = Math.max(maxY, c.maxY);
    }
    const pad = 6;
    return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
  }

  /** A loop selects strokes that are mostly inside it; a tap selects the stroke under it. */
  private finishLasso(poly: number[]) {
    this.invalidate('live');
    let w = 0, h = 0;
    for (let i = 2; i < poly.length; i += 2) {
      w = Math.max(w, Math.abs(poly[i] - poly[0]));
      h = Math.max(h, Math.abs(poly[i + 1] - poly[1]));
    }
    if (poly.length < 8 || (w < 8 && h < 8)) {
      const hit = [...this.strokes].reverse().find((c) => this.strokeHit(c, poly[0], poly[1], 6));
      if (hit) this.selection = new Set([hit]);
      this.invalidate('ink', 'live');
      return;
    }
    // Anything the loop or box touches is selected: a point inside it, or a line crossing its edge.
    let px0 = Infinity, py0 = Infinity, px1 = -Infinity, py1 = -Infinity;
    for (let i = 0; i < poly.length; i += 2) {
      px0 = Math.min(px0, poly[i]);
      py0 = Math.min(py0, poly[i + 1]);
      px1 = Math.max(px1, poly[i]);
      py1 = Math.max(py1, poly[i + 1]);
    }
    for (const c of this.strokes) {
      if (c.maxX < px0 || c.minX > px1 || c.maxY < py0 || c.minY > py1) continue;
      if (this.touches(c, poly)) this.selection.add(c);
    }
    this.invalidate('ink', 'live');
  }

  private touches(c: Cached, poly: number[]): boolean {
    if (c.s.tool === 'text' || c.s.tool === 'image') {
      // A box: a corner inside the loop, the loop inside the box, or the outlines crossing.
      const box = [c.minX, c.minY, c.maxX, c.minY, c.maxX, c.maxY, c.minX, c.maxY];
      for (let i = 0; i < 8; i += 2) if (inPolygon(poly, box[i], box[i + 1])) return true;
      if (inPolygon(box, poly[0], poly[1])) return true;
      return crossesOutline([...box, box[0], box[1]], poly);
    }
    const p = c.s.points;
    const n = p.length / 3;
    const step = Math.max(1, Math.floor(n / 200));
    const line: number[] = [];
    for (let i = 0; i < n; i += step) {
      if (inPolygon(poly, p[i * 3], p[i * 3 + 1])) return true;
      line.push(p[i * 3], p[i * 3 + 1]);
    }
    line.push(p[(n - 1) * 3], p[(n - 1) * 3 + 1]);
    return crossesOutline(line, poly);
  }

  /** Select these strokes (e.g. a picture just inserted). */
  select(ids: string[]) {
    this.selection = new Set(ids.map((id) => this.byId.get(id)).filter((c): c is Cached => !!c));
    this.invalidate('ink', 'live');
  }

  private finishScale(f: number, ax: number, ay: number) {
    this.invalidate('ink', 'live');
    if (Math.abs(f - 1) < 0.01) return;
    const before = [...this.selection].map((c) => c.s);
    const after = before.map((st) => scaled(st, ax, ay, f));
    this.replaceCached(before, after);
    this.cb.onStrokesReplaced(before, after);
  }

  /** The resize handle sits on the selection's bottom-right corner (one text box has its edges instead). */
  private onHandle(x: number, y: number): boolean {
    const b = this.selectionBox();
    if (!b || this.oneTextBox()) return false;
    return Math.hypot(x - b.maxX, y - b.maxY) <= 18 / this.scale;
  }

  /** The text box, when the selection is exactly one. */
  private oneTextBox(): Cached | null {
    if (this.selection.size !== 1) return null;
    const [c] = this.selection;
    return c.s.tool === 'text' ? c : null;
  }

  /** One text box selected: the edge or corner of its box at (x, y), which resizes the box. */
  private textHandle(x: number, y: number): BoxEdge | null {
    const b = this.oneTextBox() && this.selectionBox();
    if (!b) return null;
    const near = 12 / this.scale;
    if (x < b.minX - near || x > b.maxX + near || y < b.minY - near || y > b.maxY + near) return null;
    const v = Math.abs(y - b.minY) <= near ? 't' : Math.abs(y - b.maxY) <= near ? 'b' : '';
    const h = Math.abs(x - b.minX) <= near ? 'l' : Math.abs(x - b.maxX) <= near ? 'r' : '';
    return ((v + h) || null) as BoxEdge | null;
  }

  // ----------------------------- pictures -----------------------------

  /** Where a picture of this pixel size goes: centred in the view, at most 600 wide and 80% of the view tall. */
  private placeBox(pxW: number, pxH: number, offset = 0) {
    let w = Math.min(600, (pxW * PAGE_W) / Math.max(1, this.viewW));
    let h = (w * pxH) / Math.max(1, pxW);
    const maxH = (this.viewH / this.scale) * 0.8;
    if (h > maxH) {
      w *= maxH / h;
      h = maxH;
    }
    // A tiny picture (an icon, a 1-pixel image) comes in big enough to see and grab, within the
    // same limits.
    const grow = Math.min(48 / Math.max(0.01, Math.min(w, h)), 600 / Math.max(0.01, w), maxH / Math.max(0.01, h));
    if (grow > 1) {
      w *= grow;
      h *= grow;
    }
    const cx = this.scrollX + this.viewW / this.scale / 2 + offset;
    const cy = this.scrollY + this.viewH / this.scale / 2 + offset;
    return { l: Math.max(4, Math.min(PAGE_W - w - 4, cx - w / 2)), t: Math.max(4, cy - h / 2), w, h };
  }

  /**
   * Show a placeholder where a picture is about to appear, before it is ready (preparing, encrypting
   * and uploading can take a moment). The size is a guess until `sizePending` gives the real one.
   */
  addPending(): number {
    const key = ++this.pendingSeq;
    const offset = this.pending.size * 24; // several at once step down-right, like a stack
    this.pending.set(key, { ...this.placeBox(800, 600, offset), offset });
    this.updateBusy();
    this.invalidate('live');
    return key;
  }
  sizePending(key: number, pxW: number, pxH: number) {
    const p = this.pending.get(key);
    if (!p) return;
    // Take the picture's proportions, keeping the box where it is (the view may have moved since).
    const { w, h } = this.placeBox(pxW, pxH);
    const cx = p.l + p.w / 2, cy = p.t + p.h / 2;
    this.pending.set(key, { l: Math.max(4, Math.min(PAGE_W - w - 4, cx - w / 2)), t: Math.max(4, cy - h / 2), w, h, offset: p.offset });
    this.invalidate('live');
  }
  removePending(key: number) {
    this.pending.delete(key);
    this.updateBusy();
    this.invalidate('live');
  }

  /** The board is busy (aria-busy) while a note loads or pictures are being added. */
  private updateBusy() {
    if (this.loading || this.pending.size) this.area.setAttribute('aria-busy', 'true');
    else this.area.removeAttribute('aria-busy');
  }

  /**
   * A note is opening: until its strokes are in, the board takes no ink (a stroke drawn meanwhile
   * would be replaced by the loaded ones).
   */
  setLoading(on: boolean) {
    this.loading = on;
    if (on) this.cancelActive();
    this.updateBusy();
  }

  /** Place a picture in the middle of the view, at most 600 page units wide, and select it. */
  /** Where a placeholder is (page units), or where a picture this size would go in the current view. */
  pictureBox(slot: number | null, pxW: number, pxH: number): { l: number; t: number; w: number; h: number } {
    const p = slot != null ? this.pending.get(slot) : undefined;
    return p ? { l: p.l, t: p.t, w: p.w, h: p.h } : this.placeBox(pxW, pxH);
  }

  /** The stroke for a picture at a box, in a given note (which need not be the one shown). */
  static imageStroke(id: string, type: string, box: { l: number; t: number; w: number; h: number }, noteId: string, at = Date.now()): Stroke {
    const r1 = (v: number) => Math.round(v * 10) / 10;
    const { l, t, w, h } = box;
    return { id: uuid(), note_id: noteId, tool: 'image', color: type, width: 1, points: [r1(l), r1(t), 0, r1(l + w), r1(t + h), 0], text: id, created_at: new Date(at).toISOString() };
  }

  insertImage(id: string, type: string, bitmap: ImageBitmap, slot?: number): Stroke {
    this.commitText();
    // Into the placeholder the user was shown, if there is one; otherwise the middle of the view.
    const box = this.pictureBox(slot ?? null, bitmap.width, bitmap.height);
    if (slot != null) this.removePending(slot);
    const stroke = Board.imageStroke(id, type, box, this.noteId, this.topTime());
    this.images.set(id, bitmap);
    this.cache(stroke);
    this.invalidate('ink', 'bg', 'margin');
    this.cb.onStrokesAdded([stroke]);
    return stroke;
  }

  /** The picture for an image stroke, starting to load it if needed. */
  private imageFor(s: Stroke): ImageBitmap | 'loading' | 'error' {
    const id = s.text ?? '';
    const have = this.images.get(id);
    if (have) return have;
    this.images.set(id, 'loading');
    const load = this.cb.loadImage;
    if (!load) {
      this.images.set(id, 'error');
      return 'error';
    }
    load(id, s.color)
      .then((blob) => createImageBitmap(blob))
      .then((bm) => {
        // Dropped meanwhile (another note opened): not kept.
        if (this.images.get(id) === 'loading') this.images.set(id, bm);
        else bm.close();
      })
      .catch((e) => {
        console.warn('Picture not loaded', e);
        if (this.images.get(id) === 'loading') this.images.set(id, 'error');
      })
      .finally(() => this.invalidate('ink'));
    return 'loading';
  }

  /**
   * Another note opened: let go of the pictures it does not show (decoded pictures are large, and a
   * session can visit many notes), and try again those that failed to load.
   */
  private dropImages(keep: Stroke[]) {
    const used = new Set(keep.filter((s) => s.tool === 'image' && s.text).map((s) => s.text!));
    for (const [id, img] of this.images) {
      if (used.has(id) && img !== 'error') continue;
      if (img instanceof ImageBitmap) img.close();
      this.images.delete(id);
    }
  }

  /** Wait for every picture on the page (before exporting). */
  private async allImagesLoaded() {
    for (const c of this.strokes) if (c.s.tool === 'image') this.imageFor(c.s);
    for (let i = 0; i < 100 && [...this.images.values()].includes('loading'); i++) await new Promise((r) => setTimeout(r, 50));
  }

  private finishMove(dx: number, dy: number) {
    this.invalidate('ink', 'live');
    ({ dx, dy } = this.keepOnPage(dx, dy));
    if (Math.hypot(dx, dy) < 1) return;
    const before = [...this.selection].map((c) => c.s);
    const after = before.map((s) => moved(s, dx, dy));
    this.replaceCached(before, after);
    this.cb.onStrokesReplaced(before, after);
  }

  /** The selection's bounds (page units, without the padding drawn around it). */
  private selectionBounds() {
    if (!this.selection.size) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const c of this.selection) {
      minX = Math.min(minX, c.minX);
      minY = Math.min(minY, c.minY);
      maxX = Math.max(maxX, c.maxX);
      maxY = Math.max(maxY, c.maxY);
    }
    return { minX, minY, maxX, maxY };
  }

  /**
   * A shift of the selection, limited so it stays on the page: nothing can be scrolled to past the
   * page's top or its sides, so whatever went there would be out of reach for good. (Something
   * already partly off the page comes back onto it.)
   */
  private keepOnPage(dx: number, dy: number): { dx: number; dy: number } {
    const b = this.selectionBounds();
    if (!b) return { dx, dy };
    const w = b.maxX - b.minX;
    return {
      dx: w >= PAGE_W ? -b.minX : Math.min(PAGE_W - b.maxX, Math.max(-b.minX, dx)),
      dy: Math.max(-b.minY, dy),
    };
  }

  /** Swap cached strokes for new versions and keep them selected. */
  private replaceCached(before: Stroke[], after: Stroke[]) {
    const ids = new Set(before.map((s) => s.id));
    this.strokes = this.strokes.filter((c) => !ids.has(c.s.id));
    for (const id of ids) this.byId.delete(id);
    this.selection = new Set(after.map((s) => this.cache(s)));
    this.invalidate('ink', 'bg', 'live', 'margin');
  }

  deleteSelection() {
    if (!this.selection.size) return;
    const gone = [...this.selection];
    const ids = new Set(gone.map((c) => c.s.id));
    this.strokes = this.strokes.filter((c) => !ids.has(c.s.id));
    for (const id of ids) this.byId.delete(id);
    this.selection.clear();
    this.invalidate('ink', 'live');
    this.cb.onStrokesRemoved(gone.map((c) => c.s));
  }

  duplicateSelection() {
    if (!this.selection.size) return;
    // Copies go on top, in the same order as their originals (a millisecond apart, so that order holds).
    const now = this.topTime();
    const { dx, dy } = this.keepOnPage(24, 24); // beside the originals, on the page
    const copies = [...this.selection]
      .map((c) => c.s)
      .sort(stackOrder)
      .map((s, i) => ({ ...moved(s, dx, dy, uuid()), created_at: new Date(now + i).toISOString() }));
    this.selection = new Set(copies.map((s) => this.cache(s)));
    this.invalidate('ink', 'bg', 'live', 'margin');
    this.cb.onStrokesAdded(copies);
  }

  /**
   * Bring the selected strokes in front of everything else, or send them behind it, keeping their
   * order among themselves. The stack follows each stroke's time, so that time is what changes (and
   * is saved, so the order holds on other devices and after a reload). Undoable like any change.
   */
  restackSelection(where: 'front' | 'back') {
    if (!this.selection.size) return;
    const chosen = [...this.selection].map((c) => c.s).sort(stackOrder);
    const others = this.strokes.filter((c) => !this.selection.has(c));
    const n = chosen.length;
    const ends = where === 'front' ? this.strokes.slice(-n) : this.strokes.slice(0, n);
    if (!others.length || ends.every((c) => this.selection.has(c))) return; // already there
    const base = where === 'front' ? Math.max(Date.now(), strokeTime(others[others.length - 1].s) + 1) : strokeTime(others[0].s) - n;
    const after = chosen.map((st, i) => ({ ...st, created_at: new Date(base + i).toISOString() }));
    this.replaceCached(chosen, after);
    this.cb.onStrokesReplaced(chosen, after);
  }

  /** The Delete / Duplicate bar floats above the selection. */
  private positionSelectBar(box: { minX: number; minY: number; maxX: number; maxY: number } | null) {
    if (!box || this.active?.kind === 'move' || this.active?.kind === 'scale') {
      this.selectBar?.remove();
      this.selectBar = null;
      if (!this.editor) this.hideTextBar();
      return;
    }
    if (!this.selectBar) {
      const bar = document.createElement('div');
      bar.className = 'select-bar';
      const btn = (label: string, fn: () => void, title?: string) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        if (title) {
          b.title = title;
          b.setAttribute('aria-label', title);
        }
        b.addEventListener('pointerdown', (e) => e.stopPropagation());
        b.addEventListener('click', fn);
        return b;
      };
      bar.append(
        btn('To front', () => this.restackSelection('front'), 'Bring to front'),
        btn('To back', () => this.restackSelection('back'), 'Send to back'),
        btn('Duplicate', () => this.duplicateSelection()),
        btn('Delete', () => this.deleteSelection()),
      );
      this.area.append(bar);
      this.selectBar = bar;
    }
    const s = this.scale;
    const left = ((box.minX + box.maxX) / 2 - this.scrollX) * s;
    const top = (box.minY - this.scrollY) * s;
    // Centred over the selection, but all of it on screen (it is wider than a phone's edge margin).
    const half = this.selectBar.offsetWidth / 2;
    this.selectBar.style.left = `${Math.max(8 + half, Math.min(left, this.viewW - 8 - half))}px`;
    // Above the selection, or below it when there is no room above (never over what is selected).
    const room = top - 46 >= 8;
    this.selectBar.style.top = `${room ? top - 46 : (box.maxY - this.scrollY) * s + 10}px`;
    // Only text boxes selected: their format bar sits above the Duplicate / Delete bar.
    const text = this.editor ? null : this.selectedText();
    if (text) {
      const first = text[0].s;
      this.showTextBar(box, { style: cleanStyle(first.font), size: first.width, color: first.color }, room ? 46 : 42);
    } else if (!this.editor) this.hideTextBar();
  }

  /** A shape outline as a pen stroke, in the palette's colour, thickness and line style. */
  private shapeStroke(points: number[]): Stroke {
    const dash = this.settings.shapeDash;
    return { id: '', note_id: '', tool: 'pen', color: this.settings.penColor, width: this.settings.shapeWidth, points, ...(dash !== 'solid' ? { dash } : {}) };
  }

  /** The strokes of the shape being dragged (the proportions switch or Shift keeps it square). */
  private shapeOf(a: ActiveInput): number[][] {
    const sh = a.shape!;
    return shapeStrokes(this.settings.shape, sh.x0, sh.y0, sh.x1, sh.y1, sh.constrain || this.settings.shapeLock);
  }

  private cancelActive() {
    const a = this.active;
    if (!a) return;
    this.active = null;
    if (a.kind === 'erase' && (a.erased.length || a.pieces?.size)) {
      // Palm or cancel during erase: put the strokes back as they were.
      const made = new Set(a.pieces?.keys());
      this.strokes = this.strokes.filter((c) => !made.has(c.s.id));
      for (const id of made) this.byId.delete(id);
      for (const c of a.erased) this.place(c);
      this.invalidate('ink');
    }
    this.invalidate('live');
  }

  private finish() {
    const a = this.active!;
    this.active = null;
    if (a.lasso) return this.finishLasso(a.lasso);
    if (a.rect) {
      const { x0, y0, x1, y1 } = a.rect;
      return this.finishLasso([x0, y0, x1, y0, x1, y1, x0, y1]); // same "mostly inside" rule; a tap picks one
    }
    if (a.textPress) {
      const moved = Math.hypot(a.move!.dx, a.move!.dy) >= 3 / this.scale;
      if (moved) this.finishMove(a.move!.dx, a.move!.dy);
      // The box stays the text tool's: no selection is left behind.
      const box = moved ? [...this.selection][0] : a.textPress;
      this.selection.clear();
      this.invalidate('ink', 'live');
      if (!moved && box) this.openEditor(box.s.points[0], box.s.points[1], box.s.width, box.s.color, cleanStyle(box.s.font), box);
      return;
    }
    if (a.move) return this.finishMove(a.move.dx, a.move.dy);
    if (a.scale) return this.finishScale(a.scale.f, a.scale.ax, a.scale.ay);
    if (a.textResize) {
      const { c, next } = a.textResize;
      if (next === c.s || JSON.stringify(next.points) === JSON.stringify(c.s.points)) return this.invalidate('ink', 'live');
      this.replaceCached([c.s], [next]);
      this.cb.onStrokesReplaced([c.s], [next]);
      return;
    }
    if (a.kind === 'erase') {
      if (this.tool === 'eraser' && a.pointerType !== 'mouse') this.eraserCursor = null;
      // One undo step for the gesture: what it took away, and the pieces it left of cut lines.
      const left = [...(a.pieces?.values() ?? [])].map((c) => c.s);
      if (left.length) this.cb.onStrokesReplaced(a.erased.map((c) => c.s), left);
      else if (a.erased.length) this.cb.onStrokesRemoved(a.erased.map((c) => c.s));
      this.invalidate('live');
      return;
    }
    if (a.shape) {
      const { x0, y0, x1, y1 } = a.shape;
      this.invalidate('ink', 'live');
      if (Math.hypot(x1 - x0, y1 - y0) < 3) return; // a tap, not a shape
      // Shapes are pen strokes (see shapes.ts); some, like a crossed box, are several.
      const parts = this.shapeOf(a).filter((p) => p.length);
      const now = this.topTime();
      const made = parts.map((points, i): Stroke => ({ ...this.shapeStroke(points), id: uuid(), note_id: this.noteId, created_at: new Date(now + i).toISOString() }));
      for (const st of made) this.cache(st);
      if (made.length) this.cb.onStrokesAdded(made); // one undo step for the whole shape
      return;
    }
    if (!a.points.length) return;
    // A real stroke written by touch teaches automatic palm detection how big this writer's contact is.
    if (a.kind === 'draw' && a.pointerType === 'touch' && a.size !== undefined && a.points.length >= 12 && performance.now() - a.start >= 60) this.palm.record(a.size);
    // Let stabilized ink catch up to the final in-contact sample.
    if (a.raw && a.points.length >= 3) {
      const [x, y, p] = a.raw;
      const n = a.points.length;
      if (Math.hypot(x - a.points[n - 3], y - a.points[n - 2]) >= MIN_INK_POINT_DIST) a.points.push(Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round(p * 100) / 100);
    }
    const isHL = this.tool === 'highlighter';
    const stroke: Stroke = {
      id: uuid(),
      note_id: this.noteId,
      tool: isHL ? 'highlighter' : 'pen',
      color: isHL ? this.settings.highlighterColor : this.settings.penColor,
      width: isHL ? this.settings.highlighterWidth : this.settings.penWidth,
      points: a.points,
      created_at: new Date(this.topTime()).toISOString(),
    };
    const cached = this.cache(stroke);
    if (!this.dirty.ink) {
      this.setPageTransform(this.inkCtx);
      this.drawStroke(this.inkCtx, cached);
    }
    this.invalidate('live');
    this.cb.onStrokesAdded([stroke]);
  }

  // ----------------------------- rendering -----------------------------

  private resize() {
    const w = this.area.clientWidth;
    const h = this.area.clientHeight;
    if (!w || !h) return;
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.viewW = w;
    this.viewH = h;
    this.baseScale = w / PAGE_W;
    this.scale = this.baseScale * this.zoom;
    for (const c of [this.bg, this.ink, this.live]) {
      c.width = Math.round(w * this.dpr);
      c.height = Math.round(h * this.dpr);
      c.style.width = w + 'px';
      c.style.height = h + 'px';
    }
    this.setScroll(this.scrollY);
    this.invalidate('bg', 'ink', 'live', 'margin');
  }

  private invalidate(...what: (keyof Board['dirty'])[]) {
    for (const w of what) this.dirty[w] = true;
    if (!this.rafId) this.rafId = requestAnimationFrame(() => this.frame());
  }

  private frame() {
    this.rafId = 0;
    const d = this.dirty;
    if (d.bg) this.drawBg();
    if (d.ink) this.drawInk();
    if (d.live) this.drawLive();
    if (d.margin) this.drawMargin();
    this.dirty = { bg: false, ink: false, live: false, margin: false };
    // Placeholders for pictures being added shimmer, so keep drawing while any are shown.
    if (this.pending.size && !REDUCED_MOTION()) this.invalidate('live');
    // Another device's change fades out of its colour (not while a version is shown: it is not drawn).
    if (this.flash && !this.preview) this.invalidate('live');
  }

  private visibleStrips(): [number, number] {
    const H = this.settings.stripHeight;
    const first = Math.floor(this.scrollY / H);
    const last = Math.floor((this.scrollY + this.viewH / this.scale) / H);
    return [first, last];
  }

  private drawBg() {
    const ctx = this.bgCtx;
    const { dpr, scale: s } = this;
    const H = this.settings.stripHeight;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.free) {
      // Whiteboard: a plain page, no strips or locks, with the chosen paper.
      ctx.fillStyle = P.paper;
      ctx.fillRect(0, 0, this.viewW, this.viewH);
      this.drawPaper(ctx);
      return;
    }
    if (this.split) {
      ctx.fillStyle = P.paper;
      ctx.fillRect(0, 0, this.viewW, this.viewH);
      if (this.settings.showLines) {
        const [first, last] = this.visibleStrips();
        ctx.strokeStyle = P.rule;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let i = first; i <= last; i++) {
          const y = Math.round(((i + 1) * H - this.scrollY) * s) + 0.5;
          ctx.moveTo(0, y);
          ctx.lineTo(this.viewW, y);
        }
        ctx.stroke();
      }
      return;
    }
    ctx.fillStyle = P.locked;
    ctx.fillRect(0, 0, this.viewW, this.viewH);
    const [first, last] = this.visibleStrips();
    for (let i = first; i <= last; i++) {
      const top = (i * H - this.scrollY) * s;
      const hpx = H * s;
      if (this.unlocked.has(i)) {
        ctx.fillStyle = P.paper;
        ctx.fillRect(0, top, this.viewW, hpx);
      }
      if (this.settings.showLines) {
        ctx.strokeStyle = P.stripRule;
        ctx.lineWidth = 1;
        ctx.beginPath();
        const y = Math.round(top + hpx) + 0.5;
        ctx.moveTo(0, y);
        ctx.lineTo(this.viewW, y);
        ctx.stroke();
      }
    }
    // Outline the unlocked strips.
    for (const i of this.unlocked) {
      if (i < first || i > last) continue;
      const top = (i * H - this.scrollY) * s;
      ctx.strokeStyle = P.outline;
      ctx.lineWidth = 2;
      ctx.strokeRect(1, top + 1, this.viewW - 2, H * s - 2);
    }
  }

  /** Free whiteboard paper: ruled lines, a grid or dots that scroll and zoom with the page. */
  private drawPaper(ctx: CanvasRenderingContext2D) {
    const paper = this.settings.paper;
    if (paper === 'plain') return;
    const s = this.scale;
    const gap = paper === 'lines' ? this.settings.stripHeight / 2 : 40; // page units
    const x0 = Math.floor(this.scrollX / gap) * gap;
    const y0 = Math.floor(this.scrollY / gap) * gap;
    const x1 = this.scrollX + this.viewW / s;
    const y1 = this.scrollY + this.viewH / s;
    const sx = (x: number) => Math.round((x - this.scrollX) * s) + 0.5;
    const sy = (y: number) => Math.round((y - this.scrollY) * s) + 0.5;
    if (paper === 'dots') {
      ctx.fillStyle = P.dots;
      const r = Math.max(1, 1.2 * Math.min(2, s));
      for (let y = y0; y <= y1; y += gap) for (let x = x0; x <= x1; x += gap) ctx.fillRect(sx(x) - r / 2, sy(y) - r / 2, r, r);
      return;
    }
    ctx.strokeStyle = P.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let y = y0; y <= y1; y += gap) {
      ctx.moveTo(0, sy(y));
      ctx.lineTo(this.viewW, sy(y));
    }
    if (paper === 'grid')
      for (let x = x0; x <= x1; x += gap) {
        ctx.moveTo(sx(x), 0);
        ctx.lineTo(sx(x), this.viewH);
      }
    ctx.stroke();
  }

  private setPageTransform(ctx: CanvasRenderingContext2D) {
    const k = this.scale * this.dpr;
    ctx.setTransform(k, 0, 0, k, -this.scrollX * k, -this.scrollY * k);
  }

  private drawInk() {
    const ctx = this.inkCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.ink.width, this.ink.height);
    this.setPageTransform(ctx);
    const y0 = this.scrollY;
    const y1 = this.scrollY + this.viewH / this.scale;
    if (this.preview) {
      for (const pass of [true, false])
        for (const { c, mark } of this.preview.items) {
          if ((c.s.tool === 'image') !== pass || c.maxY < y0 || c.minY > y1) continue;
          this.drawMarked(ctx, c, mark);
        }
      return;
    }
    const hidden = this.editor?.original;
    const dragging = this.active?.kind === 'move' || this.active?.kind === 'scale';
    // Pictures first, so ink is always drawn on top of them.
    for (const pass of [true, false])
      for (const c of this.strokes) {
        if ((c.s.tool === 'image') !== pass) continue;
        if (c.maxY < y0 || c.minY > y1 || c.s.id === hidden?.s.id || (dragging && this.selection.has(c))) continue;
        this.drawStroke(ctx, c);
      }
  }

  /** Version history: a stroke with its change shown. */
  private drawMarked(ctx: CanvasRenderingContext2D, c: Cached, mark: 'added' | 'removed' | null) {
    const box = c.s.tool === 'image' || c.s.tool === 'text';
    if (mark === 'removed') {
      ctx.save();
      ctx.globalAlpha = box ? 0.3 : 0.5;
      this.drawStroke(ctx, box ? c : { ...c, s: { ...c.s, color: REMOVED_INK }, path: c.path });
      ctx.restore();
      if (box) {
        ctx.save();
        ctx.strokeStyle = REMOVED_INK;
        ctx.lineWidth = 1.5 / this.scale;
        ctx.setLineDash([6 / this.scale, 4 / this.scale]);
        ctx.strokeRect(c.minX, c.minY, c.maxX - c.minX, c.maxY - c.minY);
        ctx.restore();
      }
      return;
    }
    if (mark === 'added') {
      ctx.save();
      if (box) {
        ctx.fillStyle = ADDED_GLOW;
        const pad = 4 / this.scale;
        ctx.fillRect(c.minX - pad, c.minY - pad, c.maxX - c.minX + 2 * pad, c.maxY - c.minY + 2 * pad);
      } else {
        ctx.strokeStyle = ADDED_GLOW;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = c.s.width * (c.variable ? pressureFactor(1) : 1) + 10 / this.scale;
        ctx.stroke((c.path ??= buildPath(c.s.points)));
      }
      ctx.restore();
    }
    this.drawStroke(ctx, c);
  }

  private drawStroke(ctx: CanvasRenderingContext2D, c: Cached) {
    const s = c.s;
    if (s.tool === 'image') {
      const img = this.imageFor(s);
      const w = c.maxX - c.minX, h = c.maxY - c.minY;
      if (img !== 'loading' && img !== 'error') {
        ctx.drawImage(img, c.minX, c.minY, w, h);
        return;
      }
      drawSkeleton(ctx, c.minX, c.minY, w, h, img === 'error' ? 'Picture unavailable' : 'Loading picture…', null, this.scale);
      return;
    }
    if (s.tool === 'text') {
      ctx.save();
      const color = this.shownColor(s.color);
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.font = fontCss(s.font, s.width);
      ctx.textBaseline = 'top';
      const lines = c.lines ?? (s.text ?? '').split('\n');
      // Centre each line in its line box, matching the textarea's layout.
      const pad = (s.width * (TEXT_LINE - 1)) / 2;
      const boxW = c.maxX - c.minX;
      const k = s.font?.align === 'right' ? 1 : s.font?.align === 'center' ? 0.5 : 0;
      lines.forEach((l, i) => {
        const lw = ctx.measureText(l).width;
        const x = s.points[0] + (boxW - lw) * k;
        const y = s.points[1] + pad + i * s.width * TEXT_LINE;
        ctx.fillText(l, x, y);
        if (s.font?.underline && lw > 0) {
          ctx.lineWidth = Math.max(1 / this.scale, s.width / 15);
          ctx.beginPath();
          ctx.moveTo(x, y + s.width * 0.98);
          ctx.lineTo(x + lw, y + s.width * 0.98);
          ctx.stroke();
        }
      });
      ctx.restore();
      return;
    }
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // Highlighter: its own colour, laid over the page (multiply darkens a light page; screen
    // brightens a dark one). Pen: as shown in the current theme.
    const hl = s.tool === 'highlighter';
    ctx.strokeStyle = hl ? s.color : this.shownColor(s.color);
    if (hl) {
      const onDark = this.dark && !this.exporting;
      ctx.globalAlpha = onDark ? 0.6 : 0.38;
      ctx.globalCompositeOperation = onDark ? 'screen' : 'multiply';
    }
    if (c.variable) {
      const p = s.points;
      for (let i = 3; i < p.length; i += 3) {
        ctx.lineWidth = s.width * pressureFactor((p[i - 1] + p[i + 2]) / 2);
        ctx.beginPath();
        ctx.moveTo(p[i - 3], p[i - 2]);
        ctx.lineTo(p[i], p[i + 1]);
        ctx.stroke();
      }
    } else if (s.dash) {
      // Each side starts a fresh pattern, so corners are drawn; short pieces (arrowheads, the
      // sides of a tiny shape) stay solid rather than breaking up.
      ctx.lineWidth = s.width;
      const { pattern, solidBelow } = dashPattern(s.dash, s.width); // arrowheads are at most 28 long
      for (const pc of (c.pieces ??= dashPieces(s.points))) {
        ctx.setLineDash(pc.len < solidBelow ? [] : pattern);
        ctx.stroke(pc.path);
      }
    } else {
      if (!c.path) c.path = buildPath(s.points);
      ctx.lineWidth = s.width;
      ctx.stroke(c.path);
    }
    ctx.restore();
  }

  private drawLive() {
    this.positionEditor();
    const ctx = this.liveCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.live.width, this.live.height);
    if (this.split) this.drawSplitOverlay(ctx);
    this.setPageTransform(ctx);
    const a = this.active;
    const phase = REDUCED_MOTION() ? null : (performance.now() % 1400) / 1400;
    for (const p of this.pending.values()) drawSkeleton(ctx, p.l, p.t, p.w, p.h, 'Adding picture…', phase, this.scale);
    if (a?.shape) {
      for (const points of this.shapeOf(a)) {
        if (!points.length) continue;
        this.drawStroke(ctx, { s: this.shapeStroke(points), minX: 0, minY: 0, maxX: 0, maxY: 0, variable: false, path: null });
      }
    } else if (a && a.kind === 'draw' && a.points.length) {
      const isHL = this.tool === 'highlighter';
      const tmp: Stroke = {
        id: '',
        note_id: '',
        tool: isHL ? 'highlighter' : 'pen',
        color: isHL ? this.settings.highlighterColor : this.settings.penColor,
        width: isHL ? this.settings.highlighterWidth : this.settings.penWidth,
        points: a.points,
      };
      this.drawStroke(ctx, { s: tmp, minX: 0, minY: 0, maxX: 0, maxY: 0, variable: byPressure(tmp.tool, tmp.points), path: null });
    }
    if (a?.rect) {
      const { x0, y0, x1, y1 } = a.rect;
      ctx.save();
      ctx.fillStyle = 'rgba(37, 99, 235, 0.06)';
      ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      ctx.setLineDash([6 / this.scale, 5 / this.scale]);
      ctx.lineWidth = 1.5 / this.scale;
      ctx.strokeStyle = '#2563eb';
      ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      ctx.restore();
    }
    if (a?.lasso && a.lasso.length >= 4) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(a.lasso[0], a.lasso[1]);
      for (let i = 2; i < a.lasso.length; i += 2) ctx.lineTo(a.lasso[i], a.lasso[i + 1]);
      ctx.closePath();
      ctx.fillStyle = 'rgba(37, 99, 235, 0.06)';
      ctx.fill();
      ctx.setLineDash([6 / this.scale, 5 / this.scale]);
      ctx.lineWidth = 1.5 / this.scale;
      ctx.strokeStyle = '#2563eb';
      ctx.stroke();
      ctx.restore();
    }
    let box = this.selectionBox();
    if (box && a?.scale) {
      // Resizing: draw the selection at its new size (pictures underneath ink, as on the page).
      const { ax, ay, f } = a.scale;
      const preview = [...this.selection].map((c) => this.measure(scaled(c.s, ax, ay, f)));
      for (const pass of [true, false]) for (const c of preview) if ((c.s.tool === 'image') === pass) this.drawStroke(ctx, c);
      box = { minX: ax + (box.minX - ax) * f, minY: ay + (box.minY - ay) * f, maxX: ax + (box.maxX - ax) * f, maxY: ay + (box.maxY - ay) * f };
    }
    if (box && a?.textResize) {
      // Resizing a text box: draw it at its new size (the text keeps its size and wraps).
      const c = this.measure(a.textResize.next);
      this.drawStroke(ctx, c);
      box = { minX: c.minX - 6, minY: c.minY - 6, maxX: c.maxX + 6, maxY: c.maxY + 6 };
    }
    if (box) {
      const dx = a?.move?.dx ?? 0;
      const dy = a?.move?.dy ?? 0;
      ctx.save();
      ctx.translate(dx, dy);
      if (a?.move)
        for (const pass of [true, false]) for (const c of this.selection) if ((c.s.tool === 'image') === pass) this.drawStroke(ctx, c);
      ctx.setLineDash([6 / this.scale, 4 / this.scale]);
      ctx.lineWidth = 1.5 / this.scale;
      ctx.strokeStyle = P.select;
      ctx.strokeRect(box.minX, box.minY, box.maxX - box.minX, box.maxY - box.minY);
      // Resize handles: one text box has them on every edge and corner (they resize the box, not the
      // text); anything else, on the bottom-right corner (it scales the selection).
      const hs = 7 / this.scale;
      ctx.setLineDash([]);
      ctx.fillStyle = P.handle;
      const mx = (box.minX + box.maxX) / 2, my = (box.minY + box.maxY) / 2;
      const spots = this.oneTextBox() ? [[box.minX, box.minY], [mx, box.minY], [box.maxX, box.minY], [box.maxX, my], [box.maxX, box.maxY], [mx, box.maxY], [box.minX, box.maxY], [box.minX, my]] : [[box.maxX, box.maxY]];
      for (const [hx, hy] of spots) {
        ctx.fillRect(hx - hs, hy - hs, hs * 2, hs * 2);
        ctx.strokeRect(hx - hs, hy - hs, hs * 2, hs * 2);
      }
      ctx.restore();
    }
    this.positionSelectBar(box);
    // Looking at another version of the note: what the other devices do now is not part of it.
    if (!this.preview) this.drawOthers(ctx);
    if (this.tool === 'eraser' && this.eraserCursor) {
      ctx.beginPath();
      ctx.arc(this.eraserCursor.x, this.eraserCursor.y, ERASER_RADIUS, 0, Math.PI * 2);
      ctx.lineWidth = 1.5 / this.scale;
      ctx.strokeStyle = P.eraser;
      ctx.stroke();
    }
  }

  /**
   * The account's other devices: what they are drawing now, in each device's colour with its name at
   * the tip, and their change that just arrived, marked in their colour and fading.
   */
  private drawOthers(ctx: CanvasRenderingContext2D) {
    const f = this.flash;
    if (f) {
      const t = (performance.now() - f.at) / FLASH_MS;
      if (t >= 1) this.flash = null;
      else {
        ctx.save();
        ctx.globalAlpha = 0.45 * (REDUCED_MOTION() ? 1 : 1 - t); // with less motion: shown, then gone
        ctx.strokeStyle = f.color;
        ctx.fillStyle = f.color;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (const c of f.changed) {
          if (c.s.tool === 'image' || c.s.tool === 'text') {
            const pad = 4 / this.scale;
            ctx.fillRect(c.minX - pad, c.minY - pad, c.maxX - c.minX + 2 * pad, c.maxY - c.minY + 2 * pad);
            continue;
          }
          ctx.lineWidth = c.s.width * (c.variable ? pressureFactor(1) : 1) + 10 / this.scale;
          ctx.stroke((c.path ??= buildPath(c.s.points)));
        }
        // Taken away: fades out in their colour.
        for (const c of f.removed) {
          if (c.s.tool === 'image' || c.s.tool === 'text') {
            ctx.lineWidth = 2 / this.scale;
            ctx.strokeRect(c.minX, c.minY, c.maxX - c.minX, c.maxY - c.minY);
          } else this.drawStroke(ctx, { ...c, s: { ...c.s, tool: 'pen', color: f.color } });
        }
        ctx.restore();
      }
    }
    for (const r of this.remote) {
      let tip: [number, number] | null = null;
      for (const s of r.lines) {
        if (s.points.length < 3) continue;
        ctx.save();
        ctx.globalAlpha = 0.85;
        this.drawStroke(ctx, { s: { ...s, color: r.color }, minX: 0, minY: 0, maxX: 0, maxY: 0, variable: byPressure(s.tool, s.points), path: null });
        ctx.restore();
        tip = [s.points[s.points.length - 3], s.points[s.points.length - 2]];
      }
      if (tip) this.drawTag(ctx, tip[0], tip[1], r.label, r.color);
    }
  }

  /** A device's name on a tag in its colour, just past (x, y). */
  private drawTag(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, color: string) {
    const k = 1 / this.scale;
    ctx.save();
    ctx.font = `600 ${11 * k}px system-ui, sans-serif`;
    const w = ctx.measureText(text).width + 10 * k;
    const h = 16 * k;
    const left = Math.min(x + 6 * k, PAGE_W - w);
    const top = y + 6 * k;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(left, top, w, h, 4 * k);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, left + 5 * k, top + h / 2);
    ctx.restore();
  }

  /** Split mode: a tinted mask over each locked pane (the page still shows through) and the divider. */
  private drawSplitOverlay(ctx: CanvasRenderingContext2D) {
    const d = this.dividerY;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = P.mask;
    if (!this.panes.top) ctx.fillRect(0, 0, this.viewW, d);
    if (!this.panes.bottom) ctx.fillRect(0, d, this.viewW, this.viewH - d);
    ctx.fillStyle = this.dividerArmed ? P.select : P.divider;
    ctx.fillRect(0, Math.round(d) - (this.dividerArmed ? 1.5 : 1), this.viewW, this.dividerArmed ? 3 : 2);
  }

  private drawMargin() {
    if (this.free) {
      this.margin.replaceChildren(); // hidden in free mode
      this.stripBtns.clear();
      return;
    }
    if (this.split) {
      this.stripBtns.clear();
      // The two panes and the divider's grip are made once and then only updated.
      let parts = this.splitParts;
      if (!parts || parts.top.parentElement !== this.margin) {
        parts = this.splitParts = { top: document.createElement('div'), bottom: document.createElement('div'), grip: document.createElement('div') };
        parts.grip.innerHTML = GRIP_SVG;
        this.margin.replaceChildren(parts.top, parts.bottom, parts.grip);
      }
      const d = this.dividerY;
      const pane = (el: HTMLElement, which: 'top' | 'bottom', top: number, height: number) => {
        const on = this.panes[which];
        if (el.dataset.on !== String(on)) {
          el.dataset.on = String(on);
          el.className = 'strip-btn split-pane' + (on ? ' on' : '');
          el.innerHTML = on ? UNLOCK_SVG : LOCK_SVG;
          el.setAttribute('aria-label', `${on ? 'Lock' : 'Unlock'} ${which} pane`);
        }
        setPx(el, 'top', top);
        setPx(el, 'height', height);
      };
      pane(parts.top, 'top', 0, d);
      pane(parts.bottom, 'bottom', d, this.viewH - d);
      const grip = parts.grip;
      const cls = 'split-grip' + (this.dividerArmed ? ' armed' : '');
      if (grip.className !== cls) {
        grip.className = cls;
        grip.setAttribute('aria-label', this.dividerArmed ? 'Divider ready: drag in the margin to move it' : 'Divider: tap, then drag to move');
      }
      setPx(grip, 'top', d - SPLIT_GRIP / 2);
      setPx(grip, 'height', SPLIT_GRIP);
      return;
    }
    this.splitParts = null;
    // Called on every scroll frame: the buttons already shown are kept and only moved, and only the
    // ones that scroll into view are made (rebuilding them all each frame made scrolling heavy).
    const H = this.settings.stripHeight;
    const s = this.scale;
    const [first, last] = this.visibleStrips();
    const btns = this.stripBtns;
    // Coming back from split or free mode, the margin holds other things.
    if (btns.size === 0 || this.margin.firstElementChild?.classList.contains('split-pane')) {
      this.margin.replaceChildren();
      btns.clear();
    }
    for (const [i, el] of btns) {
      if (i < first || i > last) {
        el.remove();
        btns.delete(i);
      }
    }
    for (let i = first; i <= last; i++) {
      let el = btns.get(i);
      if (!el) {
        el = document.createElement('div');
        el.dataset.on = '';
        btns.set(i, el);
        this.margin.append(el);
      }
      const on = this.unlocked.has(i);
      if (el.dataset.on !== String(on)) {
        el.dataset.on = String(on);
        el.className = 'strip-btn' + (on ? ' on' : '');
        el.innerHTML = on ? UNLOCK_SVG : LOCK_SVG;
        el.setAttribute('aria-label', (on ? 'Lock' : 'Unlock') + ' strip ' + (i + 1));
      }
      setPx(el, 'top', (i * H - this.scrollY) * s);
      setPx(el, 'height', H * s);
    }
  }

  /** The strip lock buttons shown in the margin, by strip number. */
  private stripBtns = new Map<number, HTMLElement>();
  /** Split mode's margin: the two pane buttons and the divider's grip. */
  private splitParts: { top: HTMLElement; bottom: HTMLElement; grip: HTMLElement } | null = null;
}

/** Set a size in pixels only when it changed (writing the same value still costs a style update). */
function setPx(el: HTMLElement, prop: 'top' | 'height', v: number) {
  const px = v + 'px';
  if (el.style[prop] !== px) el.style[prop] = px;
}

const REDUCED_MOTION = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * A grey box standing in for a picture that is not there yet, with a label in the middle. With a
 * `phase` (0..1) a light band sweeps across it, so it reads as something in progress.
 */
function drawSkeleton(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, label: string, phase: number | null, scale: number) {
  ctx.save();
  const r = Math.min(10, w / 4, h / 4);
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = P.skeleton;
  ctx.fill();
  if (phase != null) {
    ctx.save();
    ctx.clip();
    const band = Math.max(60, w * 0.35);
    const bx = x - band + (w + 2 * band) * phase;
    const g = ctx.createLinearGradient(bx, 0, bx + band, 0);
    g.addColorStop(0, `rgba(${P.shine},0)`);
    g.addColorStop(0.5, `rgba(${P.shine},${P === PALETTES.dark ? 0.08 : 0.85})`);
    g.addColorStop(1, `rgba(${P.shine},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);
    ctx.restore();
  }
  ctx.strokeStyle = P.skeletonEdge;
  ctx.lineWidth = 1 / scale;
  ctx.stroke();
  // The label stays a readable size on screen, and is left out when the box is too small for it.
  const font = 14 / scale;
  ctx.font = `${font}px ${TEXT_FONT}`;
  if (ctx.measureText(label).width < w - 16 / scale && font * 2 < h) {
    ctx.fillStyle = P.skeletonText;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + w / 2, y + h / 2);
  }
  ctx.restore();
}

/** Split a stroke at its corners (a repeated point, see shapes.ts) into separately dashed pieces. */
function dashPieces(p: number[]): { path: Path2D; len: number }[] {
  return dashSides(p).map((side) => ({ path: buildPath(side), len: lineLength(side) }));
}

function buildPath(p: number[]): Path2D {
  const path = new Path2D();
  const n = p.length / 3;
  path.moveTo(p[0], p[1]);
  if (n === 1) {
    path.lineTo(p[0] + 0.01, p[1]);
    return path;
  }
  for (let i = 1; i < n - 1; i++) {
    const x = p[i * 3],
      y = p[i * 3 + 1];
    const nx = p[(i + 1) * 3],
      ny = p[(i + 1) * 3 + 1];
    const dx = x - p[(i - 1) * 3];
    const dy = y - p[(i - 1) * 3 + 1];
    // Preserve right-angle and reversing turns. A midpoint curve would cut across the hook.
    if (dx * (nx - x) + dy * (ny - y) <= 0) {
      path.lineTo(x, y);
      path.lineTo((x + nx) / 2, (y + ny) / 2);
    } else {
      path.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
    }
  }
  path.lineTo(p[(n - 1) * 3], p[(n - 1) * 3 + 1]);
  return path;
}
