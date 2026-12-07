import type { Status, View } from "../../types";
import { canDescribe, canDrillToPods, canPortForward, canDelete, canExec, isDynamicKind } from "../../k8s";
import { C } from "../theme";

type Hint = [key: string, label: string];

function Hints({ hints }: { hints: Hint[] }) {
  return (
    <box flexDirection="row" flexShrink={0} paddingX={1} backgroundColor={C.surface}>
      {hints.map(([k, label], i) => (
        <box key={i} flexDirection="row">
          {i > 0 && <text fg={C.border} selectable={false}>{"  "}</text>}
          <text fg={C.accentLight} selectable={false}>{k}</text>
          <text fg={C.textDim} selectable={false}>{` ${label}`}</text>
        </box>
      ))}
    </box>
  );
}

export function Footer({
  searchMode,
  cmdMode,
  query,
  cmd,
  status,
  view,
  kindId,
  pinned,
  editEnabled,
  sidebarCollapsed,
}: {
  searchMode: boolean;
  cmdMode: boolean;
  query: string;
  cmd: string;
  status: Status;
  view: View;
  kindId: string;
  pinned: boolean;
  editEnabled: boolean;
  sidebarCollapsed: boolean;
}) {
  // The `/` filter and `:` command palette render their own floating bars, so
  // the footer just shows a transient status (error or info) or, otherwise,
  // contextual key hints.
  if (status?.kind === "error") {
    return (
      <box flexShrink={0} paddingX={1} backgroundColor={C.surface}>
        <text fg={C.danger} selectable={false}>{`✗ ${status.text}`}</text>
      </box>
    );
  }
  if (status?.kind === "info") {
    return (
      <box flexShrink={0} paddingX={1} backgroundColor={C.surface}>
        <text fg={C.ok} selectable={false}>{`✓ ${status.text}`}</text>
      </box>
    );
  }

  let hints: Hint[];
  if (view.kind === "logs")
    hints = [["k/j", "scroll"], ["/", "search"], ["n/N", "next/prev"], ["w", "wrap"], ["t", "time"], ["c", "copy"], ["G", "live"], ["esc", "back"]];
  else if (view.kind === "describe")
    hints = [["j/k", "scroll"], ["/", "search"], ["n/N", "next/prev"], ["g/G", "top/bot"], ["c", "copy"], ["esc", "back"]];
  else if (view.kind === "containers")
    hints = view.action === "shell"
      ? [["j/k", "move"], ["enter", "shell"], ["f", "port-fwd"], ["esc", "back"]]
      : [["j/k", "move"], ["enter", "follow-logs"], ["s", "shell"], ["f", "port-fwd"], ["esc", "back"]];
  else if (view.kind === "podpick")
    hints = [["j/k", "move"], ["enter", "logs"], ["esc", "back"]];
  else if (view.kind === "portpick")
    hints = [["↑/↓", "field"], ["←/→", "change"], ["digits", "local port"], ["enter", "start"], ["esc", "cancel"]];
  else if (view.kind === "forwards")
    hints = [["j/k", "move"], ["d", "stop"], ["esc", "back"]];
  else if (view.kind === "confirm")
    hints = [["y/enter", "confirm"], ["h/l", "switch"], ["n/esc", "cancel"]];
  else if (view.kind === "help")
    hints = [["esc", "back"]];
  else if (view.kind === "config")
    hints = view.themeOpen
      ? [["j/k", "preview"], ["enter", "select"], ["esc", "cancel"]]
      : [["j/k", "move"], ["space/enter", "toggle/open"], ["esc", "done"]];
  else {
    hints = [["j/k", "move"], ["h/l", "panes"], [":", "cmd"], ["/", "filter"], ["a", "all-ns"], ["n", "ns"], ["⌃b", sidebarCollapsed ? "menu" : "hide"]];
    if (canDescribe(kindId)) hints.push(["d", "describe"]);
    if (canDrillToPods(kindId) && kindId !== "pods") hints.push(["⇧l", `${kindId.replace(/s$/, "")} logs`]);
    if (editEnabled && canDelete(kindId)) hints.push(["⇧d", kindId === "helm" ? "uninstall" : "delete"]);
    if (canPortForward(kindId)) hints.push(["f", "port-fwd"]);
    if (canExec(kindId)) hints.push(["s", "shell"]);
    if (isDynamicKind(kindId)) hints.push(["⌃p", pinned ? "unpin" : "pin"]);
    hints.push(["⇧f", "forwards"], ["?", "help"], ["q", "quit"]);
  }

  return <Hints hints={hints} />;
}
