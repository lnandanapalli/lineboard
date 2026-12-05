import { expect, test } from '@playwright/test';
import { drag, setup, stripY } from './helpers';

/** The save status stays calm while writing, like a document editor: no "Saving..." flash on every stroke. */

test('quick saves do not flash "Saving..."; a failed save is shown at once', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  const status = page.locator('.status');
  await expect(status).toHaveText('Saved on device');
  // Record every text the status shows.
  await page.evaluate(() => {
    const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
    const el = document.querySelector('.status')!;
    new MutationObserver(() => seen.push(el.textContent ?? '')).observe(el, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  for (let i = 0; i < 5; i++) await drag(cdp, geo.areaX + 50 + i * 60, stripY(geo, 0), geo.areaX + 90 + i * 60, stripY(geo, 0));
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen.filter((t) => t !== 'Saved on device'))).toEqual([]);
  await expect(status).toHaveText('Saved on device');

  // A save that fails (storage full) is not hidden.
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('lb-local-strokes-')) throw new DOMException('full', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
  });
  await drag(cdp, geo.areaX + 400, stripY(geo, 0), geo.areaX + 450, stripY(geo, 0));
  await expect(status).toHaveText('Not saved yet, will retry');
});
