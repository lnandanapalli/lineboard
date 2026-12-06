import { HL_COLORS, PEN_COLORS } from './colors';
import { Board, PAGE_W, type RemoteInk } from './board';
import type { LiveLink, LiveMsg } from './live';
import { SettingsPanel } from './ui/Settings';
import type { AccountSecurity } from './account';
import { icons } from './icons';
import { GoneError, type Store, type StoreError } from './store/store';
import { SyncQueue, type Op, type SyncState } from './sync';
import { prepareImage } from './images';
import { withDefaults, type AppUser, type BoardMode, type Flags, type Notebook, type NoteMeta, type Settings, type Stroke, type Tool, DEFAULT_NOTEBOOK_NAME, TRASH_DAYS } from './types';
import { actionMenu, closeOpenMenu, popover } from './ui/overlays';
import { createElement } from 'react';
import { ColorPicker, ExportMenu, ShapePalette, SizePicker } from './ui/ToolPopovers';
import { attachOrientation, detachOrientation, orientation } from './orientation';
import { debounce, h, lsGet, lsSet, uuid } from './util';
import { dialog } from './ui/overlays';
import { toast } from './ui/Toast';
import { createStore } from 'zustand/vanilla';
import { buildExport } from './dataExport';
import { buildLbd, fileName, importDocument, LBD_EXT, readNotesFile } from './lbd';
import { confirmItsYou } from './ui/Security';
import { canvasToPdf } from './pdf';
import { openSearch } from './ui/Search';
import { EMPTY_PROFILE, squarePicture, type Profile } from './profile';
import { applyTheme, clearTheme, isDark, onThemeChange } from './theme';
import { clip, MAX_IMPORT_FILE, MAX_NOTE_TITLE, MAX_NOTEBOOK_NAME, MAX_PICTURES_AT_ONCE } from './limits';
import { LocalStore } from './store/localStore';
import { VersionRecorder } from './versionRecorder';
import { HISTORY_NEEDS_UPDATE, HistoryPanel } from './ui/History';




/** How long a save may take before the status says "Saving...", and how long it then says it (ms). */
const SAVING_SHOWN_AFTER = 1500;
const SAVING_SHOWN_FOR = 1000;
/** Size ranges (page units; the page is 1000 wide) and quick presets for each tool. */
const SIZES = {
  pen: { min: 1, max: 24, step: 0.5, presets: [2, 3.5, 6] },
  highlighter: { min: 6, max: 60, step: 1, presets: [14, 22, 32] },
  text: { min: 10, max: 100, step: 1, presets: [20, 28, 44] },
  // Same range the settings accept; the presets match the palette's thickness choices.
  shape: { min: 1, max: 20, step: 0.5, presets: [2, 3.5, 6, 10] },
};

type Action = { type: 'add' | 'remove'; strokes: Stroke[] } | { type: 'replace'; from: Stroke[]; to: Stroke[] };

export interface AppOptions {
  /** Signed in: sign out of the account. */
  signOut?: () => Promise<void>;
  /** Trying without an account: go to sign-in; notes on this device are moved into the account afterwards. */
  signIn?: () => void;
  /** Account security (password, two-step verification, passkeys, devices). */
  account?: AccountSecurity;
  /** The account was deleted: leave the app (sign out locally, forget this device's copies). */
  onAccountDeleted?: () => Promise<void>;
  /** Signed in: live sync with the account's other devices (live.ts). */
  live?: LiveLink;
}

/**
 * What the React views of the app (ui/AppScreen.tsx) show, in slices: each part of the screen
 * re-renders only when its own slice changes (drawing a stroke touches `undo`, not the note list).
 * The counters only say "changed"; the data itself is read from the App.
 */
export interface AppView {
  tools: number;
  mode: number;
  undo: number;
  status: number;
  notes: number;
  profile: number;
  title: string;
  sidebarOpen: boolean;
  bookPanelOpen: boolean;
  /** Looking at version history: the toolbar and sidebar are out of reach. */
  historyOpen: boolean;
  /** The version history panel is open (its toolbar button shows as pressed). */
  /** The version history panel, while it is open. */
  historyPanel: HistoryPanel | null;
  /** The rotate button shows (the app is turned by hand). */
  rotateShown: boolean;
  /** The account's other devices on the open note changed. */
  live: number;
}
type Slice = 'tools' | 'mode' | 'undo' | 'status' | 'notes' | 'profile' | 'live';

/** Is a colour light (dark marks show better on it)? Relative luminance, as in WCAG. */
export function isLight(color: string) {
  // The whole value: #rgb or #rrggbb, with an optional alpha (#rgba, #rrggbbaa) that is ignored.
  const m = /^#(?:([0-9a-f]{6})(?:[0-9a-f]{2})?|([0-9a-f]{3})[0-9a-f]?)$/i.exec(color);
  if (!m) return true;
  const hex = m[1] ?? [...m[2]].map((x) => x + x).join('');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4;
}

/** Said when an export could not include every picture. */
const missingNote = (n: number) =>
  `Downloaded, but ${n === 1 ? '1 picture' : `${n} pictures`} could not be read and ${n === 1 ? 'is' : 'are'} not in the file. Check your connection and export again.`;

/** Live sync: how often ink being drawn is sent (ms), and at most how many numbers at a time. */
const LIVE_TICK_MS = 120;
const LIVE_CHUNK = 6000;
/** Another device's ink is shown until its save arrives, or this long after it ended or went quiet. */
const GHOST_AFTER_END_MS = 5000;
const GHOST_IDLE_MS = 10_000;
/** A change from another device that could not be shown yet (something under way here) is tried again. */
const LIVE_RETRY_MS = 700;
const LIVE_RETRY_FOR_MS = 30_000;

/** Each of the account's other devices has a colour of its own (its ink as drawn, its mark on its changes). */
const PEER_COLORS = ['#e11d48', '#7c3aed', '#0891b2', '#ea580c', '#16a34a', '#c026d3', '#2563eb', '#ca8a04'];
function peerColors(ids: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<number>();
  for (const id of [...ids].sort()) {
    let h = 0;
    for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    let i = h % PEER_COLORS.length;
    for (let k = 0; k < PEER_COLORS.length && used.has(i); k++) i = (i + 1) % PEER_COLORS.length;
    used.add(i);
    out.set(id, PEER_COLORS[i]);
  }
  return out;
}

/** Ink being drawn on another device, as received so far. */
interface Ghost {
  from: string;
  note: string;
  lines: Stroke[];
  /** When it last grew, and when it ended (0: not yet). */
  seen: number;
  ended: number;
}

export class App {
  private settings: Settings;
  private board!: Board;
  private queue: SyncQueue;
  /** Notes and notebooks in use (archived ones included); what is in the trash is kept apart. */
  private notes: NoteMeta[] = [];
  private notebooks: Notebook[] = [];
  /**
   * The trash is a notebook of its own (trashBook, hidden from the notebook list). trashedNotes holds
   * the notes in it and the notes of notebooks in the trash (trashedBooks), which go and come back
   * only with their notebook.
   */
  private trashBook: Notebook | null = null;
  /** False with a cloud database that predates the trash: deleting is then permanent. */
  private trashOn = false;
  private trashedNotes: NoteMeta[] = [];
  private trashedBooks: Notebook[] = [];
  private currentBook: Notebook | null = null;
  private current: NoteMeta | null = null;
  private undoStack: Action[] = [];
  private redoStack: Action[] = [];
  private tool: Tool = 'pen';
  private loadToken = 0;
  private abort = new AbortController();

  /** What the React views show (see AppView). */
  readonly view = createStore<AppView>(() => ({
    tools: 0,
    mode: 0,
    undo: 0,
    status: 0,
    notes: 0,
    profile: 0,
    title: '',
    sidebarOpen: false,
    bookPanelOpen: false,
    historyOpen: false,
    historyPanel: null,
    rotateShown: false,
    live: 0,
  }));
  private bump(...slices: Slice[]) {
    this.view.setState((v) => Object.fromEntries(slices.map((k) => [k, v[k] + 1])) as Partial<AppView>);
  }
  private setTitle(title: string) {
    this.view.setState({ title });
  }

  // Drawn outside React: the board (a canvas engine) with its first-visit hint.
  /** The board's element, placed on the page by React (ui/AppScreen.tsx). */
  readonly boardHost: HTMLElement;
  /** The app's element and its main area, once React has put them on the page (see attach). */
  private appEl: HTMLElement | null = null;
  /** The last strip mode, so F (free on/off) returns to it. */
  private lastStripMode: BoardMode = 'strips';
  settingsPanel!: SettingsPanel;
  private lockedHintShown = false;
  /** Saves versions of notes as they change (version history). */
  private history: VersionRecorder;
  private historyPanel: HistoryPanel | null = null;

  private saveSettingsDebounced = debounce(() => void this.saveSettings(), 800);

  /** The settings as last loaded from or saved to the store: what this device changed since differs from it. */
  private settingsBase: Settings | null = null;

  /**
   * Save the settings changed on this device, on top of what is saved now: another device may have
   * changed others meanwhile, and saving this device's whole (older) copy would undo those.
   */
  private async saveSettings() {
    try {
      const base = this.settingsBase;
      const mine = structuredClone(this.settings);
      let next = this.settings;
      if (base) {
        const remote = withDefaults((await this.store.loadSettings().catch(() => null)) ?? base);
        const merged = { ...remote } as Record<string, unknown>;
        for (const k of Object.keys(this.settings) as (keyof Settings)[])
          if (JSON.stringify(this.settings[k]) !== JSON.stringify(base[k])) merged[k] = this.settings[k];
        next = merged as unknown as Settings;
      }
      // A copy: what is saved, even if the settings change while it is on its way.
      next = structuredClone(next);
      await this.store.saveSettings(next);
      this.settingsBase = structuredClone(next);
      // Show what was saved, with any change made here meanwhile on top (that one is saved next).
      const shown = structuredClone(next) as unknown as Record<string, unknown>;
      for (const k of Object.keys(this.settings) as (keyof Settings)[])
        if (JSON.stringify(this.settings[k]) !== JSON.stringify(mine[k])) shown[k] = this.settings[k];
      this.takeSettings(shown as unknown as Settings);
    } catch (e) {
      console.warn('Settings not saved', e);
    }
  }

  /** Settings saved elsewhere: take the ones not changed here since the last load or save. */
  private async pullSettings() {
    const base = this.settingsBase;
    if (!base) return;
    const remote = await this.store.loadSettings().catch(() => null);
    if (!remote || this.settingsBase !== base) return;
    const next = withDefaults(remote);
    const merged = { ...next } as Record<string, unknown>;
    for (const k of Object.keys(this.settings) as (keyof Settings)[])
      if (JSON.stringify(this.settings[k]) !== JSON.stringify(base[k])) merged[k] = this.settings[k];
    this.settingsBase = structuredClone(next);
    this.takeSettings(merged as unknown as Settings);
  }

  /** Show settings that came from the store (when they differ from what is shown). */
  private takeSettings(next: Settings) {
    if (JSON.stringify(next) === JSON.stringify(this.settings)) return;
    this.settings = next;
    lsSet(this.lsKey('settings'), this.settings);
    this.board.updateSettings(this.settings);
    this.renderToolOptions();
    this.renderMode();
    this.settingsPanel?.refreshLists();
  }

  constructor(
    readonly store: Store,
    private user: AppUser,
    readonly opts: AppOptions = {},
  ) {
    this.settings = withDefaults(lsGet<Partial<Settings>>(this.lsKey('settings'), {}));
    this.queue = new SyncQueue(store, this.lsKey('queue'));
    this.history = new VersionRecorder(store, this.lsKey('history'), async (id) => {
      // The open note: what is on the board (null while it is still loading).
      if (id === this.current?.id) return this.loadedNote === id ? this.board.allStrokes() : null;
      return this.queue.overlay(id, await this.store.loadStrokes(id));
    });
    this.queue.onDropped = (m, e, op) => {
      // Ink for a note deleted elsewhere (for good) has nowhere to go: it goes into a new note instead
      // of being lost.
      if (e instanceof GoneError && op.kind === 'upsert') toast(`Ink for a note deleted on another device could not be kept: ${m}`, 'error');
      else if (e instanceof GoneError) void this.resync(); // removing ink from a note that is gone: nothing to do
      else toast('Not saved: ' + m, 'error');
    };
    // Ink for a note deleted elsewhere (for good) has nowhere to go: it goes into a new note instead.
    this.queue.rescue = (op, e) => this.rescueInk(op, e);
    // On this device, a save fails only when its storage is full: say so (once per run of failures).
    this.queue.onRetry = (e, first) => {
      if (first && this.store.mode === 'local' && e instanceof Error) toast(e.message, 'error');
    };
    this.queue.onStorageFull = () => toast('This browser’s storage is full, so changes waiting to be saved are kept only until you close the page. Reconnect, or free some space, to keep them.', 'error');
    this.queue.onState = (s) => {
      this.syncState = s;
      this.renderStatus();
      if (s === 'saved') this.liveSaved();
    };
    this.boardHost = h('div', { class: 'board-host' });
    this.buildSettings();
    this.syncState = this.queue.pending ? 'saving' : 'saved';
    window.addEventListener(
      'beforeunload',
      (e) => {
        this.board?.finishText();
        if (this.queue.pending) {
          e.preventDefault();
          e.returnValue = '';
        }
      },
      { signal: this.abort.signal },
    );
    // Settings are saved to the store shortly after the last change; don't lose that when the tab closes.
    // Before the tab goes away: save settings now, and finish a text box still being typed (its text
    // goes into the persistent save queue, so it is not lost on reload).
    window.addEventListener(
      'pagehide',
      () => {
        this.board?.finishText();
        this.saveSettingsDebounced.flush();
        if (this.current && this.loadedNote === this.current.id) this.history.leave(this.current.id, this.board.allStrokes());
      },
      { signal: this.abort.signal },
    );
    // Coming back to the tab: catch up with what other devices and tabs changed meanwhile (notes and
    // notebooks made, moved, renamed or deleted), at most every few seconds.
    let lastSync = Date.now();
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState !== 'visible' || Date.now() - lastSync < 5000) return;
        lastSync = Date.now();
        void this.ready.then(() => this.resync());
      },
      { signal: this.abort.signal },
    );
    // While the tab is in view: check the open note for changes made elsewhere (a cheap look at the
    // note's row), and catch up when there are.
    const watch = setInterval(() => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      void this.ready.then(() => this.checkOpenNote());
    }, 20_000);
    this.abort.signal.addEventListener('abort', () => clearInterval(watch));
    this.bindKeys();
    this.startLive();
    this.ready = new Promise((resolve) => (this.started = resolve)).then(() => this.init());
  }

  /** Settles once the board is on the page, the notebooks are loaded and a note is open. */
  private ready: Promise<void>;
  private started: (v?: unknown) => void = () => {};

  /**
   * React has put the app on the page: make the board in its element (it measures itself there),
   * then load the notes. Safe to call again with the same element.
   */
  attach(appEl: HTMLElement) {
    if (this.appEl === appEl) return;
    this.appEl = appEl;
    this.buildBoard();
    attachOrientation(appEl);
    const showRotate = () => this.view.setState({ rotateShown: orientation.manual });
    showRotate();
    const off = orientation.onChange(showRotate);
    this.abort.signal.addEventListener('abort', () => off());
    this.renderToolOptions();
    this.renderMode();
    this.renderUndo();
    this.renderStatus();
    this.started();
  }

  /** Wait (briefly) until queued saves are written, e.g. before leaving guest mode. */
  async flush(timeoutMs = 3000) {
    const end = Date.now() + timeoutMs;
    while (this.queue.pending && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  }

  async goSignIn() {
    this.board?.finishText();
    await this.flush();
    if (this.queue.pending) {
      toast('Your changes are still waiting to save on this device. Free some browser storage and try again.', 'error');
      return;
    }
    this.opts.signIn?.();
  }

  /** Tear down before switching user. */
  destroy(opts: { discard?: boolean } = {}) {
    // A text box still being typed goes into the save queue first: a stopped queue takes nothing.
    // Not when the account was just deleted (`discard`): there is nowhere left to save to.
    if (!opts.discard) {
      try {
        this.board?.finishText();
        if (this.current && this.loadedNote === this.current.id) this.history.leave(this.current.id, this.board.allStrokes());
      } catch (e) {
        console.error(e);
      }
      // A setting changed just before signing out is saved now, not lost.
      this.saveSettingsDebounced.flush();
    }
    this.abort.abort();
    this.opts.live?.stop();
    this.historyPanel?.close();
    this.board?.destroy();
    this.history.stop();
    this.queue.stop();
    if (this.appEl) detachOrientation(this.appEl);
    this.settingsPanel.destroy();
    if (this.profileUrl) URL.revokeObjectURL(this.profileUrl);
    this.profileUrl = null;
  }

  private lsKey(k: string) {
    return `lb-${k}-${this.user.id}`;
  }

  private async init() {
    void this.loadProfile();
    try {
      const remote = await this.store.loadSettings();
      if (remote) {
        this.settings = withDefaults(remote);
        lsSet(this.lsKey('settings'), this.settings);
        this.board.updateSettings(this.settings);
        this.renderToolOptions();
        this.renderMode();
      }
      this.settingsBase = remote ? structuredClone(this.settings) : null;
    } catch (e) {
      console.warn('Could not load settings', e);
    }
    await this.loadLibrary();
    const lastNote = this.notes.find((n) => n.id === lsGet<string | null>(this.lsKey('last-note'), null));
    const lastBookId = lastNote?.notebook_id ?? lsGet<string | null>(this.lsKey('last-notebook'), null);
    const active = this.activeBooks();
    const book = active.find((b) => b.id === lastBookId) ?? active[0];
    if (book) await this.switchNotebook(book, lastNote && !lastNote.archived_at ? lastNote : undefined);
    // Versions left to save from an earlier visit (a closed tab, a reload).
    void this.history.catchUp(this.current?.id ?? null, (id) => this.notes.some((n) => n.id === id) || this.trashedNotes.some((n) => n.id === id));
    void this.purgeTrash();
  }

  /** Split what the store lists into what is in use and what is in the trash. */
  private setLibrary(books: Notebook[], notes: NoteMeta[]) {
    const trashId = this.store.trashId;
    this.trashBook = books.find((b) => b.id === trashId) ?? null;
    const binned = new Set(books.filter((b) => b.deleted_at && b.id !== trashId).map((b) => b.id));
    const inTrash = (n: NoteMeta) => n.notebook_id === trashId || binned.has(n.notebook_id ?? '');
    this.notebooks = books.filter((b) => b.id !== trashId && !binned.has(b.id));
    this.trashedBooks = books.filter((b) => binned.has(b.id));
    this.notes = notes.filter((n) => !inTrash(n));
    this.trashedNotes = notes.filter(inTrash);
  }

  /**
   * Load notebooks and notes; make sure there is a notebook to write in and a trash, and file older,
   * notebook-less notes into the default notebook. Safe to run again at any time (see resync).
   */
  private async loadLibrary(quiet = false): Promise<boolean> {
    try {
      const trashId = this.store.trashId;
      let books = await this.store.listNotebooks();
      if (!books.some((b) => b.id !== trashId)) books = [...books, await this.store.ensureDefaultNotebook()];
      // Every notebook in the trash (on another device): there must be somewhere to write.
      if (!books.some((b) => b.id !== trashId && !b.deleted_at)) books = [...books, await this.store.createNotebook(DEFAULT_NOTEBOOK_NAME)];
      this.trashOn = await this.trashWorks();
      if (!books.some((b) => b.id === trashId) && this.trashOn) {
        // Without a trash (it could not be made, say the account is at a limit), the library still
        // loads, and deleting asks and deletes for good, as before the trash existed.
        try {
          books = [...books, await this.store.ensureTrash()];
        } catch (e) {
          console.warn('No trash', e);
          this.trashOn = false;
        }
      }
      const notes = await this.store.listNotes();
      this.setLibrary(books, notes);
      // Every notebook archived (on another device): bring one back, there must be somewhere to write.
      if (!this.notebooks.some((b) => !b.archived_at)) {
        await this.store.setNotebookFlags(this.notebooks[0].id, { archived_at: null }).catch(() => {});
        this.notebooks[0].archived_at = null;
      }
      const known = new Set(books.map((b) => b.id));
      const orphans = notes.filter((n) => !n.notebook_id || !known.has(n.notebook_id));
      if (orphans.length) {
        const home = this.notebooks.find((b) => b.id === this.user.id) ?? this.notebooks[0];
        await this.store.moveNotes(
          orphans.map((n) => n.id),
          home.id,
        );
        for (const n of orphans) n.notebook_id = home.id;
      }
      return true;
    } catch (e) {
      if (!quiet) toast('Could not load your notebooks: ' + (e as Error).message, 'error');
      return false;
    }
  }

  /**
   * Catch up with changes made elsewhere (another device, another tab): reload the lists and, if the
   * open notebook or note is no longer there, move to one that is.
   */
  private async resync(opts: { explained?: boolean } = {}) {
    if (this.resyncing) return this.resyncing;
    this.resyncing = (async () => {
      if (!(await this.loadLibrary(true))) return; // offline: keep what is on screen
      const book = this.notebooks.find((b) => b.id === this.currentBook?.id && !b.archived_at);
      const note = this.notes.find((n) => n.id === this.current?.id && n.notebook_id === book?.id);
      // The open note left its notebook on another device: say where it went, rather than just
      // showing another note.
      const was = this.current;
      if (was && !note && !opts.explained) {
        const name = `“${was.title || 'Untitled'}”`;
        const moved = this.notes.find((n) => n.id === was.id);
        const to = moved && this.notebooks.find((b) => b.id === moved.notebook_id);
        if (this.trashedNotes.some((n) => n.id === was.id)) toast(`${name} was moved to the trash on another device.`);
        else if (to) toast(`${name} was moved to “${to.name}” on another device.`);
        else if (moved?.archived_at) toast(`${name} was archived on another device.`);
        else if (!moved) toast(`${name} was deleted on another device.`);
      }
      if (!book) {
        this.current = null;
        await this.switchNotebook(this.activeBooks()[0]);
      } else {
        this.currentBook = book;
        if (note) {
          this.current = note;
          this.setTitle(note.title); // the title field keeps what is being typed (ui/AppScreen.tsx)
          await this.refreshOpenNote();
        } else if (this.current) {
          this.current = null;
          const next = this.visibleNotes()[0];
          if (next) await this.openNote(next);
          else await this.newNote();
        }
      }
      this.renderNoteList();
      this.settingsPanel?.refreshLists();
      await this.pullSettings();
    })().finally(() => (this.resyncing = null));
    return this.resyncing;
  }
  private resyncing: Promise<void> | null = null;

  /** The open note's stamp when last checked (see Store.noteStamp). */
  private noteStampSeen: { id: string; stamp: string | null } | null = null;

  /** Has the open note changed elsewhere since the last look? Then catch up. */
  private async checkOpenNote() {
    const n = this.current;
    if (!n || !this.store.noteStamp || this.resyncing) return;
    let stamp: string | null;
    try {
      stamp = await this.store.noteStamp(n.id);
    } catch {
      return; // offline: try again later
    }
    if (this.current?.id !== n.id) return;
    const seen = this.noteStampSeen?.id === n.id ? this.noteStampSeen.stamp : undefined;
    // The stamp moves on only once the change is on screen (refreshOpenNote): one that could not be
    // shown yet (a version being looked at, a failed load) is tried again at the next check.
    if (seen === undefined) this.noteStampSeen = { id: n.id, stamp };
    else if (seen !== stamp) await this.resync();
  }

  /**
   * A save the store refused for good (see SyncQueue.rescue). Ink for a note deleted for good on
   * another device goes into a new note instead of being lost: one new note per deleted note, however
   * many saves its ink was in. The queue sends it in the failed save's place, so an erase or undo
   * made after it still comes after it. Throws to try again later when it cannot tell (offline).
   */
  private async rescueInk(op: Op, e: StoreError): Promise<Op | null> {
    if (!(e instanceof GoneError) || op.kind !== 'upsert') return null;
    const to = new Map<string, string>();
    for (const id of new Set(op.strokes.map((st) => st.note_id))) {
      // Throws when offline: tried again later.
      const stamp = this.store.noteStamp ? await this.store.noteStamp(id) : null;
      if (stamp !== null) continue;
      let made = this.recovered.get(id);
      if (!made) {
        const old = [...this.notes, ...this.trashedNotes].find((n) => n.id === id);
        const title = `Recovered from “${clip(old?.title || 'Untitled', MAX_NOTE_TITLE - 20)}”`;
        made = (async () => {
          await this.loadLibrary(true);
          const book = this.notebooks.find((b) => b.id === this.currentBook?.id && !b.archived_at) ?? this.activeBooks()[0];
          if (!book) throw new Error('There is no notebook to put it in.');
          const n = await this.store.createNote(title, book.id);
          this.notes.push(n);
          this.renderNoteList();
          // After catching up, which may say the note was deleted: this is what matters.
          void this.resync().then(() =>
            toast(`A note was deleted on another device while this one still had ink to save for it. That ink is in a new note, ${title}.`),
          );
          return n;
        })();
        this.recovered.set(id, made);
        made.catch(() => {
          if (this.recovered.get(id) === made) this.recovered.delete(id); // try again with the next save
        });
      }
      to.set(id, (await made).id);
    }
    // Every note is still there: a passing failure, tried again later.
    if (!to.size) throw new Error('The note is still there; trying again.');
    return { kind: 'upsert', strokes: op.strokes.map((st) => (to.has(st.note_id) ? { ...st, note_id: to.get(st.note_id)! } : st)) };
  }
  /** For each note deleted elsewhere whose ink is being recovered: the note that takes it. */
  private recovered = new Map<string, Promise<NoteMeta>>();

  /** Bumped by every change made here, so a reload that overlapped one is not shown (it would undo it). */
  private changes = 0;

  /**
   * Show the open note's ink as it is saved now (changes made elsewhere), with this device's waiting
   * changes on top. Skipped, to be tried again later, while this device has changes on their way to
   * the store or one is made during the load: the loaded copy might not have them yet.
   */
  private refreshOpenNote(flash?: string): Promise<boolean> {
    // One at a time: a load that started earlier could otherwise finish later and show older ink.
    const run = this.refreshing.then(() => this.refreshOpenNoteNow(flash));
    this.refreshing = run.catch(() => false);
    return run;
  }
  private refreshing: Promise<unknown> = Promise.resolve();
  private async refreshOpenNoteNow(flash?: string): Promise<boolean> {
    const n = this.current;
    if (!n || this.loadedNote !== n.id || this.queue.state !== 'saved' || !this.board.canRefresh(n.id)) return false;
    const before = this.changes;
    let loaded: Stroke[];
    let stamp: string | null | undefined;
    try {
      // The stamp before the ink: a change made between the two is seen again at the next check.
      // Not for another device's change shown at once (`flash`): only the ink is loaded then, and the
      // regular check still has to notice the note's other changes (a rename) by its stamp.
      stamp = this.store.noteStamp && !flash ? await this.store.noteStamp(n.id) : undefined;
      loaded = await this.store.loadStrokes(n.id);
    } catch {
      return false; // offline: keep what is on screen
    }
    if (this.current?.id !== n.id || this.loadedNote !== n.id || this.changes !== before || this.queue.state !== 'saved') return false;
    if (!this.board.refreshStrokes(n.id, this.queue.overlay(n.id, loaded), flash)) return false;
    if (stamp !== undefined) this.noteStampSeen = { id: n.id, stamp };
    return true;
  }

  /**
   * An action failed because its note or notebook is gone (deleted elsewhere): say so and catch up.
   * True if that was the reason; otherwise the caller reports the error itself.
   */
  private async gone(e: unknown, action: string) {
    if (!(e instanceof GoneError)) return false;
    toast(`${action} failed. ${e.message}`, 'error');
    await this.resync({ explained: true });
    return true;
  }

  // ----------------------------- live sync -----------------------------

  /** Notes changed here whose changes are on their way: the other devices are told once they are saved. */
  private liveChanged = new Set<string>();
  /** The ink being drawn here, as far as it was sent: its gesture, and how much of it went. */
  private liveSent: { g: number; note: string; n: number; parts: string } | null = null;
  /** Ink being drawn on the other devices, by device and gesture. */
  private ghosts = new Map<string, Ghost>();
  /** Another device saved a change to the open note: load it (again until it can be shown). */
  private liveLoad: { from: string; timer: number } | null = null;

  /**
   * Live sync with the account's other devices: say which note is open here, send ink as it is
   * drawn (only while another device has that note open), show theirs, and load their changes as
   * soon as they are saved, marked in their colour.
   */
  private startLive() {
    const live = this.opts.live;
    if (!live) return;
    live.onPeers = () => {
      // Ink from a device that left goes with it.
      for (const [k, g] of this.ghosts) if (!live.peers.some((p) => p.id === g.from)) this.ghosts.delete(k);
      this.showGhosts();
      this.bump('live');
    };
    live.onMessage = (from, m) => this.liveMessage(from, m);
    void live.start();
    // Closing or leaving the page: the other devices stop showing this one at once.
    window.addEventListener('pagehide', () => live.leave(), { signal: this.abort.signal });
    window.addEventListener('pageshow', (e) => e.persisted && live.rejoin(), { signal: this.abort.signal });
    const tick = setInterval(() => this.liveTick(), LIVE_TICK_MS);
    this.abort.signal.addEventListener('abort', () => clearInterval(tick));
  }

  /** The account's other devices with the open note open too, each with its colour. */
  livePeers(): { id: string; name: string; color: string }[] {
    const live = this.opts.live;
    const note = this.current?.id;
    if (!live || !note) return [];
    const colors = peerColors(live.peers.map((p) => p.id));
    const here = live.peers.filter((p) => p.note === note);
    // Two tabs of one kind of device: tell them apart.
    const seen = new Map<string, number>();
    return here.map((p) => {
      const k = (seen.get(p.name) ?? 0) + 1;
      seen.set(p.name, k);
      return { id: p.id, name: k > 1 ? `${p.name} (${k})` : p.name, color: colors.get(p.id)! };
    });
  }

  private peerColor(id: string) {
    return peerColors(this.opts.live?.peers.map((p) => p.id) ?? []).get(id) ?? PEER_COLORS[0];
  }

  private liveTick() {
    const live = this.opts.live!;
    if (!this.board) return;
    const note = this.loadedNote && this.current?.id === this.loadedNote ? this.loadedNote : null;
    const before = live.peers.some((p) => p.note === this.shownNote);
    live.setNote(note);
    if (note !== this.shownNote) {
      this.shownNote = note;
      if (before || live.peers.some((p) => p.note === note)) this.bump('live');
      this.showGhosts();
    }
    this.sendInk();
    // Ink that finished (or stopped coming) without its save arriving: let it go.
    const now = Date.now();
    let gone = false;
    for (const [k, g] of this.ghosts)
      if ((g.ended && now - g.ended > GHOST_AFTER_END_MS) || now - g.seen > GHOST_IDLE_MS) {
        this.ghosts.delete(k);
        gone = true;
      }
    if (gone) this.showGhosts();
  }
  /** The note last told to the other devices. */
  private shownNote: string | null = null;

  /** Send what was drawn here since the last tick. */
  private sendInk() {
    const live = this.opts.live!;
    const ink = this.board.liveInk();
    const sent = this.liveSent;
    if (sent && (!ink || ink.g !== sent.g || ink.note !== sent.note)) {
      live.send({ t: 'end', note: sent.note, g: sent.g });
      this.liveSent = null;
    }
    if (!ink || !ink.note || !live.watched(ink.note)) {
      this.liveSent = null;
      return;
    }
    const base = { t: 'ink' as const, note: ink.note, g: ink.g, tool: ink.tool, color: ink.color, width: ink.width, ...(ink.dash ? { dash: ink.dash } : {}) };
    if (ink.parts) {
      const parts = JSON.stringify(ink.parts);
      if (this.liveSent?.parts === parts) return;
      live.send({ ...base, from: 0, pts: [], parts: ink.parts });
      this.liveSent = { g: ink.g, note: ink.note, n: 0, parts };
      return;
    }
    const pts = ink.points ?? [];
    const from = this.liveSent?.n ?? 0;
    if (pts.length <= from && this.liveSent) return;
    // A long line is sent a piece at a time (a message has a size limit).
    const to = Math.min(pts.length, from + LIVE_CHUNK);
    live.send({ ...base, from, pts: pts.slice(from, to) });
    this.liveSent = { g: ink.g, note: ink.note, n: to, parts: '' };
  }

  private liveMessage(from: string, m: LiveMsg) {
    const key = from + ':' + ('g' in m ? m.g : '');
    if (m.t === 'saved') {
      if (m.note === this.current?.id) this.loadLive(from);
      return;
    }
    if (m.t === 'end') {
      const g = this.ghosts.get(key);
      if (g) g.ended = Date.now();
      return;
    }
    let g = this.ghosts.get(key);
    if (!g || m.from === 0) {
      if (m.from !== 0) return; // its start was missed: its save will show it
      g = { from, note: m.note, lines: [], seen: 0, ended: 0 };
      this.ghosts.set(key, g);
    }
    const style = { id: '', note_id: m.note, tool: m.tool, color: m.color, width: m.width, ...(m.dash ? { dash: m.dash } : {}) };
    if (m.parts) g.lines = m.parts.map((points) => ({ ...style, points }));
    else {
      const have = g.lines[0]?.points.length ?? 0;
      if (m.from !== have) return; // out of step: wait for its save
      g.lines = [{ ...style, points: (g.lines[0]?.points ?? []).concat(m.pts) }];
    }
    g.seen = Date.now();
    this.showGhosts();
  }

  private showGhosts() {
    if (!this.board) return;
    const note = this.current?.id;
    const peers = this.livePeers();
    const ink: RemoteInk[] = [];
    for (const g of this.ghosts.values()) {
      if (g.note !== note) continue;
      const p = peers.find((x) => x.id === g.from);
      if (p) ink.push({ color: p.color, label: p.name, lines: g.lines });
    }
    this.board.setRemoteInk(ink);
  }

  /** A device saved a change to the open note: show it now, or as soon as this device can. */
  private loadLive(from: string) {
    if (this.liveLoad) clearTimeout(this.liveLoad.timer);
    const until = Date.now() + LIVE_RETRY_FOR_MS;
    this.liveLoad = { from, timer: 0 };
    const attempt = async () => {
      const job = this.liveLoad;
      if (!job || this.abort.signal.aborted) return;
      const shown = !this.resyncing && (await this.refreshOpenNote(this.peerColor(job.from)));
      if (this.liveLoad !== job) return;
      if (!shown) {
        // Past this, the regular check (every 20 s) catches up instead.
        if (Date.now() < until) job.timer = window.setTimeout(() => void attempt(), LIVE_RETRY_MS);
        else this.liveLoad = null;
        return;
      }
      this.liveLoad = null;
      // Its ink is on the page now: the copy drawn as it was drawn goes.
      for (const [k, g] of this.ghosts) if (g.from === job.from && g.ended) this.ghosts.delete(k);
      this.showGhosts();
    };
    void attempt();
  }

  /** This device's changes are saved: tell the devices that have those notes open. */
  private liveSaved() {
    const live = this.opts.live;
    if (!live || !this.liveChanged.size) return;
    // Ink finished here is said to be finished first, so its live copy goes once its save is shown.
    if (this.board) this.sendInk();
    for (const note of this.liveChanged) live.send({ t: 'saved', note });
    this.liveChanged.clear();
  }

  // ----------------------------- layout -----------------------------

  /** The first-visit explanation (ui/AppScreen.tsx), for the mode the page opens in (split, for new users). */
  hintText() {
    return this.settings.mode === 'split'
      ? 'write in the open half of the screen and rest your palm on the locked half. Tap a 🔒 in the margin to switch halves; drag the margin to scroll.'
      : 'tap a 🔒 in the margin to unlock one strip. Only that strip takes ink, so rest your palm anywhere else. Drag the margin to scroll.';
  }

  /** The board, in its element (once that is on the page), and pictures. */
  private buildBoard() {
    const boardHost = this.boardHost;

    // The board takes pointer presses without moving focus, so a field being edited (the note title)
    // would keep its caret. Pressing the board finishes the edit, as clicking anywhere else does.
    boardHost.addEventListener(
      'pointerdown',
      () => {
        const a = document.activeElement as HTMLElement | null;
        if (a && a.tagName === 'INPUT' && !boardHost.contains(a)) a.blur();
      },
      true,
    );

    this.board = new Board(boardHost, this.settings, {
      onStrokesAdded: (s) => this.record({ type: 'add', strokes: s }),
      onStrokesRemoved: (s) => this.record({ type: 'remove', strokes: s }),
      onStrokesReplaced: (from, to) => this.record({ type: 'replace', from, to }),
      // The format bar's last choices become the style for the next text box.
      onTextFormat: ({ style, size, color }) => {
        this.settings.textStyle = style;
        this.settings.textSize = size;
        this.settings.penColor = color;
        this.settingsChanged();
        this.renderToolOptions();
      },
      onContact: (size, type, accepted) => this.settingsPanel?.showContact(size, type, accepted),
      onUnlockChange: () => {},
      loadImage: (id, type) => this.store.getImage(id, type),
      // People new to the app try to write on a locked part of the page: say how, once.
      onLockedTouches: () => {
        if (this.lockedHintShown) return;
        this.lockedHintShown = true;
        toast(
          this.settings.mode === 'split'
            ? 'That half of the screen is locked, so your palm can rest there. Write in the open half, or tap the 🔒 in the margin to switch halves.'
            : 'That part of the page is locked, so your palm can rest there. Tap a 🔒 in the margin to write in a strip.',
        );
      },
      onPalmRelearn: () => toast('Adjusted to how you write. Try that stroke again.'),
      onSplitRatio: (r) => {
        this.settings.splitRatio = r;
        this.settingsChanged();
      },
    });

    // Light or dark, as chosen in Settings (or as the device is, by default).
    applyTheme();
    this.board.setDark(isDark());
    const offTheme = onThemeChange((dark) => {
      this.board.setDark(dark);
      this.renderToolOptions();
    });
    this.abort.signal.addEventListener('abort', () => {
      offTheme();
      clearTheme();
    });
    this.bindPictures(boardHost);
  }

  private bindPictures(host: HTMLElement) {
    window.addEventListener(
      'paste',
      (e) => {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
        const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
        if (!files.length) return;
        e.preventDefault();
        void this.insertImages(files);
      },
      { signal: this.abort.signal },
    );
    host.addEventListener('dragover', (e) => {
      if ([...(e.dataTransfer?.items ?? [])].some((i) => i.kind === 'file')) {
        e.preventDefault();
        host.classList.add('drop-target');
      }
    });
    host.addEventListener('dragleave', () => host.classList.remove('drop-target'));
    host.addEventListener('drop', (e) => {
      host.classList.remove('drop-target');
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      // A Lineboard file (or a zip of them) is imported; pictures are placed on the page.
      const notes = files.find((f) => /\.(lbd|zip)$/i.test(f.name));
      if (notes) void this.importFile(notes);
      else void this.insertImages(files);
    });
  }

  private bindKeys() {
    // Search works from anywhere, typing included (the title, a text box): caught before the board's
    // text box keeps the key to itself, and before the browser takes Ctrl+K for its address bar.
    window.addEventListener(
      'keydown',
      (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          e.stopPropagation();
          this.openSearch();
        }
      },
      { capture: true, signal: this.abort.signal },
    );
    window.addEventListener('keydown', (e) => {
      if (e.defaultPrevented || this.historyPanel || !this.board) return; // already handled (an open menu, a text box...), or looking at history
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) this.redo();
        else this.undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        this.redo();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.board.stepLine(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        this.board.stepLine(-1);
      } else if (e.key === 'PageDown' || e.key === 'PageUp') {
        e.preventDefault();
        this.board.scrollBy((e.key === 'PageDown' ? 1 : -1) * PAGE_W * 0.6);
      } else if (!mod) {
        if (e.key === 'p') this.setTool('pen');
        if (e.key === 'h') this.setTool('highlighter');
        if (e.key === 'e') this.setTool('eraser');
        if (e.key === 's') this.setTool('shape');
        if (e.key === 't') this.setTool('text');
        if (e.key === 'v') this.setTool('select');
        if ((e.key === 'Delete' || e.key === 'Backspace') && this.board.hasSelection()) {
          e.preventDefault();
          this.board.deleteSelection();
        }
        if (e.key === 'Escape') this.board.clearSelection();
        if (e.key === 'm' && this.settings.mode !== 'free') this.setMode(this.settings.mode === 'multi' ? 'strips' : 'multi');
        if (e.key === 'f') this.setMode(this.settings.mode === 'free' ? this.lastStripMode : 'free');
      }
    }, { signal: this.abort.signal });
  }

  toggleSidebar(force?: boolean) {
    this.view.setState((v) => ({ sidebarOpen: force ?? !v.sidebarOpen }));
  }

  // ----------------------------- tools -----------------------------

  setTool(t: Tool) {
    if (t === 'text' && this.store.supportsText) {
      // Older cloud databases can't store text boxes yet; ask once, then switch.
      void this.store.supportsText().then((ok) => {
        if (ok) this.useTool('text');
        else toast('Text boxes need a database update: the site operator re-runs supabase/schema.sql.', 'error');
      });
      return;
    }
    this.useTool(t);
  }

  private useTool(t: Tool) {
    this.tool = t;
    this.board.setTool(t);
    this.renderToolOptions();
  }

  /** Switch how the page takes ink. Strokes are unaffected; only how input is taken changes. */
  setMode(m: BoardMode) {
    const was = this.settings.mode;
    if (m === was) return;
    if (was !== 'free') this.lastStripMode = was;
    this.settings.mode = m;
    this.settingsChanged();
    this.renderMode();
    toast(
      {
        strips: was === 'multi' ? 'Strips: all locked. Tap a lock in the margin to write.' : 'Strips: tap a lock in the margin to write.',
        multi: 'Multi-strip: tap several locks to unlock them together.',
        split: 'Split: tap a pane’s lock to lock or unlock it. Tap the divider grip in the margin, then drag, to move it.',
        free: 'Free whiteboard: write anywhere. Two fingers scroll and pinch to zoom.',
      }[m],
    );
  }

  private renderMode() {
    if (this.settings.mode !== 'free') this.lastStripMode = this.settings.mode;
    this.bump('mode');
  }

  /** The toolbar's view of the tools: which is in use, its colours and size (ui/AppScreen.tsx). */
  toolState() {
    const tool = this.tool;
    const isHL = tool === 'highlighter';
    const sizeTool = this.sizeTool;
    const { min, max } = SIZES[sizeTool];
    return {
      tool,
      shape: this.settings.shape,
      isHL,
      colors: isHL ? HL_COLORS : PEN_COLORS,
      color: isHL ? this.settings.highlighterColor : this.settings.penColor,
      /** As a colour shows on the page (in dark mode, ink is shown lighter). */
      shown: (c: string) => (isHL ? c : (this.board?.shownColor(c) ?? c)),
      size: this.size,
      sizeName: this.sizeName,
      /** The size button's dot: as big as the size (capped), in the ink's on-screen colour. */
      dotPx: 4 + ((this.size - min) / (max - min)) * 16,
      dotColor: sizeTool === 'highlighter' ? this.settings.highlighterColor : (this.board?.shownColor(this.settings.penColor) ?? this.settings.penColor),
      /** Colour and size mean nothing to the eraser and the selection: greyed out, not hidden. */
      off: tool === 'eraser' || tool === 'select',
    };
  }

  /** Pick an ink colour (from the palette or the custom picker). */
  pickColor(c: string) {
    if (this.tool === 'highlighter') this.settings.highlighterColor = c;
    else this.settings.penColor = c;
    if (this.tool === 'eraser' || this.tool === 'select') this.setTool('pen');
    this.settingsChanged();
    this.renderToolOptions();
  }

  get mode() {
    return this.settings.mode;
  }
  stepLine(dir: 1 | -1) {
    this.board?.stepLine(dir);
  }
  lockAll() {
    this.board?.lockAll();
  }

  private renderToolOptions() {
    this.bump('tools');
  }

  get eraserMode() {
    return this.settings.eraserMode;
  }
  /** Partial or whole-stroke erasing (the Eraser menu); picks the Eraser too. */
  setEraserMode(m: 'part' | 'stroke') {
    this.settings.eraserMode = m;
    this.settingsChanged();
    this.setTool('eraser');
  }

  get selectMode() {
    return this.settings.selectMode;
  }
  /** Lasso or rectangle selection (the Select menu); picks the Select tool too. */
  setSelectMode(m: 'lasso' | 'rect') {
    this.settings.selectMode = m;
    this.settingsChanged();
    this.setTool('select');
  }

  /** The size of the tool in use: pen, highlighter, text, or shape outline thickness. */
  private get sizeTool(): 'pen' | 'highlighter' | 'text' | 'shape' {
    return this.tool === 'highlighter' || this.tool === 'text' || this.tool === 'shape' ? this.tool : 'pen';
  }
  private get size() {
    return { pen: this.settings.penWidth, highlighter: this.settings.highlighterWidth, text: this.settings.textSize, shape: this.settings.shapeWidth }[this.sizeTool];
  }
  private set size(w: number) {
    if (this.sizeTool === 'highlighter') this.settings.highlighterWidth = w;
    else if (this.sizeTool === 'text') this.settings.textSize = w;
    else if (this.sizeTool === 'shape') this.settings.shapeWidth = w;
    else this.settings.penWidth = w;
  }
  private get sizeName() {
    return { pen: 'Pen', highlighter: 'Highlighter', text: 'Text', shape: 'Shape outline' }[this.sizeTool];
  }

  /** The toolbar's size button (a dot at the current size) shows the change. */
  private renderSizeButton() {
    this.bump('tools');
  }

  /** The size picker, under its toolbar button (`anchor`). */
  /** More colours than the toolbar's: a grid and an exact colour, drawn by the app. */
  openColorPicker(anchor: HTMLElement) {
    if (anchor.getAttribute('aria-expanded') === 'true') return void closeOpenMenu();
    const { close } = popover(anchor, createElement(ColorPicker, { app: this, current: this.toolState().color, close: () => close() }), { label: 'Custom colour' });
  }

  openSizePicker(anchor: HTMLElement) {
    if (anchor.getAttribute('aria-expanded') === 'true') return void closeOpenMenu();
    popover(anchor, createElement(SizePicker, { app: this }), { label: `${this.sizeName} size` });
  }

  /** What the size picker shows: the tool, its range and presets, and the ink's on-screen colour. */
  sizeConfig() {
    const tool = this.sizeTool;
    const color = tool === 'highlighter' ? this.settings.highlighterColor : (this.board?.shownColor(this.settings.penColor) ?? this.settings.penColor);
    return { tool, cfg: SIZES[tool], color, name: this.sizeName };
  }

  setSize(w: number) {
    this.size = w;
    this.settingsChanged();
    this.renderSizeButton();
  }

  /** Add pictures to the page: save each, then place it in view and select it (to move or resize). */
  async insertImages(files: File[]) {
    let pics = files.filter((f) => f.type.startsWith('image/'));
    if (!pics.length) return;
    if (pics.length > MAX_PICTURES_AT_ONCE) {
      toast(`Adding the first ${MAX_PICTURES_AT_ONCE} pictures (at most ${MAX_PICTURES_AT_ONCE} at a time).`, 'error');
      pics = pics.slice(0, MAX_PICTURES_AT_ONCE);
    }
    await this.ready; // a picture pasted right after the page opened waits for the note
    if (!this.current) return toast('Open a note first.', 'error');
    // The pictures belong to the note they were added in, even if another is opened while they upload.
    const note = this.current;
    let last: Stroke | null = null;
    // A placeholder for each picture shows at once, where it will land, until it is saved.
    const slots = pics.map(() => this.board.addPending());
    this.picturesInFlight += pics.length;
    this.renderStatus();
    for (const [i, file] of pics.entries()) {
      try {
        const img = await prepareImage(file);
        const bitmap = await createImageBitmap(img.blob);
        this.board.sizePending(slots[i], bitmap.width, bitmap.height);
        const box = this.board.pictureBox(slots[i], bitmap.width, bitmap.height);
        const id = uuid();
        await this.store.putImage(id, img.blob);
        if (this.loadedNote === note.id) last = this.board.insertImage(id, img.type, bitmap, slots[i]);
        else {
          // Another note is open now: save the picture into the one it was added to, where it was shown.
          bitmap.close(); // not shown: the other note decodes it when it opens
          this.queue.upsert([Board.imageStroke(id, img.type, box, note.id)]);
          this.liveChanged.add(note.id);
          note.updated_at = new Date().toISOString();
          this.history.changed(note.id);
          toast(`The picture was added to “${note.title || 'Untitled'}”.`);
        }
      } catch (e) {
        toast('Could not add the picture: ' + (e as Error).message, 'error');
      } finally {
        this.board.removePending(slots[i]);
        this.picturesInFlight--;
        this.renderStatus();
      }
    }
    if (last) {
      this.setTool('select');
      this.board.select([last.id]);
    }
  }

  /** The shape palette (under its toolbar button, `anchor`). */
  openShapePalette(anchor: HTMLElement) {
    if (anchor.getAttribute('aria-expanded') === 'true') return void closeOpenMenu();
    const { close } = popover(anchor, createElement(ShapePalette, { app: this, close: () => close() }), { label: 'Shapes' });
  }

  shapeSettings() {
    return { shape: this.settings.shape, dash: this.settings.shapeDash, width: this.settings.shapeWidth, lock: this.settings.shapeLock };
  }
  setShape(k: Settings['shape']) {
    this.settings.shape = k;
    this.settingsChanged();
    this.setTool('shape');
  }
  setShapeDash(v: Settings['shapeDash']) {
    this.settings.shapeDash = v;
    this.settingsChanged();
  }
  setShapeWidth(v: number) {
    this.settings.shapeWidth = v;
    this.settingsChanged();
    this.renderSizeButton(); // the toolbar's size button shows the same thickness
  }
  setShapeLock(on: boolean) {
    this.settings.shapeLock = on;
    this.settingsChanged();
  }

  private settingsChanged() {
    lsSet(this.lsKey('settings'), this.settings);
    this.board.updateSettings(this.settings);
    this.saveSettingsDebounced();
  }

  // ----------------------------- undo / sync -----------------------------

  private record(a: Action) {
    this.undoStack.push(a);
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.redoStack = [];
    this.apply(a, false);
    this.renderUndo();
  }

  /** Persist an action. `toBoard` also updates the canvas (for undo/redo; live input already did). */
  private apply(a: Action, toBoard: boolean) {
    this.changes++;
    if (a.type === 'replace') {
      if (toBoard) {
        this.board.removeStrokes(a.from.map((s) => s.id));
        this.board.addStrokes(a.to);
      }
      this.queue.remove(a.from.map((s) => s.id));
      this.queue.upsert(a.to);
    } else if (a.type === 'add') {
      if (toBoard) this.board.addStrokes(a.strokes);
      this.queue.upsert(a.strokes);
    } else {
      if (toBoard) this.board.removeStrokes(a.strokes.map((s) => s.id));
      this.queue.remove(a.strokes.map((s) => s.id));
    }
    this.bumpCurrent();
    if (this.current) this.history.changed(this.current.id);
    if (this.current) this.liveChanged.add(this.current.id);
  }

  private invert(a: Action): Action {
    if (a.type === 'replace') return { type: 'replace', from: a.to, to: a.from };
    return { type: a.type === 'add' ? 'remove' : 'add', strokes: a.strokes };
  }

  undo() {
    const a = this.undoStack.pop();
    if (!a) return;
    this.apply(this.invert(a), true);
    this.redoStack.push(a);
    this.renderUndo();
  }

  redo() {
    const a = this.redoStack.pop();
    if (!a) return;
    this.apply(a, true);
    this.undoStack.push(a);
    this.renderUndo();
  }

  /**
   * Erase the whole page (ink, text and pictures) after asking. It is one undo step, and the page as
   * it was is saved to version history first, so it can always be brought back.
   */
  async clearPage() {
    const note = this.current;
    if (!note || this.loadedNote !== note.id || this.board.previewing) return;
    if (this.board.isEmpty()) return toast('This page is already empty.');
    const ok = await dialog({
      title: 'Clear this page?',
      message: 'Everything on the page will be erased: writing, shapes, text and pictures. You can undo this, and the page as it is now stays in version history.',
      ok: 'Clear page',
      danger: true,
    });
    // The note may have changed while the dialog was open.
    if (!ok || this.current?.id !== note.id || this.loadedNote !== note.id || this.board.previewing) return;
    const strokes = this.board.allStrokes();
    if (!strokes.length) return;
    // Save what is there now as a version (if it is not in history yet) before it goes.
    this.history.leave(note.id, strokes);
    this.board.removeStrokes(strokes.map((s) => s.id));
    this.record({ type: 'remove', strokes });
  }

  private renderUndo() {
    this.bump('undo');
  }
  undoState() {
    return { canUndo: this.undoStack.length > 0, canRedo: this.redoStack.length > 0 };
  }

  /** Pictures still being prepared and uploaded: the status says "Saving..." until they are done. */
  private picturesInFlight = 0;
  private syncState: SyncState = 'saved';

  /**
   * The state the status shows. Like a document editor, it stays calm while writing: most saves take
   * a moment, so "Saving..." is shown only once one has taken a while (then for long enough to be
   * read), and the status does not flicker with every stroke. A failed save shows at once.
   */
  private shownState: SyncState = 'saved';
  private shownSince = 0;
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the current run of saving started (0: not saving). */
  private savingSince = 0;

  private renderStatus() {
    const actual: SyncState = this.picturesInFlight && this.syncState === 'saved' ? 'saving' : this.syncState;
    clearTimeout(this.statusTimer);
    const show = (s: SyncState) => {
      if (s === this.shownState) return;
      this.shownState = s;
      this.shownSince = Date.now();
      this.bump('status');
    };
    if (actual !== 'saving') this.savingSince = 0;
    else if (!this.savingSince) this.savingSince = Date.now();
    if (actual === 'retrying' || actual === this.shownState) return show(actual);
    if (actual === 'saving') {
      // Still saving after a while: say so. (While offline, each new try keeps "will retry" up until then.)
      const wait = this.savingSince + SAVING_SHOWN_AFTER - Date.now();
      if (wait <= 0) return show('saving');
      this.statusTimer = setTimeout(() => this.renderStatus(), wait);
      return;
    }
    // Saved: once "Saving..." has been up long enough to be read.
    const left = this.shownSince + SAVING_SHOWN_FOR - Date.now();
    if (this.shownState === 'saving' && left > 0) this.statusTimer = setTimeout(() => this.renderStatus(), left);
    else show('saved');
  }
  /** Saved, saving, or waiting to retry, in words. */
  statusState() {
    const s = this.shownState;
    const local = this.store.mode === 'local';
    const labels = { saved: local ? 'Saved on device' : 'Saved', saving: 'Saving...', retrying: local ? 'Not saved yet, will retry' : 'Offline, will retry' };
    return { state: s, text: labels[s], retryText: labels.retrying };
  }

  private bumpCurrent() {
    if (!this.current) return;
    this.current.updated_at = new Date().toISOString();
  }

  // ----------------------------- notes -----------------------------

  /** Notes in the current notebook, most recently changed first. */
  private visibleNotes(): NoteMeta[] {
    const id = this.currentBook?.id;
    return this.notes.filter((n) => n.notebook_id === id && !n.archived_at).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  /** Notebooks not archived: starred first, then in the order they were made. */
  private activeBooks(): Notebook[] {
    return this.notebooks.filter((b) => !b.archived_at).sort((a, b) => Number(!!b.starred) - Number(!!a.starred) || a.created_at.localeCompare(b.created_at));
  }

  /** Starred notes from every notebook that is not archived, most recently changed first. */
  private starredNotes(): NoteMeta[] {
    const active = new Set(this.activeBooks().map((b) => b.id));
    return this.notes.filter((n) => n.starred && !n.archived_at && n.notebook_id && active.has(n.notebook_id)).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  private renderNoteList() {
    this.bump('notes');
  }

  /** The sidebar's note list: starred notes (from any notebook) first, then this notebook's others. */
  listState() {
    return {
      // A starred note shows once, under "Starred", not again in its notebook's list.
      starred: this.starredNotes(),
      notes: this.visibleNotes().filter((n) => !n.starred),
      currentId: this.current?.id ?? null,
      currentBookId: this.currentBook?.id ?? null,
      bookNames: new Map(this.notebooks.map((b) => [b.id, b.name])),
    };
  }

  /** The notebook switcher: the open notebook, and every notebook in use with its note count. */
  booksState() {
    const counts = new Map<string, number>();
    for (const n of this.notes) if (n.notebook_id && !n.archived_at) counts.set(n.notebook_id, (counts.get(n.notebook_id) ?? 0) + 1);
    return { current: this.currentBook, items: this.activeBooks().map((nb) => ({ nb, count: counts.get(nb.id) ?? 0 })) };
  }

  /** Star or unstar a note or notebook. */
  toggleStar(kind: 'note' | 'notebook', item: NoteMeta | Notebook) {
    void this.setFlags(kind, item, { starred: !item.starred });
  }

  // ----------------------------- profile -----------------------------

  private profile: Profile = { ...EMPTY_PROFILE };
  /** The profile picture as an object URL (null: none, or not readable here). */
  private profileUrl: string | null = null;
  profileState() {
    return { profile: this.profile, url: this.profileUrl };
  }

  private async loadProfile(p?: Profile) {
    try {
      this.profile = p ?? (await this.store.loadProfile());
      const blob = await this.store.loadProfilePicture(this.profile);
      if (this.profileUrl) URL.revokeObjectURL(this.profileUrl);
      this.profileUrl = blob ? URL.createObjectURL(blob) : null;
    } catch (e) {
      console.warn('Profile not loaded', e);
    }
    this.renderAccountChip();
  }

  private renderAccountChip() {
    this.bump('profile');
  }

  /** Change the name or picture (from Settings). */
  private async changeProfile(change: { name?: string; picture?: File | null }) {
    const picture = change.picture ? await squarePicture(change.picture) : change.picture;
    const saved = await this.store.saveProfile({ ...(change.name !== undefined ? { name: change.name } : {}), ...(picture !== undefined ? { picture } : {}) });
    await this.loadProfile(saved);
  }

  // ----------------------------- search -----------------------------

  openSearch() {
    if (document.querySelector('.search-modal') || this.historyPanel) return;
    this.board.finishText();
    openSearch({
      notes: () => this.notes,
      notebooks: () => this.notebooks,
      openNote: async (n) => {
        await this.openFromList(n);
        if (window.innerWidth < 900) this.toggleSidebar(false);
      },
      openNotebook: async (b) => {
        if (b.id !== this.currentBook?.id) await this.switchNotebook(b);
        this.toggleSidebar(true);
      },
      restore: async (kind, item) => {
        const name = 'title' in item ? item.title || 'Untitled' : item.name;
        // A note may be archived itself, in an archived notebook, or both: bring back what is needed.
        const book = 'notebook_id' in item ? this.notebooks.find((b) => b.id === item.notebook_id && b.archived_at) : undefined;
        const what = kind === 'note' && !item.archived_at ? `It is in the archived notebook “${book?.name}”.` : book ? `It and its notebook “${book.name}” are archived.` : `This ${kind} is archived.`;
        const ok = await dialog({ title: `Restore “${name}”?`, message: `${what} Restore to open it?`, ok: 'Restore and open' });
        if (!ok) return false;
        if (item.archived_at) await this.unarchive(kind, item.id);
        if (book) await this.unarchive('notebook', book.id);
        return !item.archived_at && !book?.archived_at;
      },
    });
  }

  /** Open a note from the list (a starred one may be in another notebook). */
  async openFromList(n: NoteMeta) {
    const book = this.notebooks.find((b) => b.id === n.notebook_id);
    if (book && book.id !== this.currentBook?.id) await this.switchNotebook(book, n);
    else await this.openNote(n);
  }

  noteMenu(n: NoteMeta, anchor: HTMLElement) {
    actionMenu(anchor, `Actions for "${n.title || 'Untitled'}"`, [
      { label: 'Rename', icon: icons.edit, run: () => void this.promptRename(n) },
      { label: 'Move to notebook', icon: icons.move, run: () => void this.moveNote(n) },
      { label: 'Share', icon: icons.share, run: () => void this.shareNote(n) },
      { label: 'Export (.lbd)', icon: icons.download, run: () => void this.exportNote(n) },
      { label: 'Archive', icon: icons.archive, run: () => void this.archive('note', n) },
      { label: 'Delete', icon: icons.trash, danger: true, run: () => void this.deleteNote(n) },
    ]);
  }

  notebookMenu(nb: Notebook, anchor: HTMLElement) {
    actionMenu(anchor, `Actions for "${nb.name}"`, [
      { label: 'Rename', icon: icons.edit, run: () => void this.renameNotebook(nb) },
      { label: 'Share', icon: icons.share, run: () => void this.shareNotebook(nb) },
      { label: 'Export (.lbd)', icon: icons.download, run: () => void this.exportNotebook(nb) },
      { label: 'Archive', icon: icons.archive, run: () => void this.archive('notebook', nb) },
      { label: 'Delete', icon: icons.trash, danger: true, run: () => void this.deleteNotebook(nb) },
    ]);
  }

  // ----------------------------- stars and the archive -----------------------------

  /** Star, unstar, archive or restore a note or notebook; shown at once, put back if saving fails. */
  private async setFlags(kind: 'note' | 'notebook', item: NoteMeta | Notebook, flags: Flags) {
    const before: Flags = { starred: item.starred, archived_at: item.archived_at ?? null, deleted_at: item.deleted_at ?? null };
    Object.assign(item, flags);
    this.renderNoteList();
    try {
      await (kind === 'note' ? this.store.setNoteFlags(item.id, flags) : this.store.setNotebookFlags(item.id, flags));
      return true;
    } catch (e) {
      Object.assign(item, before);
      this.renderNoteList();
      if (!(await this.gone(e, 'That change'))) toast((e as Error).message, 'error');
      return false;
    }
  }

  /** Archive: out of the sidebar and search, kept in Settings > Data controls until restored. */
  private async archive(kind: 'note' | 'notebook', item: NoteMeta | Notebook) {
    if (kind === 'notebook' && this.activeBooks().length <= 1) return toast('Keep at least one notebook: make another one first, then archive this.', 'error');
    if (!(await this.setFlags(kind, item, { archived_at: new Date().toISOString() }))) return;
    const name = 'title' in item ? item.title || 'Untitled' : item.name;
    if (kind === 'note' && this.current?.id === item.id) {
      this.current = null;
      const next = this.visibleNotes()[0];
      if (next) await this.openNote(next);
      else await this.newNote();
    }
    if (kind === 'notebook' && this.currentBook?.id === item.id) {
      this.current = null;
      await this.switchNotebook(this.activeBooks()[0]);
    }
    this.renderNoteList();
    toast(`Archived "${name}". Find it in Settings > Data controls.`);
  }

  private async unarchive(kind: 'note' | 'notebook', id: string) {
    const item = kind === 'note' ? this.notes.find((n) => n.id === id) : this.notebooks.find((b) => b.id === id);
    if (!item) return;
    if (await this.setFlags(kind, item, { archived_at: null })) toast(`Restored "${'title' in item ? item.title || 'Untitled' : item.name}".`);
  }

  /** The note whose strokes are on the board (null while one is loading). */
  private loadedNote: string | null = null;

  private async openNote(n: NoteMeta) {
    const token = ++this.loadToken;
    this.historyPanel?.close();
    // Leaving a note: its changes get their version now (from what was on the board).
    if (this.current && this.loadedNote === this.current.id && this.current.id !== n.id) {
      this.board.finishText();
      this.history.leave(this.current.id, this.board.allStrokes());
    }
    this.loadedNote = null;
    this.current = n;
    this.setTitle(n.title);
    lsSet(this.lsKey('last-note'), n.id);
    this.undoStack = [];
    this.redoStack = [];
    this.renderUndo();
    this.renderNoteList();
    this.board.setStrokes(n.id, []);
    this.board.setLoading(true);
    try {
      // Where the note stands as it loads, for the check for changes made elsewhere (checkOpenNote).
      const stamp = this.store.noteStamp?.(n.id).catch(() => undefined);
      const loaded = await this.store.loadStrokes(n.id);
      if (token !== this.loadToken) return;
      const strokes = this.queue.overlay(n.id, loaded);
      this.board.setStrokes(n.id, strokes);
      this.loadedNote = n.id;
      void stamp?.then((st) => {
        if (st !== undefined && this.current?.id === n.id) this.noteStampSeen = { id: n.id, stamp: st };
      });
      void this.history.opened(n.id, strokes);
    } catch (e) {
      if (token !== this.loadToken) return;
      // Offline: show whatever is still waiting to be saved for this note.
      this.board.setStrokes(n.id, this.queue.overlay(n.id, []));
      toast('Could not load this note: ' + (e as Error).message, 'error');
    } finally {
      if (token === this.loadToken) this.board.setLoading(false);
    }
  }

  /**
   * Create a note. Asked for by the user (`ask`): name it first, starting from the default name,
   * selected so typing replaces it. Made by the app (a notebook with no notes left): the default.
   */
  async newNote(ask = false) {
    const d = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date());
    let title = `Note ${d}`;
    if (ask) {
      const name = await dialog({ title: 'New note', input: title, ok: 'Create', maxLength: MAX_NOTE_TITLE });
      if (name === null) return;
      title = clip(name, MAX_NOTE_TITLE) || title;
    }
    try {
      if (!this.currentBook) return;
      const n = await this.store.createNote(title, this.currentBook.id);
      this.notes.unshift(n);
      await this.openNote(n);
    } catch (e) {
      if (!(await this.gone(e, 'Creating the note'))) toast('Could not create note: ' + (e as Error).message, 'error');
    }
  }

  async renameCurrent(title: string) {
    if (!this.current) return;
    const t = clip(title, MAX_NOTE_TITLE) || 'Untitled';
    await this.rename(this.current, t);
  }

  private async promptRename(n: NoteMeta) {
    const t = await dialog({ title: 'Rename note', input: n.title, ok: 'Rename', maxLength: MAX_NOTE_TITLE });
    if (t === null) return;
    await this.rename(n, clip(t, MAX_NOTE_TITLE) || 'Untitled');
  }

  private async rename(n: NoteMeta, title: string) {
    const old = n.title;
    n.title = title;
    if (n.id === this.current?.id) this.setTitle(title);
    this.renderNoteList();
    try {
      await this.store.renameNote(n.id, title);
    } catch (e) {
      n.title = old;
      if (n.id === this.current?.id) this.setTitle(old);
      this.renderNoteList();
      if (!(await this.gone(e, 'Rename'))) toast('Rename failed: ' + (e as Error).message, 'error');
    }
  }

  // ----------------------------- the trash -----------------------------

  /** Whether deleting moves to the trash (a cloud database without the trash columns deletes for good). */
  private async trashWorks() {
    return (await this.store.supportsTrash?.().catch(() => false)) ?? true;
  }

  /** Delete a note, after asking: it moves to the trash notebook, like a move to any notebook. */
  private async deleteNote(n: NoteMeta) {
    if (!this.trashOn || !this.trashBook) {
      const ok = await dialog({ title: 'Delete note?', message: `"${n.title}" will be deleted permanently.`, ok: 'Delete', danger: true });
      if (ok) await this.eraseNote(n).catch((e: Error) => toast('Delete failed: ' + e.message, 'error'));
      return;
    }
    const ok = await dialog({
      title: 'Move to trash?',
      message: `"${n.title || 'Untitled'}" moves to the trash. You can take it out again for ${TRASH_DAYS} days; after that it is deleted for good.`,
      ok: 'Move to trash',
      danger: true,
    });
    if (!ok) return;
    try {
      await this.store.moveNotes([n.id], this.trashBook.id);
    } catch (e) {
      if (!(await this.gone(e, 'Delete'))) toast('Delete failed: ' + (e as Error).message, 'error');
      return;
    }
    Object.assign(n, { notebook_id: this.trashBook.id, deleted_at: new Date().toISOString(), starred: false, archived_at: null });
    this.notes = this.notes.filter((x) => x.id !== n.id);
    this.trashedNotes.push(n);
    await this.leaveIfOpen(n.id);
    this.renderNoteList();
    toast(`Moved "${n.title || 'Untitled'}" to the trash.`);
  }

  /** The note on screen was deleted or put away: open another one. */
  private async leaveIfOpen(noteId: string) {
    if (this.current?.id !== noteId) return;
    this.current = null;
    const next = this.visibleNotes()[0];
    if (next) await this.openNote(next);
    else await this.newNote();
  }

  /**
   * Delete a note for good: its ink, pictures and history. With `fromTrash`, only if it is still in
   * the trash (see Store.deleteFromTrash); false if it was not (restored elsewhere meanwhile).
   */
  private async eraseNote(n: NoteMeta, fromTrash?: { olderThan?: string }) {
    if (fromTrash) {
      if (!(await this.store.deleteFromTrash('note', n.id, fromTrash.olderThan))) return false;
      this.queue.dropNote(n.id);
    } else {
      this.queue.dropNote(n.id);
      await this.store.deleteNote(n.id);
    }
    this.history.forget(n.id);
    this.notes = this.notes.filter((x) => x.id !== n.id);
    this.trashedNotes = this.trashedNotes.filter((x) => x.id !== n.id);
    await this.leaveIfOpen(n.id);
    this.renderNoteList();
    return true;
  }

  /** Delete a notebook and every note in it for good; `fromTrash` as for eraseNote. */
  private async eraseNotebook(b: Notebook, fromTrash?: { olderThan?: string }) {
    if (b.id === this.store.trashId) return false; // the trash itself stays
    const inside = new Set([...this.notes, ...this.trashedNotes].filter((n) => n.notebook_id === b.id).map((n) => n.id));
    if (fromTrash) {
      if (!(await this.store.deleteFromTrash('notebook', b.id, fromTrash.olderThan))) return false;
      for (const id of inside) this.queue.dropNote(id);
    } else {
      for (const id of inside) this.queue.dropNote(id);
      await this.store.deleteNotebook(b.id);
    }
    for (const id of inside) this.history.forget(id);
    this.notes = this.notes.filter((n) => !inside.has(n.id));
    this.trashedNotes = this.trashedNotes.filter((n) => !inside.has(n.id));
    this.notebooks = this.notebooks.filter((x) => x.id !== b.id);
    this.trashedBooks = this.trashedBooks.filter((x) => x.id !== b.id);
    if (!this.activeBooks().length) this.notebooks = [...this.notebooks, await this.store.createNotebook(DEFAULT_NOTEBOOK_NAME)];
    if (this.currentBook?.id === b.id) {
      this.current = null;
      await this.switchNotebook(this.activeBooks()[0]);
    } else this.renderNoteList();
    return true;
  }

  /** Something in the trash was restored elsewhere while it was being deleted here: it was kept. */
  private async keptRestored(what: string) {
    toast(`${what} was restored on another device, so it was not deleted.`);
    await this.resync({ explained: true });
  }

  /** Notes in the trash notebook itself (not those inside a notebook in the trash). */
  private looseTrash() {
    return this.trashedNotes.filter((n) => n.notebook_id === this.store.trashId);
  }

  /** What the trash holds: notes moved there, and notebooks moved there whole (with their notes). */
  private trashContents() {
    const since = (x: { deleted_at?: string | null; updated_at: string }) => x.deleted_at ?? x.updated_at;
    return {
      notebooks: this.trashedBooks.map((b) => ({ id: b.id, name: b.name, deleted_at: since(b), notes: this.trashedNotes.filter((n) => n.notebook_id === b.id).map((n) => n.title || 'Untitled') })),
      notes: this.looseTrash().map((n) => ({ id: n.id, title: n.title, deleted_at: since(n) })),
    };
  }

  /** How many things are in the trash (notes on their own, and notebooks), for the sidebar. */
  private trashCount() {
    return this.looseTrash().length + this.trashedBooks.length;
  }

  /** The sidebar's Trash button: hidden without a trash (older database), with how much is in it. */
  trashState() {
    return { shown: this.trashOn && !!this.trashBook, count: this.trashCount() };
  }

  /**
   * Take a note out of the trash: it moves into a notebook picked from the ones there are now.
   * The list is fetched fresh, and if the notebook is deleted meanwhile (elsewhere) the move fails
   * and says so.
   */
  private async restoreNote(id: string) {
    await this.resync();
    const n = this.looseTrash().find((x) => x.id === id);
    if (!n) return toast('That note is no longer in the trash. It may have been restored or deleted on another device.', 'error');
    const books = this.activeBooks();
    if (!books.length) return toast('There is no notebook to restore it into. Make or restore a notebook first.', 'error');
    const first = books.find((b) => b.id === this.currentBook?.id);
    const ordered = first ? [first, ...books.filter((b) => b !== first)] : books;
    const target = await dialog({
      title: 'Restore note',
      message: `Move "${n.title || 'Untitled'}" out of the trash into:`,
      choices: ordered.map((b) => ({ value: b.id, label: b.name })),
      ok: 'Restore',
    });
    if (target === null) return;
    const book = this.notebooks.find((b) => b.id === target);
    if (!book) return toast('Restore failed. That notebook no longer exists.', 'error');
    try {
      await this.store.moveNotes([n.id], book.id);
    } catch (e) {
      if (!(await this.gone(e, 'Restore'))) toast('Restore failed: ' + (e as Error).message, 'error');
      return;
    }
    Object.assign(n, { notebook_id: book.id, deleted_at: null });
    this.trashedNotes = this.trashedNotes.filter((x) => x.id !== n.id);
    this.notes.push(n);
    this.renderNoteList();
    toast(`Restored "${n.title || 'Untitled'}" to "${book.name}".`);
  }

  /** Take a notebook out of the trash, whole: it comes back as it was, with its notes. */
  private async restoreNotebook(id: string) {
    const b = this.trashedBooks.find((x) => x.id === id);
    if (!b) return;
    try {
      await this.store.setNotebookFlags(b.id, { deleted_at: null });
    } catch (e) {
      if (!(await this.gone(e, 'Restore'))) toast('Restore failed: ' + (e as Error).message, 'error');
      return;
    }
    b.deleted_at = null;
    this.trashedBooks = this.trashedBooks.filter((x) => x.id !== id);
    this.notebooks.push(b);
    const back = this.trashedNotes.filter((n) => n.notebook_id === id);
    this.trashedNotes = this.trashedNotes.filter((n) => n.notebook_id !== id);
    this.notes.push(...back);
    this.renderNoteList();
    toast(`Restored "${b.name}".`);
  }

  /** Delete one thing in the trash for good, after asking: a note in it, or a notebook in it, whole. */
  private async deleteTrashed(kind: 'note' | 'notebook', id: string) {
    const item = kind === 'note' ? this.looseTrash().find((x) => x.id === id) : this.trashedBooks.find((x) => x.id === id);
    if (!item) return;
    const name = 'title' in item ? item.title || 'Untitled' : item.name;
    const ok = await dialog({ title: 'Delete forever?', message: `"${name}" will be deleted permanently${kind === 'notebook' ? ', with its notes' : ''}. This cannot be undone.`, ok: 'Delete forever', danger: true });
    if (!ok) return;
    try {
      const done = 'title' in item ? await this.eraseNote(item, {}) : await this.eraseNotebook(item, {});
      if (!done) await this.keptRestored(`"${name}"`);
    } catch (e) {
      toast('Delete failed: ' + (e as Error).message, 'error');
    }
  }

  /** Delete everything in the trash for good, after asking. */
  private async emptyTrash() {
    if (!this.trashCount()) return;
    const ok = await dialog({ title: 'Empty the trash?', message: 'Everything in the trash will be deleted permanently. This cannot be undone.', ok: 'Empty trash', danger: true });
    if (!ok) return;
    try {
      let kept = 0;
      for (const b of [...this.trashedBooks]) if (!(await this.eraseNotebook(b, {}))) kept++;
      for (const n of this.looseTrash()) if (!(await this.eraseNote(n, {}))) kept++;
      if (kept) await this.keptRestored(kept === 1 ? 'One item' : `${kept} items`);
    } catch (e) {
      toast('Could not empty the trash: ' + (e as Error).message, 'error');
    }
  }

  /** Delete for good what has been in the trash longer than TRASH_DAYS. */
  private async purgeTrash() {
    const cutoff = Date.now() - TRASH_DAYS * 86_400_000;
    const old = (x: { deleted_at?: string | null }) => !!x.deleted_at && Date.parse(x.deleted_at) < cutoff;
    // The storage checks again that each is still in the trash and old enough, at the moment it deletes.
    const olderThan = new Date(cutoff).toISOString();
    try {
      for (const b of this.trashedBooks.filter(old)) await this.eraseNotebook(b, { olderThan });
      for (const n of this.looseTrash().filter(old)) await this.eraseNote(n, { olderThan });
    } catch (e) {
      console.warn('Trash not emptied', e);
    }
  }

  // ----------------------------- notebooks -----------------------------

  private renderNotebooks() {
    this.bump('notes');
  }

  toggleBookPanel(force?: boolean) {
    this.view.setState((v) => ({ bookPanelOpen: force ?? !v.bookPanelOpen }));
  }

  /** Show a notebook and open one of its notes (a fresh note if it has none). */
  async switchNotebook(book: Notebook, note?: NoteMeta) {
    this.currentBook = book;
    lsSet(this.lsKey('last-notebook'), book.id);
    this.renderNotebooks();
    const target = note && note.notebook_id === book.id ? note : this.visibleNotes()[0];
    if (target) await this.openNote(target);
    else await this.newNote();
  }

  async newNotebook() {
    const name = await dialog({ title: 'New notebook', input: `Notebook ${this.notebooks.length + 1}`, ok: 'Create', maxLength: MAX_NOTEBOOK_NAME });
    if (name === null) return;
    try {
      const b = await this.store.createNotebook(clip(name, MAX_NOTEBOOK_NAME) || 'Untitled notebook');
      this.notebooks.push(b);
      this.toggleBookPanel(false);
      await this.switchNotebook(b);
    } catch (e) {
      toast('Could not create notebook: ' + (e as Error).message, 'error');
    }
  }

  private async renameNotebook(b: Notebook) {
    const name = await dialog({ title: 'Rename notebook', input: b.name, ok: 'Rename', maxLength: MAX_NOTEBOOK_NAME });
    if (name === null) return;
    const old = b.name;
    b.name = clip(name, MAX_NOTEBOOK_NAME) || 'Untitled notebook';
    this.renderNotebooks();
    try {
      await this.store.renameNotebook(b.id, b.name);
    } catch (e) {
      b.name = old;
      this.renderNotebooks();
      if (!(await this.gone(e, 'Rename'))) toast('Rename failed: ' + (e as Error).message, 'error');
    }
  }

  /** Delete a notebook, after asking: it moves to the trash whole, with its notes, and comes back whole. */
  private async deleteNotebook(b: Notebook) {
    const inside = this.notes.filter((n) => n.notebook_id === b.id);
    const what = inside.length === 1 ? 'its 1 note' : `its ${inside.length} notes`;
    if (!this.trashOn || !this.trashBook) {
      const ok = await dialog({ title: 'Delete notebook?', message: `"${b.name}" and ${what} will be deleted permanently.`, ok: 'Delete notebook', danger: true });
      if (ok) await this.eraseNotebook(b).catch((e: Error) => toast('Delete failed: ' + e.message, 'error'));
      return;
    }
    const ok = await dialog({
      title: 'Move notebook to trash?',
      message: `"${b.name}" and ${what} move to the trash. The notebook can be restored whole for ${TRASH_DAYS} days; after that it is deleted for good.`,
      ok: 'Move to trash',
      danger: true,
    });
    if (!ok) return;
    try {
      await this.store.setNotebookFlags(b.id, { deleted_at: new Date().toISOString() });
    } catch (e) {
      if (!(await this.gone(e, 'Delete'))) toast('Delete failed: ' + (e as Error).message, 'error');
      return;
    }
    b.deleted_at = new Date().toISOString();
    this.notebooks = this.notebooks.filter((x) => x.id !== b.id);
    this.trashedBooks.push(b);
    this.notes = this.notes.filter((n) => n.notebook_id !== b.id);
    this.trashedNotes.push(...inside);
    if (!this.activeBooks().length) this.notebooks = [...this.notebooks, await this.store.createNotebook(DEFAULT_NOTEBOOK_NAME)];
    if (this.currentBook?.id === b.id) {
      this.current = null;
      await this.switchNotebook(this.activeBooks()[0]);
    } else this.renderNoteList();
    toast(`Moved "${b.name}" and its notes to the trash.`);
  }

  private async moveNote(n: NoteMeta) {
    const others = this.activeBooks().filter((b) => b.id !== n.notebook_id);
    if (!others.length) return toast('Create another notebook first, then move notes into it.');
    const target = await dialog({
      title: 'Move note',
      message: `Move "${n.title}" to:`,
      choices: others.map((b) => ({ value: b.id, label: b.name })),
      ok: 'Move',
    });
    if (target === null) return;
    const book = this.notebooks.find((b) => b.id === target);
    if (!book) return;
    const from = n.notebook_id;
    n.notebook_id = book.id;
    try {
      await this.store.moveNotes([n.id], book.id);
      // Follow the note if it is the one open; otherwise it just leaves this list.
      if (n.id === this.current?.id) await this.switchNotebook(book, n);
      else {
        this.renderNotebooks();
        this.renderNoteList();
      }
      toast(`Moved to "${book.name}".`);
    } catch (e) {
      n.notebook_id = from;
      if (!(await this.gone(e, 'Move'))) toast('Move failed: ' + (e as Error).message, 'error');
    }
  }

  /** Save a file the browser downloads. */
  private download(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  // ----------------------------- Lineboard files (.lbd) -----------------------------

  // ----------------------------- version history -----------------------------

  async openHistory() {
    if (this.historyPanel) return this.historyPanel.close();
    await this.ready;
    const note = this.current;
    if (!note || this.loadedNote !== note.id) return toast('Open a note first.', 'error');
    if (!(await this.history.enabled)) return toast(HISTORY_NEEDS_UPDATE, 'error');
    this.board.finishText();
    this.toggleSidebar(false);
    this.historyPanel = new HistoryPanel(
      {
        store: this.store,
        board: this.board,
        recorder: this.history,
        // While a version is shown, the toolbar and sidebar are out of reach.
        setBusy: (on) => this.view.setState({ historyOpen: on }),
        replaceStrokes: (remove, add) => {
          const a: Action = { type: 'replace', from: remove, to: add.map((s) => ({ ...s, note_id: note.id })) };
          this.undoStack.push(a);
          this.redoStack = [];
          this.apply(a, true);
          this.renderUndo();
        },
        createNote: async (source, title, strokes) => {
          const book = source.notebook_id ?? this.currentBook?.id;
          if (!book) throw new Error('Open a notebook first.');
          let n: NoteMeta;
          try {
            n = await this.store.createNote(title, book);
          } catch (e) {
            if (e instanceof GoneError) void this.resync({ explained: true }); // its notebook was deleted elsewhere (the caller says so)
            throw e;
          }
          // The copy's strokes keep their order: their times stay as they were.
          await this.store.upsertStrokes(strokes.map((s) => ({ ...s, note_id: n.id })));
          this.notes.unshift(n);
          this.renderNoteList();
          return n;
        },
        openNote: (n) => this.openNote(n),
      },
      note,
      () => {
        this.historyPanel = null;
        this.view.setState({ historyPanel: null });
      },
    );
    this.view.setState({ historyPanel: this.historyPanel });
  }

  /** The toolbar's export menu (under its button, `anchor`): this note as a picture, or as a Lineboard file. */
  openExportMenu(anchor: HTMLElement) {
    if (anchor.getAttribute('aria-expanded') === 'true') return void closeOpenMenu();
    const { close } = popover(anchor, createElement(ExportMenu, { app: this, close: () => close() }), { label: 'Share or export' });
  }
  /** Share the open note (asks how). */
  shareCurrent() {
    if (this.current) void this.shareNote(this.current);
  }
  /** The open note as a Lineboard file. */
  exportCurrent() {
    if (this.current) void this.exportNote(this.current);
  }

  /** Make an .lbd from notebooks of notes and download it. */
  private async exportLbd(groups: { notebook: Notebook; notes: NoteMeta[] }[], name: string, withHistory = false) {
    try {
      this.board.finishText();
      const count = groups.reduce((n, g) => n + g.notes.length, 0);
      if (!count) return toast('There are no notes to export.', 'error');
      toast(count > 1 ? `Exporting ${count} notes...` : 'Exporting...');
      const { blob, missingPictures } = await buildLbd(this.store, groups, (id, saved) => this.queue.overlay(id, saved), undefined, withHistory);
      this.download(blob, fileName(name));
      if (missingPictures) toast(missingNote(missingPictures), 'error');
    } catch (e) {
      toast('Export failed: ' + (e as Error).message, 'error');
    }
  }

  // ----------------------------- sharing (as a file) -----------------------------

  /**
   * Share a file through the device's share menu (messages, mail, drive...) where the browser can;
   * otherwise download it to send it any other way. Lineboard never hosts what is shared.
   */
  private async sendFile(file: File) {
    const data = { files: [file], title: file.name };
    if (navigator.canShare?.(data)) {
      try {
        await navigator.share(data);
        return;
      } catch (e) {
        const name = (e as Error).name;
        if (name === 'AbortError') return;
        // Making the file took long enough that the browser no longer counts the press as the
        // user's (or the share menu refused the file): download it instead.
        if (name !== 'NotAllowedError' && name !== 'DataError' && name !== 'TypeError') return toast('Could not share: ' + (e as Error).message, 'error');
      }
    }
    this.download(file, file.name);
    toast(`Downloaded “${file.name}”. Send it however you like; Lineboard files can be imported with Notes > Import.`);
  }

  /** Share a note: the open one as a PDF, picture or Lineboard file; another one as a Lineboard file. */
  private async shareNote(n: NoteMeta) {
    const open = n.id === this.current?.id && this.loadedNote === n.id;
    const kind = open
      ? await dialog({
          title: `Share “${n.title || 'Untitled'}”`,
          message: 'As a PDF or picture anyone can open, or as a Lineboard file they can import and keep editing. It is sent from your device; nothing is uploaded for sharing.',
          choices: [
            { value: 'pdf', label: 'PDF' },
            { value: 'png', label: 'Picture (.png)' },
            { value: 'lbd', label: `Lineboard file (${LBD_EXT})` },
          ],
          ok: 'Share',
        })
      : 'lbd';
    if (!kind) return;
    // While the dialog was open, another note may have been opened: share only the note that was asked for.
    if (kind !== 'lbd' && !(n.id === this.current?.id && this.loadedNote === n.id)) return toast('The note changed; open it and share it again.', 'error');
    try {
      this.board.finishText();
      const name = n.title || 'Untitled';
      if (kind === 'lbd') {
        const book = this.notebooks.find((b) => b.id === n.notebook_id) ?? this.currentBook;
        if (!book) return;
        const { blob, missingPictures } = await buildLbd(this.store, [{ notebook: book, notes: [n] }], (id, saved) => this.queue.overlay(id, saved));
        await this.sendFile(new File([blob], fileName(name), { type: blob.type }));
        if (missingPictures) toast(missingNote(missingPictures), 'error');
      } else if (kind === 'png') {
        await this.sendFile(new File([await this.board.exportPNG()], fileName(name, '.png'), { type: 'image/png' }));
      } else {
        const pdf = await canvasToPdf(await this.board.renderPage(), name);
        await this.sendFile(new File([pdf], fileName(name, '.pdf'), { type: 'application/pdf' }));
      }
    } catch (e) {
      toast('Could not share: ' + (e as Error).message, 'error');
    }
  }

  /** Share a notebook: its notes (not archived ones) as one Lineboard file. */
  private async shareNotebook(nb: Notebook) {
    const notes = this.notes.filter((n) => n.notebook_id === nb.id && !n.archived_at);
    if (!notes.length) return toast('This notebook has no notes to share.', 'error');
    try {
      this.board.finishText();
      const { blob, missingPictures } = await buildLbd(this.store, [{ notebook: nb, notes }], (id, saved) => this.queue.overlay(id, saved));
      await this.sendFile(new File([blob], fileName(nb.name), { type: blob.type }));
      if (missingPictures) toast(missingNote(missingPictures), 'error');
    } catch (e) {
      toast('Could not share: ' + (e as Error).message, 'error');
    }
  }

  private async exportNote(n: NoteMeta) {
    const book = this.notebooks.find((b) => b.id === n.notebook_id) ?? this.currentBook;
    if (book) await this.exportLbd([{ notebook: book, notes: [n] }], n.title || 'Untitled');
  }

  private async exportNotebook(nb: Notebook) {
    await this.exportLbd([{ notebook: nb, notes: this.notes.filter((n) => n.notebook_id === nb.id && !n.archived_at) }], nb.name);
  }

  /** Every notebook and note in one file. Signed in, it asks who you are first (like Download my data). */
  private async exportAll() {
    const account = this.opts.account;
    if (account && !(await confirmItsYou(account, this.user.email, 'Exporting all your notes gives a copy of everything in them.'))) return;
    await this.exportLbd(
      this.notebooks.map((notebook) => ({ notebook, notes: this.notes.filter((n) => n.notebook_id === notebook.id) })),
      `Lineboard notes ${new Date().toISOString().slice(0, 10)}`,
      true, // a backup: with each note's version history
    );
  }

  /** Choose a Lineboard file (.lbd) or a zip of them to import. */
  pickImport() {
    const input = h('input', { type: 'file', accept: `${LBD_EXT},.zip,application/zip`, hidden: true }) as HTMLInputElement;
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      input.remove();
      if (f) void this.importFile(f);
    });
    // Closing the file chooser without a file: take the hidden field away too.
    input.addEventListener('cancel', () => input.remove());
    document.body.append(input);
    input.click();
  }

  /** Import the notes in a file as new notes (nothing existing is changed), then open the first one. */
  async importFile(file: File) {
    await this.ready;
    if (!this.currentBook) return toast('Open a notebook first.', 'error');
    if (file.size > MAX_IMPORT_FILE) return toast('Could not import: the file is too large (1.5 GB at most). Import it in smaller parts.', 'error');
    try {
      this.board.finishText();
      toast('Reading the file...');
      const doc = await readNotesFile(file);
      const total = doc.notebooks.reduce((n, b) => n + b.notes.length, 0);
      toast(total > 1 ? `Importing ${total} notes...` : 'Importing...');
      // Into notebooks in use: notes filed into an archived notebook of the same name would vanish.
      const res = await importDocument(this.store, doc, this.currentBook, this.activeBooks());
      const [books, notes] = await Promise.all([this.store.listNotebooks(), this.store.listNotes()]);
      this.setLibrary(books, notes);
      const first = this.notes.find((n) => n.id === res.notes[0]?.id);
      const book = this.notebooks.find((b) => b.id === first?.notebook_id);
      if (book && first) await this.switchNotebook(book, first);
      this.renderNoteList();
      const what = res.notes.length === 1 ? `“${res.notes[0].title}”` : `${res.notes.length} notes`;
      const extra = res.notebooks.length ? ` into ${res.notebooks.length === 1 ? 'a new notebook' : `${res.notebooks.length} new notebooks`}` : '';
      toast(`Imported ${what}${extra}.` + (res.skipped ? ` ${res.skipped} damaged item${res.skipped === 1 ? ' was' : 's were'} left out.` : ''));
    } catch (e) {
      if (!(await this.gone(e, 'Import'))) toast('Could not import: ' + (e as Error).message, 'error');
    }
  }

  /** "Download my data": every notebook, note, stroke, picture and setting, as a zip. */
  private async exportData() {
    // Everything in the account in one file: ask for the password (or a code) first, so someone
    // who picks up a signed-in device cannot just take it all.
    const account = this.opts.account;
    if (account && !(await confirmItsYou(account, this.user.email, 'Downloading your data gives a copy of everything in your account.'))) return;
    try {
      this.board.finishText();
      toast('Preparing your data...');
      // Include changes still waiting to be saved (and leave out strokes waiting to be deleted).
      const { blob, missingPictures } = await buildExport(this.store, this.user, this.settings, (noteId, saved) => this.queue.overlay(noteId, saved));
      this.download(blob, `lineboard-data-${new Date().toISOString().slice(0, 10)}.zip`);
      if (missingPictures) toast(missingNote(missingPictures), 'error');
      else toast('Your data is downloading.');
    } catch (e) {
      toast('Could not prepare your data: ' + (e as Error).message, 'error');
    }
  }

  /** Delete the account and everything in it, after a typed confirmation and a fresh sign-in check. */
  private async deleteAccount() {
    const account = this.opts.account;
    if (!account) return;
    const typed = await dialog({
      title: 'Delete your account?',
      message:
        'This permanently deletes your account and everything in it: all notebooks, notes, pictures, settings, encryption keys, passkeys and signed-in devices. It cannot be undone. Download your data first if you want a copy. Type DELETE to confirm.',
      input: '',
      ok: 'Delete account',
      danger: true,
    });
    if (typed === null) return;
    if (typed.trim() !== 'DELETE') return toast('Type DELETE (in capitals) to delete your account.', 'error');
    if (!(await confirmItsYou(account, this.user.email, 'Deleting your account is permanent.'))) return;
    try {
      toast('Deleting your account...');
      await account.deleteAccount(this.user.id);
    } catch (e) {
      toast((e as Error).message, 'error');
      return;
    }
    this.settingsPanel.close();
    await this.opts.onAccountDeleted?.();
  }

  /** Guest / local mode: remove every note, picture and setting kept in this browser. */
  private async deleteLocalData() {
    const ok = await dialog({
      title: 'Delete everything on this device?',
      message: 'All notebooks, notes and pictures saved in this browser are deleted. This cannot be undone. Download your data first if you want a copy.',
      ok: 'Delete everything',
      danger: true,
    });
    if (!ok) return;
    try {
      if (this.store instanceof LocalStore) await this.store.clearAll();
    } catch (e) {
      toast('Could not delete everything: ' + (e as Error).message, 'error');
      return;
    }
    try {
      for (const k of Object.keys(localStorage)) if (k.startsWith('lb-')) localStorage.removeItem(k);
    } catch {
      /* storage unavailable */
    }
    location.reload();
  }

  async exportPNG() {
    try {
      const blob = await this.board.exportPNG();
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: `${(this.current?.title || 'note').replace(/[^\w\- ]+/g, '_')}.png` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) {
      toast('Export failed: ' + (e as Error).message, 'error');
    }
  }

  // ----------------------------- settings -----------------------------

  private buildSettings() {
    this.settingsPanel = new SettingsPanel({
      user: this.user,
      store: this.store,
      settings: () => this.settings,
      changed: () => this.settingsChanged(),
      pendingSaves: () => this.queue.pending,
      noteCount: () => this.notes.length,
      signOut: this.opts.signOut,
      account: this.opts.account,
      signIn: this.opts.signIn
        ? () => {
            this.settingsPanel.close();
            void this.goSignIn();
          }
        : undefined,
      exportData: () => this.exportData(),
      exportAll: () => this.exportAll(),
      importNotes: () => this.pickImport(),
      deleteAccount: this.opts.account ? () => this.deleteAccount() : undefined,
      deleteLocalData: this.store.mode === 'local' ? () => this.deleteLocalData() : undefined,
      profile: () => ({ profile: this.profile, url: this.profileUrl }),
      palmStatus: () => {
        const p = this.board.palm;
        if (p.learning) return `Learning from your first strokes (${p.sampleCount} of 4 so far). Until then only very large contacts are ignored.`;
        return p.threshold === Infinity
          ? 'This device does not report touch size, so palms are kept out by the locked strips instead.'
          : `Learned from your writing: touches larger than ${p.threshold} px are treated as a resting palm.`;
      },
      changeProfile: (change) => this.changeProfile(change),
      archived: () => {
        const books = this.notebooks.filter((b) => b.archived_at);
        const live = new Map(this.notebooks.filter((b) => !b.archived_at).map((b) => [b.id, b.name]));
        return {
          notebooks: books.map((b) => ({ id: b.id, name: b.name, notes: this.notes.filter((n) => n.notebook_id === b.id).length })),
          notes: this.notes.filter((n) => n.archived_at && live.has(n.notebook_id ?? '')).map((n) => ({ id: n.id, title: n.title, notebook: live.get(n.notebook_id!)! })),
        };
      },
      unarchive: (kind, id) => this.unarchive(kind, id),
      trash: () => this.trashContents(),
      restoreTrashed: (kind, id) => (kind === 'note' ? this.restoreNote(id) : this.restoreNotebook(id)),
      deleteTrashed: (kind, id) => this.deleteTrashed(kind, id),
      emptyTrash: () => this.emptyTrash(),
      deleteArchived: async (kind, id) => {
        if (kind === 'note') {
          const n = this.notes.find((x) => x.id === id);
          if (n) await this.deleteNote(n);
        } else {
          const b = this.notebooks.find((x) => x.id === id);
          if (b) await this.deleteNotebook(b);
        }
      },
    });
  }

  openSettings() {
    this.settingsPanel.open();
  }
}
