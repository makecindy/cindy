import {
  REMOTE_DESKTOP_ICE_SERVERS,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
} from "./remoteDesktopIce.js";
export { REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS } from "./remoteDesktopIce.js";

export const REMOTE_DESKTOP_ICE_CONFIG_PATH = "/api/device-link/ice-servers";
export const REMOTE_DESKTOP_ICE_NODES_PATH = "/api/device-link/ice-nodes";
export const REMOTE_DESKTOP_ICE_TELEMETRY_PATH = "/api/device-link/ice-telemetry";
export const REMOTE_DESKTOP_ICE_NODES_TIMEOUT_MS = 4_000;
export const REMOTE_DESKTOP_ICE_TELEMETRY_TIMEOUT_MS = 3_000;
export const REMOTE_DESKTOP_MAX_ICE_NODES = 24;
export const REMOTE_DESKTOP_MAX_ICE_NODE_IDS_PER_REQUEST = 2;

export function normalizeDesktopIceNodeIds(
  nodeIds?: readonly string[],
  limit = REMOTE_DESKTOP_MAX_ICE_NODE_IDS_PER_REQUEST,
): string[] {
  if (!Array.isArray(nodeIds) || !nodeIds.length || limit <= 0) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of nodeIds) {
    if (!isDesktopIceRegion(id) || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
    if (unique.length >= limit) break;
  }
  return unique;
}

export function remoteDesktopVideoIcePath(
  peerDeviceId?: string,
  nodeIds?: readonly string[],
): string {
  const params: string[] = [];
  if (typeof peerDeviceId === "string" && peerDeviceId.length > 0) {
    params.push(`peerDeviceId=${encodeURIComponent(peerDeviceId)}`);
  }
  const normalized = normalizeDesktopIceNodeIds(nodeIds);
  if (normalized.length > 0) {
    params.push(`nodeIds=${normalized.join(",")}`);
  }
  return params.length > 0
    ? `${REMOTE_DESKTOP_ICE_CONFIG_PATH}?${params.join("&")}`
    : REMOTE_DESKTOP_ICE_CONFIG_PATH;
}

export function isDesktopIceRegion(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value);
}
export type DesktopIceTransportPolicy = "all" | "relay";
export function isDesktopIceTransportPolicy(
  value: unknown,
): value is DesktopIceTransportPolicy {
  return value === "all" || value === "relay";
}
export type DesktopIceRouteOverride = "all" | "direct" | "relay";
export function isDesktopIceRouteOverride(
  value: unknown,
): value is DesktopIceRouteOverride {
  return value === "all" || value === "direct" || value === "relay";
}
export const REMOTE_DESKTOP_CONNECTION_ROUTES = [
  "auto",
  "direct",
  "relay",
] as const;
export type RemoteDesktopConnectionRoute =
  (typeof REMOTE_DESKTOP_CONNECTION_ROUTES)[number];
export function isRemoteDesktopConnectionRoute(
  value: unknown,
): value is RemoteDesktopConnectionRoute {
  return (
    value === "auto" || value === "direct" || value === "relay"
  );
}
export interface DesktopIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface DesktopIceConfigDiagnostic {
  outcome: "configured" | "empty" | "invalid" | "timeout" | "request-failed";
  elapsedMs: number;
  serverCount: number;
  turnUrlCount: number;
  turnUdpUrlCount: number;
  turnTcpUrlCount: number;
  turnTlsUrlCount: number;
  status?: number;
}

const ICE_URL =
  /^(stun|turn|turns):(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?|\[[0-9a-fA-F:]+\]):([0-9]{1,5})(\?transport=(udp|tcp))?$/;

export function parseDesktopIceConfig(
  value: unknown,
  now = Date.now(),
): DesktopIceServer[] {
  const fail = (): never => {
    throw new Error("INVALID_DESKTOP_ICE_CONFIG");
  };
  if (!value || typeof value !== "object") return fail();
  const v = value as { iceServers?: unknown; expiresAt?: unknown };
  if (!Array.isArray(v.iceServers) || v.iceServers.length > 4) return fail();
  if (v.iceServers.length === 0 && v.expiresAt === null) return [];
  const expires =
    typeof v.expiresAt === "string" ? Date.parse(v.expiresAt) : NaN;
  if (
    !Number.isFinite(expires) ||
    expires <= now + 120_000 ||
    expires > now + 86_400_000
  )
    return fail();
  return v.iceServers.map((server: unknown) => {
    if (!server || typeof server !== "object") return fail();
    const s = server as DesktopIceServer;
    if (!Array.isArray(s.urls) || !s.urls.length || s.urls.length > 4)
      return fail();
    const urls = s.urls.map((url) => {
      if (typeof url !== "string" || url.length > 512) return fail();
      const match = ICE_URL.exec(url);
      if (
        !match ||
        Number(match[2]) < 1 ||
        Number(match[2]) > 65535 ||
        (match[1] === "stun" && match[3]) ||
        (match[1] === "turns" && match[4] !== "tcp")
      )
        return fail();
      try {
        const host = new URL(
          "http://" + url.slice(url.indexOf(":") + 1).split("?")[0],
        ).hostname;
        if (
          !host.startsWith("[") &&
          host
            .split(".")
            .some(
              (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
            )
        )
          return fail();
      } catch {
        return fail();
      }
      return url;
    });
    if (
      !urls.some((url) => /^turns?:/.test(url)) ||
      typeof s.username !== "string" ||
      !s.username.length ||
      s.username.length > 256 ||
      typeof s.credential !== "string" ||
      !s.credential.length ||
      s.credential.length > 256
    )
      return fail();
    return { urls, username: s.username, credential: s.credential };
  });
}

interface DesktopIceGroup {
  region: string;
  iceServers: DesktopIceServer[];
  iceTransportPolicy: DesktopIceTransportPolicy;
}

export type DesktopVideoIceConfig =
  | { kind: "stun" }
  | {
      kind: "flat";
      expiresAt: number;
      iceServers: DesktopIceServer[];
      iceTransportPolicy: DesktopIceTransportPolicy;
    }
  | { kind: "grouped"; expiresAt: number; groups: DesktopIceGroup[] };

export function desktopStunServers(): DesktopIceServer[] {
  return REMOTE_DESKTOP_ICE_SERVERS.map(({ urls }) => ({ urls: [urls] }));
}

function parseDesktopVideoIceConfig(value: unknown): DesktopVideoIceConfig {
  const iceServers = parseDesktopIceConfig(value);
  const { expiresAt, iceServerGroups, iceTransportPolicy } = value as {
    expiresAt: string | null;
    iceServerGroups?: unknown;
    iceTransportPolicy?: unknown;
  };
  if (
    iceTransportPolicy !== undefined &&
    !isDesktopIceTransportPolicy(iceTransportPolicy)
  ) {
    throw new Error("INVALID_DESKTOP_ICE_CONFIG");
  }
  if (expiresAt === null && iceTransportPolicy === "relay") {
    throw new Error("INVALID_DESKTOP_ICE_CONFIG");
  }
  const topPolicy: DesktopIceTransportPolicy = iceTransportPolicy ?? "all";
  if (iceServerGroups === undefined) {
    return expiresAt === null
      ? { kind: "stun" }
      : {
          kind: "flat",
          expiresAt: Date.parse(expiresAt),
          iceServers,
          iceTransportPolicy: topPolicy,
        };
  }
  const fail = (): never => {
    throw new Error("INVALID_DESKTOP_ICE_GROUPS");
  };
  if (
    expiresAt === null ||
    !Array.isArray(iceServerGroups) ||
    iceServerGroups.length < 1 ||
    iceServerGroups.length > 2
  )
    return fail();
  const used = new Set<number>();
  const regions = new Set<string>();
  const groups = iceServerGroups.map((group: unknown): DesktopIceGroup => {
    if (
      !group ||
      typeof group !== "object" ||
      !("region" in group) ||
      !("indexes" in group) ||
      !isDesktopIceRegion(group.region) ||
      regions.has(group.region) ||
      !Array.isArray(group.indexes) ||
      !group.indexes.length ||
      group.indexes.length > iceServers.length
    )
      return fail();
    const rawPolicy = (group as { iceTransportPolicy?: unknown })
      .iceTransportPolicy;
    if (rawPolicy !== undefined && !isDesktopIceTransportPolicy(rawPolicy))
      return fail();
    regions.add(group.region);
    return {
      region: group.region,
      iceTransportPolicy: rawPolicy ?? topPolicy,
      iceServers: group.indexes.map((index: unknown) => {
        if (
          typeof index !== "number" ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= iceServers.length ||
          used.has(index)
        )
          return fail();
        used.add(index);
        return iceServers[index]!;
      }),
    };
  });
  if (used.size !== iceServers.length) return fail();
  return { kind: "grouped", expiresAt: Date.parse(expiresAt), groups };
}

export function desktopVideoIceIsFresh(config: DesktopVideoIceConfig): boolean {
  return config.kind === "stun" || config.expiresAt > Date.now() + 120_000;
}

function hasStunUrl(iceServers: DesktopIceServer[]): boolean {
  return iceServers.some((server) =>
    server.urls.some((url) => url.startsWith("stun:")),
  );
}

function iceServersForRoute(
  iceServers: DesktopIceServer[],
  route?: DesktopIceRouteOverride,
): DesktopIceServer[] {
  if (route !== "all" || hasStunUrl(iceServers)) return iceServers;
  return [...iceServers, ...desktopStunServers()];
}

export function selectDesktopAnswerIce(
  config: DesktopVideoIceConfig,
  region?: string,
  route?: DesktopIceRouteOverride,
) {
  if (route === "direct") {
    return {
      kind: "direct",
      iceServers: desktopStunServers(),
      iceTransportPolicy: "all" as DesktopIceTransportPolicy,
      hasTurn: false,
    } as const;
  }
  if (desktopVideoIceIsFresh(config)) {
    if (config.kind === "grouped") {
      const group =
        region === undefined
          ? config.groups[0]
          : config.groups.find((group) => group.region === region);
      if (group)
        return {
          kind: "grouped",
          iceServers: iceServersForRoute(group.iceServers, route),
          iceTransportPolicy: (
            route === "relay"
              ? "relay"
              : route === "all"
                ? "all"
                : group.iceTransportPolicy
          ) as DesktopIceTransportPolicy,
          hasTurn: true,
        } as const;
    } else if (
      config.kind === "flat" &&
      region === undefined &&
      config.iceServers.length
    ) {
      return {
        kind: "flat",
        iceServers: iceServersForRoute(config.iceServers, route),
        iceTransportPolicy: (
          route === "relay"
            ? "relay"
            : route === "all"
              ? "all"
              : config.iceTransportPolicy
        ) as DesktopIceTransportPolicy,
        hasTurn: true,
      } as const;
    }
  }
  return {
    kind: region === undefined ? "stun" : "region-unavailable",
    iceServers: desktopStunServers(),
    iceTransportPolicy: "all" as DesktopIceTransportPolicy,
    hasTurn: false,
  } as const;
}

async function resolve<T>(
  fetchConfig: () => Promise<unknown>,
  parse: (value: unknown) => T,
  countServers: (value: T) => DesktopIceServer[],
  fallback: T,
  diagnostic?: (result: DesktopIceConfigDiagnostic) => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = performance.now();
  let outcome: DesktopIceConfigDiagnostic["outcome"] = "request-failed";
  let status: number | undefined;
  let config = fallback;
  let validating = false;
  try {
    const value = await Promise.race([
      Promise.resolve().then(fetchConfig),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          outcome = "timeout";
          reject(new Error("ICE_CONFIG_TIMEOUT"));
        }, REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS);
      }),
    ]);
    validating = true;
    config = parse(value);
    outcome = countServers(config).length ? "configured" : "empty";
  } catch (error) {
    if (validating) outcome = "invalid";
    if (error && typeof error === "object") {
      const value = Object.getOwnPropertyDescriptor(error, "status")?.value;
      if (Number.isInteger(value) && value >= 400 && value <= 599)
        status = value;
    }
  } finally {
    clearTimeout(timer);
  }
  const parsedServers = countServers(config);
  const servers = parsedServers.length ? parsedServers : desktopStunServers();
  try {
    const turnUrls = servers
      .flatMap((server) => server.urls)
      .filter((url) => /^turns?:/.test(url));
    diagnostic?.({
      outcome,
      elapsedMs: Math.max(0, Math.round(performance.now() - started)),
      serverCount: servers.length,
      turnUrlCount: turnUrls.length,
      turnUdpUrlCount: turnUrls.filter(
        (url) => url.startsWith("turn:") && !url.endsWith("?transport=tcp"),
      ).length,
      turnTcpUrlCount: turnUrls.filter(
        (url) => url.startsWith("turn:") && url.endsWith("?transport=tcp"),
      ).length,
      turnTlsUrlCount: turnUrls.filter((url) => url.startsWith("turns:"))
        .length,
      ...(status === undefined ? {} : { status }),
    });
  } catch {
  }
  return config;
}

export async function resolveDesktopIceServers(
  fetchConfig: () => Promise<unknown>,
  diagnostic?: (result: DesktopIceConfigDiagnostic) => void,
): Promise<DesktopIceServer[]> {
  const servers = await resolve(
    fetchConfig,
    parseDesktopIceConfig,
    (servers) => servers,
    [],
    diagnostic,
  );
  return servers.length ? servers : desktopStunServers();
}

export function resolveDesktopVideoIceConfig(
  fetchConfig: () => Promise<unknown>,
  diagnostic?: (result: DesktopIceConfigDiagnostic) => void,
): Promise<DesktopVideoIceConfig> {
  return resolve(
    fetchConfig,
    parseDesktopVideoIceConfig,
    (config) => {
      if (config.kind === "grouped")
        return config.groups.flatMap((group) => group.iceServers);
      return config.kind === "flat" ? config.iceServers : [];
    },
    { kind: "stun" },
    diagnostic,
  );
}

export type DesktopIceNodeTransport = "udp" | "tcp" | "tls";
export type DesktopIceNodeStatus = "healthy" | "degraded";
export interface DesktopIceNodeProbeEndpoints {
  stun: string;
  udpEcho?: string;
  https: string;
}
export interface DesktopIceNode {
  id: string;
  probe: DesktopIceNodeProbeEndpoints;
  transports: DesktopIceNodeTransport[];
  status: DesktopIceNodeStatus;
  loadPenaltyMs: number;
}
export interface DesktopIceNodeCatalog {
  version: 1;
  ttlSec: number;
  nodes: DesktopIceNode[];
}

const ALLOWED_ICE_PROBE_HOST_SUFFIXES = [
  ".cindy.app",
  ".cindy.com.cn",
  ".turn.cloudflare.com",
] as const;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ICE_NODE_TRANSPORTS = new Set<DesktopIceNodeTransport>(["udp", "tcp", "tls"]);

export function isAllowedDesktopIceProbeHost(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 4 || value.length > 253)
    return false;
  const host = value.toLowerCase();
  if (
    host.includes(":") ||
    host.startsWith(".") ||
    host.endsWith(".") ||
    /^\d+(?:\.\d+){3}$/.test(host)
  )
    return false;
  const labels = host.split(".");
  if (labels.some((label) => !DNS_LABEL.test(label))) return false;
  return ALLOWED_ICE_PROBE_HOST_SUFFIXES.some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length,
  );
}

export function parseDesktopIceHostPort(
  value: unknown,
): { host: string; port: number } | null {
  if (typeof value !== "string" || value.length > 260) return null;
  const sep = value.lastIndexOf(":");
  if (sep <= 0 || sep === value.length - 1 || value.indexOf(":") !== sep)
    return null;
  const host = value.slice(0, sep).toLowerCase();
  const portRaw = value.slice(sep + 1);
  if (!/^[0-9]{1,5}$/.test(portRaw)) return null;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!isAllowedDesktopIceProbeHost(host)) return null;
  return { host, port };
}

function parseDesktopIceProbeHttps(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 300) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/probe"
  )
    return null;
  const host = parsed.hostname.toLowerCase();
  if (!isAllowedDesktopIceProbeHost(host)) return null;
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return parsed.toString();
}

export function parseDesktopIceNodes(value: unknown): DesktopIceNodeCatalog {
  const fail = (): never => {
    throw new Error("INVALID_DESKTOP_ICE_NODES");
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const v = value as Record<string, unknown>;
  if (v.version !== 1) return fail();
  if (
    typeof v.ttlSec !== "number" ||
    !Number.isFinite(v.ttlSec) ||
    v.ttlSec <= 0
  )
    return fail();
  if (
    !Array.isArray(v.nodes) ||
    v.nodes.length > REMOTE_DESKTOP_MAX_ICE_NODES
  )
    return fail();
  const seen = new Set<string>();
  const nodes = v.nodes.map((entry): DesktopIceNode => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return fail();
    const item = entry as Record<string, unknown>;
    if (!isDesktopIceRegion(item.id) || seen.has(item.id)) return fail();
    seen.add(item.id);
    if (
      !item.probe ||
      typeof item.probe !== "object" ||
      Array.isArray(item.probe)
    )
      return fail();
    const probe = item.probe as Record<string, unknown>;
    const stun = parseDesktopIceHostPort(probe.stun);
    const https = parseDesktopIceProbeHttps(probe.https);
    const udpEcho =
      probe.udpEcho === undefined
        ? null
        : parseDesktopIceHostPort(probe.udpEcho);
    if (!stun || !https || (probe.udpEcho !== undefined && !udpEcho))
      return fail();
    if (
      !Array.isArray(item.transports) ||
      item.transports.length === 0 ||
      item.transports.length > 3
    )
      return fail();
    const transportSet = new Set<DesktopIceNodeTransport>();
    for (const transport of item.transports) {
      if (
        typeof transport !== "string" ||
        !ICE_NODE_TRANSPORTS.has(transport as DesktopIceNodeTransport) ||
        transportSet.has(transport as DesktopIceNodeTransport)
      )
        return fail();
      transportSet.add(transport as DesktopIceNodeTransport);
    }
    if (item.status !== "healthy" && item.status !== "degraded") return fail();
    if (
      typeof item.loadPenaltyMs !== "number" ||
      !Number.isInteger(item.loadPenaltyMs) ||
      item.loadPenaltyMs < 0 ||
      item.loadPenaltyMs > 500
    )
      return fail();
    return {
      id: item.id,
      probe: {
        stun: `${stun.host}:${stun.port}`,
        ...(udpEcho ? { udpEcho: `${udpEcho.host}:${udpEcho.port}` } : {}),
        https,
      },
      transports: [...transportSet],
      status: item.status,
      loadPenaltyMs: item.loadPenaltyMs,
    };
  });
  return {
    version: 1,
    ttlSec: Math.min(600, Math.max(60, Math.round(v.ttlSec))),
    nodes,
  };
}

export async function resolveDesktopIceNodes(
  fetchNodes: () => Promise<unknown>,
  timeoutMs = REMOTE_DESKTOP_ICE_NODES_TIMEOUT_MS,
): Promise<DesktopIceNodeCatalog | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      Promise.resolve().then(fetchNodes),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("ICE_NODES_TIMEOUT")),
          timeoutMs,
        );
      }),
    ]);
    return parseDesktopIceNodes(value);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type DesktopIceTelemetryEventName =
  | "attempt-failed"
  | "connected"
  | "rerouted"
  | "session-ended";
export type DesktopIceTelemetryPlatform = "desktop" | "ios" | "android" | "web";
export type DesktopIceTelemetryKind = "host" | "srflx" | "prflx" | "relay" | "none";
export type DesktopIceTelemetryFailReason =
  | "connect-timeout"
  | "transport"
  | "region-unavailable";
export type DesktopIceTelemetrySwitchReason =
  | "loss"
  | "rtt"
  | "fps"
  | "manual";

export interface DesktopIceTelemetryEvent {
  v: 1;
  event: DesktopIceTelemetryEventName;
  platform: DesktopIceTelemetryPlatform;
  routePref: RemoteDesktopConnectionRoute;
  nodeId: string | null;
  selectedKind: DesktopIceTelemetryKind;
  transport: DesktopIceNodeTransport | null;
  connectMs: number | null;
  durationSec: number | null;
  estRttMs: number | null;
  p50RttMs: number | null;
  p95RttMs: number | null;
  lossPct: number | null;
  failReason: DesktopIceTelemetryFailReason | null;
  switchReason: DesktopIceTelemetrySwitchReason | null;
  prevNodeId: string | null;
  proxiedHint: boolean;
}

const TELEMETRY_EVENTS = new Set<DesktopIceTelemetryEventName>([
  "attempt-failed",
  "connected",
  "rerouted",
  "session-ended",
]);
const TELEMETRY_PLATFORMS = new Set<DesktopIceTelemetryPlatform>([
  "desktop",
  "ios",
  "android",
  "web",
]);
const TELEMETRY_KINDS = new Set<DesktopIceTelemetryKind>([
  "host",
  "srflx",
  "prflx",
  "relay",
  "none",
]);
const TELEMETRY_FAIL_REASONS = new Set<DesktopIceTelemetryFailReason>([
  "connect-timeout",
  "transport",
  "region-unavailable",
]);
const TELEMETRY_SWITCH_REASONS = new Set<DesktopIceTelemetrySwitchReason>([
  "loss",
  "rtt",
  "fps",
  "manual",
]);

function clampMetric(value: unknown, max: number, round = true): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return null;
  const clamped = Math.min(max, value);
  return round ? Math.round(clamped) : Math.round(clamped * 10) / 10;
}

export function sanitizeDesktopIceTelemetry(
  value: unknown,
): DesktopIceTelemetryEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    v.v !== 1 ||
    !TELEMETRY_EVENTS.has(v.event as DesktopIceTelemetryEventName) ||
    !TELEMETRY_PLATFORMS.has(v.platform as DesktopIceTelemetryPlatform) ||
    !isRemoteDesktopConnectionRoute(v.routePref)
  )
    return null;
  return {
    v: 1,
    event: v.event as DesktopIceTelemetryEventName,
    platform: v.platform as DesktopIceTelemetryPlatform,
    routePref: v.routePref,
    nodeId: isDesktopIceRegion(v.nodeId) ? v.nodeId : null,
    selectedKind: TELEMETRY_KINDS.has(v.selectedKind as DesktopIceTelemetryKind)
      ? (v.selectedKind as DesktopIceTelemetryKind)
      : "none",
    transport: ICE_NODE_TRANSPORTS.has(v.transport as DesktopIceNodeTransport)
      ? (v.transport as DesktopIceNodeTransport)
      : null,
    connectMs: clampMetric(v.connectMs, 600_000),
    durationSec: clampMetric(v.durationSec, 86_400 * 7),
    estRttMs: clampMetric(v.estRttMs, 10_000),
    p50RttMs: clampMetric(v.p50RttMs, 10_000),
    p95RttMs: clampMetric(v.p95RttMs, 10_000),
    lossPct: clampMetric(v.lossPct, 100, false),
    failReason: TELEMETRY_FAIL_REASONS.has(
      v.failReason as DesktopIceTelemetryFailReason,
    )
      ? (v.failReason as DesktopIceTelemetryFailReason)
      : null,
    switchReason: TELEMETRY_SWITCH_REASONS.has(
      v.switchReason as DesktopIceTelemetrySwitchReason,
    )
      ? (v.switchReason as DesktopIceTelemetrySwitchReason)
      : null,
    prevNodeId: isDesktopIceRegion(v.prevNodeId) ? v.prevNodeId : null,
    proxiedHint: v.proxiedHint === true,
  };
}
