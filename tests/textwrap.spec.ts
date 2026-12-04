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
