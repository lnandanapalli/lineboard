import { expect, test, type Browser, type Page } from '@playwright/test';
import { TEST_STORAGE } from './storageState';
import { attachBoard, drag, eraserMode, PEN, send, stripY, tp } from './helpers';
import { mockSupabase, type MockDb } from './mockSupabase';

/**
 * Live sync between the account's own devices: which have the same note open (shown in the top
 * bar), ink shown on the others as it is drawn, in the drawing device's colour, and changes shown
 * as soon as they are saved, not at the next check.
 */

async function device(browser: Browser, db?: MockDb, ua?: string) {
  const context = await browser.newContext({ baseURL: 'http://localhost:4173', viewport: { width: 800, height: 1280 }, hasTouch: true, serviceWorkers: 'block', storageState: TEST_STORAGE, ...(ua ? { userAgent: ua } : {}) });
  const page = await context.newPage();
  const d = await mockSupabase(page, db);
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill('friend@example.com');
  await page.getByLabel('Password', { exact: true }).fill(d.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  return { page, db: d, ...(await attachBoard(page)) };
}
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/** What is drawn at (x, y) on one of the board's layers: 1 = ink, 2 = live (being drawn, others' ink). Null: nothing. */
const colorAt = (page: Page, layer: 1 | 2, x: number, y: number) =>
  page.evaluate(
    ([layer, x, y]) => {
      const c = document.querySelectorAll<HTMLCanvasElement>('.canvas-area canvas')[layer];
      const r = c.getBoundingClientRect();
      const k = c.width / r.width;
      const d = c.getContext('2d')!.getImageData(Math.round((x - r.left) * k) - 3, Math.round((y - r.top) * k) - 3, 7, 7).data;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 100) return `rgb(${d[i - 3]},${d[i - 2]},${d[i - 1]})`;
      return null;
    },
    [layer, x, y] as const,
  );

test('another device on the same note shows in the top bar, and its ink shows as it is drawn and once saved', async ({ browser }) => {
  test.setTimeout(60_000);
  const A = await device(browser, undefined, IPAD);
  const B = await device(browser, A.db);
  // Each shows the other, named by its kind of device.
  await expect(B.page.locator('.live-peer')).toHaveCount(1);
  await expect(B.page.locator('.live-peers')).toHaveAttribute('aria-label', /Also open on Safari on iPad/);
  await expect(A.page.locator('.live-peer')).toHaveCount(1);

  // A starts a line and keeps the pen down: B shows it already, on its live layer, not in black.
  const y = stripY(A.geo, 0);
  const x0 = A.geo.areaX + 100;
  await send(A.cdp, 'touchStart', [tp(x0, y, PEN, 1)]);
  for (let i = 1; i <= 10; i++) await send(A.cdp, 'touchMove', [tp(x0 + i * 20, y, PEN, 1)]);
  const bx = B.geo.areaX + 200, by = stripY(B.geo, 0);
  await expect.poll(() => colorAt(B.page, 2, bx, by), { timeout: 3000 }).not.toBeNull();
  const drawn = await colorAt(B.page, 2, bx, by);
  expect(drawn).not.toBe('rgb(0,0,0)'); // in A's colour, not the ink's
  expect(await colorAt(B.page, 1, bx, by)).toBeNull(); // not saved yet
  await send(A.cdp, 'touchEnd', []);

  // Saved: B shows it as ink within moments (its regular check is every 20 s).
  await expect.poll(() => colorAt(B.page, 1, bx, by), { timeout: 4000 }).not.toBeNull();
  await expect.poll(() => colorAt(B.page, 2, B.geo.areaX + 290, by), { timeout: 3000 }).toBeNull(); // the copy drawn live went

  // Erased on A: gone on B within moments too.
  await eraserMode(A.page, 'Whole strokes');
  await drag(A.cdp, A.geo.areaX + 190, y - 20, A.geo.areaX + 210, y + 20);
  await expect.poll(() => colorAt(B.page, 1, bx, by), { timeout: 4000 }).toBeNull();

  // B leaves the page: A no longer shows it.
  await B.page.goto('about:blank');
  await expect(A.page.locator('.live-peer')).toHaveCount(0);
});

test('a device on another note is not shown, and nothing is sent to it', async ({ browser }) => {
  test.setTimeout(60_000);
  const A = await device(browser);
  const B = await device(browser, A.db);
  await expect(A.page.locator('.live-peer')).toHaveCount(1);
  // B opens a new note.
  await B.page.getByRole('button', { name: 'Notes', exact: true }).click();
  await B.page.getByRole('button', { name: 'New note', exact: true }).click();
  await B.page.locator('dialog[open] input.dlg-input').fill('Elsewhere');
  await B.page.keyboard.press('Enter');
  await expect(A.page.locator('.live-peer')).toHaveCount(0);
  await expect(B.page.locator('.live-peer')).toHaveCount(0);
  const before = (A.db.liveSent ?? []).filter((m) => m.event === 'm').length;
  await drag(A.cdp, A.geo.areaX + 100, stripY(A.geo, 0), A.geo.areaX + 300, stripY(A.geo, 0));
  await expect.poll(() => A.db.strokes.length).toBe(1);
  await A.page.waitForTimeout(500);
  expect((A.db.liveSent ?? []).filter((m) => m.event === 'm').length).toBe(before);
});

test('without live sync (an older database), devices still catch up by checking', async ({ browser }) => {
  test.setTimeout(60_000);
  const A = await device(browser);
  A.db.noLive = true;
  await A.page.reload();
  const A2 = { ...A, ...(await attachBoard(A.page)) };
  const B = await device(browser, A.db);
  await B.page.waitForTimeout(1000);
  await expect(B.page.locator('.live-peer')).toHaveCount(0);
  await drag(A2.cdp, A2.geo.areaX + 100, stripY(A2.geo, 0), A2.geo.areaX + 300, stripY(A2.geo, 0));
  await expect.poll(() => A.db.strokes.length).toBe(1);
  await B.page.waitForTimeout(1500);
  expect(await colorAt(B.page, 1, B.geo.areaX + 200, stripY(B.geo, 0))).toBeNull(); // not live
});

test('two changes saved in quick succession: a slow load of the first does not bring back older ink', async ({ browser }) => {
  test.setTimeout(60_000);
  const A = await device(browser);
  const B = await device(browser, A.db);
  await expect(B.page.locator('.live-peer')).toHaveCount(1);
  // From now on, B's first load of the note's ink is slow: it answers with the ink as it was when asked.
  let slow = true;
  await B.page.route('**/rest/v1/strokes?*', async (route) => {
    if (route.request().method() !== 'GET' || !slow) return route.fallback();
    slow = false;
    const rows = JSON.parse(JSON.stringify(A.db.strokes));
    await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify(rows) });
  });
  const y = stripY(A.geo, 0);
  await drag(A.cdp, A.geo.areaX + 100, y, A.geo.areaX + 300, y);
  await expect.poll(() => A.db.strokes.length).toBe(1);
  await drag(A.cdp, A.geo.areaX + 400, y, A.geo.areaX + 600, y);
  await expect.poll(() => A.db.strokes.length).toBe(2);
  const second = () => colorAt(B.page, 1, B.geo.areaX + 500, stripY(B.geo, 0));
  await expect.poll(second, { timeout: 4000 }).not.toBeNull();
  await B.page.waitForTimeout(2000); // the slow load has answered by now
  expect(await second()).not.toBeNull();
  expect(await colorAt(B.page, 1, B.geo.areaX + 200, stripY(B.geo, 0))).not.toBeNull();
});

test('a rename made just before a stroke still reaches the other device, though the stroke was shown at once', async ({ browser }) => {
  test.setTimeout(90_000);
  const A = await device(browser);
  const B = await device(browser, A.db);
  await expect(B.page.locator('.live-peer')).toHaveCount(1);
  await A.page.locator('.title-input').fill('Renamed on A');
  await A.page.locator('.title-input').press('Enter');
  await expect.poll(() => A.db.notes[0]?.title).toBe('Renamed on A');
  const y = stripY(A.geo, 0);
  await drag(A.cdp, A.geo.areaX + 100, y, A.geo.areaX + 300, y);
  await expect.poll(() => colorAt(B.page, 1, B.geo.areaX + 200, stripY(B.geo, 0)), { timeout: 4000 }).not.toBeNull();
  // B's regular check (every 20 s) still sees the note changed, and picks up its new title.
  await expect(B.page.locator('.title-input')).toHaveValue('Renamed on A', { timeout: 45_000 });
});

test('another device’s ink is not drawn over a version being looked at in version history', async ({ browser }) => {
  test.setTimeout(60_000);
  const A = await device(browser);
  const B = await device(browser, A.db);
  await expect(B.page.locator('.live-peer')).toHaveCount(1);
  await B.page.getByRole('button', { name: 'Version history' }).click();
  await expect(B.page.getByRole('complementary', { name: 'Version history' })).toBeVisible();
  const y = stripY(A.geo, 0);
  await send(A.cdp, 'touchStart', [tp(A.geo.areaX + 100, y, PEN, 1)]);
  for (let i = 1; i <= 10; i++) await send(A.cdp, 'touchMove', [tp(A.geo.areaX + 100 + i * 20, y, PEN, 1)]);
  await expect.poll(() => (A.db.liveSent ?? []).length).toBeGreaterThan(0);
  await B.page.waitForTimeout(600);
  expect(await colorAt(B.page, 2, B.geo.areaX + 200, stripY(B.geo, 0))).toBeNull();
  // Back to the note: it is shown.
  await B.page.keyboard.press('Escape');
  await expect(B.page.getByRole('complementary', { name: 'Version history' })).toHaveCount(0);
  await expect.poll(() => colorAt(B.page, 2, B.geo.areaX + 200, stripY(B.geo, 0)), { timeout: 3000 }).not.toBeNull();
  await send(A.cdp, 'touchEnd', []);
});

test('opening version history while another device’s change is marked stops drawing frames', async ({ browser }) => {
  test.setTimeout(60_000);
  const A = await device(browser);
  const B = await device(browser, A.db);
  await expect(B.page.locator('.live-peer')).toHaveCount(1);
  const y = stripY(A.geo, 0);
  await drag(A.cdp, A.geo.areaX + 100, y, A.geo.areaX + 300, y);
  await expect.poll(() => colorAt(B.page, 1, B.geo.areaX + 200, stripY(B.geo, 0)), { timeout: 4000 }).not.toBeNull();
  await B.page.getByRole('button', { name: 'Version history' }).click();
  await B.page.waitForTimeout(2500); // past the mark's time
  const frames = await B.page.evaluate(
    () =>
      new Promise<number>((done) => {
        let n = 0;
        const raf = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (cb) => (n++, raf(cb));
        setTimeout(() => done(n), 1000);
      }),
  );
  expect(frames).toBeLessThan(5);
});
