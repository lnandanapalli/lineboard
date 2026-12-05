import { expect, test, type Browser, type Page, type Route } from '@playwright/test';
import { TEST_STORAGE } from './storageState';
import { attachBoard, drag, PEN, send, stripY, tapMargin, tp } from './helpers';
import { mockSupabase, type MockDb } from './mockSupabase';

/** The same account on two devices at once: each sees what the other changed, and nothing is lost. */

async function device(browser: Browser, db?: MockDb) {
  const context = await browser.newContext({ baseURL: 'http://localhost:4173', viewport: { width: 800, height: 1280 }, hasTouch: true, serviceWorkers: 'block', storageState: TEST_STORAGE });
  const page = await context.newPage();
  const d = await mockSupabase(page, db);
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill('friend@example.com');
  await page.getByLabel('Password', { exact: true }).fill(d.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  return { page, db: d, ...(await attachBoard(page)) };
}

/** The device's tab is hidden and shown again (it catches up then, at most every 5 s). */
async function comeBack(page: Page) {
  await page.waitForTimeout(5200);
  await page.evaluate(() => {
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });
}

/** Is there ink on screen at (x, y)? Reads the board's ink layer. */
const inkAt = (page: Page, x: number, y: number) =>
  page.evaluate(([x, y]) => {
    const c = document.querySelectorAll<HTMLCanvasElement>('.canvas-area canvas')[1];
    const r = c.getBoundingClientRect();
    const k = c.width / r.width;
    const d = c.getContext('2d')!.getImageData(Math.round((x - r.left) * k) - 3, Math.round((y - r.top) * k) - 3, 7, 7).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 100) return true;
    return false;
  }, [x, y]);

test('the open note shows ink drawn on another device: on coming back to it, and while it stays open', async ({ browser }) => {
  test.setTimeout(60_000);
  const A = await device(browser);
  const line = (D: typeof A, x: number, strip = 0) => drag(D.cdp, D.geo.areaX + x, stripY(D.geo, strip), D.geo.areaX + x + 100, stripY(D.geo, strip));
  await line(A, 50);
  await expect.poll(() => A.db.strokes.length).toBe(1);
  const B = await device(browser, A.db);
  await expect.poll(() => inkAt(B.page, B.geo.areaX + 100, stripY(B.geo, 0))).toBe(true);

  // Drawn on A; B comes back to its tab.
  await line(A, 250);
  await expect.poll(() => A.db.strokes.length).toBe(2);
  expect(await inkAt(B.page, B.geo.areaX + 300, stripY(B.geo, 0))).toBe(false);
  await comeBack(B.page);
  await expect.poll(() => inkAt(B.page, B.geo.areaX + 300, stripY(B.geo, 0))).toBe(true);

  // Erased on A while B just stays open: B catches up within its regular check.
  await A.page.keyboard.press('e');
  await drag(A.cdp, A.geo.areaX + 280, stripY(A.geo, 0) - 20, A.geo.areaX + 320, stripY(A.geo, 0) + 20);
  await expect.poll(() => A.db.strokes.length).toBe(1);
  await expect.poll(() => inkAt(B.page, B.geo.areaX + 300, stripY(B.geo, 0)), { timeout: 25_000 }).toBe(false);
  // B's own drawing meanwhile is kept, and B's view did not jump.
  await line(B, 450, 1);
  await expect.poll(() => A.db.strokes.length).toBe(2);
  expect(await inkAt(B.page, B.geo.areaX + 100, stripY(B.geo, 0))).toBe(true);
});

test('a note moved to the trash on another device: this one says so', async ({ browser }) => {
  test.setTimeout(60_000);
  const A = await device(browser);
  const B = await device(browser, A.db);
  await expect.poll(() => A.db.notebooks.some((b) => b.name === 'Trash')).toBe(true);
  const trashId = A.db.notebooks.find((b) => b.name === 'Trash')!.id;
  const note = A.db.notes[0];
  A.db.notes = A.db.notes.map((n) => (n.id === note.id ? { ...n, notebook_id: trashId, deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() } : n));
  await expect(B.page.locator('#toast')).toContainText('was moved to the trash on another device', { timeout: 25_000 });
});

test('ink drawn offline for a note deleted for good on another device goes into a new note instead of being lost', async ({ browser }) => {
  const A = await device(browser);
  const B = await device(browser, A.db);
  const noteId = A.db.notes[0].id;
  // B loses its connection and draws.
  const offline = (r: Route) => r.abort('internetdisconnected');
  await B.page.route('**/rest/v1/**', offline);
  await drag(B.cdp, B.geo.areaX + 50, stripY(B.geo, 0), B.geo.areaX + 150, stripY(B.geo, 0));
  await B.page.waitForTimeout(500);
  // Meanwhile the note is deleted for good elsewhere.
  A.db.notes = A.db.notes.filter((n) => n.id !== noteId);
  A.db.strokes = A.db.strokes.filter((s) => s.note_id !== noteId);
  // B is back online.
  await B.page.unroute('**/rest/v1/**', offline);
  await B.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => A.db.strokes.length, { timeout: 15_000 }).toBe(1);
  const rescued = A.db.notes.find((n) => n.id === A.db.strokes[0].note_id)!;
  expect(rescued.title).toMatch(/^Recovered from “/);
  await expect(B.page.locator('#toast')).toContainText('That ink is in a new note');
});

test('settings changed on two devices keep both changes', async ({ browser }) => {
  const A = await device(browser);
  await A.page.getByRole('button', { name: 'Color #2563eb' }).click();
  await expect.poll(() => !!A.db.settings).toBe(true);
  const B = await device(browser, A.db);
  await B.page.waitForTimeout(500);
  // Elsewhere the margin moves to the right; then B, loaded before that, picks red ink.
  A.db.settings!.settings = { ...(A.db.settings!.settings as Record<string, unknown>), marginSide: 'right' };
  await B.page.getByRole('button', { name: 'Color #dc2626' }).click();
  await expect.poll(() => (A.db.settings!.settings as Record<string, unknown>).penColor).toBe('#dc2626');
  expect((A.db.settings!.settings as Record<string, unknown>).marginSide).toBe('right');
  // And B takes the other device's change when it catches up.
  await comeBack(B.page);
  await expect(B.page.locator('.board')).toHaveClass(/margin-right/);
});

test('the same text box edited on two devices keeps both edits', async ({ browser }) => {
  const A = await device(browser);
  await A.page.keyboard.press('t');
  await send(A.cdp, 'touchStart', [tp(A.geo.areaX + 100, stripY(A.geo, 0), PEN, 3)]);
  await send(A.cdp, 'touchEnd', []);
  await A.page.keyboard.type('Hello');
  await A.page.keyboard.press('Escape');
  await expect.poll(() => A.db.strokes.length).toBe(1);
  const B = await device(browser, A.db);
  await tapMargin(B.cdp, B.geo, 0);
  for (const [D, word] of [[A, ' from A'], [B, ' from B']] as const) {
    await D.page.keyboard.press('t');
    await send(D.cdp, 'touchStart', [tp(D.geo.areaX + 110, stripY(D.geo, 0) - 4, PEN, 3)]);
    await send(D.cdp, 'touchEnd', []);
    await D.page.keyboard.press('End');
    await D.page.keyboard.type(word);
    await D.page.keyboard.press('Escape');
    await D.page.waitForTimeout(800);
  }
  await expect.poll(() => A.db.strokes.map((s) => s.text).sort()).toEqual(['Hello from A', 'Hello from B']);
});
