import { expect, test, type Page } from '@playwright/test';
import { PEN, drag, send, setup, tp, savesDone } from './helpers';

/**
 * Input pushed past the limits: dragged off the page, made tiny, made huge. Nothing may end up
 * where it cannot be reached (left of or above the page, or past its right edge).
 */

type Box = { tool: string; x0: number; x1: number; y0: number; y1: number };
async function saved(page: Page): Promise<Box[]> {
  await savesDone(page);
  return page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.startsWith('lb-local-strokes-'))!;
    return (JSON.parse(localStorage[k] ?? '[]') as { tool: string; points: number[] }[]).map((s) => {
      const xs = s.points.filter((_, i) => i % 3 === 0);
      const ys = s.points.filter((_, i) => i % 3 === 1);
      return { tool: s.tool, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
    });
  });
}
const onPage = (s: Box) => s.x0 >= 0 && s.x1 <= 1000 && s.y0 >= 0;

async function free(page: Page) {
  await page.locator('.mode-btn').click();
  await page.getByRole('menuitemradio', { name: /^Free whiteboard/ }).click();
  await page.waitForTimeout(200);
  return (await page.locator('.canvas-area').boundingBox())!;
}
async function tap(cdp: Awaited<ReturnType<typeof setup>>['cdp'], x: number, y: number) {
  await send(cdp, 'touchStart', [tp(x, y, PEN, 4)]);
  await send(cdp, 'touchEnd', []);
}

test('a selection dragged past the top-left corner stops at the page edge', async ({ page }) => {
  const { cdp } = await setup(page);
  const b = await free(page);
  await drag(cdp, b.x + 100, b.y + 300, b.x + 300, b.y + 300);
  await page.keyboard.press('v');
  await tap(cdp, b.x + 200, b.y + 300);
  await drag(cdp, b.x + 200, b.y + 300, b.x - 40, b.y - 60);
  const [s] = await saved(page);
  expect(onPage(s)).toBe(true);
  expect(s.x0).toBeLessThan(5);
  expect(s.y0).toBeLessThan(5);
  expect(s.x1 - s.x0).toBeCloseTo(250, 0); // moved, not squashed
});

test('duplicating at the right edge, and scaling past it, keep everything on the page', async ({ page }) => {
  const { cdp } = await setup(page);
  const b = await free(page);
  await drag(cdp, b.x + b.width - 60, b.y + 500, b.x + b.width - 5, b.y + 500);
  await page.keyboard.press('v');
  await tap(cdp, b.x + b.width - 30, b.y + 500);
  for (let i = 0; i < 3; i++) await page.locator('.select-bar').getByRole('button', { name: 'Duplicate' }).click();
  const all = await saved(page);
  expect(all).toHaveLength(4);
  for (const s of all) expect(onPage(s), JSON.stringify(s)).toBe(true);

  // A short line in the middle, scaled by its corner far past the right edge.
  await page.keyboard.press('Escape');
  await page.keyboard.press('p');
  await drag(cdp, b.x + 500, b.y + 300, b.x + 650, b.y + 300);
  await page.keyboard.press('v');
  await tap(cdp, b.x + 575, b.y + 300);
  let hx = -1, hy = -1;
  for (let x = b.x + 640; x < b.x + 680 && hx < 0; x += 2)
    for (let y = b.y + 290; y < b.y + 320; y += 2) {
      await page.mouse.move(x, y);
      if ((await page.locator('canvas.live').evaluate((c) => (c as HTMLElement).style.cursor)) === 'nwse-resize') {
        hx = x;
        hy = y;
        break;
      }
    }
  expect(hx).toBeGreaterThan(0);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width + 300, hy + 50, { steps: 6 });
  await page.mouse.up();
  const scaled = (await saved(page)).at(-1)!;
  expect(onPage(scaled), JSON.stringify(scaled)).toBe(true);
  expect(scaled.x1).toBeGreaterThan(900); // it did grow, up to the edge
});

test('a text box frame dragged off the page stays on it', async ({ page }) => {
  const { cdp } = await setup(page);
  const b = await free(page);
  await page.keyboard.press('t');
  await tap(cdp, b.x + 200, b.y + 200);
  await page.keyboard.type('Box');
  const f = (await page.locator('.text-frame').boundingBox())!;
  await page.mouse.move(f.x + 20, f.y + 4);
  await page.mouse.down();
  await page.mouse.move(f.x - 400, f.y - 400, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press('Escape');
  const [s] = await saved(page);
  expect(s.tool).toBe('text');
  expect(onPage(s), JSON.stringify(s)).toBe(true);
  expect(s.x0, 'moved to the left edge').toBeLessThan(5);
});

test('the text format bar does not cover the box frame', async ({ page }) => {
  const { cdp } = await setup(page);
  const b = await free(page);
  await page.keyboard.press('t');
  await tap(cdp, b.x + 200, b.y + 300);
  await page.keyboard.type('Box');
  const f = (await page.locator('.text-frame').boundingBox())!;
  const bar = (await page.locator('.text-bar').boundingBox())!;
  expect(bar.y + bar.height).toBeLessThanOrEqual(f.y + 1);
});

test('shapes and ink drawn off the left edge are kept on the page; a reversed rectangle is fine', async ({ page }) => {
  const { cdp } = await setup(page);
  const b = await free(page);
  await drag(cdp, b.x + 300, b.y + 200, b.x - 100, b.y + 200); // ink
  await page.locator('.shape-btn').click();
  await page.locator('.shape-grid').getByRole('radio', { name: 'Rectangle', exact: true }).click();
  await drag(cdp, b.x + 400, b.y + 400, b.x + 200, b.y + 250); // right-to-left, bottom-to-top
  await drag(cdp, b.x + 300, b.y + 600, b.x - 100, b.y + 600); // off the left edge
  const all = await saved(page);
  expect(all.length).toBeGreaterThanOrEqual(3);
  for (const s of all) expect(onPage(s), JSON.stringify(s)).toBe(true);
});

test('a 1×1 picture is shown at a size that can be seen and grabbed', async ({ page }) => {
  await setup(page);
  const onePx = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.locator('.toolbar input[type=file][accept^="image/"]').setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: onePx });
  await expect.poll(async () => (await saved(page)).length).toBe(1);
  const [s] = await saved(page);
  expect(s.tool).toBe('image');
  expect(s.x1 - s.x0).toBeGreaterThanOrEqual(48);
  expect(s.y1 - s.y0).toBeGreaterThanOrEqual(48);
});
