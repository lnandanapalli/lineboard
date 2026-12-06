import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { describeDevice } from './account';
import { open, seal } from './crypto/cipher';
import type { KeyVault } from './crypto/vault';
import { uuid } from './util';

/**
 * Live sync between this account's own devices: which of them have the same note open, the ink
 * they are drawing as they draw it, and a nudge as soon as a change of theirs is saved.
 *
 * Only for one account's devices: each account has one private channel, which the database lets
 * only that account join (supabase/schema.sql, "own live channel"). Nothing here is stored on the
 * server; with encryption on, everything sent is encrypted like the notes themselves.
 */

/** Another device of this account (another tab counts too), and the note it has open. */
export interface Peer {
  id: string;
  name: string;
  note: string | null;
}

/** What one device tells the others. */
export type LiveMsg =
  /**
   * Ink being drawn (gesture `g`): its points from index `from` on. A shape being dragged changes as a
   * whole, so it comes whole each time, as `parts` (some shapes are several lines).
   */
  | { t: 'ink'; note: string; g: number; from: number; pts: number[]; parts?: number[][]; tool: 'pen' | 'highlighter'; color: string; width: number; dash?: 'dashed' | 'dotted' }
  /** That ink is finished (or was dropped): it is being saved. */
  | { t: 'end'; note: string; g: number }
  /** Changes to this note are saved: load it again. */
  | { t: 'saved'; note: string };

/** The note and device name a device shows the others. */
interface Here {
  note: string | null;
  name: string;
}

const EVENT = 'm';
/** Sending unencrypted: how long a check with the server that encryption is still off holds (ms). */
const PLAIN_CHECK_MS = 5000;

/** This device, as the others see it: "iPad · Safari". */
export function thisDeviceName(): string {
  const ua = navigator.userAgent;
  // iPadOS Safari says it is a Mac.
  const ipad = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  return describeDevice(ipad ? ua.replace(/Macintosh[^;)]*/, 'iPad') : ua);
}

export class LiveLink {
  /** This tab's id among the account's devices. */
  readonly id = uuid();
  /** The other devices, whenever that changes. */
  onPeers: (peers: Peer[]) => void = () => {};
  onMessage: (from: string, m: LiveMsg) => void = () => {};

  private channel: RealtimeChannel | null = null;
  private joined = false;
  private stopped = false;
  private here: Here = { note: null, name: thisDeviceName() };
  /** Sends and reads in order, though sealing and opening take a moment. */
  private sending: Promise<unknown> = Promise.resolve();
  private reading: Promise<unknown> = Promise.resolve();
  /** Each device's last presence, decoded (by its raw form, so it is opened only once). */
  private known = new Map<string, { raw: string; here: Here | null }>();
  peers: Peer[] = [];

  constructor(
    private sb: SupabaseClient,
    private userId: string,
    private vault?: KeyVault,
  ) {}

  get topic() {
    return 'lb-live:' + this.userId;
  }

  async start() {
    if (this.channel || this.stopped) return;
    const ch = this.sb.channel(this.topic, { config: { private: true, broadcast: { self: false }, presence: { key: this.id } } });
    this.channel = ch;
    ch.on('presence', { event: 'sync' }, () => void this.readPresence());
    ch.on('broadcast', { event: EVENT }, ({ payload }) => {
      this.reading = this.reading.then(() => this.receive(payload as Wire)).catch(() => {});
    });
    // A private channel is joined with the signed-in user's token.
    await this.sb.realtime.setAuth().catch(() => {});
    if (this.stopped) return;
    ch.subscribe((status, err) => {
      this.joined = status === 'SUBSCRIBED';
      if (this.joined) void this.track();
      else if (status === 'CHANNEL_ERROR' && /unauthori[sz]ed|not allowed|denied/i.test(String(err?.message ?? err ?? ''))) {
        // The database predates live sync (no rule lets this account in): don't keep knocking.
        console.info('Live sync is off: run supabase/schema.sql again to turn it on.');
        this.stop();
      }
      if (!this.joined) this.setPeers([]);
    });
  }

  stop() {
    this.stopped = true;
    this.joined = false;
    const ch = this.channel;
    this.channel = null;
    if (ch) void this.sb.removeChannel(ch).catch(() => {});
    this.setPeers([]);
  }

  /** The page is going away (closed, reloaded, or kept for going back to): leave now, not when the connection times out. */
  leave() {
    const ch = this.channel;
    this.channel = null;
    this.joined = false;
    this.known.clear();
    if (ch) void this.sb.removeChannel(ch).catch(() => {});
    this.setPeers([]);
  }

  /** The page is shown again (going back to it): join again. */
  rejoin() {
    if (!this.channel) void this.start();
  }

  /** The note this device has open now (null: none). */
  setNote(note: string | null) {
    // Encryption turned on or off, or this device unlocked: say it again, the way the others now read it.
    const how = this.vault?.key ? (this.vault.writeEncrypted || this.vault.needsKey ? 'sealed' : 'plain') : this.vault?.needsKey ? 'locked' : 'plain';
    if (note === this.here.note && how === this.how) return;
    this.how = how;
    this.here = { ...this.here, note };
    // Presence read before the change could not be opened then: read it again.
    this.known.clear();
    void this.track()?.then(() => this.readPresence());
  }
  private how = '';

  /** Is another device on this note? (Nothing is sent otherwise.) */
  watched(note: string) {
    return this.peers.some((p) => p.note === note);
  }

  send(m: LiveMsg) {
    if (!this.joined || !this.watched(m.note)) return;
    this.sending = this.sending
      .then(async () => {
        const body = await this.wrap('live', m);
        if (body && this.joined) await this.channel?.send({ type: 'broadcast', event: EVENT, payload: { from: this.id, ...body } });
      })
      .catch(() => {});
  }

  // ------------------------------------------------------------------

  private track() {
    if (!this.joined) return;
    this.sending = this.sending
      .then(async () => {
        const body = await this.wrap('live-here', this.here);
        if (body && this.joined) await this.channel?.track(body);
      })
      .catch(() => {});
    return this.sending;
  }

  /**
   * The body of a message: encrypted when the account's notes are, plain otherwise. Null when it
   * cannot be sent: encryption is on and this device is locked.
   */
  private async wrap(context: string, v: unknown): Promise<{ x: string } | { p: unknown } | null> {
    const vault = this.vault;
    // Plain only after checking with the server, lately, that encryption is still off: it may have
    // been turned on from another device, and nothing on the way would refuse plain messages.
    if (vault && !vault.writeEncrypted && !vault.needsKey && !(await this.plainStillOk())) return null;
    if (vault?.writeEncrypted || vault?.needsKey) {
      if (!vault.key) return null;
      return { x: await seal(vault.key, context + ':' + this.userId, v) };
    }
    return { p: v };
  }

  /** Has the account's encryption state been checked with the server in the last few seconds (checking now if not)? */
  private async plainStillOk(): Promise<boolean> {
    if (Date.now() - this.plainCheckedAt < PLAIN_CHECK_MS) return true;
    this.plainCheck ??= this.vault!.refresh().then(
      () => ((this.plainCheckedAt = Date.now()), true),
      () => false, // offline or failed: send nothing rather than guess
    ).finally(() => (this.plainCheck = null));
    return this.plainCheck;
  }
  private plainCheckedAt = 0;
  private plainCheck: Promise<boolean> | null = null;

  private async unwrap<T>(context: string, w: Wire): Promise<T | null> {
    if (typeof w.x === 'string') {
      const key = this.vault?.key;
      if (!key) return null;
      return open<T>(key, context + ':' + this.userId, w.x).catch(() => null);
    }
    // Plain: only while the account's notes are (a device that has not caught up with encryption
    // being turned on); afterwards it is ignored rather than shown.
    if (this.vault?.writeEncrypted) return null;
    return (w.p as T) ?? null;
  }

  private async receive(w: Wire) {
    if (!w || typeof w.from !== 'string' || w.from === this.id) return;
    const m = await this.unwrap<LiveMsg>('live', w);
    if (!m || typeof m !== 'object' || typeof m.note !== 'string') return;
    if (m.t !== 'ink' && m.t !== 'end' && m.t !== 'saved') return;
    if (m.t === 'ink' && !validInk(m)) return;
    this.onMessage(w.from, m);
  }

  private presenceSeq = 0;
  private async readPresence() {
    const ch = this.channel;
    if (!ch) return;
    // Opening presence takes a moment: a read that started earlier must not finish later and win.
    const seq = ++this.presenceSeq;
    const state = ch.presenceState() as Record<string, Wire[]>;
    const peers: Peer[] = [];
    for (const [id, metas] of Object.entries(state)) {
      if (id === this.id || !metas.length) continue;
      const meta = metas[metas.length - 1];
      const raw = JSON.stringify(meta.x ?? meta.p ?? null);
      let k = this.known.get(id);
      if (!k || k.raw !== raw) {
        k = { raw, here: await this.unwrap<Here>('live-here', meta) };
        this.known.set(id, k);
      }
      const h = k.here;
      if (!h || typeof h.name !== 'string') continue;
      peers.push({ id, name: h.name.slice(0, 60), note: typeof h.note === 'string' ? h.note : null });
    }
    if (this.channel !== ch || seq !== this.presenceSeq) return;
    for (const id of this.known.keys()) if (!(id in state)) this.known.delete(id);
    this.setPeers(peers);
  }

  private setPeers(peers: Peer[]) {
    peers.sort((a, b) => a.id.localeCompare(b.id));
    if (JSON.stringify(peers) === JSON.stringify(this.peers)) return;
    this.peers = peers;
    this.onPeers(peers);
  }
}

/** A message or presence as it travels: who sent it, and its body (encrypted or plain). */
interface Wire {
  from?: string;
  x?: unknown;
  p?: unknown;
}

const MAX_LIVE_POINTS = 60_000;
const numbers = (a: unknown): a is number[] => Array.isArray(a) && a.length % 3 === 0 && a.every((v) => typeof v === 'number' && Number.isFinite(v));

/** Ink from another device is drawn here: only what drawing it needs, in sane amounts. */
function validInk(m: Extract<LiveMsg, { t: 'ink' }>) {
  return (
    Number.isInteger(m.g) &&
    Number.isInteger(m.from) &&
    m.from >= 0 &&
    numbers(m.pts) &&
    m.from + m.pts.length <= MAX_LIVE_POINTS &&
    (m.parts === undefined || (Array.isArray(m.parts) && m.parts.length <= 8 && m.parts.every((p) => numbers(p) && p.length <= MAX_LIVE_POINTS))) &&
    (m.tool === 'pen' || m.tool === 'highlighter') &&
    typeof m.color === 'string' &&
    m.color.length <= 32 &&
    typeof m.width === 'number' &&
    m.width > 0 &&
    m.width <= 100 &&
    (m.dash === undefined || m.dash === 'dashed' || m.dash === 'dotted')
  );
}
