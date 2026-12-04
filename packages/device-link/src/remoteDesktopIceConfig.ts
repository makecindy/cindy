import {
  REMOTE_DESKTOP_ICE_SERVERS,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
} from "./remoteDesktopIce.js";
export { REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS } from "./remoteDesktopIce.js";

export const REMOTE_DESKTOP_ICE_CONFIG_PATH = "/api/device-link/ice-servers";
export function remoteDesktopVideoIcePath(peerDeviceId: string): string {
  return `${REMOTE_DESKTOP_ICE_CONFIG_PATH}?peerDeviceId=${encodeURIComponent(peerDeviceId)}`;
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

/** Counts and fixed outcomes only; never expose URLs, credentials or upstream errors. */
export interface DesktopIceConfigDiagnostic {
  outcome: "configured" | "empty" | "invalid" | "timeout" | "request-failed";
  elapsedMs: number;
  serverCount: number;
  turnUrlCount: number;
  /** TURN URLs by client→relay transport: UDP (default), TCP, TLS (`turns:`). */
  turnUdpUrlCount: number;
  turnTcpUrlCount: number;
  turnTlsUrlCount: number;
  status?: number;
}

const ICE_URL =
  /^(stun|turn|turns):(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?|\[[0-9a-fA-F:]+\]):([0-9]{1,5})(\?transport=(udp|tcp))?$/;

/** Strip unknown fields; only short-lived WebRTC credentials may cross the native bridge. */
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
  // Leave room for cold capture setup, SDP exchange and connection checks.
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

/**
 * Relaxing `relay` -> `all` allows direct fallback after TURN failed; if the
 * selected TURN-only list supplies no `stun:` endpoint, append the fallback
 * STUN list so NATed peers can gather server-reflexive candidates while
 * keeping server-supplied STUN lists free of public STUN.
 */
function iceServersForRoute(
  iceServers: DesktopIceServer[],
  route?: DesktopIceRouteOverride,
): DesktopIceServer[] {
  if (route !== "all" || hasStunUrl(iceServers)) return iceServers;
  return [...iceServers, ...desktopStunServers()];
}

/** A named offer can only use the matching local group. Never reinterpret a
 * flat or invalid response as permission to use a different region's TURN. */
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
    // Inspect only an own numeric status; never read arbitrary error getters/text.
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
    /* Diagnostics must never change connectivity. */
  }
  return config;
}

/** Legacy flat resolver for file transport and old browser clients. */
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

/** One independently authenticated video lookup per media attempt. */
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
