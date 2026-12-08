import type { DesktopIceNodeCatalog, DesktopIceTransportPolicy } from "./remoteDesktopIceConfig.js";
import type {
  RemoteDesktopIceNodeProbe,
  RemoteDesktopIceProbeReport,
} from "./remoteDesktop.js";

export const DESKTOP_ICE_HOST_PROBE_MAX_AGE_MS = 300_000;
export const DESKTOP_ICE_DEGRADED_PENALTY_MS = 120;
export const DESKTOP_ICE_TLS_FALLBACK_PENALTY_MS = 45;
export const DESKTOP_ICE_AUTO_DIRECT_UDP_RTT_MS = 40;
export const DESKTOP_ICE_AUTO_DIRECT_HTTPS_RTT_MS = 60;
export const DESKTOP_ICE_MAX_RANKED_CANDIDATES = 3;

const FAILURE_COOLDOWNS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const FAILURE_PENALTIES_MS = [1_000, 2_000, 4_000] as const;
const DIRECT_FAILURE_KEY = "__direct__";

interface FailureEntry {
  count: number;
  until: number;
}

export class DesktopIceFailureBackoff {
  private readonly entries = new Map<string, FailureEntry>();

  recordFailure(nodeId: string, now = Date.now()): void {
    const existing = this.entries.get(nodeId);
    const activeCount = existing && existing.until > now ? existing.count : 0;
    const count = activeCount + 1;
    const tier = Math.min(count - 1, FAILURE_COOLDOWNS_MS.length - 1);
    this.entries.set(nodeId, {
      count,
      until: now + FAILURE_COOLDOWNS_MS[tier]!,
    });
  }

  recordDirectDegraded(now = Date.now()): void {
    this.recordFailure(DIRECT_FAILURE_KEY, now);
  }

  isDirectDegraded(now = Date.now()): boolean {
    return this.penaltyMs(DIRECT_FAILURE_KEY, now) > 0;
  }

  penaltyMs(nodeId: string, now = Date.now()): number {
    const entry = this.entries.get(nodeId);
    if (!entry) return 0;
    if (entry.until <= now) {
      this.entries.delete(nodeId);
      return 0;
    }
    const tier = Math.min(entry.count - 1, FAILURE_PENALTIES_MS.length - 1);
    return FAILURE_PENALTIES_MS[tier]!;
  }

  isPenalized(nodeId: string, now = Date.now()): boolean {
    return this.penaltyMs(nodeId, now) > 0;
  }

  clearNodePenalties(): void {
    const direct = this.entries.get(DIRECT_FAILURE_KEY);
    this.entries.clear();
    if (direct) this.entries.set(DIRECT_FAILURE_KEY, direct);
  }

  resetForNetworkChange(): void {
    this.entries.clear();
  }
}

export function computeDesktopIceLegCost(
  probe: RemoteDesktopIceNodeProbe | undefined,
  httpsOnly: boolean,
): number {
  if (!probe) return Number.POSITIVE_INFINITY;
  const loss = probe.udpLoss ?? 0;
  if (
    probe.udpMs !== undefined &&
    loss < 100 &&
    probe.bigUdpOk !== false
  ) {
    return probe.udpMs + 8 * loss + 2 * (probe.udpJitterMs ?? 0);
  }
  if (probe.tlsMs !== undefined) {
    return httpsOnly
      ? probe.tlsMs
      : probe.tlsMs + DESKTOP_ICE_TLS_FALLBACK_PENALTY_MS;
  }
  return Number.POSITIVE_INFINITY;
}

export function extractDesktopIceProbeRttMs(
  probe: RemoteDesktopIceNodeProbe | undefined,
): number | null {
  if (!probe) return null;
  if (
    probe.udpMs !== undefined &&
    (probe.udpLoss ?? 0) < 100 &&
    probe.bigUdpOk !== false
  ) {
    return probe.udpMs;
  }
  return probe.tlsMs ?? null;
}

export interface RankedDesktopIceNode {
  id: string;
  score: number;
  baseScore: number;
  viewerCost: number;
  hostCost: number | null;
  loadPenaltyMs: number;
  degradedPenaltyMs: number;
  localFailPenaltyMs: number;
  zeroObservedLoss: boolean;
  viewerProbe?: RemoteDesktopIceNodeProbe;
  hostProbe?: RemoteDesktopIceNodeProbe;
}

export interface RankDesktopIceNodesInput {
  catalog: DesktopIceNodeCatalog;
  viewerProbes: readonly RemoteDesktopIceNodeProbe[];
  viewerHttpsOnly: boolean;
  hostProbes?: RemoteDesktopIceProbeReport | null;
  backoff?: DesktopIceFailureBackoff;
  knownLanDirect?: boolean;
  now?: number;
  maxCandidates?: number;
}

export interface RankDesktopIceNodesResult {
  ranked: RankedDesktopIceNode[];
  candidateIds: string[];
  bestScore: number | null;
  initialAutoRoute: DesktopIceTransportPolicy;
  usedHostProbes: boolean;
  clearedBackoff: boolean;
}

function isHostReportUsable(
  hostProbes: RemoteDesktopIceProbeReport | null | undefined,
): hostProbes is RemoteDesktopIceProbeReport {
  return (
    hostProbes !== null &&
    hostProbes !== undefined &&
    hostProbes.ageMs <= DESKTOP_ICE_HOST_PROBE_MAX_AGE_MS &&
    hostProbes.nodes.length > 0
  );
}

export function rankDesktopIceNodes(
  input: RankDesktopIceNodesInput,
): RankDesktopIceNodesResult {
  const now = input.now ?? Date.now();
  const maxCandidates = input.maxCandidates ?? DESKTOP_ICE_MAX_RANKED_CANDIDATES;
  const viewerMap = new Map<string, RemoteDesktopIceNodeProbe>();
  for (const probe of input.viewerProbes) viewerMap.set(probe.id, probe);

  const hostProbes = isHostReportUsable(input.hostProbes)
    ? input.hostProbes
    : null;
  const hostMap = new Map<string, RemoteDesktopIceNodeProbe>();
  if (hostProbes) {
    for (const probe of hostProbes.nodes) hostMap.set(probe.id, probe);
  }

  const scoreAll = (includeHost: boolean, useBackoff: boolean): RankedDesktopIceNode[] => {
    const items: RankedDesktopIceNode[] = [];
    for (const node of input.catalog.nodes) {
      const viewerProbe = viewerMap.get(node.id);
      const viewerCost = computeDesktopIceLegCost(
        viewerProbe,
        input.viewerHttpsOnly,
      );
      if (!Number.isFinite(viewerCost)) continue;
      let hostProbe: RemoteDesktopIceNodeProbe | undefined;
      let hostCost: number | null = null;
      if (includeHost) {
        hostProbe = hostMap.get(node.id);
        const computedHostCost = computeDesktopIceLegCost(hostProbe, false);
        if (!Number.isFinite(computedHostCost)) continue;
        hostCost = computedHostCost;
      }
      const degradedPenaltyMs =
        node.status === "degraded" ? DESKTOP_ICE_DEGRADED_PENALTY_MS : 0;
      const baseScore =
        viewerCost + (hostCost ?? 0) + node.loadPenaltyMs + degradedPenaltyMs;
      const localFailPenaltyMs =
        useBackoff && input.backoff ? input.backoff.penaltyMs(node.id, now) : 0;
      const viewerZeroLoss =
        viewerProbe?.udpLoss === undefined || viewerProbe.udpLoss === 0;
      const hostZeroLoss =
        !includeHost ||
        hostProbe?.udpLoss === undefined ||
        hostProbe.udpLoss === 0;
      items.push({
        id: node.id,
        score: baseScore + localFailPenaltyMs,
        baseScore,
        viewerCost,
        hostCost,
        loadPenaltyMs: node.loadPenaltyMs,
        degradedPenaltyMs,
        localFailPenaltyMs,
        zeroObservedLoss: viewerZeroLoss && hostZeroLoss,
        viewerProbe,
        hostProbe,
      });
    }
    items.sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));
    return items;
  };

  let usedHostProbes = hostProbes !== null;
  let ranked = scoreAll(usedHostProbes, true);
  if (usedHostProbes && ranked.length === 0) {
    usedHostProbes = false;
    ranked = scoreAll(false, true);
  }

  let clearedBackoff = false;
  if (
    ranked.length > 0 &&
    input.backoff &&
    ranked.every((item) => item.localFailPenaltyMs > 0)
  ) {
    input.backoff.clearNodePenalties();
    clearedBackoff = true;
    ranked = scoreAll(usedHostProbes, false);
  }

  const best = ranked[0];
  let initialAutoRoute: DesktopIceTransportPolicy = "relay";
  if (input.backoff?.isDirectDegraded(now)) {
    initialAutoRoute = "relay";
  } else if (input.knownLanDirect) {
    initialAutoRoute = "all";
  } else if (best && usedHostProbes) {
    const rttV = extractDesktopIceProbeRttMs(best.viewerProbe);
    const rttH = extractDesktopIceProbeRttMs(best.hostProbe);
    const threshold = input.viewerHttpsOnly
      ? DESKTOP_ICE_AUTO_DIRECT_HTTPS_RTT_MS
      : DESKTOP_ICE_AUTO_DIRECT_UDP_RTT_MS;
    if (rttV !== null && rttH !== null && rttV + rttH < threshold) {
      initialAutoRoute = "all";
    }
  }

  return {
    ranked,
    candidateIds: ranked.slice(0, maxCandidates).map((item) => item.id),
    bestScore: best ? best.score : null,
    initialAutoRoute,
    usedHostProbes,
    clearedBackoff,
  };
}
