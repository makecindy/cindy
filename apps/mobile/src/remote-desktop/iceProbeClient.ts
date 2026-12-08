import {
  isAllowedDesktopIceProbeHost,
  REMOTE_DESKTOP_ICE_NODES_PATH,
  REMOTE_DESKTOP_ICE_NODES_TIMEOUT_MS,
  REMOTE_DESKTOP_ICE_TELEMETRY_PATH,
  REMOTE_DESKTOP_ICE_TELEMETRY_TIMEOUT_MS,
  resolveDesktopIceNodes,
  sanitizeDesktopIceTelemetry,
  type DesktopIceNode,
  type DesktopIceNodeCatalog,
  type DesktopIceTelemetryEvent,
  type RemoteDesktopIceNodeProbe,
  type RemoteDesktopIceProbeReport,
} from "@cindy/device-link";
import { DEVICE_LINK_API_BASE_URL } from "@/config/env";
import { getActiveSelfHostedRelay } from "@/device-link/selfHostedRelayRouting";

const HTTPS_PROBE_ATTEMPTS = 3;
const HTTPS_PROBE_TIMEOUT_MS = 1_200;
const PROBE_CONCURRENCY = 8;
const FRESH_PROBE_AGE_MS = 60_000;
const MAX_CACHED_PROBE_AGE_MS = 600_000;

export type MobileIceApiFetch = (
  path: string,
  options: {
    method?: "GET" | "POST";
    body?: unknown;
    baseUrl: string;
    timeoutMs?: number;
    cache?: "no-store";
  },
) => Promise<unknown>;

export interface MobileIceProbeSnapshot {
  catalog: DesktopIceNodeCatalog;
  report: RemoteDesktopIceProbeReport;
  networkGeneration: number;
}

function medianOrMin(values: readonly number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.max(0, Math.min(10_000, Math.round(sorted[0]!)));
}

function isValidProbeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      parsed.pathname === "/probe" &&
      isAllowedDesktopIceProbeHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

async function probeHttpsOnce(
  url: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<number | null> {
  if (signal.aborted || !isValidProbeUrl(url)) return null;
  const reqController = new AbortController();
  const onParentAbort = () => reqController.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => reqController.abort(), HTTPS_PROBE_TIMEOUT_MS);
  const started = performance.now();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: reqController.signal,
    });
    if (!res.ok) return null;
    return Math.max(0, Math.min(10_000, Math.round(performance.now() - started)));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
  }
}

export class MobileIceProbeClient {
  private readonly fetchImpl: typeof fetch;
  private readonly isSelfHosted: () => boolean;
  private readonly now: () => number;
  private catalog: DesktopIceNodeCatalog | null = null;
  private catalogFetchedAt = 0;
  private probes = new Map<string, RemoteDesktopIceNodeProbe>();
  private probesUpdatedAt = 0;
  private networkGeneration = 1;
  private inFlight: Promise<void> | null = null;
  private abortController: AbortController | null = null;

  constructor(options?: {
    fetchImpl?: typeof fetch;
    isSelfHosted?: () => boolean;
    now?: () => number;
  }) {
    this.fetchImpl = options?.fetchImpl ?? ((...args) => fetch(...args));
    this.isSelfHosted =
      options?.isSelfHosted ?? (() => getActiveSelfHostedRelay() !== null);
    this.now = options?.now ?? (() => Date.now());
  }

  get currentNetworkGeneration(): number {
    return this.networkGeneration;
  }

  abort(): void {
    this.abortController?.abort();
    this.abortController = null;
    this.inFlight = null;
  }

  invalidateNetwork(): void {
    this.networkGeneration += 1;
    this.probes.clear();
    this.probesUpdatedAt = 0;
    this.abort();
  }

  warm(apiFetch: MobileIceApiFetch): void {
    if (this.isSelfHosted()) return;
    const report = this.buildReport(this.now());
    if (report && report.ageMs <= FRESH_PROBE_AGE_MS) return;
    void this.triggerProbe(apiFetch, false);
  }

  private buildReport(now = this.now()): RemoteDesktopIceProbeReport | undefined {
    if (this.probes.size === 0 || this.probesUpdatedAt <= 0) return undefined;
    const ageMs = Math.max(0, Math.round(now - this.probesUpdatedAt));
    if (ageMs > MAX_CACHED_PROBE_AGE_MS) return undefined;
    return {
      ageMs,
      nodes: [...this.probes.values()],
    };
  }

  async getProbeSnapshot(options: {
    apiFetch: MobileIceApiFetch;
    maxWaitMs?: number;
    refresh?: boolean;
  }): Promise<MobileIceProbeSnapshot | null> {
    if (this.isSelfHosted()) return null;
    const now = this.now();
    const cached = this.buildReport(now);
    if (
      !options.refresh &&
      cached &&
      cached.ageMs <= FRESH_PROBE_AGE_MS &&
      this.catalog &&
      this.catalog.nodes.length > 0
    ) {
      return {
        catalog: this.catalog,
        report: cached,
        networkGeneration: this.networkGeneration,
      };
    }

    const run = this.triggerProbe(options.apiFetch, options.refresh === true);
    const maxWaitMs = options.maxWaitMs ?? 600;
    if (maxWaitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        run,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
      clearTimeout(timer);
    } else {
      await run;
    }

    if (!this.catalog || this.catalog.nodes.length === 0) return null;
    return {
      catalog: this.catalog,
      report: this.buildReport(this.now()) ?? { ageMs: 0, nodes: [] },
      networkGeneration: this.networkGeneration,
    };
  }

  private triggerProbe(
    apiFetch: MobileIceApiFetch,
    forceRefreshCatalog: boolean,
  ): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const generation = this.networkGeneration;
    const controller = new AbortController();
    this.abortController = controller;
    const task = this.runProbe(
      apiFetch,
      generation,
      forceRefreshCatalog,
      controller.signal,
    ).finally(() => {
      if (this.inFlight === task) this.inFlight = null;
      if (this.abortController === controller) this.abortController = null;
    });
    this.inFlight = task;
    return task;
  }

  private async runProbe(
    apiFetch: MobileIceApiFetch,
    generation: number,
    forceRefreshCatalog: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this.now();
    const catalogExpired =
      !this.catalog ||
      forceRefreshCatalog ||
      now - this.catalogFetchedAt >= this.catalog.ttlSec * 1000;
    if (catalogExpired) {
      const fetched = await resolveDesktopIceNodes(
        () =>
          apiFetch(REMOTE_DESKTOP_ICE_NODES_PATH, {
            baseUrl: DEVICE_LINK_API_BASE_URL,
            timeoutMs: REMOTE_DESKTOP_ICE_NODES_TIMEOUT_MS,
            cache: "no-store",
          }),
        REMOTE_DESKTOP_ICE_NODES_TIMEOUT_MS,
      );
      if (generation !== this.networkGeneration || signal.aborted) return;
      if (!fetched) {
        if (!this.catalog) return;
      } else {
        this.catalog = fetched;
        this.catalogFetchedAt = this.now();
      }
    }

    const catalog = this.catalog;
    if (!catalog || catalog.nodes.length === 0) return;

    const validIds = new Set(catalog.nodes.map((node) => node.id));
    for (const id of [...this.probes.keys()]) {
      if (!validIds.has(id)) this.probes.delete(id);
    }

    const queue = [...catalog.nodes];
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(PROBE_CONCURRENCY, queue.length) },
      async () => {
        while (
          cursor < queue.length &&
          !signal.aborted &&
          generation === this.networkGeneration
        ) {
          const node = queue[cursor++]!;
          const probe = await this.probeNodeHttps(node, signal);
          if (generation !== this.networkGeneration || signal.aborted) return;
          if (probe) {
            this.probes.set(node.id, probe);
            this.probesUpdatedAt = this.now();
          }
        }
      },
    );
    await Promise.all(workers);
  }

  private async probeNodeHttps(
    node: DesktopIceNode,
    signal: AbortSignal,
  ): Promise<RemoteDesktopIceNodeProbe | null> {
    const rtts: number[] = [];
    for (let i = 0; i < HTTPS_PROBE_ATTEMPTS; i++) {
      if (signal.aborted) return null;
      const rtt = await probeHttpsOnce(node.probe.https, this.fetchImpl, signal);
      if (rtt === null) {
        if (i === 0) return null;
        continue;
      }
      if (i > 0) rtts.push(rtt);
    }
    const tlsMs = medianOrMin(rtts);
    if (tlsMs === undefined) return null;
    return { id: node.id, tlsMs };
  }
}

export function reportMobileIceTelemetry(
  apiFetch: MobileIceApiFetch,
  event: DesktopIceTelemetryEvent,
): void {
  if (getActiveSelfHostedRelay() !== null) return;
  const sanitized = sanitizeDesktopIceTelemetry(event);
  if (!sanitized) return;
  void apiFetch(REMOTE_DESKTOP_ICE_TELEMETRY_PATH, {
    method: "POST",
    body: sanitized,
    baseUrl: DEVICE_LINK_API_BASE_URL,
    timeoutMs: REMOTE_DESKTOP_ICE_TELEMETRY_TIMEOUT_MS,
    cache: "no-store",
  }).catch(() => {});
}
