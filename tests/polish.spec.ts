import { expect, test, type Page } from '@playwright/test';
import { attachBoard, drag, PEN, send, setup, stripY, tp, pickCustomColour } from './helpers';
import { mockSupabase } from './mockSupabase';

/** Small fixes: the title field, the mode menu, colour choice, tool cursors, the sidebar. */

const openSidebar = async (page: Page) => {
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await page.waitForTimeout(300);
};

test('editing the title, then pressing the board, saves it and leaves the field', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  const title = page.locator('.title-input');
  await title.click();
  await title.fill('Renamed by tapping away');
  await send(cdp, 'touchStart', [tp(geo.areaX + 300, stripY(geo, 3), PEN, 1)]);
  await send(cdp, 'touchEnd', []);
  await expect(title).not.toBeFocused();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lb-local-notes') ?? '[]')[0]?.title)).toBe('Renamed by tapping away');
  // A mouse click on the board does the same.
  await title.click();
  await title.fill('And by clicking');
  await page.mouse.click(geo.areaX + 300, stripY(geo, 4));
  await expect(title).not.toBeFocused();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lb-local-notes') ?? '[]')[0]?.title)).toBe('And by clicking');
});

test('the open mode menu follows a mode changed with its keyboard shortcut', async ({ page }) => {
  await setup(page);
  await page.locator('.mode-btn').click();
  const menu = page.getByRole('menu', { name: 'Mode' });
  await expect(menu.getByRole('menuitemradio', { name: /Strips/ })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('f');
  await expect(menu.getByRole('menuitemradio', { name: /Free whiteboard/ })).toHaveAttribute('aria-checked', 'true');
  await expect(menu.getByRole('menuitemradio', { name: /Strips/ })).toHaveAttribute('aria-checked', 'false');
});

test('the chosen colour has a ring and a check that show on any colour, black included', async ({ page }) => {
  await setup(page);
  const chosen = page.locator('.swatch[aria-pressed=true]');
  await expect(chosen).toHaveCount(1);
  // Black is the default pen colour: the check on it is white.
  await expect(chosen.locator('svg')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await page.locator('.swatch').nth(1).click();
  await expect(page.locator('.swatch').nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.swatch[aria-pressed=true]')).toHaveCount(1);
  const ring = await page.locator('.swatch').nth(1).evaluate((el) => getComputedStyle(el).boxShadow);
  expect(ring).toContain('0px 0px 0px 4px'); // the outer ring
});

test('the pen and highlighter cursors differ, each showing its tip', async ({ page }) => {
  const { geo } = await setup(page);
  const cursor = () => page.locator('canvas.live').evaluate((c) => (c as HTMLElement).style.cursor);
  await page.mouse.move(geo.areaX + 300, stripY(geo, 2));
  await page.mouse.move(geo.areaX + 310, stripY(geo, 2));
  const pen = await cursor();
  expect(pen).toContain('data:image/svg+xml');
  expect(decodeURIComponent(pen)).toContain('<circle');
  await page.keyboard.press('h');
  await page.mouse.move(geo.areaX + 320, stripY(geo, 2));
  const hl = await cursor();
  expect(decodeURIComponent(hl)).toContain('<rect');
  expect(decodeURIComponent(hl)).toContain('fill-opacity="0.45"');
  expect(hl).not.toBe(pen);
});

test('a name cut short in the sidebar shows in full on hover; one that fits does not', async ({ page }) => {
  await setup(page);
  const long = 'A very long note title about thermodynamics, entropy and the arrow of time, part two';
  await page.locator('.title-input').fill(long);
  await page.locator('.title-input').press('Enter');
  await openSidebar(page);
  await page.locator('.note-title', { hasText: 'thermodynamics' }).hover();
  await expect(page.locator('.name-tip')).toHaveText(long);
  await page.mouse.move(5, 600);
  await expect(page.locator('.name-tip')).toHaveCount(0);
  await page.locator('.title-input').fill('Short');
  await page.locator('.title-input').press('Enter');
  await page.locator('.note-title', { hasText: 'Short' }).hover();
  await page.waitForTimeout(200);
  await expect(page.locator('.name-tip')).toHaveCount(0);
});

test('the sidebar can be dragged wider or narrower, within limits, and is remembered', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await setup(page);
  await openSidebar(page);
  const width = () => page.locator('.sidebar').evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(await width()).toBe(320);
  const handle = page.getByRole('separator', { name: 'Resize the sidebar' });
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + 200;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 100, y, { steps: 5 });
  await page.mouse.up();
  expect(await width()).toBe(420);
  // Never wider than the limit (560 px here), never narrower than 240 px.
  await page.mouse.move(x + 100, y);
  await page.mouse.down();
  await page.mouse.move(x + 900, y, { steps: 5 });
  await page.mouse.up();
  expect(await width()).toBe(560);
  const b2 = (await handle.boundingBox())!;
  await page.mouse.move(b2.x + 5, y);
  await page.mouse.down();
  await page.mouse.move(0, y, { steps: 5 });
  await page.mouse.up();
  expect(await width()).toBe(240);
  await page.reload();
  await attachBoard(page);
  await openSidebar(page);
  expect(await width()).toBe(240);
  await handle.dblclick();
  expect(await width()).toBe(320);
});

test('signed in, the sidebar does not show the email address', async ({ page }) => {
  await mockSupabase(page);
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill('friend@example.com');
  await page.getByLabel('Password', { exact: true }).fill('secret123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const { cdp, geo } = await attachBoard(page);
  await drag(cdp, geo.areaX + 50, stripY(geo, 0), geo.areaX + 150, stripY(geo, 0));
  await openSidebar(page);
  await expect(page.locator('.sidebar')).not.toContainText('friend@example.com');
  await expect(page.locator('.sidebar-foot')).toContainText('Synced to your account');
});

test('the check on a custom colour reads the whole colour (dark on bright green, light on dark green)', async ({ page }) => {
  await setup(page);
  await pickCustomColour(page, '#00ff00');
  await expect(page.locator('.swatch[aria-pressed=true] svg')).toHaveCSS('color', 'rgb(17, 24, 39)');
  await pickCustomColour(page, '#004000');
  await expect(page.locator('.swatch[aria-pressed=true] svg')).toHaveCSS('color', 'rgb(255, 255, 255)');
});

test('with the app turned 90°, resizing the sidebar follows the app, not the screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await setup(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('.settings-tab', { hasText: 'Page & writing' }).click();
  await page.getByRole('switch', { name: 'Manual orientation' }).click();
  await page.locator('.settings-close').click();
  await page.getByRole('button', { name: 'Rotate right' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-rotation', '90');
  await openSidebar(page);
  const handle = page.getByRole('separator', { name: 'Resize the sidebar' });
  await handle.focus();
  await page.keyboard.press('ArrowRight');
  // One step wider (320 + 24), not straight to the limit.
  await expect(handle).toHaveAttribute('aria-valuenow', '344');
});

test('changing tools never moves the toolbar: colour and size grey out instead of hiding', async ({ page }) => {
  await setup(page);
  const layout = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.toolbar > *')].map((el) => {
        const r = el.getBoundingClientRect();
        return `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)}`;
      }),
    );
  const before = await layout();
  for (const key of ['h', 'e', 'v', 't', 's', 'p']) {
    await page.keyboard.press(key);
    expect(await layout(), `after pressing ${key}`).toEqual(before);
  }
  await page.keyboard.press('e');
  await expect(page.locator('.swatches')).toHaveClass(/disabled/);
  await expect(page.locator('.size-btn')).toBeDisabled();
  await expect(page.locator('.swatch').first()).toBeDisabled();
  await page.keyboard.press('p');
  await expect(page.locator('.swatches')).not.toHaveClass(/disabled/);
  await expect(page.locator('.size-btn')).toBeEnabled();
});

test('toolbar menus open just under their buttons', async ({ page }) => {
  await setup(page);
  const check = async (button: ReturnType<Page['locator']>, name: string) => {
    await button.click();
    const menu = page.getByRole('menu', { name });
    await expect(menu).toBeVisible();
    const b = (await button.boundingBox())!;
    const m = (await menu.boundingBox())!;
    expect(m.y).toBeGreaterThanOrEqual(b.y + b.height);
    expect(m.y).toBeLessThan(b.y + b.height + 20);
    // Starts near the button (moved left only as far as needed to stay on screen).
    expect(m.x).toBeLessThanOrEqual(b.x + 1);
    expect(m.x + m.width).toBeGreaterThan(b.x);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  };
  await check(page.locator('.mode-btn'), 'Mode');
  await check(page.getByRole('button', { name: 'Select options' }), 'Select');
});

test('choices and colours use the app’s own controls, never the browser’s system popups', async ({ page }) => {
  await setup(page);
  /** Elements whose menu or picker the browser draws itself (on Android, old-style system dialogs). */
  const native = () => page.locator('select, input[type=color], input[type=date], input[type=time]').count();
  expect(await native()).toBe(0);

  // Share: the format is chosen in the dialog itself; arrow keys move the choice.
  await page.getByRole('button', { name: 'Share or export', exact: true }).click();
  await page.getByRole('button', { name: /^Share…/ }).click();
  const formats = page.locator('dialog[open]').getByRole('radiogroup');
  await expect(formats.getByRole('radio', { name: 'PDF' })).toHaveAttribute('aria-checked', 'true');
  expect(await native()).toBe(0);
  await formats.getByRole('radio', { name: 'PDF' }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(formats.getByRole('radio', { name: 'Picture (.png)' })).toHaveAttribute('aria-checked', 'true');
  await expect(formats.getByRole('radio', { name: 'Picture (.png)' })).toBeFocused();
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();

  // Every settings section.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  for (const tab of await page.locator('.settings-tab').all()) {
    await tab.click();
    expect(await native()).toBe(0);
  }
  await page.keyboard.press('Escape');

  // Custom colour: a grid drawn by the app.
  await page.getByRole('button', { name: 'Custom colour' }).click();
  const cell = page.locator('.color-cell').nth(5);
  const picked = (await cell.getAttribute('title'))!;
  await cell.click();
  await expect(page.locator('.swatch.active')).toHaveAttribute('title', picked);
  await expect(page.locator('.color-picker')).toHaveCount(0);
});
