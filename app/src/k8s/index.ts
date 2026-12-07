// Public surface of the data layer. The UI imports everything kube-related
// from here so the internal module split can change without touching callers.

export { Client } from "./client";
export {
  KINDS,
  kindById,
  canDescribe,
  canPortForward,
  canViewLogs,
  canDrillToPods,
  canDelete,
  canExec,
  isDynamicKind,
  allKinds,
  dynamicKinds,
  setDynamicKinds,
} from "./kinds";
export { crdToKind, type CrdInfo } from "./discovery";
export { containerTable } from "./fetchers";
export type {
  Table,
  Row,
  CellColor,
  ContainerInfo,
  ContextInfo,
  LogTarget,
  PortEntry,
  PortForwardEntry,
  ForwardVia,
  Kind,
} from "./types";
