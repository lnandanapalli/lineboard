import { expect, test, type Page } from '@playwright/test';
import { attachBoard, drag, expectStrokes, setup, stripY } from './helpers';
import { mockSupabase, USER_ID } from './mockSupabase';

/** Notebooks: two levels (notebook -> notes), in local mode and with an account. */

const openSidebar = (page: Page) => page.getByRole('button', { name: 'Notes', exact: true }).click();
const notebookButton = (page: Page) => page.locator('.book-button');
const noteTitles = (page: Page) => page.locator('.note-list .note-title');
/** Close the sidebar and let its slide-out finish, as a person would before writing. */
async function closeSidebar(page: Page) {
  await page.locator(".scrim").click();
  await page.waitForTimeout(300);
}

async function openNotebookList(page: Page) {
  if (!(await page.locator('.book-panel').isVisible())) await notebookButton(page).click();
}

async function answerDialog(page: Page, button: string, text?: string) {
  const dlg = page.locator('dialog[open]');
  if (text !== undefined) await dlg.locator('input.dlg-input').fill(text);
  await dlg.getByRole('button', { name: button }).click();
}

async function newNotebook(page: Page, name: string) {
  if (!(await page.locator('.book-panel').isVisible())) await notebookButton(page).click();
  await page.getByRole('button', { name: 'New notebook' }).click();
  await answerDialog(page, 'Create', name);
  await expect(notebookButton(page)).toContainText(name);
}

async function switchTo(page: Page, name: string) {
  await notebookButton(page).click();
  await page.locator('.book-list .book-open', { hasText: name }).click();
  await expect(notebookButton(page)).toContainText(name);
}

test('starts with "My Notebook" holding the first note', async ({ page }) => {
  await setup(page);
  await openSidebar(page);
  await expect(notebookButton(page)).toContainText('My Notebook');
  await expect(noteTitles(page)).toHaveCount(1);
  await notebookButton(page).click();
  await expect(page.locator('.book-list li', { hasText: 'My Notebook' }).locator('.book-count')).toHaveText('1');
});

test('each notebook shows only its own notes, and the last one reopens after a reload', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  await drag(cdp, geo.areaX + 100, stripY(geo, 0), geo.areaX + 300, stripY(geo, 0));
  await openSidebar(page);
  await newNotebook(page, 'Physics');
  await expect(noteTitles(page)).toHaveCount(1); // a fresh note in the new notebook
  await expectStrokes(page, 1); // the first note's ink is untouched

  await switchTo(page, 'My Notebook');
  await expect(noteTitles(page)).toHaveCount(1);
  await switchTo(page, 'Physics');

  await page.reload();
  await attachBoard(page);
  await openSidebar(page);
  await expect(notebookButton(page)).toContainText('Physics');
});

test('a note can be moved to another notebook', async ({ page }) => {
  await setup(page);
  await openSidebar(page);
  await newNotebook(page, 'Physics');
  await switchTo(page, 'My Notebook');
  await page.locator('.title-input').fill('Move me');
  await page.locator('.title-input').press('Enter');

  await page.locator('.note-list li', { hasText: 'Move me' }).locator('.more-btn').click();
  await page.getByRole('menuitem', { name: 'Move to notebook' }).click();
  await page.locator('dialog[open]').getByRole('radio', { name: 'Physics' }).click();
  await answerDialog(page, 'Move');

  // The open note follows the move.
  await expect(notebookButton(page)).toContainText('Physics');
  await expect(noteTitles(page)).toContainText(['Move me']);
  await switchTo(page, 'My Notebook');
  await expect(page.locator('.note-list .note-title', { hasText: 'Move me' })).toHaveCount(0);
});

test('deleting a notebook moves it and its notes to the trash; deleting the last one leaves a fresh "My Notebook"', async ({ page }) => {
  const { cdp, geo } = await setup(page);
  await openSidebar(page);
  await newNotebook(page, 'Scratch');
  await closeSidebar(page);
  await drag(cdp, geo.areaX + 100, stripY(geo, 0), geo.areaX + 300, stripY(geo, 0));
  await expectStrokes(page, 1);

  await openSidebar(page);
  await notebookButton(page).click();
  await page.locator('.book-list li', { hasText: 'Scratch' }).locator('.more-btn').click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(page.locator('dialog[open] p')).toContainText('its 1 note');
  await answerDialog(page, 'Move to trash');
  await expect(page.locator('#toast')).toContainText('Moved "Scratch" and its notes to the trash');
  await expect(notebookButton(page)).toContainText('My Notebook');
  await expectStrokes(page, 1); // kept in the trash
  const books = () => page.evaluate(() => JSON.parse(localStorage.getItem('lb-local-notebooks') ?? '[]') as { name: string; deleted_at?: string }[]);
  expect((await books()).find((b) => b.name === 'Scratch')?.deleted_at).toBeTruthy();

  await openNotebookList(page);
  await expect(page.locator('.book-list li', { hasText: 'Scratch' })).toHaveCount(0);
  await page.locator('.book-list li', { hasText: 'My Notebook' }).locator('.more-btn').click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await answerDialog(page, 'Move to trash');
  await expect(page.locator('#toast')).toContainText('Moved "My Notebook"');
  await expect(notebookButton(page)).toContainText('My Notebook');
  await expect.poll(async () => (await books()).filter((b) => !b.deleted_at && b.name !== 'Trash').length).toBe(1);
  await expect(noteTitles(page)).toHaveCount(1);
});

test('notes saved before notebooks existed are filed into "My Notebook"', async ({ page }) => {
  await page.addInitScript(() => {
    if (localStorage.getItem('lb-local-notes')) return;
    const now = new Date().toISOString();
    localStorage.setItem('lb-local-notes', JSON.stringify([{ id: 'old-1', title: 'Old note', created_at: now, updated_at: now }]));
  });
  await setup(page);
  await openSidebar(page);
  await expect(notebookButton(page)).toContainText('My Notebook');
  await expect(noteTitles(page)).toContainText(['Old note']);
});

test('with an account: older notes are filed into a default notebook that has the user id', async ({ page }) => {
  const db = await mockSupabase(page);
  const now = new Date().toISOString();
  db.notes.push({ id: 'aaaaaaaa-0000-4000-8000-000000000001', user_id: USER_ID, title: 'From before', notebook_id: null, created_at: now, updated_at: now });
  await page.goto('/login');
  await page.getByPlaceholder('Email').fill('friend@example.com');
  await page.getByPlaceholder('Password').fill('secret123');
  await page.locator('form.auth-form button[type=submit]').click();
  await attachBoard(page);
  await expect(page.locator('.title-input')).toHaveValue('From before');
  expect(db.notebooks.filter((b) => b.name !== 'Trash').map((b) => b.id)).toEqual([USER_ID]); // and the trash
  expect(db.notes[0].notebook_id).toBe(USER_ID);
});

test('guest notebooks move into the account, merging into a same-named notebook', async ({ page }) => {
  const db = await mockSupabase(page);
  db.notebooks.push({ id: USER_ID, user_id: USER_ID, name: 'My Notebook', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' });

  await page.goto('/');
  await page.getByRole('button', { name: 'Try it without an account' }).click();
  const { cdp, geo } = await attachBoard(page);
  await drag(cdp, geo.areaX + 100, stripY(geo, 0), geo.areaX + 300, stripY(geo, 0)); // in guest "My Notebook"
  await openSidebar(page);
  await newNotebook(page, 'Physics');
  await closeSidebar(page);
  await drag(cdp, geo.areaX + 100, stripY(geo, 0), geo.areaX + 300, stripY(geo, 0)); // in "Physics"

  await page.locator('.toolbar .signin-save').click();
  await page.getByPlaceholder('Email').fill('friend@example.com');
  await page.getByPlaceholder('Password').fill('secret123');
  await page.locator('form.auth-form button[type=submit]').click();
  await attachBoard(page);

  await expect.poll(() => db.strokes.length).toBe(2);
  const names = db.notebooks.map((b) => b.name).sort();
  expect(names).toEqual(['My Notebook', 'Physics', 'Trash']); // no duplicate "My Notebook"
  const physics = db.notebooks.find((b) => b.name === 'Physics')!;
  const notebookOf = (strokeIdx: number) => db.notes.find((n) => n.id === db.strokes[strokeIdx].note_id)!.notebook_id;
  expect([notebookOf(0), notebookOf(1)].sort()).toEqual([USER_ID, physics.id].sort());
});

test('New note asks for a name, starting from the default (selected, so typing replaces it)', async ({ page }) => {
  await setup(page);
  await openSidebar(page);
  const before = await noteTitles(page).count();
  await page.getByRole('button', { name: 'New note' }).click();
  const dlg = page.locator('dialog[open]');
  await expect(dlg).toContainText('New note');
  const input = dlg.locator('input.dlg-input');
  await expect(input).toHaveValue(/^Note /);
  expect(await input.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, (await input.inputValue()).length]);
  // Typing replaces the default; Enter creates it.
  await page.keyboard.type('Physics lecture');
  await page.keyboard.press('Enter');
  await expect(page.locator('.title-input')).toHaveValue('Physics lecture');
  await expect(noteTitles(page)).toHaveCount(before + 1);

  // Cancel creates nothing.
  const newNote = page.getByRole('button', { name: 'New note' });
  if (!(await newNote.isVisible())) await openSidebar(page);
  await newNote.click();
  await answerDialog(page, 'Cancel');
  await expect(noteTitles(page)).toHaveCount(before + 1);
  await expect(page.locator('.title-input')).toHaveValue('Physics lecture');

  // Keeping the default works too.
  if (!(await newNote.isVisible())) await openSidebar(page);
  await newNote.click();
  await answerDialog(page, 'Create');
  await expect(page.locator('.title-input')).toHaveValue(/^Note /);
  await expect(noteTitles(page)).toHaveCount(before + 2);
});
