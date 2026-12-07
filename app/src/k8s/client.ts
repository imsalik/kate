// Client wraps the typed kube API clients plus the view state that affects every
// fetch: which namespace we're scoped to and whether we span all of them. It
// also owns long-lived resources: port-forward TCP servers.

import * as k8s from "@kubernetes/client-node";
import { Writable, Readable, PassThrough } from "node:stream";
import * as net from "node:net";
import * as zlib from "node:zlib";

import { loadConfig } from "../config";
import { DESCRIBE_META } from "./kinds";
import { FETCHERS } from "./fetchers";
import { crdsFromDiscovery, type CrdInfo } from "./discovery";
import { age, parseCpu, parseMem } from "./quantities";
import type {
  CellColor,
  ContainerInfo,
  ContextInfo,
  ForwardVia,
  LogTarget,
  PortEntry,
  PortForwardEntry,
  Row,
  Table,
} from "./types";

export class Client {
  kc: k8s.KubeConfig;
  context: string;
  namespace: string;
  allNamespaces = false;

  // Assigned via buildClients() in the constructor and on every context switch.
  objApi!: k8s.KubernetesObjectApi;
  pf!: k8s.PortForward;
  exec!: k8s.Exec;
  core!: k8s.CoreV1Api;
  apps!: k8s.AppsV1Api;
  batch!: k8s.BatchV1Api;
  net!: k8s.NetworkingV1Api;
  rbac!: k8s.RbacAuthorizationV1Api;
  autoscaling!: k8s.AutoscalingV2Api;
  metrics!: k8s.Metrics;

  // Discovered CRDs for the current context, and the context they were
  // discovered for (so we re-discover on switch, but not on every navigation).
  crds: CrdInfo[] = [];
  private crdContext: string | null = null;

  // Active port-forwards: a local TCP server per entry, kept until stopped.
  private pfServers = new Map<string, net.Server>();
  private forwards: PortForwardEntry[] = [];

  constructor() {
    this.kc = new k8s.KubeConfig();
    this.kc.loadFromDefault();

    // Restore the last context kate was using, if it still exists — so a
    // relaunch lands you back on the same cluster (k9s-style). Falls back to
    // the kubeconfig's own current-context.
    const cfg = loadConfig();
    let current = this.kc.getCurrentContext();
    if (cfg.lastContext && this.kc.getContexts().some((c) => c.name === cfg.lastContext)) {
      this.kc.setCurrentContext(cfg.lastContext);
      current = cfg.lastContext;
    }
    this.context = current;

    // Prefer the remembered namespace for this context, then the context's own
    // default, then "default".
    const ctx = this.kc.getContextObject(current);
    this.namespace = cfg.namespaceByContext?.[current] || ctx?.namespace || "default";

    this.buildClients();
  }

  // The namespace to pass to list calls. undefined means "every namespace".
  private ns(): string | undefined {
    return this.allNamespaces ? undefined : this.namespace;
  }

  // (Re)build the typed API clients from the current kubeconfig context.
  private buildClients(): void {
    this.objApi = k8s.KubernetesObjectApi.makeApiClient(this.kc);
    this.pf = new k8s.PortForward(this.kc);
    this.exec = new k8s.Exec(this.kc);
    this.core = this.kc.makeApiClient(k8s.CoreV1Api);
    this.apps = this.kc.makeApiClient(k8s.AppsV1Api);
    this.batch = this.kc.makeApiClient(k8s.BatchV1Api);
    this.net = this.kc.makeApiClient(k8s.NetworkingV1Api);
    this.rbac = this.kc.makeApiClient(k8s.RbacAuthorizationV1Api);
    this.autoscaling = this.kc.makeApiClient(k8s.AutoscalingV2Api);
    this.metrics = new k8s.Metrics(this.kc);
  }

  // Discover the cluster's custom resources (k9s-style), once per context. Uses
  // *aggregated discovery* — a single ~80 KB GET to /apis — so it stays cheap
  // (the full CRD list would drag down every CRD's multi-MB OpenAPI schema). The
  // result powers the `:` palette only; nothing is pre-fetched. Best-effort: on
  // any failure it leaves `crds` empty and built-in kinds still work. Cached on
  // `this.crds`; returns true if the set was (re)loaded, so the caller can
  // refresh the UI.
  async discover(force = false): Promise<boolean> {
    if (!force && this.crdContext === this.context) return false;
    this.crdContext = this.context;
    try {
      const doc = await this.rawGet(
        "/apis",
        "application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList",
      );
      this.crds = crdsFromDiscovery(doc);
    } catch {
      this.crds = []; // not reachable / unsupported — built-ins still render
    }
    return true;
  }

  crdById(id: string): CrdInfo | undefined {
    return this.crds.find((c) => c.id === id);
  }

  // Live CPU/MEM usage from the metrics API, summed per pod across containers.
  // Returns a map keyed "namespace/name". Empty if metrics-server is absent —
  // the pod list must still render without it.
  async podMetrics(ns?: string): Promise<Map<string, { cpuMilli: number; memMi: number }>> {
    const map = new Map<string, { cpuMilli: number; memMi: number }>();
    try {
      const res = ns ? await this.metrics.getPodMetrics(ns) : await this.metrics.getPodMetrics();
      for (const item of res.items ?? []) {
        let cpu = 0;
        let mem = 0;
        for (const cont of item.containers ?? []) {
          cpu += parseCpu((cont as any).usage?.cpu) ?? 0;
          mem += parseMem((cont as any).usage?.memory) ?? 0;
        }
        map.set(`${item.metadata?.namespace}/${item.metadata?.name}`, { cpuMilli: cpu, memMi: mem });
      }
    } catch {
      // metrics-server not installed / not reachable — leave the map empty.
    }
    return map;
  }

  // All contexts in the kubeconfig, for the Contexts view.
  contexts(): ContextInfo[] {
    const current = this.kc.getCurrentContext();
    return this.kc.getContexts().map((c) => ({
      name: c.name,
      cluster: c.cluster,
      user: c.user,
      namespace: c.namespace ?? "",
      active: c.name === current,
    }));
  }

  // Switch the active context live and rebuild clients. Resets namespace to
  // the new context's default (or "default") and clears any all-ns toggle.
  switchContext(name: string): void {
    this.kc.setCurrentContext(name);
    this.context = name;
    const cfg = loadConfig();
    this.namespace =
      cfg.namespaceByContext?.[name] || this.kc.getContextObject(name)?.namespace || "default";
    this.allNamespaces = false;
    this.buildClients();
  }

  // List all namespace names for the namespace switcher.
  async namespaces(): Promise<string[]> {
    const res = await this.core.listNamespace();
    return res.items.map((n) => n.metadata?.name ?? "").filter(Boolean).sort();
  }

  // Containers in a pod, for the container picker. Merges spec (names/images)
  // with live status (ready/state/restarts).
  async podContainers(namespace: string, name: string): Promise<ContainerInfo[]> {
    const [pod, usage] = await Promise.all([
      this.core.readNamespacedPod({ name, namespace }),
      this.containerMetrics(namespace, name),
    ]);
    const statuses = new Map([
      ...(pod.status?.containerStatuses ?? []),
      ...(pod.status?.initContainerStatuses ?? []),
    ].map((s) => [s.name, s] as const));
    // List all init containers ahead of the regular ones (like k9s): native
    // sidecars (restartPolicy "Always") run the pod's whole life, and ordinary
    // init steps stay visible in their Completed/Terminated state.
    const inits = pod.spec?.initContainers ?? [];
    return [...inits, ...(pod.spec?.containers ?? [])].map((c) => {
      const st = statuses.get(c.name);
      let state = "—";
      if (st?.state?.running) state = "Running";
      else if (st?.state?.waiting?.reason) state = st.state.waiting.reason;
      else if (st?.state?.terminated?.reason) state = st.state.terminated.reason;
      const u = usage.get(c.name);
      const cpuBase = parseCpu(c.resources?.limits?.cpu) ?? parseCpu(c.resources?.requests?.cpu) ?? undefined;
      const memBase = parseMem(c.resources?.limits?.memory) ?? parseMem(c.resources?.requests?.memory) ?? undefined;
      const started = st?.state?.running?.startedAt ?? st?.state?.terminated?.startedAt;
      return {
        name: c.name,
        image: c.image ?? "",
        ready: st?.ready ?? false,
        state,
        restarts: st?.restartCount ?? 0,
        cpuMilli: u?.cpuMilli,
        memMi: u?.memMi,
        cpuBase: cpuBase || undefined,
        memBase: memBase || undefined,
        startedAt: started ? (typeof started === "string" ? started : started.toISOString()) : undefined,
      };
    });
  }

  // Open an interactive shell (exec with a TTY) into a pod container, wiring the
  // caller-supplied streams to the exec websocket. Returns the WebSocket so the
  // caller can watch for close/error; terminal hand-off and teardown are the
  // caller's job (see ui shell helper). Prefers bash, falls back to sh — most
  // images have one or the other.
  async shellExec(
    namespace: string,
    pod: string,
    container: string,
    stdin: Readable,
    stdout: Writable,
    stderr: Writable,
    onStatus: (status: k8s.V1Status) => void,
  ) {
    const command = [
      "/bin/sh",
      "-c",
      "export TERM=${TERM:-xterm-256color}; if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi",
    ];
    return this.exec.exec(namespace, pod, container, command, stdout, stderr, stdin, true, onStatus);
  }

  // Per-container live CPU/MEM for a single pod, keyed by container name. Empty
  // when metrics-server is absent so the container picker still renders.
  private async containerMetrics(
    namespace: string,
    name: string,
  ): Promise<Map<string, { cpuMilli: number; memMi: number }>> {
    const map = new Map<string, { cpuMilli: number; memMi: number }>();
    try {
      const res = await this.metrics.getPodMetrics(namespace);
      const pod = res.items?.find((i) => i.metadata?.name === name);
      for (const cont of pod?.containers ?? []) {
        map.set(cont.name, {
          cpuMilli: parseCpu((cont as any).usage?.cpu) ?? 0,
          memMi: parseMem((cont as any).usage?.memory) ?? 0,
        });
      }
    } catch {
      // metrics-server not installed / not reachable — leave the map empty.
    }
    return map;
  }

  // Describe: fetch the live object generically and render it as YAML.
  async describe(kindId: string, namespace: string, name: string): Promise<string> {
    if (kindId === "helm") {
      const r = this.decodeHelmRelease(await this.latestHelmSecret(namespace, name));
      const summary = {
        name: r.name,
        namespace: r.namespace ?? namespace,
        revision: r.version,
        status: r.info?.status,
        chart: r.chart?.metadata ? `${r.chart.metadata.name}-${r.chart.metadata.version}` : undefined,
        appVersion: r.chart?.metadata?.appVersion,
        lastDeployed: r.info?.last_deployed,
        description: r.info?.description,
      };
      const values = r.config && Object.keys(r.config).length ? r.config : r.chart?.values;
      return (
        k8s.dumpYaml(summary) +
        "\n# Values\n" + k8s.dumpYaml(values ?? {}) +
        "\n# Manifest\n" + (r.manifest ?? "")
      );
    }
    // Built-ins from the static table; CRDs build their apiVersion/kind from
    // discovery, so describe works for any discovered resource too.
    const crd = this.crdById(kindId);
    const meta = crd
      ? { apiVersion: `${crd.apiGroup}/${crd.version}`, kind: crd.kind }
      : DESCRIBE_META[kindId];
    if (!meta) throw new Error(`describe not supported for ${kindId}`);
    const obj: any = await this.objApi.read({
      apiVersion: meta.apiVersion,
      kind: meta.kind,
      metadata: { name, namespace: namespace || undefined },
    });
    // Strip server-side bookkeeping that just adds noise — kubectl hides these
    // by default too. managedFields (who-set-which-field) is the big offender.
    if (obj?.metadata) {
      delete obj.metadata.managedFields;
      delete obj.metadata.generation;
      delete obj.metadata.resourceVersion;
      delete obj.metadata.selfLink;
      if (obj.metadata.annotations) {
        delete obj.metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"];
        if (Object.keys(obj.metadata.annotations).length === 0) delete obj.metadata.annotations;
      }
    }
    const yaml = k8s.dumpYaml(obj);
    const events = await this.objectEvents(meta.kind, namespace, name);
    return events ? `${yaml}\n# Events\n${events}` : yaml;
  }

  // Recent events for a single object, formatted as text to append to its
  // describe output (kubectl-style). Best-effort: cluster-scoped objects (no
  // namespace) and any fetch error just yield no section. Field-selecting on the
  // involved object's name+kind keeps it to this object's events only.
  private async objectEvents(kind: string, namespace: string, name: string): Promise<string> {
    if (!namespace || !kind) return "";
    try {
      const { items } = await this.core.listNamespacedEvent({
        namespace,
        fieldSelector: `involvedObject.name=${name},involvedObject.kind=${kind}`,
      });
      if (!items.length) return "No events.";
      const epoch = (e: any) =>
        new Date(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? 0).getTime();
      return items
        .sort((a: any, b: any) => epoch(a) - epoch(b)) // chronological, like kubectl describe
        .map((e: any) => {
          const last = age(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp);
          const count = (e.count ?? 1) > 1 ? ` (x${e.count})` : "";
          const msg = (e.message ?? "").replace(/\s+/g, " ").trim();
          return `${last}  ${e.type}  ${e.reason}${count}  ${msg}`;
        })
        .join("\n");
    } catch {
      return "";
    }
  }

  // Delete a resource by kind/name. objApi handles any built-in kind, looking
  // up its apiVersion/kind from the same static table describe uses. Mutating —
  // the UI gates this behind canDelete() + a confirm dialog. Errors bubble up so
  // the caller can surface them in the status line.
  async delete(kindId: string, namespace: string, name: string): Promise<void> {
    if (kindId === "helm") return this.uninstallHelm(namespace, name);
    const meta = DESCRIBE_META[kindId];
    if (!meta) throw new Error(`delete not supported for ${kindId}`);
    await this.objApi.delete({
      apiVersion: meta.apiVersion,
      kind: meta.kind,
      metadata: { name, namespace: namespace || undefined },
    });
  }

  // Uninstall a helm release the way `helm uninstall` does, but via the k8s API
  // (no helm shell-out): delete every object in the release's rendered manifest,
  // then remove all of its revision Secrets. Per-object delete errors (already
  // gone, etc.) are swallowed so one missing object doesn't strand the rest.
  async uninstallHelm(namespace: string, name: string): Promise<void> {
    const { items } = await this.core.listNamespacedSecret({ namespace, labelSelector: `owner=helm,name=${name}` });
    if (!items.length) throw new Error(`no helm release "${name}" in ${namespace}`);
    const latest = items.reduce((a, b) =>
      Number(a.metadata?.labels?.["version"] ?? 0) >= Number(b.metadata?.labels?.["version"] ?? 0) ? a : b,
    );
    const release = this.decodeHelmRelease(latest);
    for (const obj of k8s.loadAllYaml(release.manifest ?? "") as any[]) {
      if (!obj?.kind || !obj?.apiVersion || !obj?.metadata?.name) continue;
      try {
        await this.objApi.delete({
          apiVersion: obj.apiVersion,
          kind: obj.kind,
          metadata: { name: obj.metadata.name, namespace: obj.metadata.namespace || namespace },
        });
      } catch {
        // already deleted / not found / cluster-scoped mismatch — keep going
      }
    }
    for (const s of items) {
      try {
        if (s.metadata?.name) await this.core.deleteNamespacedSecret({ name: s.metadata.name, namespace });
      } catch {
        /* best-effort cleanup of revision secrets */
      }
    }
  }

  // Resolve what to port-forward for the selected row: a pod forwards itself;
  // a workload/service resolves to its ready pods (`pods` counts them; `pod`
  // is the first). Services offer their own ports mapped to the pod's
  // targetPort; everything else offers container ports ("container::port").
  async resolveForwardTarget(
    kindId: string,
    namespace: string,
    name: string,
  ): Promise<{ pod: string; pods: number; entries: PortEntry[] }> {
    let pod: k8s.V1Pod;
    let pods = 1;
    if (kindId === "pods") {
      pod = await this.core.readNamespacedPod({ name, namespace });
      // A Completed/Failed pod has no listening process: refuse up front.
      if (pod.status?.phase !== "Running") throw new Error(`${name} is not running (${pod.status?.phase ?? "unknown"})`);
    } else {
      const ready = readyPods(await this.workloadPods(kindId, namespace, name));
      if (!ready.length) throw new Error(`no running pod found for ${name}`);
      pod = ready[0]!;
      pods = ready.length;
    }
    const podName = pod.metadata?.name ?? name;
    if (kindId === "services") {
      const svc = await this.core.readNamespacedService({ name, namespace });
      const entries: PortEntry[] = [];
      for (const p of svc.spec?.ports ?? []) {
        if ((p.protocol ?? "TCP") !== "TCP") continue;
        const target = podPort(pod, p.targetPort ?? p.port);
        if (target) entries.push({ container: p.name || "port", port: p.port, target });
      }
      if (entries.length) return { pod: podName, pods, entries };
    }
    const entries: PortEntry[] = [];
    // Native sidecars (initContainers with restartPolicy "Always") run — and
    // expose ports — for the pod's whole life, e.g. a cloud-sql-proxy on 5432.
    // List them alongside regular containers (like podContainers/logs do) so you
    // can forward to them too; regular containers stay first so the usual app
    // port remains the default selection.
    const sidecars = (pod.spec?.initContainers ?? []).filter((c) => c.restartPolicy === "Always");
    for (const c of [...(pod.spec?.containers ?? []), ...sidecars]) {
      for (const p of c.ports ?? []) if (p.containerPort) entries.push({ container: c.name, port: p.containerPort });
    }
    return { pod: podName, pods, entries };
  }

  // Resolve the pods backing a row, for drilling into logs (k9s-style Enter).
  // Pods return themselves; workloads resolve via their label selector; jobs via
  // the standard job-name label. Pods are ordered running-first, then newest, so
  // the representative pod (index 0) is the one you usually want.
  async podsFor(kindId: string, namespace: string, name: string): Promise<string[]> {
    if (kindId === "pods") return [name];
    return (await this.workloadPods(kindId, namespace, name)).map((p) => p.metadata?.name ?? "").filter(Boolean);
  }

  private async workloadPods(kindId: string, namespace: string, name: string): Promise<k8s.V1Pod[]> {
    let labelSelector: string | undefined;
    if (kindId === "jobs") {
      labelSelector = `job-name=${name}`;
    } else {
      let labels: Record<string, string> | undefined;
      if (kindId === "deployments") labels = (await this.apps.readNamespacedDeployment({ name, namespace })).spec?.selector?.matchLabels;
      else if (kindId === "statefulsets") labels = (await this.apps.readNamespacedStatefulSet({ name, namespace })).spec?.selector?.matchLabels;
      else if (kindId === "daemonsets") labels = (await this.apps.readNamespacedDaemonSet({ name, namespace })).spec?.selector?.matchLabels;
      else if (kindId === "replicasets") labels = (await this.apps.readNamespacedReplicaSet({ name, namespace })).spec?.selector?.matchLabels;
      else if (kindId === "services") labels = (await this.core.readNamespacedService({ name, namespace })).spec?.selector;
      else return [];
      if (!labels || Object.keys(labels).length === 0) return [];
      labelSelector = Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(",");
    }

    const { items } = await this.core.listNamespacedPod({ namespace, labelSelector });
    items.sort((a, b) => {
      const ar = a.status?.phase === "Running" ? 0 : 1;
      const br = b.status?.phase === "Running" ? 0 : 1;
      if (ar !== br) return ar - br;
      const at = new Date(a.metadata?.creationTimestamp ?? 0).getTime();
      const bt = new Date(b.metadata?.creationTimestamp ?? 0).getTime();
      return bt - at; // newest first
    });
    return items;
  }

  listForwards(): PortForwardEntry[] {
    return [...this.forwards];
  }

  // Start a local TCP listener that forwards each connection to pod:remotePort.
  // With `via` (a service/workload), each new connection goes to the next of
  // its ready pods, so traffic spreads and survives rollouts. Uses exactly the
  // requested localPort and fails loudly if it's taken.
  async startForward(namespace: string, pod: string, remotePort: number, localPort: number, via?: ForwardVia): Promise<PortForwardEntry> {
    const id = via ? `${namespace}/${via.kind}/${via.name}:${remotePort}` : `${namespace}/${pod}:${remotePort}`;
    const entry: PortForwardEntry = { id, namespace, pod, localPort, remotePort, via };
    const pick = via ? this.podPool(namespace, via, entry) : async () => pod;
    let server: net.Server;
    try {
      server = await this.listen(namespace, pick, remotePort, localPort);
    } catch (e: any) {
      if (e?.code === "EADDRINUSE") throw new Error(`local port ${localPort} is already in use`);
      throw e;
    }
    this.stopForward(id); // replace any existing forward for the same target
    this.pfServers.set(id, server);
    this.forwards.push(entry);
    return entry;
  }

  // Round-robin over a service/workload's ready pods, re-listed at most every
  // 5s. Keeps the last good list if a refresh fails or finds none.
  private podPool(namespace: string, via: ForwardVia, entry: PortForwardEntry): () => Promise<string> {
    let pods = [entry.pod];
    let fetchedAt = 0;
    let inflight: Promise<void> | null = null;
    let next = 0;
    return async () => {
      if (Date.now() - fetchedAt > 5000) {
        inflight ??= this.workloadPods(via.kind, namespace, via.name)
          .then((items) => {
            const names = readyPods(items).map((p) => p.metadata?.name ?? "").filter(Boolean);
            if (names.length) pods = names;
          })
          .catch(() => {})
          .finally(() => {
            fetchedAt = Date.now();
            inflight = null;
          });
        await inflight;
      }
      const p = pods[next++ % pods.length]!;
      entry.pod = p;
      entry.pods = pods.length;
      return p;
    };
  }

  private listen(namespace: string, pick: () => Promise<string>, remotePort: number, localPort: number): Promise<net.Server> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        // Pipe the client through a PassThrough so bytes that arrive before the
        // forward's WebSocket is open are buffered (not dropped) and replayed
        // once it starts reading — otherwise the first request is lost.
        // output = socket (pod→client), err = null (mixing it in corrupts the
        // stream → blank pages), input = buffered client bytes (client→pod).
        const input = new PassThrough();
        socket.pipe(input);
        socket.on("error", () => {});
        pick()
          .then((pod) => this.pf.portForward(namespace, pod, [remotePort], socket, null, input))
          .catch(() => socket.destroy());
      });
      server.once("error", reject);
      server.listen(localPort, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve(server);
      });
    });
  }

  stopForward(id: string): void {
    const s = this.pfServers.get(id);
    if (s) {
      s.close();
      this.pfServers.delete(id);
    }
    this.forwards = this.forwards.filter((f) => f.id !== id);
  }

  stopAllForwards(): void {
    for (const s of this.pfServers.values()) s.close();
    this.pfServers.clear();
    this.forwards = [];
  }

  // Follow one container's logs. Complete lines go to onLine; onEnd fires once
  // when the stream closes (err set on failure, never on abort). Reads the
  // response with fetch's own reader rather than client-node's Log, whose
  // node-fetch body emits an unhandled 'error' when aborted.
  followLogs(
    namespace: string,
    pod: string,
    container: string,
    onLine: (line: string) => void,
    onEnd: (err?: Error) => void,
    opts: { tail?: number; sinceTime?: string; timestamps?: boolean } = {},
  ): AbortController {
    const ac = new AbortController();
    const run = async () => {
      const cluster = this.kc.getCurrentCluster();
      if (!cluster) throw new Error("no current cluster");
      const q = new URLSearchParams({ follow: "true" });
      if (container) q.set("container", container);
      if (opts.sinceTime) q.set("sinceTime", opts.sinceTime);
      else q.set("tailLines", String(opts.tail ?? 200));
      if (opts.timestamps) q.set("timestamps", "true");
      const init = await this.kc.applyToFetchOptions({ method: "GET" } as any);
      const url = `${cluster.server.replace(/\/$/, "")}/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/log?${q}`;
      const res = await fetch(url, { ...(init as any), signal: ac.signal });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        let msg = body.slice(0, 200);
        try {
          msg = JSON.parse(body).message ?? msg;
        } catch {
          /* plain-text body */
        }
        throw new Error(msg || `${res.status} ${res.statusText}`);
      }
      if (!res.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let partial = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        partial += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = partial.indexOf("\n")) >= 0) {
          onLine(partial.slice(0, nl).replace(/\r$/, ""));
          partial = partial.slice(nl + 1);
        }
      }
      partial += dec.decode();
      if (partial) onLine(partial);
    };
    run().then(
      () => onEnd(),
      (e: any) => onEnd(ac.signal.aborted ? undefined : e instanceof Error ? e : new Error(String(e))),
    );
    return ac;
  }

  // Running pods behind a log target, each with its main container (see
  // mainContainer). A single-pod target follows the given container while
  // it's running.
  async logTargets(kindId: string, namespace: string, name: string, container?: string): Promise<LogTarget[]> {
    const pods = kindId === "pods" ? [await this.core.readNamespacedPod({ name, namespace })] : await this.workloadPods(kindId, namespace, name);
    const out: LogTarget[] = [];
    for (const p of pods) {
      const c = container ?? mainContainer(p, name);
      const st = [...(p.status?.containerStatuses ?? []), ...(p.status?.initContainerStatuses ?? [])].find((s) => s.name === c);
      if (st?.state?.running) out.push({ pod: p.metadata?.name ?? "", container: c });
    }
    return out;
  }

  // Decode a helm release Secret's `data.release` into the release JSON. The
  // field is base64 (k8s transport) wrapping base64 (helm) wrapping gzip(JSON).
  private decodeHelmRelease(secret: any): any {
    const field = secret?.data?.release;
    if (!field) throw new Error("helm release secret has no data");
    const helmB64 = Buffer.from(field, "base64").toString("utf8");
    const json = zlib.gunzipSync(Buffer.from(helmB64, "base64")).toString("utf8");
    return JSON.parse(json);
  }

  // The latest-revision release Secret for a named helm release in a namespace.
  private async latestHelmSecret(namespace: string, name: string): Promise<any> {
    const { items } = await this.core.listNamespacedSecret({ namespace, labelSelector: `owner=helm,name=${name}` });
    if (!items.length) throw new Error(`no helm release "${name}" in ${namespace}`);
    return items.reduce((a, b) =>
      Number(a.metadata?.labels?.["version"] ?? 0) >= Number(b.metadata?.labels?.["version"] ?? 0) ? a : b,
    );
  }

  // Fetch dispatches to the right lister and shapes a Table. Built-in kinds use
  // their typed fetcher; a discovered CRD goes through the generic server-side
  // Table path. Errors bubble up so the UI can show them in the status line.
  async fetch(kindId: string): Promise<Table> {
    const f = FETCHERS[kindId];
    if (f) return f(this, this.ns());
    const crd = this.crdById(kindId);
    if (crd) return this.fetchCrdTable(crd);
    throw new Error(`unknown kind: ${kindId}`);
  }

  // List a CRD via the API server's server-side Table rendering: we send
  // `Accept: …as=Table` and the server returns the columns its
  // additionalPrinterColumns define, already computed (Name, Age, booleans, …).
  // That's exactly what kubectl/k9s show — no per-CRD column code on our side.
  private async fetchCrdTable(crd: CrdInfo): Promise<Table> {
    const all = crd.namespaced && this.allNamespaces;
    const base = `/apis/${crd.apiGroup}/${crd.version}`;
    const path =
      crd.namespaced && !this.allNamespaces
        ? `${base}/namespaces/${this.namespace}/${crd.plural}`
        : `${base}/${crd.plural}`;

    const table = await this.tableRequest(path);
    // Hide columns the server marks low-priority (kubectl shows them only with
    // -o wide), keeping the view as tidy as k9s's.
    const colDefs: any[] = table.columnDefinitions ?? [];
    const keep = colDefs.map((c) => (c.priority ?? 0) === 0);
    const defs = colDefs.filter((c) => (c.priority ?? 0) === 0);

    const headers = [
      ...(all ? ["NAMESPACE"] : []),
      ...defs.map((c) => String(c.name).toUpperCase()),
    ];
    const rows: Row[] = (table.rows ?? []).map((r: any) => {
      const meta = r.object?.metadata ?? {};
      const ns = meta.namespace ?? "";
      const cells = (r.cells ?? []).filter((_: unknown, i: number) => keep[i]).map(cellText);
      return {
        name: meta.name ?? String(r.cells?.[0] ?? ""),
        namespace: ns,
        cells: all ? [ns, ...cells] : cells,
        colors: all ? [undefined as CellColor, ...cells.map(() => undefined as CellColor)] : undefined,
      };
    });
    return { headers, rows };
  }

  private tableRequest(path: string): Promise<any> {
    return this.rawGet(path, "application/json;as=Table;v=v1;g=meta.k8s.io");
  }

  // A raw, authenticated GET with a caller-chosen Accept. Reuses kubeconfig
  // auth/TLS exactly like the typed clients (token/exec/cert), so it works
  // against private-CA clusters (GKE) the same way the rest of kate does. Used
  // for server-side Table rendering and aggregated discovery.
  private async rawGet(path: string, accept: string): Promise<any> {
    const cluster = this.kc.getCurrentCluster();
    if (!cluster) throw new Error("no current cluster");
    const init = await this.kc.applyToFetchOptions({
      method: "GET",
      headers: { Accept: accept },
    } as any);
    const res = await fetch(cluster.server.replace(/\/$/, "") + path, init as any);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`${res.status} ${res.statusText}${body ? `: ${body.slice(0, 200)}` : ""}`);
    }
    return res.json();
  }
}

// Running, not terminating pods; the Ready ones when any are.
function readyPods(items: k8s.V1Pod[]): k8s.V1Pod[] {
  const running = items.filter((p) => p.status?.phase === "Running" && !p.metadata?.deletionTimestamp);
  const ready = running.filter((p) => p.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True"));
  return ready.length ? ready : running;
}

// A service targetPort as a pod port number: numeric as-is, a name looked up
// among the pod's container (and native sidecar) ports.
function podPort(pod: k8s.V1Pod, target: number | string): number | undefined {
  if (typeof target === "number") return target;
  if (/^\d+$/.test(target)) return Number(target);
  const cs = [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])];
  for (const c of cs) for (const p of c.ports ?? []) if (p.name === target) return p.containerPort;
  return undefined;
}

const SIDECAR = /^(istio-proxy|linkerd-proxy|cloud-sql-proxy|cloudsql-proxy|envoy|vault-agent|.*-sidecar)$/;

// The container worth tailing: the `kubectl.kubernetes.io/default-container`
// annotation, else one named after the app or workload, else the first that
// isn't a known proxy sidecar, else the first.
function mainContainer(p: k8s.V1Pod, workload: string): string {
  const cs = (p.spec?.containers ?? []).map((c) => c.name);
  const ann = p.metadata?.annotations?.["kubectl.kubernetes.io/default-container"];
  if (ann && cs.includes(ann)) return ann;
  const labels = p.metadata?.labels ?? {};
  for (const n of [labels["app.kubernetes.io/name"], labels["app"], labels["app.kubernetes.io/instance"], workload])
    if (n && cs.includes(n)) return n;
  return cs.find((c) => !SIDECAR.test(c)) ?? cs[0] ?? "";
}

// Server-side Table cells are mostly strings/numbers, but a few printer columns
// (e.g. date columns) come through as objects/null — coerce to a display string.
function cellText(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}
