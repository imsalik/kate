// Size-capped log buffer fed by one or more container follows. Entries keep
// their source and server timestamp, so multi-pod tails interleave in time
// order and re-render (timestamps, pod tags) without refetching.

import type { LogTarget } from "./k8s";

export const MAX_LOG_LINES = 10_000;
const MAX_SOURCES = 30;
// Width of a rendered timestamp column: ISO-8601 with millis plus a space.
export const TS_W = 25;

type FollowOpts = { tail?: number; sinceTime?: string };
type Follow = (t: LogTarget, onLine: (l: string) => void, onEnd: (err?: Error) => void, opts: FollowOpts) => AbortController;
type Entry = { ms: number; src: number; msg: string };
type Source = LogTarget & { ac: AbortController | null; lastMs: number; err?: string };

export type Rendered = { lines: string[]; src: number[]; tags: string[]; tagW: number; live: boolean[] };

export class LogTail {
  private entries: Entry[] = [];
  private sources: Source[] = [];
  private stopped = false;
  private added = 0;
  // Bumps on every change; the UI re-renders only when it moved.
  version = 0;
  // Targets left out because MAX_SOURCES was reached.
  skipped = 0;

  constructor(
    private follow: Follow,
    readonly multi: boolean,
    private resolve: () => Promise<LogTarget[]>,
  ) {}

  // Re-resolve the targets and attach any new or dropped ones.
  refresh(): Promise<void> {
    return this.resolve().then((t) => this.sync(t));
  }

  // Attach every target not already followed. A source seen before resumes from
  // its last line (container restart, dropped stream) instead of replaying.
  sync(targets: LogTarget[]): void {
    if (this.stopped) return;
    const tail = this.multi ? Math.max(50, Math.min(200, Math.floor(2000 / Math.max(1, targets.length)))) : 200;
    let skipped = 0;
    for (const t of targets) {
      let i = this.sources.findIndex((s) => s.pod === t.pod && s.container === t.container);
      if (i < 0) {
        if (this.sources.length >= MAX_SOURCES) {
          skipped++;
          continue;
        }
        i = this.sources.push({ ...t, ac: null, lastMs: 0 }) - 1;
      }
      if (!this.sources[i]!.ac) this.attach(i, tail);
    }
    if (skipped !== this.skipped) {
      this.skipped = skipped;
      this.version++;
    }
  }

  private attach(i: number, tail: number): void {
    const s = this.sources[i]!;
    const since = s.lastMs;
    const ac: AbortController = this.follow(
      s,
      (raw) => this.push(i, raw, since),
      (err) => {
        if (s.ac !== ac) return;
        s.ac = null;
        if (err && err.message !== s.err) {
          s.err = err.message;
          this.insert({ ms: s.lastMs || Date.now(), src: i, msg: `[kate] ${err.message}` });
        }
        this.version++;
      },
      since ? { sinceTime: new Date(since).toISOString() } : { tail },
    );
    s.ac = ac;
    s.err = undefined;
    this.version++;
  }

  // `raw` is "<RFC3339Nano> <message>" (follows request timestamps).
  private push(i: number, raw: string, since: number): void {
    const s = this.sources[i]!;
    const sp = raw.indexOf(" ");
    let ms = sp > 0 ? Date.parse(raw.slice(0, sp)) : NaN;
    let msg = raw;
    if (Number.isNaN(ms)) ms = s.lastMs || Date.now();
    else msg = raw.slice(sp + 1);
    if (since && ms <= since) return;
    s.lastMs = ms;
    this.insert({ ms, src: i, msg });
  }

  private insert(e: Entry): void {
    const a = this.entries;
    if (!a.length || a[a.length - 1]!.ms <= e.ms) a.push(e);
    else {
      let lo = 0;
      let hi = a.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (a[mid]!.ms <= e.ms) lo = mid + 1;
        else hi = mid;
      }
      a.splice(lo, 0, e);
    }
    if (a.length > MAX_LOG_LINES + 1000) a.splice(0, a.length - MAX_LOG_LINES);
    this.added++;
    this.version++;
  }

  // Lines appended since the last call, for keeping a paused view steady.
  takeAdded(): number {
    const n = this.added;
    this.added = 0;
    return n;
  }

  render(showTs: boolean): Rendered {
    const tags = this.multi ? shortTags(this.sources.map((s) => s.pod)) : [];
    const tagW = tags.reduce((w, t) => Math.max(w, t.length), 0);
    const start = Math.max(0, this.entries.length - MAX_LOG_LINES);
    const lines: string[] = [];
    const src: number[] = [];
    for (let k = start; k < this.entries.length; k++) {
      const e = this.entries[k]!;
      let l = showTs ? new Date(e.ms).toISOString() + " " : "";
      if (this.multi) l += tags[e.src]!.padEnd(tagW) + " ";
      lines.push(l + e.msg);
      src.push(e.src);
    }
    return { lines, src, tags, tagW, live: this.sources.map((s) => s.ac !== null) };
  }

  stop(): void {
    this.stopped = true;
    for (const s of this.sources) {
      try {
        s.ac?.abort();
      } catch {
        /* expected on teardown */
      }
      s.ac = null;
    }
  }
}

// Pod names minus their shared `-`-delimited prefix (`api-7d9f-x2k4p` →
// `x2k4p`), or the full name when that leaves too little to read (`db-0`).
export function shortTags(names: string[]): string[] {
  if (!names.length) return [];
  let p = names[0]!;
  for (const n of names) {
    let i = 0;
    while (i < p.length && i < n.length && p[i] === n[i]) i++;
    p = p.slice(0, i);
  }
  for (const n of names) p = p.slice(0, Math.min(p.length, n.lastIndexOf("-") + 1));
  p = p.slice(0, p.lastIndexOf("-") + 1);
  return names.map((n) => {
    const t = n.slice(p.length);
    return t.length < 4 ? n : t;
  });
}
