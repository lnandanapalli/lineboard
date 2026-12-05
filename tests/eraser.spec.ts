import { expect, test, type Page } from '@playwright/test';
import { drag, eraserMode, savesDone, setup, stripY } from './helpers';

/** The eraser rubs out only what it passes over (partial, the default), or whole lines. */

type Line = { tool: string; x0: number; x1: number; y0: number; y1: number };
async function saved(page: Page): Promise<Line[]> {
  await savesDone(page);
  return page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.startsWith('lb-local-strokes-'))!;
    return (JSON.parse(localStorage[k] ?? '[]') as { tool: string; points: number[] }[])
      .map((s) => {
        const xs = s.points.filter((_, i) => i % 3 === 0);
        const ys = s.points.filter((_, i) => i % 3 === 1);
        return { tool: s.tool, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
      })
      .sort((a, b) => a.x0 - b.x0);
  });
}
/** Is there ink on screen at (x, y)? Reads the board's ink layer. */
const inkAt = (page: Page, x: number, y: number) =>
  page.evaluate(([x, y]) => {
    const c = document.querySelectorAll<HTMLCanvasElement>('.canvas-area canvas')[1];
    const r = c.getBoundingClientRect();
    const k = c.width / r.width;
    const d = c.getContext('2d')!.getImageData(Math.round((x - r.left) * k) - 2, Math.round((y - r.top) * k) - 2, 5, 5).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 100) return true;
    return false;
  }, [x, y]);

test('rubbing across a line takes out only that part; undo puts the line back whole', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  const y = stripY(geo, 0);
  await drag(cdp, geo.areaX + 100, y, geo.areaX + 500, y);
  const [line] = await saved(page);
  await page.keyboard.press('e');
  await drag(cdp, geo.areaX + 300, y - 30, geo.areaX + 300, y + 30);
  const pieces = await saved(page);
  expect(pieces).toHaveLength(2);
  const mid = line.x0 + ((line.x1 - line.x0) * 200) / 400; // page x of the rubbed spot
  expect(pieces[0].x0).toBeCloseTo(line.x0, 0);
  expect(pieces[1].x1).toBeCloseTo(line.x1, 0);
  // A gap about the eraser's width, around where it went.
  expect(pieces[0].x1).toBeLessThan(mid - 10);
  expect(pieces[1].x0).toBeGreaterThan(mid + 10);
  expect(pieces[1].x0 - pieces[0].x1).toBeLessThan(60);
  await expect.poll(() => inkAt(page, geo.areaX + 300, y)).toBe(false);
  await expect.poll(() => inkAt(page, geo.areaX + 150, y)).toBe(true);
  await expect.poll(() => inkAt(page, geo.areaX + 450, y)).toBe(true);

  // One step to undo, one to redo.
  await page.keyboard.press('Control+z');
  expect(await saved(page)).toEqual([line]);
  await page.keyboard.press('Control+y');
  expect(await saved(page)).toEqual(pieces);
});

test('rubbing along a whole line removes it; a quick sweep leaves no bits behind', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  const y = stripY(geo, 0);
  await drag(cdp, geo.areaX + 100, y, geo.areaX + 300, y);
  await drag(cdp, geo.areaX + 100, y + 20, geo.areaX + 300, y + 20);
  await page.keyboard.press('e');
  // Along the first line, a little past both ends.
  await drag(cdp, geo.areaX + 80, y, geo.areaX + 320, y);
  // Across the second in very few, far apart samples (a fast flick).
  const { send, tp, PEN } = await import('./helpers');
  await send(cdp, 'touchStart', [tp(geo.areaX + 60, y + 20, PEN, 1)]);
  await send(cdp, 'touchMove', [tp(geo.areaX + 200, y + 20, PEN, 1)]);
  await send(cdp, 'touchMove', [tp(geo.areaX + 340, y + 20, PEN, 1)]);
  await send(cdp, 'touchEnd', []);
  expect(await saved(page)).toEqual([]);
});

test('a shape is cut where the eraser crosses its side, even mid-way along a straight side', async ({ page }) => {
  const { cdp } = await setup(page);
  await page.locator('.mode-btn').click();
  await page.getByRole('menuitemradio', { name: /^Free whiteboard/ }).click();
  const b = (await page.locator('.canvas-area').boundingBox())!;
  await page.locator('.shape-btn').click();
  await page.locator('.shape-grid').getByRole('radio', { name: 'Rectangle', exact: true }).click();
  await drag(cdp, b.x + 200, b.y + 200, b.x + 500, b.y + 400);
  await expect.poll(() => inkAt(page, b.x + 350, b.y + 200)).toBe(true);
  await page.keyboard.press('e');
  await drag(cdp, b.x + 350, b.y + 170, b.x + 350, b.y + 230); // across the middle of the top side
  await expect.poll(() => inkAt(page, b.x + 350, b.y + 200)).toBe(false);
  for (const [x, y] of [[250, 200], [450, 200], [200, 300], [500, 300], [350, 400]]) await expect.poll(() => inkAt(page, b.x + x, b.y + y), `${x},${y}`).toBe(true);
});

test('in "Whole strokes" mode the eraser removes every line it touches, whole', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  const y = stripY(geo, 0);
  await drag(cdp, geo.areaX + 100, y, geo.areaX + 500, y);
  await eraserMode(page, 'Whole strokes');
  await expect(page.getByRole('button', { name: 'Eraser: Whole strokes' })).toBeVisible();
  await drag(cdp, geo.areaX + 300, y - 30, geo.areaX + 300, y + 30);
  expect(await saved(page)).toEqual([]);
  // The choice is kept.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Eraser: Whole strokes' })).toBeVisible();
});

test('cutting a line by a circle: exact ends, untouched lines, dots, and lines starting inside', async () => {
  const { cutPoints } = await import('../src/erase');
  // A long straight segment, cut through the middle: the gap is exactly the circle's width.
  expect(cutPoints([0, 0, 0.5, 100, 0, 0.5], 50, 0, 10)).toEqual([
    [0, 0, 0.5, 40, 0, 0.5],
    [60, 0, 0.5, 100, 0, 0.5],
  ]);
  expect(cutPoints([0, 0, 0.5, 100, 0, 0.5], 50, 30, 10)).toBeNull(); // not touched
  expect(cutPoints([5, 5, 0.5], 6, 6, 3)).toEqual([]); // a dot under the eraser goes
  expect(cutPoints([5, 5, 0.5], 60, 6, 3)).toBeNull();
  // Starting under the eraser: the rest stays.
  expect(cutPoints([0, 0, 0.5, 100, 0, 0.5], 0, 0, 10)).toEqual([[10, 0, 0.5, 100, 0, 0.5]]);
  // All under it: nothing left.
  expect(cutPoints([0, 0, 0.5, 4, 0, 0.5], 2, 0, 10)).toEqual([]);
});

test('a piece of a pressure-drawn line keeps the width its pressure gave it', async () => {
  const { cutStroke } = await import('../src/erase');
  const { pressureFactor } = await import('../src/ink');
  let n = 0;
  const id = () => 'p' + n++;
  const s = { id: 's', note_id: 'n', tool: 'pen' as const, color: '#000', width: 4, points: [0, 0, 0.1, 100, 0, 0.1, 110, 0, 1] };
  // The heavy end goes; the light part left is drawn at its light width, as it was.
  const [piece] = cutStroke(s, 110, 0, 10.5, id)!;
  expect(piece.points).toEqual([0, 0, 0.1, 99.5, 0, 0.1]);
  expect(piece.width).toBeCloseTo(4 * pressureFactor(0.1), 2);
  // A piece that still varies is still drawn by pressure: its width stays.
  expect(cutStroke(s, 110, 0, 5, id)![0].width).toBe(4);
  // An even line keeps its width.
  const even = { ...s, points: [0, 0, 0.5, 100, 0, 0.5] };
  expect(cutStroke(even, 50, 0, 5, id)!.map((p) => p.width)).toEqual([4, 4]);
});

test('a dashed line cut by the eraser keeps exactly the dashes outside it; other sides stay dashed', async () => {
  const { cutStroke, dashPattern } = await import('../src/erase');
  let n = 0;
  const id = () => 'p' + n++;
  const width = 2;
  const { pattern } = dashPattern('dashed', width); // [9, 7]: from 0, every 16
  expect(pattern).toEqual([9, 7]);
  // A box: top side 0..100, then right, bottom, left sides (a repeated point marks each corner).
  const box = [0, 0, 0.5, 100, 0, 0.5, 100, 0, 0.5, 100, 100, 0.5, 100, 100, 0.5, 0, 100, 0.5, 0, 100, 0.5, 0, 0, 0.5];
  const s = { id: 's', note_id: 'n', tool: 'pen' as const, color: '#000', width, points: box, dash: 'dashed' as const };
  // The eraser takes out 45..55 along the top side.
  const left = cutStroke(s, 50, 0, 5, id)!;
  const dashed = left.filter((p) => p.dash);
  const solid = left.filter((p) => !p.dash);
  // Right, bottom and left sides: still one dashed line, as drawn before.
  expect(dashed.map((p) => p.points)).toEqual([box.slice(6)]);
  // Top side: each dash on its own, where it was drawn; the one under the eraser is cut at its edge.
  expect(solid.map((p) => [p.points[0], p.points[p.points.length - 3]])).toEqual([
    [0, 9],
    [16, 25],
    [32, 41],
    [55, 57],
    [64, 73],
    [80, 89],
    [96, 100],
  ]);
  expect(solid.every((p) => !('dash' in p))).toBe(true);
  // Not touched: nothing changes.
  expect(cutStroke(s, 50, 50, 5, id)).toBeNull();
});

test('a smooth line is cut as it is drawn: what is left follows the same curve; a corner it rounds off is not erased', async () => {
  const { cutStroke } = await import('../src/erase');
  const { flatten } = await import('../src/ink');
  let n = 0;
  const id = () => 'p' + n++;
  const pts = [0, 0, 0.5, 100, 0, 0.5, 200, 100, 0.5];
  const s = { id: 's', note_id: 'n', tool: 'pen' as const, color: '#000', width: 2, points: pts };
  const drawn = flatten(pts);
  const off = (x: number, y: number) => {
    let best = Infinity;
    for (let i = 3; i < drawn.length; i += 3) {
      const [x1, y1, x2, y2] = [drawn[i - 3], drawn[i - 2], drawn[i], drawn[i + 1]];
      const vx = x2 - x1, vy = y2 - y1;
      const t = Math.max(0, Math.min(1, ((x - x1) * vx + (y - y1) * vy) / (vx * vx + vy * vy || 1)));
      best = Math.min(best, Math.hypot(x1 + t * vx - x, y1 + t * vy - y));
    }
    return best;
  };
  // Rub out the start: every point left is on the curve as it was drawn, and it still ends where it did.
  const [piece] = cutStroke(s, 0, 0, 14, id)!;
  for (let i = 0; i < piece.points.length; i += 3) expect(off(piece.points[i], piece.points[i + 1])).toBeLessThan(0.15);
  expect(Math.hypot(piece.points[0], piece.points[1])).toBeCloseTo(14, 0);
  expect(piece.points.slice(-3)).toEqual([200, 100, 0.5]);
  // The curve rounds off the corner at (100, 0): rubbing at the corner itself, outside the curve, cuts nothing.
  expect(cutStroke(s, 100, -2, 3, id)).toBeNull();
});
