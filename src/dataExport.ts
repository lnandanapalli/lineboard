import { buildLbd } from './lbd';
import type { Store } from './store/store';
import type { AppUser, Settings, Stroke } from './types';
import { zip } from './zip';

/**
 * "Download my data": everything the account (or this device, in guest mode) holds, in open,
 * machine-readable form (data portability, GDPR art. 20). A zip with:
 *   README.txt         what is in it
 *   account.json       the account (with the display name) and its settings
 *   profile-picture.*  the profile picture, if there is one
 *   notes.lbd          every notebook, note (with its version history) and picture, as a Lineboard file (see lbd.ts and
 *                      docs/file-format.md); it can be imported back into Lineboard
 */
export async function buildExport(
  store: Store,
  user: AppUser,
  settings: Settings,
  pending: (noteId: string, saved: Stroke[]) => Stroke[] = (_, saved) => saved,
): Promise<{ blob: Blob; missingPictures: number }> {
  const enc = new TextEncoder();
  const [books, notes] = await Promise.all([store.listNotebooks(), store.listNotes()]);
  const groups = books.map((notebook) => ({ notebook, notes: notes.filter((n) => n.notebook_id === notebook.id) }));
  // Notes not in any notebook (older data, from before notebooks existed).
  const unfiled = notes.filter((n) => !books.some((b) => b.id === n.notebook_id));
  if (unfiled.length) groups.push({ notebook: { id: '', name: 'Unfiled notes', created_at: '', updated_at: '' }, notes: unfiled });
  const { blob: lbd, missingPictures } = await buildLbd(store, groups, pending, undefined, true);

  const profile = await store.loadProfile().catch(() => null);
  // A profile picture that cannot be read (missing file, say) does not stop the export of everything else.
  const picture = profile ? await store.loadProfilePicture(profile).catch(() => null) : null;
  const pictureName = picture ? `profile-picture.${picture.type === 'image/png' ? 'png' : 'jpg'}` : null;
  const account = {
    format: 'lineboard-account',
    version: 1,
    exported_at: new Date().toISOString(),
    account: store.mode === 'cloud' ? { id: user.id, email: user.email } : { local: true, note: 'Notes kept in this browser without an account.' },
    profile: { display_name: profile?.name ?? '', picture: pictureName },
    settings,
  };
  const readme = [
    'Lineboard data export',
    '',
    'account.json   Your account details (with your display name) and settings.',
    ...(pictureName ? [`${pictureName.padEnd(15)}Your profile picture.`] : []),
    'notes.lbd      All your notebooks and notes, with their pictures and version history, as a Lineboard file.',
    '               Import it in Lineboard (Notes > Import) to get them back, in this or another account.',
    '               An .lbd file is a zip archive: lineboard.json lists the notebooks, notes/*.json hold',
    '               each note (strokes as x, y, pressure points; text; shapes; its earlier versions under',
    '               "history") and pictures/ the pictures.',
    '               The format is described at https://github.com/lnandanapalli/lineboard/blob/main/docs/file-format.md',
    '',
    ...(missingPictures ? ['', `${missingPictures} picture(s) could not be read when this was exported and are not included.`] : []),
    `Exported ${new Date().toUTCString()}.`,
  ].join('\n');
  const blob = await zip([
    { name: 'README.txt', data: enc.encode(readme), compress: true },
    { name: 'account.json', data: enc.encode(JSON.stringify(account, null, 2)), compress: true },
    { name: 'notes.lbd', data: new Uint8Array(await lbd.arrayBuffer()) },
    ...(picture && pictureName ? [{ name: pictureName, data: new Uint8Array(await picture.arrayBuffer()) }] : []),
  ]);
  return { blob, missingPictures };
}
