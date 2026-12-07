import { useMemo } from "react";
import type { View } from "../../types";
import { TS_W } from "../../logtail";
import { C } from "../theme";
import { type Match, type Seg, logLineSegs, makeHighlighter, truncSegs, wrapSegs } from "../highlight";

// Per-pod tag colors for the merged view, cycled by source index.
const TAG_COLORS = ["#56B6C2", "#C678DD", "#98C379", "#E5C07B", "#61AFEF", "#D19A66", "#FF79C6", "#2AA198", "#B5BD68", "#F78C6C"];
export const tagColor = (i: number) => TAG_COLORS[i % TAG_COLORS.length]!;

export function LogsView({
  view,
  height,
  width,
  matches,
}: {
  view: Extract<View, { kind: "logs" }>;
  height: number;
  width: number;
  matches: Match[];
}) {
  const viewH = Math.max(1, height - 1); // leave a row for the status line
  const lines = view.lines;
  const clampedOffset = Math.min(view.bottomOffset, Math.max(0, lines.length - viewH));
  const w = Math.max(1, width);

  // Colored segments for a source line: dim timestamp, pod tag in its color,
  // then the message, with search matches painted on top.
  const hl = useMemo(() => makeHighlighter(matches, view.search, view.matchIdx), [matches, view.search, view.matchIdx]);
  const prefixW = (view.timestamps ? TS_W : 0) + (view.multi ? view.tagW + 1 : 0);
  const segsFor = (li: number): Seg[] => {
    const line = lines[li]!;
    const pre: Seg[] = [];
    let off = 0;
    if (view.timestamps) {
      pre.push({ t: line.slice(0, TS_W), fg: C.textDim });
      off = TS_W;
    }
    if (view.multi) {
      pre.push({ t: line.slice(off, off + view.tagW + 1), fg: tagColor(view.src[li] ?? 0) });
      off += view.tagW + 1;
    }
    return hl(off ? [...pre, ...logLineSegs(line.slice(off))] : logLineSegs(line), li);
  };
  // Wrapped rows of a line; continuation rows are indented past the
  // timestamp/tag prefix so the message reads as one block.
  const wrapLine = (li: number): Seg[][] => {
    const segs = segsFor(li);
    if (!prefixW || w - prefixW < 10) return wrapSegs(segs, w);
    const [pre, msg] = splitSegs(segs, prefixW);
    const body = wrapSegs(msg, w - prefixW);
    const pad = { t: " ".repeat(prefixW), fg: C.textDim };
    return body.map((r, i) => (i === 0 ? [...pre, ...r] : [pad, ...r]));
  };

  // Build the visible display rows (each a colored segment list). When wrapping
  // is on a source line can span several rows, so we fill from the bottom up to
  // keep the live tail pinned and never overflow the pane.
  const endLine = Math.max(0, lines.length - clampedOffset);
  const liveN = view.live.filter(Boolean).length;
  const pinned = clampedOffset === 0;
  let rows: Seg[][] = [];
  if (view.wrap) {
    const chunks: Seg[][][] = [];
    let n = 0;
    for (let li = endLine - 1; li >= 0 && n < viewH; li--) {
      const r = wrapLine(li);
      chunks.push(r);
      n += r.length;
    }
    for (let i = chunks.length - 1; i >= 0; i--) rows.push(...chunks[i]!);
    rows = rows.slice(Math.max(0, rows.length - viewH));
  } else {
    const startLine = Math.max(0, endLine - viewH);
    for (let li = startLine; li < endLine; li++) rows.push(truncSegs(segsFor(li), w));
  }

  let statusLine: string;
  let statusFg = C.textDim;
  if (view.search) {
    // Search overrides the tail/paused line: show the term and where you are in
    // the match list, plus the keys that move you through it.
    const pos = matches.length ? `${view.matchIdx + 1}/${matches.length}` : "no matches";
    statusLine = `/${view.search} · ${pos} · n/N jump · esc clear · ${pinned ? (liveN ? "● live" : "○ ended") : "⏸ paused"}`;
    statusFg = matches.length ? C.accentLight : C.warn;
  } else if (lines.length === 0) {
    statusLine = view.multi && view.live.length === 0
      ? "⏳ no running pods yet · watching"
      : "⏳ waiting for output — container may be idle or has no logs";
  } else if (pinned) {
    const pods = view.multi ? `${liveN}/${view.tags.length} pods · ` : liveN ? "" : "stream ended · ";
    statusLine = `${liveN ? "●" : "○"} live tail · ${pods}${lines.length} lines · ${view.wrap ? "wrap" : "nowrap"}`;
    statusFg = liveN ? C.ok : C.textDim;
  } else {
    // Paused: auto-scroll is held so reading isn't disrupted. Keep it short —
    // just say it's paused and how to get back to the live tail.
    statusLine = `⏸ paused · G for live`;
    statusFg = C.warn;
  }

  // Merged view: a color legend of the pod tags after the status, cut to fit.
  const legend: { t: string; fg: string }[] = [];
  if (view.multi && view.tags.length && !view.search) {
    let used = statusLine.length + 3;
    for (let i = 0; i < view.tags.length; i++) {
      const t = ` ${view.tags[i]}`;
      const more = view.tags.length - i;
      if (used + t.length + (more > 1 ? 4 : 0) > w) {
        legend.push({ t: ` +${more}`, fg: C.textDim });
        break;
      }
      legend.push({ t, fg: view.live[i] ? tagColor(i) : C.textDim });
      used += t.length;
    }
    if (view.skipped) legend.push({ t: ` (+${view.skipped} not followed)`, fg: C.warn });
  }

  return (
    <box flexDirection="column" paddingX={1}>
      <text>
        <span fg={statusFg}>{statusLine}</span>
        {legend.length > 0 && <span fg={C.border}>{" ·"}</span>}
        {legend.map((s, i) => (
          <span key={i} fg={s.fg}>{s.t}</span>
        ))}
      </text>
      {rows.map((segs, i) => (
        <text key={i} selectable>
          {segs.map((s, j) => (
            <span key={j} fg={s.fg} bg={s.bg}>{s.t}</span>
          ))}
        </text>
      ))}
    </box>
  );
}

// Split a segment list at display column `col`, keeping colors on both sides.
function splitSegs(segs: Seg[], col: number): [Seg[], Seg[]] {
  const left: Seg[] = [];
  const right: Seg[] = [];
  let used = 0;
  for (const s of segs) {
    if (used >= col) right.push(s);
    else if (used + s.t.length <= col) left.push(s);
    else {
      left.push({ ...s, t: s.t.slice(0, col - used) });
      right.push({ ...s, t: s.t.slice(col - used) });
    }
    used += s.t.length;
  }
  return [left, right];
}
