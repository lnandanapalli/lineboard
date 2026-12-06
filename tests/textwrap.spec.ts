import { expect, test, type Page } from '@playwright/test';
import { PEN, send, setup, stripY, tp, savesDone } from './helpers';

/** Long text wraps at the page's edge, and a text box's width can be set from its edges. */

type T = { tool: string; text?: string; points: number[] };
const textBoxes = async (page: Page) => {
  await savesDone(page);
  return page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.startsWith('lb-local-strokes-'));
    return k ? (JSON.parse(localStorage[k]) as T[]).filter((s) => s.tool === 'text') : [];
  });
};

async function tap(cdp: import('@playwright/test').CDPSession, x: number, y: number) {
  await send(cdp, 'touchStart', [tp(x, y, PEN, 3)]);
  await send(cdp, 'touchEnd', []);
}

const LONG = 'magnet:?xt=urn:btih:29531c60730fd52a8241907bf01fd1b20020f557&dn=a%20very%20long%20name%20without%20spaces';

test('a long line wraps inside the page instead of running off it', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  await page.keyboard.press('t');
  await tap(cdp, geo.areaX + 120, stripY(geo, 0));
  const editor = page.locator('textarea.text-editor');
  await expect(editor).toBeFocused();
  await editor.fill(LONG + ' and then some words that also need to wrap onto further lines');
  const area = await page.locator('.canvas-area').boundingBox();
  const box = await editor.boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(area!.x + area!.width + 1);
  expect(box!.height).toBeGreaterThan(60); // more than one line
  // No hidden overflow: every line of the text is inside the box.
  expect(await editor.evaluate((el) => [el.scrollHeight - el.clientHeight, el.scrollWidth - el.clientWidth])).toEqual([0, 0]);
  await page.keyboard.press('Escape');
  const [s] = await textBoxes(page);
  expect(s.points.length).toBe(3); // no fixed width: it fits the page
});

test('dragging the edge of a text box sets its width, and the text wraps in it', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  await page.keyboard.press('t');
  await tap(cdp, geo.areaX + 120, stripY(geo, 0));
  const editor = page.locator('textarea.text-editor');
  await editor.fill('one two three four five six');
  const before = (await editor.boundingBox())!;
  const handle = page.locator('.text-resize.r');
  await expect(handle).toBeVisible();
  // The right edge shows the resize cursor.
  expect(await handle.evaluate((el) => getComputedStyle(el).cursor)).toBe('ew-resize');
  const h = (await handle.boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(h.x - before.width / 2, h.y + h.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(editor).toBeFocused();
  const after = (await editor.boundingBox())!;
  expect(after.width).toBeLessThan(before.width * 0.75);
  expect(after.height).toBeGreaterThan(before.height * 1.5);
  await page.keyboard.press('Escape');
  const [s] = await textBoxes(page);
  expect(s.points.length).toBe(6);
  const wrap = s.points[3] - s.points[0];
  expect(wrap).toBeGreaterThan(20);

  // Reopened, it keeps its width; undo brings the old one back.
  await tap(cdp, geo.areaX + 125, stripY(geo, 0) - 4);
  await expect(editor).toHaveValue('one two three four five six');
  expect(Math.abs((await editor.boundingBox())!.width - after.width)).toBeLessThan(2);
  // Double-clicking the edge makes it fit its text again.
  await page.locator('.text-resize.r').dblclick();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await textBoxes(page))[0]?.points.length).toBe(3);
  // Undo brings the fixed width back.
  await page.getByRole('button', { name: /^Undo/ }).click();
  await expect.poll(async () => (await textBoxes(page))[0]?.points.length).toBe(6);
});

/** Drag from the middle of an element by (dx, dy) with the mouse; returns the editor's box when grabbed and after. */
async function dragGrip(page: Page, selector: string, dx: number, dy: number) {
  const editor = page.locator('textarea.text-editor');
  const h = (await page.locator(selector).boundingBox())!;
  const x = h.x + h.width / 2, y = h.y + h.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 0.5, y + 0.5);
  const grabbed = (await editor.boundingBox())!;
  await page.mouse.move(x + dx, y + dy, { steps: 5 });
  await page.mouse.up();
  return { grabbed, after: (await editor.boundingBox())! };
}

for (const align of ['left', 'center', 'right'] as const) {
  test(`grabbing a text box's edge does not move it (${align} aligned); only the dragged edge moves`, async ({ page }) => {
    const { cdp, geo } = await setup(page);
    await page.keyboard.press('t');
    await tap(cdp, geo.areaX + 200, stripY(geo, 0));
    const editor = page.locator('textarea.text-editor');
    await editor.fill('one two three four');
    if (align !== 'left') await page.getByRole('toolbar', { name: 'Text format' }).getByRole('radio', { name: align === 'center' ? /centre|center/i : /right/i }).click();
    const before = (await editor.boundingBox())!;
    // The right edge: grabbing changes nothing; dragging moves only the right edge.
    const r = await dragGrip(page, '.text-resize.r', 60, 0);
    for (const k of ['x', 'y', 'width', 'height'] as const) expect(Math.abs(r.grabbed[k] - before[k])).toBeLessThan(1.5);
    expect(Math.abs(r.after.x - before.x)).toBeLessThan(1.5);
    expect(r.after.x + r.after.width).toBeGreaterThan(before.x + before.width + 50);
    // The left edge: the right edge stays put.
    const l = await dragGrip(page, '.text-resize.l', -50, 0);
    expect(Math.abs(l.grabbed.x - r.after.x)).toBeLessThan(1.5);
    expect(l.after.x).toBeLessThan(r.after.x - 40);
    expect(Math.abs(l.after.x + l.after.width - (r.after.x + r.after.width))).toBeLessThan(1.5);
    await expect(editor).toBeFocused();
  });
}

test('the top and bottom edges and the corners resize a text box being typed; the text keeps its size', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  await page.keyboard.press('t');
  await tap(cdp, geo.areaX + 200, stripY(geo, 0));
  const editor = page.locator('textarea.text-editor');
  await editor.fill('one two three four');
  const font = await editor.evaluate((el) => getComputedStyle(el).fontSize);
  const start = (await editor.boundingBox())!;
  // Bottom: taller, the top stays.
  const b = await dragGrip(page, '.text-resize.b', 0, 40);
  expect(Math.abs(b.after.y - start.y)).toBeLessThan(1.5);
  expect(b.after.height).toBeGreaterThan(start.height + 30);
  // Top-left corner: the top and left edges move, the bottom and right stay.
  const tl = await dragGrip(page, '.text-resize.tl', -30, -5);
  expect(tl.after.x).toBeLessThan(b.after.x - 20);
  expect(Math.abs(tl.after.x + tl.after.width - (b.after.x + b.after.width))).toBeLessThan(1.5);
  expect(Math.abs(tl.after.y + tl.after.height - (b.after.y + b.after.height))).toBeLessThan(1.5);
  // Never shorter than its text: dragging the bottom far up stops at one line.
  const up = await dragGrip(page, '.text-resize.b', 0, -200);
  expect(up.after.height).toBeGreaterThan(20);
  expect(await editor.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  expect(await editor.evaluate((el) => getComputedStyle(el).fontSize)).toBe(font);
  // Taller again, then saved: the height is kept.
  await dragGrip(page, '.text-resize.b', 0, 50);
  const h = (await editor.boundingBox())!.height;
  await page.keyboard.press('Escape');
  const [s] = await textBoxes(page);
  expect(s.points.length).toBe(6);
  expect(s.points[4] - s.points[1]).toBeGreaterThan(40);
  expect((s as unknown as { width: number }).width).toBe(28);
  // Reopened, it is as tall as it was.
  await tap(cdp, geo.areaX + 205, stripY(geo, 0) - 4);
  await expect(editor).toHaveValue('one two three four');
  expect(Math.abs((await editor.boundingBox())!.height - h)).toBeLessThan(2);
});

test('with the Select tool, one text box resizes from any edge or corner (its text keeps its size)', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  await page.keyboard.press('t');
  await tap(cdp, geo.areaX + 200, stripY(geo, 0));
  await page.locator('textarea.text-editor').fill('one two three four five six');
  await page.keyboard.press('Escape');
  const [s0] = await textBoxes(page);
  await page.keyboard.press('v');
  await tap(cdp, geo.areaX + 230, stripY(geo, 0) - 4);
  await expect(page.locator('.select-bar')).toBeVisible();
  const live = page.locator('.canvas-area canvas.live');
  const area = (await page.locator('.canvas-area').boundingBox())!;
  const x0 = s0.points[0], y0 = s0.points[1];
  const sel = async () => (await textBoxes(page))[0] as unknown as { points: number[]; width: number };
  const right = async () => {
    const s = await sel();
    return s.points.length === 6 ? s.points[3] : null;
  };
  // The right edge of the selection: found on screen by hovering along the row until the cursor
  // says so. Dragging it in makes the box narrower; the text wraps, its size the same.
  const y = stripY(geo, 0) - 4;
  let rx = -1;
  for (let x = geo.areaX + 220; x < area.x + area.width; x += 2) {
    await page.mouse.move(x, y);
    if ((await live.evaluate((c) => (c as HTMLElement).style.cursor)) === 'ew-resize') {
      rx = x;
      break;
    }
  }
  expect(rx).toBeGreaterThan(0);
  await page.mouse.down();
  await page.mouse.move(rx - 80, y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(right).not.toBeNull();
  const s1 = await sel();
  expect(s1.width).toBe(28);
  expect(s1.points[0]).toBeCloseTo(x0, 0);
  expect(s1.points[1]).toBeCloseTo(y0, 0);
  // The bottom edge (in a locked strip on lined paper) makes it taller.
  let by = -1;
  for (let yy = y; yy < y + 200; yy += 2) {
    await page.mouse.move(rx - 140, yy);
    if ((await live.evaluate((c) => (c as HTMLElement).style.cursor)) === 'ns-resize') {
      by = yy;
      break;
    }
  }
  expect(by).toBeGreaterThan(0);
  await page.mouse.down();
  await page.mouse.move(rx - 140, by + 60, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => { const s = await sel(); return s.points[4] - s.points[1]; }).toBeGreaterThan(50);
  expect((await sel()).width).toBe(28);
  // One undo step each.
  await page.getByRole('button', { name: /^Undo/ }).click();
  await expect.poll(async () => { const s = await sel(); return s.points[4] - s.points[1]; }).toBeLessThan(1);
});

test('typing a long text box grows it, and the page grows with it: the view follows the caret, the margin stays in line', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  await page.keyboard.press('t');
  await tap(cdp, geo.areaX + 200, stripY(geo, 0));
  const editor = page.locator('textarea.text-editor');
  const area = (await page.locator('.canvas-area').boundingBox())!;
  const first = (await editor.boundingBox())!;
  for (let i = 1; i <= 70; i++) {
    await page.keyboard.type('line ' + i);
    await page.keyboard.press('Enter');
  }
  const e = (await editor.boundingBox())!;
  expect(e.height).toBeGreaterThan(first.height * 30); // it grew a line at a time
  // The caret's line is on screen, and the board scrolled as the app scrolls (not the browser on its own).
  expect(e.y + e.height).toBeLessThanOrEqual(area.y + area.height + 2);
  // (The browser's own scroll is handed to the app on its scroll event, a frame later.)
  await expect.poll(() => page.locator('.canvas-area').evaluate((el) => [el.scrollTop, el.scrollLeft])).toEqual([0, 0]);
  // The page reaches past the box: it can be scrolled further down.
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  await page.mouse.wheel(0, 2000);
  await expect.poll(async () => (await editor.boundingBox())!.y + (await editor.boundingBox())!.height).toBeLessThan(area.y + area.height - 200);
  await expect(editor).toBeFocused();
  await page.keyboard.press('Escape');
  const [s] = await textBoxes(page);
  expect(s.text!.split('\n').length).toBeGreaterThanOrEqual(70);
});
