import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { PEN, drag, expectStrokes, send, setup, stripY, tp, pickCustomColour } from './helpers';

/** Select (lasso, move, duplicate, delete), custom colours and whiteboard paper. */

const strokes = (page: Page) =>
  page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.startsWith('lb-local-strokes-'));
    return k ? (JSON.parse(localStorage[k]) as { id: string; color: string; points: number[] }[]) : [];
  });

async function loop(cdp: CDPSession, cx: number, cy: number, rx: number, ry: number) {
  await send(cdp, 'touchStart', [tp(cx + rx, cy, PEN, 4)]);
  for (let i = 1; i <= 24; i++) {
    const t = (i / 24) * Math.PI * 2;
    await send(cdp, 'touchMove', [tp(cx + rx * Math.cos(t), cy + ry * Math.sin(t), PEN, 4)]);
  }
  await send(cdp, 'touchEnd', []);
}

async function freeBoard(page: Page) {
  const { cdp } = await setup(page);
  await page.locator('.mode-btn').click();
  await page.getByRole('menuitemradio', { name: /^Free whiteboard/ }).click();
  await page.waitForTimeout(150);
  const b = (await page.locator('.canvas-area').boundingBox())!;
  return { cdp, b };
}

test('lasso selects, drags, duplicates and deletes strokes, with undo', async ({ page }) => {
  const { cdp, b } = await freeBoard(page);
  const y1 = b.y + 120, y2 = b.y + 180, y3 = b.y + 500;
  await drag(cdp, b.x + 100, y1, b.x + 300, y1);
  await drag(cdp, b.x + 100, y2, b.x + 300, y2);
  await drag(cdp, b.x + 100, y3, b.x + 300, y3); // left out of the loop
  await expectStrokes(page, 3);

  await page.keyboard.press('v');
  await expect(page.locator('.select-tool')).toHaveClass(/active/);
  await loop(cdp, b.x + 200, (y1 + y2) / 2, 160, 90);
  const bar = page.locator('.select-bar');
  await expect(bar).toBeVisible();

  // Drag from inside the selection.
  const before = await strokes(page);
  await drag(cdp, b.x + 200, y1, b.x + 200, y1 + 150);
  await expect.poll(async () => (await strokes(page))[0].points[1]).toBeGreaterThan(before[0].points[1] + 100);
  const after = await strokes(page);
  expect(after.map((s) => s.id).sort()).toEqual(before.map((s) => s.id).sort()); // same strokes, moved
  expect(after.find((s) => s.id === before[2].id)!.points).toEqual(before[2].points); // the third one stayed

  await page.getByRole('button', { name: /^Undo/ }).click();
  await expect.poll(async () => (await strokes(page)).find((s) => s.id === before[0].id)!.points[1]).toBe(before[0].points[1]);
  await page.getByRole('button', { name: /^Redo/ }).click();
  await expect.poll(async () => (await strokes(page)).find((s) => s.id === before[0].id)!.points[1]).toBe(after.find((s) => s.id === before[0].id)!.points[1]);

  // Undo/redo replaces the strokes, so select the moved pair again.
  await loop(cdp, b.x + 200, (y1 + y2) / 2 + 150, 160, 90);
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Duplicate' }).click();
  await expectStrokes(page, 5);
  await page.keyboard.press('Delete'); // deletes the selected copies
  await expectStrokes(page, 3);
  await expect(bar).toHaveCount(0);
});

test('a tap with the select tool picks the stroke under it', async ({ page }) => {
  const { cdp, b } = await freeBoard(page);
  await drag(cdp, b.x + 100, b.y + 150, b.x + 400, b.y + 150);
  await page.keyboard.press('v');
  await send(cdp, 'touchStart', [tp(b.x + 250, b.y + 151, PEN, 4)]);
  await send(cdp, 'touchEnd', []);
  await expect(page.locator('.select-bar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.select-bar')).toHaveCount(0);
});

test('a custom colour is used for new ink and shows as a swatch', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  await pickCustomColour(page, '#14b8a6');
  await expect(page.locator('.swatch.active')).toHaveAttribute('title', '#14b8a6');
  await drag(cdp, geo.areaX + 100, stripY(geo, 0), geo.areaX + 300, stripY(geo, 0));
  await expect.poll(async () => (await strokes(page))[0]?.color).toBe('#14b8a6');
});

test('the whiteboard paper is a saved setting', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('.settings-tab', { hasText: 'Page & writing' }).click();
  await page.getByRole('radiogroup', { name: 'Free whiteboard paper' }).getByRole('radio', { name: 'Grid' }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lb-settings-local')!).paper)).toBe('grid');
});

test('rectangle select picks what is inside the box', async ({ page }) => {
  const { cdp, b } = await freeBoard(page);
  const y1 = b.y + 120, y2 = b.y + 180, y3 = b.y + 500;
  await drag(cdp, b.x + 100, y1, b.x + 300, y1);
  await drag(cdp, b.x + 100, y2, b.x + 300, y2);
  await drag(cdp, b.x + 100, y3, b.x + 300, y3);
  await page.locator('.select-btn').click();
  await page.getByRole('menuitemradio', { name: /^Rectangle select/ }).click();
  await expect(page.locator('.select-tool')).toHaveClass(/active/);
  await drag(cdp, b.x + 60, y1 - 40, b.x + 360, y2 + 40); // a box around the first two
  const bar = page.locator('.select-bar');
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Duplicate' }).click();
  await expectStrokes(page, 5); // two copies, not three
});

test('moving a stroke keeps its place in the stack (it does not jump in front); a copy goes on top', async ({ page }) => {
  const { cdp, b } = await freeBoard(page);
  /** Which colour wins in a small square around a point on the page: 'red', 'blue' or null. */
  const colourAt = (x: number, y: number) =>
    page.evaluate(
      ([x, y]) => {
        const c = document.querySelectorAll<HTMLCanvasElement>('.canvas-area canvas')[1];
        const r = c.getBoundingClientRect();
        const px = Math.round(((x - r.left) * c.width) / r.width);
        const py = Math.round(((y - r.top) * c.height) / r.height);
        const d = c.getContext('2d')!.getImageData(px - 3, py - 3, 7, 7).data;
        let red = 0, blue = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] < 200) continue;
          if (d[i] > 150 && d[i + 2] < 120) red++;
          if (d[i + 2] > 150 && d[i] < 120) blue++;
        }
        return red > blue ? 'red' : blue > red ? 'blue' : null;
      },
      [x, y],
    );
  // Blue down, then red across it: red is newer, so it is on top where they cross.
  await page.getByRole('button', { name: 'Color #2563eb' }).click();
  await drag(cdp, b.x + 200, b.y + 100, b.x + 200, b.y + 400);
  await page.getByRole('button', { name: 'Color #dc2626' }).click();
  await drag(cdp, b.x + 100, b.y + 250, b.x + 300, b.y + 250);
  await expectStrokes(page, 2);
  await expect.poll(() => colourAt(b.x + 200, b.y + 250)).toBe('red');

  // Move the blue line a little to the right: it still crosses the red one, and stays under it.
  await page.keyboard.press('v');
  await send(cdp, 'touchStart', [tp(b.x + 200, b.y + 150, PEN, 4)]);
  await send(cdp, 'touchEnd', []);
  await expect(page.locator('.select-bar')).toBeVisible();
  const before = (await strokes(page)).filter((x) => x.color === '#2563eb').map((x) => x.points[0]);
  await drag(cdp, b.x + 200, b.y + 150, b.x + 240, b.y + 150);
  await expect.poll(async () => (await strokes(page)).find((s) => s.color === '#2563eb')!.points[0]).toBeGreaterThan(before[0] + 5);
  await page.keyboard.press('Escape');
  await expect.poll(() => colourAt(b.x + 240, b.y + 250)).toBe('red');
  // The same after undo / redo, and after opening the note again.
  await page.getByRole('button', { name: /^Undo/ }).click();
  await expect.poll(() => colourAt(b.x + 200, b.y + 250)).toBe('red');
  await page.getByRole('button', { name: /^Redo/ }).click();
  await expect.poll(() => colourAt(b.x + 240, b.y + 250)).toBe('red');
  await page.reload();
  await page.locator('.canvas-area canvas.live').waitFor();
  await expect.poll(() => colourAt(b.x + 240, b.y + 250)).toBe('red');

  // A copy of the blue line is new, so it goes on top of the red one.
  await page.keyboard.press('v');
  const again = await page.context().newCDPSession(page);
  await send(again, 'touchStart', [tp(b.x + 240, b.y + 150, PEN, 4)]);
  await send(again, 'touchEnd', []);
  await page.locator('.select-bar').getByRole('button', { name: 'Duplicate' }).click();
  await expectStrokes(page, 3);
  await page.keyboard.press('Escape');
  // Where the copy is on screen: its offset in page units, times the page's scale (the 40-pixel move above).
  const all = await strokes(page);
  const blues = all.filter((x) => x.color === '#2563eb').map((x) => x.points[0]).sort((p, q) => p - q);
  const scale = 40 / (blues[0] - before[0]);
  await expect.poll(() => colourAt(b.x + 240 + (blues[1] - blues[0]) * scale, b.y + 250)).toBe('blue');
});

test('Bring to front and Send to back change which stroke is on top, are saved, and undo', async ({ page }) => {
  const { cdp, b } = await freeBoard(page);
  const order = () => page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.startsWith('lb-local-strokes-'))!;
    return (JSON.parse(localStorage[k]) as { color: string; created_at: string; id: string }[])
      .sort((p, q) => Date.parse(p.created_at) - Date.parse(q.created_at) || (p.id < q.id ? -1 : 1))
      .map((s) => s.color);
  });
  await page.getByRole('button', { name: 'Color #2563eb' }).click();
  await drag(cdp, b.x + 200, b.y + 100, b.x + 200, b.y + 400);
  await page.getByRole('button', { name: 'Color #dc2626' }).click();
  await drag(cdp, b.x + 100, b.y + 250, b.x + 300, b.y + 250);
  await expectStrokes(page, 2);
  expect(await order()).toEqual(['#2563eb', '#dc2626']);

  await page.keyboard.press('v');
  await send(cdp, 'touchStart', [tp(b.x + 200, b.y + 150, PEN, 4)]); // the blue line only
  await send(cdp, 'touchEnd', []);
  const bar = page.locator('.select-bar');
  await bar.getByRole('button', { name: 'Bring to front' }).click();
  await expect.poll(order).toEqual(['#dc2626', '#2563eb']);
  await bar.getByRole('button', { name: 'Send to back' }).click();
  await expect.poll(order).toEqual(['#2563eb', '#dc2626']);
  await bar.getByRole('button', { name: 'Bring to front' }).click();
  await expect.poll(order).toEqual(['#dc2626', '#2563eb']);
  await page.getByRole('button', { name: /^Undo/ }).click();
  await expect.poll(order).toEqual(['#2563eb', '#dc2626']);
});
