export function uuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | undefined> = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') e.className = String(v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c != null) e.append(c);
  return e;
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t: ReturnType<typeof setTimeout> | undefined;
  let waiting: A | null = null;
  const d = (...a: A) => {
    clearTimeout(t);
    waiting = a;
    t = setTimeout(() => {
      waiting = null;
      fn(...a);
    }, ms);
  };
  /** Run a call still waiting now (nothing if none is). */
  d.flush = () => {
    clearTimeout(t);
    const a = waiting;
    waiting = null;
    if (a) fn(...a);
  };
  return d;
}

export function lsGet<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** A list kept in localStorage: anything else there (damaged, or edited by hand) reads as empty. */
export function lsList<T>(key: string): T[] {
  const v = lsGet<unknown>(key, []);
  return Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object') as T[]) : [];
}

/** Save to localStorage; false when it could not be kept (storage full or unavailable). */
export function lsSet(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function lsDel(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* unavailable */
  }
}

/** The first `n` UTF-16 units of `s`, without leaving half of a character (an emoji, say) at the end. */
export function cutUnits(s: string, n: number): string {
  const t = s.slice(0, n);
  return /[\ud800-\udbff]$/.test(t) ? t.slice(0, -1) : t;
}
