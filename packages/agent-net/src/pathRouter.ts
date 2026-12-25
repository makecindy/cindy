import {
  isPrivateCandidateAddress, isVirtualBridgeInterfaceName, isVpnCandidate, isVpnInterfaceName,
  type DirectConnectBlocker,
  type PathPreference,
  type PeerPathMetrics,
  type PeerRelayVia,
  type RelayRoute,
} from './types.js';

export const STANDBY_INITIAL_MEASURE_MS = 2_000;
export const PATH_RTT_STALE_MS = 120_000;
export const AUTO_RELAY_MIN_DELTA_MS = 25;
export const AUTO_RELAY_MAX_DELTA_MS = 50;
export const AUTO_RELAY_RATIO_MARGIN = 0.25;
export const AUTO_DIRECT_RECOVER_DELTA_MS = 15;
export const AUTO_SWITCH_COOLDOWN_MS = 30_000;
export const AUTO_SWITCH_COOLDOWN_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const;
export const AUTO_SWITCH_STREAK_RESET_MS = 600_000;
export const PEER_AUTO_RELAY_REEVALUATE_COOLDOWN_MS = 30_000;
export const PEER_AUTO_RELAY_STALE_MS = 120_000;
export const AUTO_EMERGENCY_RATIO = 2;
export const AUTO_EMERGENCY_DELTA_MS = 100;
export const AUTO_RELAY_RATIO = 1 + AUTO_RELAY_RATIO_MARGIN;
export const AUTO_RELAY_DELTA_MS = AUTO_RELAY_MIN_DELTA_MS;
export const AUTO_DIRECT_RECOVER_RATIO = 1;
export const PROBES_PER_ROUND = 4;
const REPROBE_BACKOFF_MULTIPLIERS = [1, 2, 4, 6] as const;
export const FALLBACK_REPROBE_MS = 1_000;
export const FALLBACK_STREAK_RESET_MS = 60_000;

export const AUTO_BUSY_BYTES_PER_SEC = 64 * 1024;
export const AUTO_BUSY_WINDOW_MS = 5_000;
export const ACTIVE_RTT_WINDOW_MS = 30_000;
export const STANDBY_RTT_WINDOW_MS = 60_000;
export const AUTO_CONFIRM_MS = 5_000;
export const RETURN_TO_RELAY_WAITS_MS = [30_000, 60_000, 120_000, 300_000, 600_000] as const;
export const RETURN_TO_RELAY_RESET_MS = 120_000;
export const RELAY_LEG_STABLE_MS = 30_000;
export const DIRECT_STALL_RELAY_HOLD_MS = 30_000;
export const DIRECT_STALL_RELAY_HOLD_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const;
export const DIRECT_STALL_STREAK_RESET_MS = 300_000;
const RTT_SAMPLE_MIN_GAP_MS = 1_000;

export function autoRelaySwitchMarginMs(relayRttMs: number): number {
  return Math.min(
    AUTO_RELAY_MAX_DELTA_MS,
    Math.max(AUTO_RELAY_MIN_DELTA_MS, relayRttMs * AUTO_RELAY_RATIO_MARGIN),
  );
}

export function decideAutoPreferRelay(input: {
  currentPreferRelay: boolean;
  directRttMs: number | null;
  relayRttMs: number | null;
  msSinceLastSwitch: number;
  cooldownMs?: number;
}): boolean {
  const { currentPreferRelay, directRttMs, relayRttMs, msSinceLastSwitch } = input;
  const cooldownMs = input.cooldownMs ?? AUTO_SWITCH_COOLDOWN_MS;
  if (directRttMs === null || relayRttMs === null) return currentPreferRelay;
  if (!currentPreferRelay) {
    const severe =
      directRttMs >= relayRttMs * AUTO_EMERGENCY_RATIO &&
      directRttMs - relayRttMs >= AUTO_EMERGENCY_DELTA_MS;
    if (!severe && msSinceLastSwitch < cooldownMs) return false;
    return directRttMs - relayRttMs >= autoRelaySwitchMarginMs(relayRttMs);
  }
  const severe =
    relayRttMs >= directRttMs * AUTO_EMERGENCY_RATIO &&
    relayRttMs - directRttMs >= AUTO_EMERGENCY_DELTA_MS;
  if (!severe && msSinceLastSwitch < cooldownMs) return true;
  return !(directRttMs <= relayRttMs + AUTO_DIRECT_RECOVER_DELTA_MS);
}

export function isPathPreference(value: unknown): value is PathPreference {
  return value === 'auto' || value === 'direct' || value === 'relay';
}

export interface DirectAddress { address: string; port: number }
export interface LocalInterfaceAddress {
  address: string;
  interfaceName?: string;
  netmask?: string;
  subnetMask?: string;
  prefixLength?: number;
  cidr?: string;
}
export interface LocalNetworkInfo {
  interfaces?: readonly (LocalInterfaceAddress | string)[];
  hasRoute?: (address: string) => boolean;
  routeLookup?: (address: string) => boolean;
  hasLocalRoute?: (address: string) => boolean;
  canRoute?: (address: string) => boolean;
  routeExists?: (address: string) => boolean;
  routes?: readonly string[];
  localRoutes?: readonly string[];
  routeTable?: readonly string[];
}
export type LocalNetworkInput = LocalNetworkInfo | readonly (LocalInterfaceAddress | string)[] | ((address: string) => boolean);

interface ParsedSubnet { address: bigint; mask: bigint; v6: boolean; interfaceName: string; vpnInterface: boolean }
interface ParsedRoute { network: bigint; mask: bigint; v6: boolean }
interface ParsedLocalNetwork {
  subnets: ParsedSubnet[];
  routes: ParsedRoute[];
  checkRoute?: (address: string) => boolean;
}

function parseIPv4(value: string): bigint | null {
  const parts = value.trim().split('.');
  if (parts.length !== 4) return null;
  let result = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    result = (result << 8n) | BigInt(octet);
  }
  return result;
}

function parseIPv6(value: string): bigint | null {
  let text = value.trim().toLowerCase();
  if (!text.includes(':')) return null;
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon < 0) return null;
    const ipv4 = parseIPv4(text.slice(lastColon + 1));
    if (ipv4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${((ipv4 >> 16n) & 0xffffn).toString(16)}:${(ipv4 & 0xffffn).toString(16)}`;
  }
  let groups: string[];
  const double = text.indexOf('::');
  if (double >= 0) {
    if (text.indexOf('::', double + 2) >= 0) return null;
    const head = text.slice(0, double);
    const tail = text.slice(double + 2);
    const headParts = head ? head.split(':') : [];
    const tailParts = tail ? tail.split(':') : [];
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 0) return null;
    groups = [...headParts, ...Array.from({ length: missing }, () => '0'), ...tailParts];
  } else {
    groups = text.split(':');
  }
  if (groups.length !== 8) return null;
  let result = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    result = (result << 16n) | BigInt(parseInt(group, 16));
  }
  return result;
}

function parsePrefix(value: string): number | null {
  const trimmed = value.trim().replace(/^\//, '');
  if (!/^\d{1,3}$/.test(trimmed)) return null;
  return Number(trimmed);
}

function ipv4Mask(prefix: number): bigint | null {
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) return null;
  return (0xffffffffn << BigInt(32 - prefix)) & 0xffffffffn;
}

function ipv6Mask(prefix: number): bigint | null {
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 128) return null;
  return ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - prefix)) - 1n);
}

function parseSubnetMask(raw: string, v6: boolean): bigint | null {
  const trimmed = raw.trim();
  if (/^\/?\d{1,3}$/.test(trimmed)) {
    const prefix = Number(trimmed.replace('/', ''));
    return v6 ? ipv6Mask(prefix) : ipv4Mask(prefix);
  }
  const mask = v6 ? parseIPv6(trimmed) : parseIPv4(trimmed);
  return mask === null || mask === 0n ? null : mask;
}

function parseLocalSubnet(item: unknown): ParsedSubnet | null {
  if (!item || typeof item !== 'object') return null;
  const record = item as Record<string, unknown>;
  if (typeof record.address !== 'string') return null;
  const interfaceName = typeof record.interfaceName === 'string' ? record.interfaceName : '';
  if (interfaceName && isVirtualBridgeInterfaceName(interfaceName)) return null;
  const v6 = record.address.includes(':');
  const address = v6 ? parseIPv6(record.address) : parseIPv4(record.address);
  if (address === null) return null;
  let mask: bigint | null = null;
  const prefixSource = typeof record.prefixLength === 'number'
    ? String(record.prefixLength)
    : typeof record.prefixLength === 'string' ? record.prefixLength : null;
  if (prefixSource !== null) {
    const prefix = parsePrefix(prefixSource);
    if (prefix === null) return null;
    mask = v6 ? ipv6Mask(prefix) : ipv4Mask(prefix);
    if (mask === null) return null;
  }
  if (mask === null && typeof record.cidr === 'string') {
    const slash = record.cidr.lastIndexOf('/');
    if (slash >= 0) {
      const prefix = parsePrefix(record.cidr.slice(slash + 1));
      if (prefix === null) return null;
      mask = v6 ? ipv6Mask(prefix) : ipv4Mask(prefix);
      if (mask === null) return null;
    }
  }
  if (mask === null) {
    const rawMask = typeof record.netmask === 'string'
      ? record.netmask
      : typeof record.subnetMask === 'string' ? record.subnetMask
        : typeof record.mask === 'string' ? record.mask : null;
    if (rawMask !== null) mask = parseSubnetMask(rawMask, v6);
  }
  if (mask === null) return null;
  return { address, mask, v6, interfaceName, vpnInterface: interfaceName !== '' && isVpnInterfaceName(interfaceName) };
}

function parseRoute(value: unknown): ParsedRoute | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const slash = trimmed.lastIndexOf('/');
  const addressText = slash >= 0 ? trimmed.slice(0, slash) : trimmed;
  const v6 = addressText.includes(':');
  const address = v6 ? parseIPv6(addressText) : parseIPv4(addressText);
  if (address === null) return null;
  const prefix = slash >= 0 ? parsePrefix(trimmed.slice(slash + 1)) : (v6 ? 128 : 32);
  if (prefix === null) return null;
  const mask = v6 ? ipv6Mask(prefix) : ipv4Mask(prefix);
  if (mask === null) return null;
  return { network: address & mask, mask, v6 };
}

function parseLocalNetwork(input: unknown): ParsedLocalNetwork | null {
  if (input === undefined || input === null) return null;
  if (typeof input === 'function') return { subnets: [], routes: [], checkRoute: input as (address: string) => boolean };
  let interfaces: unknown[] = [];
  let routes: unknown[] = [];
  let checkRoute: ((address: string) => boolean) | undefined;
  if (Array.isArray(input)) {
    interfaces = input;
  } else if (typeof input === 'object') {
    const record = input as Record<string, unknown>;
    if (typeof record.address === 'string') {
      interfaces = [input];
    } else {
      const rawInterfaces = record.interfaces ?? record.localInterfaces ?? record.addresses;
      if (Array.isArray(rawInterfaces)) interfaces = rawInterfaces;
      const rawRoutes = record.routes ?? record.localRoutes ?? record.routeTable;
      if (Array.isArray(rawRoutes)) routes = rawRoutes;
      const candidates = [record.hasRoute, record.routeLookup, record.hasLocalRoute, record.canRoute, record.routeExists, record.canReach];
      checkRoute = candidates.find((item): item is (address: string) => boolean => typeof item === 'function');
    }
  } else {
    return null;
  }
  const subnets = interfaces.map(parseLocalSubnet).filter((item): item is ParsedSubnet => item !== null);
  const parsedRoutes = routes.map(parseRoute).filter((item): item is ParsedRoute => item !== null);
  const hasMaskInfo = (item: unknown): boolean => {
    if (!item || typeof item !== 'object') return false;
    const record = item as Record<string, unknown>;
    return record.netmask !== undefined || record.subnetMask !== undefined || record.mask !== undefined
      || record.prefixLength !== undefined || record.cidr !== undefined;
  };
  const providedNetworkInfo = routes.length > 0 || interfaces.some(hasMaskInfo);
  if (subnets.length === 0 && parsedRoutes.length === 0 && !checkRoute && !providedNetworkInfo) return null;
  return { subnets, routes: parsedRoutes, ...(checkRoute ? { checkRoute } : {}) };
}

function matchesSubnet(address: string, subnets: readonly ParsedSubnet[]): boolean {
  const v6 = address.includes(':');
  const parsed = v6 ? parseIPv6(address) : parseIPv4(address);
  if (parsed === null) return false;
  return subnets.some((subnet) => subnet.v6 === v6 && (parsed & subnet.mask) === (subnet.address & subnet.mask));
}

const IPV4_CGNAT_NETWORK = 0x64400000n;
const IPV4_CGNAT_MASK = 0xffc00000n;
const IPV6_TAILSCALE_PREFIX = 0xfd7a115ca1e0n;

function inExplicitVpnSpace(address: bigint, v6: boolean): boolean {
  return v6
    ? (address >> 80n) === IPV6_TAILSCALE_PREFIX
    : (address & IPV4_CGNAT_MASK) === IPV4_CGNAT_NETWORK;
}

function matchesVpnInterface(address: string, subnets: readonly ParsedSubnet[]): boolean {
  if (!isVpnCandidate(address)) return false;
  const v6 = address.includes(':');
  const parsed = v6 ? parseIPv6(address) : parseIPv4(address);
  if (parsed === null) return false;
  return subnets.some((subnet) => {
    if (!subnet.vpnInterface) return false;
    if (/^tailscale/i.test(subnet.interfaceName)) return true;
    if (subnet.v6 !== v6) return false;
    return inExplicitVpnSpace(subnet.address, v6) && inExplicitVpnSpace(parsed, v6);
  });
}

function hasReachableRoute(address: string, network: ParsedLocalNetwork): boolean {
  if (matchesSubnet(address, network.subnets)) return true;
  if (matchesVpnInterface(address, network.subnets)) return true;
  if (network.routes.length > 0) {
    const v6 = address.includes(':');
    const parsed = v6 ? parseIPv6(address) : parseIPv4(address);
    if (parsed !== null && network.routes.some((route) => route.v6 === v6 && (parsed & route.mask) === route.network)) return true;
  }
  if (network.checkRoute) {
    try {
      if (network.checkRoute(address) === true) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function prioritizeVpn(
  candidates: DirectAddress[],
  localNetwork?: LocalNetworkInput,
  routeCheck?: (address: string) => boolean,
): DirectAddress[] {
  let input = localNetwork;
  if (routeCheck && localNetwork && typeof localNetwork === 'object' && !Array.isArray(localNetwork)) {
    input = { ...(localNetwork as LocalNetworkInfo), hasRoute: routeCheck };
  } else if (routeCheck && !localNetwork) {
    input = { hasRoute: routeCheck };
  } else if (routeCheck && Array.isArray(localNetwork)) {
    input = { interfaces: localNetwork, hasRoute: routeCheck };
  }
  const network = parseLocalNetwork(input);
  if (!network) return [...candidates].sort((a, b) => Number(isVpnCandidate(b.address)) - Number(isVpnCandidate(a.address)));
  const ranked = candidates.map((candidate, index) => {
    if (isVpnCandidate(candidate.address)) {
      return { candidate, index, tier: hasReachableRoute(candidate.address, network) ? 0 : 3 };
    }
    if (isPrivateCandidateAddress(candidate.address) && hasReachableRoute(candidate.address, network)) {
      return { candidate, index, tier: 1 };
    }
    return { candidate, index, tier: 2 };
  });
  ranked.sort((a, b) => a.tier - b.tier || a.index - b.index);
  return ranked.map((item) => item.candidate);
}
const sameAddress = (a: DirectAddress | null, b: DirectAddress | null): boolean =>
  a !== null && b !== null && a.address === b.address && a.port === b.port;

export interface PathRoutePort<R> {
  closed(): boolean;
  path(): 'direct' | 'relay' | null;
  directAddress(): DirectAddress | null;
  activeRttMs(): number | null;
  relayAddress(): R | null;
  probe(address: DirectAddress | R): void;
  measure(address: DirectAddress | R): void;
  setPreferRelay(prefer: boolean): void;
  writeControl(line: string): void;
  onRelayReprobe?(): void;
  localRelayVia?(): RelayRoute['via'] | null;
  onRelayDiagnostics?(info: {
    reason: DirectConnectBlocker;
    peerPublicCandidates: number;
    peerLocalCandidates: number;
    directRttMs: number | null;
    relayRttMs: number | null;
  }): void;
  wireBytes?(): number | null;
  onRouteEvent?(event: PathRouteEvent): void;
}

export type PathRouteEvent =
  | { kind: 'auto-switch'; to: 'direct' | 'relay'; directRttMs: number | null; relayRttMs: number | null }
  | { kind: 'return-to-relay'; attempt: number; offRelayMs: number; directRttMs: number | null; relayRttMs: number | null };

interface RttSample { at: number; rttMs: number; active: boolean; busy: boolean; address: DirectAddress | null }

function isPeerRelayVia(value: unknown): value is PeerRelayVia {
  return value === 'udp' || value === 'websocket' || value === 'webrtc';
}

export class PathRouter<R> {
  private candidates: DirectAddress[] = [];
  private nextCandidate = 0;
  private lastDirectAddress: DirectAddress | null = null;
  private lastObservedPath: 'direct' | 'relay' | null = null;
  private measuredDirectRttMs: number | null = null;
  private measuredDirectAt = 0;
  private measuredRelayRttMs: number | null = null;
  private measuredRelayAt = 0;
  private localPreference: PathPreference = 'auto';
  private peerPreference: PathPreference = 'auto';
  private autoPreferRelay = false;
  private peerAutoPreferRelay = false;
  private peerAutoPreferRelayAt = Number.NEGATIVE_INFINITY;
  private peerReevaluateRequestedAt = Number.NEGATIVE_INFINITY;
  private lastPeerReevaluateMeasureAt = Number.NEGATIVE_INFINITY;
  private pendingPeerReleaseSince: number | null = null;
  private lastAutoSwitchAt = Number.NEGATIVE_INFINITY;
  private autoSwitchStreak = 0;
  private announcedRelayVia: RelayRoute['via'] | null = null;
  private peerRelayVia: PeerRelayVia | null = null;
  private reprobe: ReturnType<typeof setTimeout> | null = null;
  private reprobeStep = 0;
  private lastRelayDegradeProbeAt = Number.NEGATIVE_INFINITY;
  private running = false;
  private reprobing = false;
  private fallbackReprobe: ReturnType<typeof setTimeout> | null = null;
  private fallbackStreak = 0;
  private directSince = Number.NEGATIVE_INFINITY;
  private pathChangePending = false;
  private standbyMeasure: ReturnType<typeof setInterval> | null = null;
  private initialStandbyTimer: ReturnType<typeof setTimeout> | null = null;
  private probeRoundsAttempted = 0;
  private directProbeAnswered = false;
  private relayReprobeTicks = 0;
  private lastReportedBlocker: DirectConnectBlocker | null = null;
  private readonly samples: Record<'direct' | 'relay', RttSample[]> = { direct: [], relay: [] };
  private trafficMark: { at: number; bytes: number } | null = null;
  private busy = false;
  private autoDecided = false;
  private pendingAutoFlip: { preferRelay: boolean; since: number } | null = null;
  private offRelaySince: number | null = null;
  private onRelaySince: number | null = null;
  private returnAttempts = 0;
  private relayLegChangedAt = Number.NEGATIVE_INFINITY;
  private relayUdpStableSince = Number.NEGATIVE_INFINITY;
  private lastRelayDegradeAt = Number.NEGATIVE_INFINITY;
  private directStallUntil = Number.NEGATIVE_INFINITY;
  private directStallStreak = 0;
  private lastDirectStallAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly port: PathRoutePort<R>,
    private readonly reprobeMs: number,
    private readonly now: () => number = () => performance.now(),
    private readonly random: () => number = () => Math.random(),
    private readonly localNetwork?: LocalNetworkInput | (() => LocalNetworkInput | undefined),
  ) {}

  private resolveLocalNetwork(override?: LocalNetworkInput): LocalNetworkInput | undefined {
    if (override !== undefined) return override;
    const source = this.localNetwork;
    if (typeof source === 'function' && source.length === 0) {
      try {
        return (source as () => LocalNetworkInput | undefined)();
      } catch {
        return undefined;
      }
    }
    return source as LocalNetworkInput | undefined;
  }

  start(): void {
    this.running = true;
    this.reprobeStep = 0;
    this.scheduleReprobe();
    const standbyMs = this.reprobeMs * 3;
    this.initialStandbyTimer = setTimeout(() => {
      this.initialStandbyTimer = null;
      this.measureStandbyPath();
    }, Math.min(STANDBY_INITIAL_MEASURE_MS, standbyMs));
    (this.initialStandbyTimer as { unref?: () => void }).unref?.();
    this.standbyMeasure = setInterval(() => this.measureStandbyPath(), standbyMs);
    (this.standbyMeasure as { unref?: () => void }).unref?.();
  }
  stop(): void {
    this.running = false;
    if (this.reprobe) clearTimeout(this.reprobe);
    this.reprobe = null;
    if (this.standbyMeasure) clearInterval(this.standbyMeasure);
    this.standbyMeasure = null;
    if (this.initialStandbyTimer) clearTimeout(this.initialStandbyTimer);
    this.initialStandbyTimer = null;
    this.cancelFallbackReprobe();
  }

  observePath(active: 'direct' | 'relay' | null = this.port.path()): boolean {
    if (active === null || active === this.lastObservedPath) return false;
    const previous = this.lastObservedPath;
    this.lastObservedPath = active;
    this.pathChangePending = true;
    const now = this.now();
    if (active === 'direct') {
      this.cancelFallbackReprobe();
      this.directSince = now;
      const addr = this.port.closed() ? null : this.port.directAddress();
      if (addr) this.lastDirectAddress = addr;
    } else if (previous === 'direct') {
      this.scheduleFallbackReprobe(now);
    }
    return true;
  }

  private scheduleFallbackReprobe(now: number): void {
    if (!this.running || this.reprobing || this.port.closed() || this.effectivePreferRelay() || this.fallbackReprobe) return;
    if (now - this.directSince >= FALLBACK_STREAK_RESET_MS) this.fallbackStreak = 0;
    const delay = Math.min(this.reprobeMs, FALLBACK_REPROBE_MS * 2 ** Math.min(this.fallbackStreak, 16));
    this.fallbackStreak += 1;
    this.fallbackReprobe = setTimeout(() => {
      this.fallbackReprobe = null;
      if (!this.running || this.port.closed() || this.port.path() !== 'relay' || this.effectivePreferRelay()) return;
      const targets = this.pickDirectTargets();
      if (targets.length === 0) return;
      const measureFirst = this.localPreference === 'auto' && this.port.relayAddress() !== null;
      for (const target of targets) {
        if (measureFirst) this.port.measure(target);
        else this.port.probe(target);
      }
      this.scheduleReprobe();
    }, delay);
    (this.fallbackReprobe as { unref?: () => void }).unref?.();
  }

  private cancelFallbackReprobe(): void {
    if (this.fallbackReprobe) clearTimeout(this.fallbackReprobe);
    this.fallbackReprobe = null;
  }

  private scheduleReprobe(): void {
    if (!this.running || this.port.closed()) return;
    if (this.reprobe) clearTimeout(this.reprobe);
    const multiplier = REPROBE_BACKOFF_MULTIPLIERS[Math.min(this.reprobeStep, REPROBE_BACKOFF_MULTIPLIERS.length - 1)];
    const baseDelay = this.reprobeMs * multiplier;
    const delay = this.reprobeStep > 0 ? Math.max(1, Math.round(baseDelay * (0.85 + this.random() * 0.3))) : baseDelay;
    this.reprobe = setTimeout(() => {
      this.reprobe = null;
      if (!this.running || this.port.closed()) return;
      this.reprobing = true;
      try {
        const now = this.now();
        if (now >= this.directStallUntil) this.clearDirectStallHold('switch');
        const probedOnDegrade = this.announceRelayVia();
        const autoSwitchedToDirect = this.localPreference === 'auto' && this.evaluateAutoRoute(true) && !this.effectivePreferRelay();
        const current = this.port.path();
        this.observePath(current);
        if (current === 'direct') {
          this.resetRelayDiagnostics();
          this.reprobeStep = 0;
        } else if (current === 'relay' && !this.effectivePreferRelay() && !probedOnDegrade && !autoSwitchedToDirect && this.candidates.length > 0) {
          this.cancelFallbackReprobe();
          this.probeCandidates();
          this.reprobeStep = Math.min(this.reprobeStep + 1, REPROBE_BACKOFF_MULTIPLIERS.length - 1);
        }
        if (current === 'relay') {
          this.port.onRelayReprobe?.();
          this.relayReprobeTicks += 1;
          this.maybeReportRelayBlocker();
        }
      } finally {
        this.reprobing = false;
      }
      this.keepOnPreferredRelay();
      this.scheduleReprobe();
    }, delay);
    (this.reprobe as { unref?: () => void }).unref?.();
  }

  private keepOnPreferredRelay(): void {
    const now = this.now();
    const current = this.port.path();
    if (!this.effectivePreferRelay() || current === null) {
      this.offRelaySince = null;
      this.onRelaySince = null;
      return;
    }
    if (current === 'relay') {
      this.offRelaySince = null;
      this.onRelaySince ??= now;
      if (now - this.onRelaySince >= RETURN_TO_RELAY_RESET_MS) this.returnAttempts = 0;
      return;
    }
    this.onRelaySince = null;
    if (this.offRelaySince === null) {
      this.offRelaySince = now;
      return;
    }
    const wait = RETURN_TO_RELAY_WAITS_MS[Math.min(this.returnAttempts, RETURN_TO_RELAY_WAITS_MS.length - 1)];
    const offRelayMs = now - this.offRelaySince;
    if (offRelayMs < wait || now - this.relayLegChangedAt < RELAY_LEG_STABLE_MS) return;
    const relay = this.port.relayAddress();
    if (!relay) return;
    this.returnAttempts += 1;
    this.offRelaySince = now;
    const { directRttMs, relayRttMs } = this.pathMetrics('passive');
    this.port.onRouteEvent?.({ kind: 'return-to-relay', attempt: this.returnAttempts, offRelayMs, directRttMs, relayRttMs });
    this.port.probe(relay);
  }

  private onRelayDegradedToWebSocket(): boolean {
    if (this.port.closed()) return false;
    const now = this.now();
    const stableUdp = this.relayUdpStableSince === Number.NEGATIVE_INFINITY
      || now - this.relayUdpStableSince >= RELAY_LEG_STABLE_MS;
    const repeatDegrade = now - this.lastRelayDegradeAt < AUTO_SWITCH_STREAK_RESET_MS;
    const recentAutoSwitch = now - this.lastAutoSwitchAt < AUTO_SWITCH_COOLDOWN_MS;
    this.lastRelayDegradeAt = now;
    this.relayUdpStableSince = Number.NEGATIVE_INFINITY;
    this.reprobeStep = 0;
    if (stableUdp && !repeatDegrade && !recentAutoSwitch) {
      this.lastAutoSwitchAt = Number.NEGATIVE_INFINITY;
      this.autoSwitchStreak = 0;
    }
    if (this.running) this.scheduleReprobe();
    if (this.port.path() !== 'relay') return false;
    if (now - this.lastRelayDegradeProbeAt < this.reprobeMs) return false;
    if (this.effectivePreferRelay()) {
      this.lastRelayDegradeProbeAt = now;
      this.measureStandbyPath();
      return true;
    }
    if (this.candidates.length === 0) return false;
    this.lastRelayDegradeProbeAt = now;
    this.probeCandidates();
    return true;
  }

  appendCandidates(candidates: DirectAddress[]): void {
    if (!candidates.length) return;
    if (this.nextCandidate === 0) this.nextCandidate = this.candidates.length;
    this.candidates.push(...candidates);
  }

  setCandidates(candidates: DirectAddress[], localNetwork?: LocalNetworkInput): void {
    this.candidates = prioritizeVpn(candidates, this.resolveLocalNetwork(localNetwork));
    this.nextCandidate = 0;
    this.probeRoundsAttempted = 0;
    this.directProbeAnswered = false;
    if (candidates.length > 0 && this.lastReportedBlocker === 'no-peer-candidates') {
      this.lastReportedBlocker = null;
    }
    this.reprobeStep = 0;
    if (this.running) this.scheduleReprobe();
    if (this.port.path() !== 'direct' && this.lastDirectAddress && !this.candidates.some((c) => sameAddress(c, this.lastDirectAddress))) {
      this.lastDirectAddress = null;
    }
    if (this.effectivePreferRelay()) this.measureStandbyPath();
    else this.probeCandidates();
  }

  onPeerPreference(message: { pathPreference?: unknown; autoRelay?: unknown; reevaluateAuto?: unknown }): void {
    const hasPref = isPathPreference(message.pathPreference);
    const hasAuto = typeof message.autoRelay === 'boolean';
    const askReevaluate = message.reevaluateAuto === true;
    if (!hasPref && !hasAuto && !askReevaluate) return;
    const now = this.now();
    if (hasPref) {
      this.peerPreference = message.pathPreference as PathPreference;
      if (this.effectivePreferDirect()) this.clearDirectStallHold('none');
    }
    if (hasAuto) {
      this.peerAutoPreferRelay = message.autoRelay as boolean;
      this.peerAutoPreferRelayAt = this.peerAutoPreferRelay ? now : Number.NEGATIVE_INFINITY;
      this.pendingPeerReleaseSince = null;
    }
    if (hasPref || hasAuto) this.applyRoutePreference(true);
    if (askReevaluate && this.localPreference === 'auto' && this.autoPreferRelay && now - this.lastPeerReevaluateMeasureAt >= this.reprobeMs) {
      this.lastPeerReevaluateMeasureAt = now;
      this.measureStandbyPath();
    }
  }

  onPeerRelayVia(message: { relayVia?: unknown }): void {
    if (!isPeerRelayVia(message.relayVia)) return;
    const previous = this.peerRelayVia;
    this.peerRelayVia = message.relayVia;
    const now = this.now();
    if (previous !== message.relayVia) {
      this.relayLegChangedAt = now;
      if (message.relayVia === 'udp') this.relayUdpStableSince = now;
    }
    if (previous === 'udp' && message.relayVia === 'websocket') this.onRelayDegradedToWebSocket();
  }

  announceRelayVia(): boolean {
    if (this.port.closed()) return false;
    const via = this.port.localRelayVia?.() ?? null;
    if (via === null || via === this.announcedRelayVia) return false;
    const previous = this.announcedRelayVia;
    this.announcedRelayVia = via;
    const now = this.now();
    this.relayLegChangedAt = now;
    if (via === 'udp') this.relayUdpStableSince = now;
    this.port.writeControl(`${JSON.stringify({ relayVia: via })}\n`);
    if (previous === 'udp' && via === 'websocket') return this.onRelayDegradedToWebSocket();
    return false;
  }

  private announcePathPreference(reevaluateAuto = false): void {
    if (this.port.closed()) return;
    const payload = reevaluateAuto
      ? { pathPreference: this.localPreference, autoRelay: this.autoPreferRelay, reevaluateAuto: true }
      : { pathPreference: this.localPreference, autoRelay: this.autoPreferRelay };
    this.port.writeControl(`${JSON.stringify(payload)}\n`);
  }

  effectivePreferRelay(): boolean {
    if (this.localPreference !== 'auto') return this.localPreference === 'relay';
    if (this.peerPreference !== 'auto') return this.peerPreference === 'relay';
    return this.now() < this.directStallUntil || this.autoPreferRelay || this.peerAutoPreferRelay;
  }

  onDirectStalled(): boolean {
    if (this.port.closed() || this.port.path() !== 'direct') return false;
    if (this.effectivePreferDirect()) return false;
    const relay = this.port.relayAddress();
    if (!relay) return false;
    const now = this.now();
    if (
      now - this.lastDirectStallAt >= DIRECT_STALL_STREAK_RESET_MS
      || now - this.directSince >= DIRECT_STALL_STREAK_RESET_MS
    ) {
      this.directStallStreak = 0;
    }
    const holdMs = DIRECT_STALL_RELAY_HOLD_BACKOFF_MS[
      Math.min(this.directStallStreak, DIRECT_STALL_RELAY_HOLD_BACKOFF_MS.length - 1)
    ];
    this.directStallStreak = Math.min(this.directStallStreak + 1, DIRECT_STALL_RELAY_HOLD_BACKOFF_MS.length - 1);
    this.lastDirectStallAt = now;
    this.directStallUntil = Math.max(this.directStallUntil, now + holdMs);
    this.cancelFallbackReprobe();
    this.reprobeStep = 0;
    if (this.running) this.scheduleReprobe();
    this.applyRoutePreference(false);
    this.port.probe(relay);
    return true;
  }

  private clearDirectStallHold(apply: 'none' | 'sync' | 'switch'): boolean {
    if (this.directStallUntil <= Number.NEGATIVE_INFINITY) return false;
    this.directStallUntil = Number.NEGATIVE_INFINITY;
    if (apply === 'sync') this.applyRoutePreference(false);
    else if (apply === 'switch') this.applyRoutePreference(true);
    return true;
  }

  effectivePreferDirect(): boolean {
    if (this.localPreference !== 'auto') return this.localPreference === 'direct';
    return this.peerPreference === 'direct';
  }

  private freshRtt(value: number | null, at: number, now: number): number | null {
    return value !== null && now - at <= PATH_RTT_STALE_MS ? value : null;
  }

  private observeTraffic(now: number): void {
    const bytes = this.port.wireBytes?.() ?? null;
    if (bytes === null || !Number.isFinite(bytes)) {
      this.trafficMark = null;
      this.busy = false;
      return;
    }
    const mark = this.trafficMark;
    if (!mark || bytes < mark.bytes || now < mark.at) {
      this.trafficMark = { at: now, bytes };
      return;
    }
    const elapsed = now - mark.at;
    if (elapsed < AUTO_BUSY_WINDOW_MS) return;
    this.busy = ((bytes - mark.bytes) * 1000) / elapsed >= AUTO_BUSY_BYTES_PER_SEC;
    this.trafficMark = { at: now, bytes };
  }

  private recordSample(path: 'direct' | 'relay', rttMs: number, now: number, active: boolean, address: DirectAddress | null): void {
    const list = this.samples[path];
    const busy = active && this.busy;
    const last = list[list.length - 1];
    const sameTarget = last ? (last.address === null ? address === null : sameAddress(last.address, address)) : false;
    if (active && last?.active && sameTarget && now - last.at < RTT_SAMPLE_MIN_GAP_MS) {
      last.rttMs = Math.min(last.rttMs, rttMs);
      last.busy ||= busy;
    } else {
      list.push({ at: now, rttMs, active, busy, address });
    }
    while (list.length > 0 && now - list[0].at > STANDBY_RTT_WINDOW_MS) list.shift();
  }

  private bestIdleRtt(path: 'direct' | 'relay', now: number): number | null {
    let best: number | null = null;
    for (const sample of this.samples[path]) {
      if (sample.busy || now - sample.at > (sample.active ? ACTIVE_RTT_WINDOW_MS : STANDBY_RTT_WINDOW_MS)) continue;
      if (path === 'direct' && !sameAddress(sample.address, this.lastDirectAddress)) continue;
      if (best === null || sample.rttMs < best) best = sample.rttMs;
    }
    return best;
  }

  private decisionRtts(): { directRttMs: number | null; relayRttMs: number | null } {
    const metrics = this.pathMetrics();
    const now = this.now();
    const active = this.port.path();
    const pick = (path: 'direct' | 'relay', shown: number | null): number | null =>
      this.bestIdleRtt(path, now) ?? (path === active && this.busy ? null : shown);
    const directRttMs = pick('direct', metrics.directRttMs);
    const relayRttMs = pick('relay', metrics.relayRttMs);
    if (!this.busy && metrics.directRttMs !== null && metrics.relayRttMs !== null) {
      const current = decideAutoPreferRelay({
        currentPreferRelay: this.autoPreferRelay,
        directRttMs: metrics.directRttMs,
        relayRttMs: metrics.relayRttMs,
        msSinceLastSwitch: Infinity,
      });
      if (current === this.autoPreferRelay) return metrics;
    }
    return { directRttMs, relayRttMs };
  }

  pathMetrics(mode?: 'passive'): PeerPathMetrics {
    const now = this.now();
    const active = this.port.path();
    const activeRtt = this.port.activeRttMs();
    if (mode !== 'passive') this.observePath(active);
    const pathChanged = mode !== 'passive' && active !== null && this.pathChangePending;
    if (pathChanged) this.pathChangePending = false;
    const activeDirectAddress = mode !== 'passive' && active === 'direct' && !this.port.closed() ? this.port.directAddress() : null;
    if (mode !== 'passive' && active !== null) {
      this.observeTraffic(now);
      if (activeRtt !== null) this.recordSample(active, activeRtt, now, true, activeDirectAddress);
    }
    if (active === 'direct') {
      if (mode !== 'passive') {
        const addr = activeDirectAddress;
        if (addr) this.lastDirectAddress = addr;
        if (activeRtt !== null) {
          this.measuredDirectRttMs = activeRtt;
          this.measuredDirectAt = now;
        }
      }
      const relayRttMs = this.freshRtt(this.measuredRelayRttMs, this.measuredRelayAt, now);
      if (pathChanged && relayRttMs === null) this.measureStandbyPath();
      return {
        directRttMs: activeRtt ?? this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now),
        relayRttMs,
        preference: this.localPreference,
        peerRelayVia: this.peerRelayVia,
      };
    }
    if (active === 'relay') {
      if (mode !== 'passive' && activeRtt !== null) {
        this.measuredRelayRttMs = activeRtt;
        this.measuredRelayAt = now;
      }
      const directRttMs = this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now);
      if (pathChanged && this.effectivePreferRelay() && directRttMs === null) this.measureStandbyPath();
      return {
        directRttMs,
        relayRttMs: activeRtt ?? this.freshRtt(this.measuredRelayRttMs, this.measuredRelayAt, now),
        preference: this.localPreference,
        peerRelayVia: this.peerRelayVia,
      };
    }
    return {
      directRttMs: this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now),
      relayRttMs: this.freshRtt(this.measuredRelayRttMs, this.measuredRelayAt, now),
      preference: this.localPreference,
      peerRelayVia: this.peerRelayVia,
    };
  }

  setPathPreference(preference: PathPreference): void {
    if (this.port.closed()) return;
    this.localPreference = preference;
    this.lastAutoSwitchAt = Number.NEGATIVE_INFINITY;
    this.autoSwitchStreak = 0;
    this.pendingAutoFlip = null;
    this.pendingPeerReleaseSince = null;
    this.returnAttempts = 0;
    this.offRelaySince = null;
    this.directStallStreak = 0;
    this.lastDirectStallAt = Number.NEGATIVE_INFINITY;
    this.lastRelayDegradeAt = Number.NEGATIVE_INFINITY;
    this.clearDirectStallHold('none');
    if (preference !== 'auto') {
      this.autoPreferRelay = false;
    } else {
      this.evaluateAutoRoute(false, true);
    }
    this.announcePathPreference();
    this.applyRoutePreference(true);
  }

  onLocalNetworkChanged(): void {
    if (this.port.closed()) return;
    this.lastAutoSwitchAt = Number.NEGATIVE_INFINITY;
    this.autoSwitchStreak = 0;
    this.measuredDirectRttMs = null;
    this.measuredDirectAt = 0;
    this.samples.direct = [];
    this.measuredRelayRttMs = null;
    this.measuredRelayAt = 0;
    this.samples.relay = [];
    this.trafficMark = null;
    this.busy = false;
    this.autoDecided = false;
    this.pendingAutoFlip = null;
    this.pendingPeerReleaseSince = null;
    this.returnAttempts = 0;
    this.offRelaySince = null;
    const keepDirectStallHold =
      this.port.path() === 'direct'
      && this.now() < this.directStallUntil
      && this.effectivePreferRelay();
    if (!keepDirectStallHold) {
      this.directStallStreak = 0;
      this.lastDirectStallAt = Number.NEGATIVE_INFINITY;
      this.clearDirectStallHold('sync');
    }
    this.lastRelayDegradeAt = Number.NEGATIVE_INFINITY;
    this.candidates = prioritizeVpn(this.candidates, this.resolveLocalNetwork());
    this.nextCandidate = 0;
    this.resetRelayDiagnostics();
    this.reprobeStep = 0;
    this.cancelFallbackReprobe();
    this.fallbackStreak = 0;
    if (this.running) this.scheduleReprobe();
    if (keepDirectStallHold) {
      const relay = this.port.relayAddress();
      if (relay) this.port.probe(relay);
    } else if (this.port.path() === 'relay') {
      if (this.effectivePreferRelay()) this.measureStandbyPath();
      else this.probeCandidates();
    }
  }

  onProbeRtt(address: DirectAddress | R, relay: boolean, rttUs: number): void {
    if (this.port.closed()) return;
    const now = this.now();
    const rttMs = Math.max(0.1, rttUs / 1000);
    this.recordSample(relay ? 'relay' : 'direct', rttMs, now, false, relay ? null : address as DirectAddress);
    if (relay) {
      this.measuredRelayRttMs = rttMs;
      this.measuredRelayAt = now;
    } else {
      this.directProbeAnswered = true;
      const direct = address as DirectAddress;
      const existingFresh = this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now);
      const keepExisting =
        this.lastDirectAddress !== null &&
        !sameAddress(this.lastDirectAddress, direct) &&
        existingFresh !== null &&
        now - this.measuredDirectAt < this.reprobeMs &&
        existingFresh < rttMs;
      if (!keepExisting) {
        this.lastDirectAddress = direct;
        this.measuredDirectRttMs = rttMs;
        this.measuredDirectAt = now;
      }
    }
    const autoChanged = this.evaluateAutoRoute(true);
    if (!autoChanged && !relay && this.port.path() === 'relay' && !this.effectivePreferRelay() && this.pendingAutoFlip?.preferRelay !== true) {
      this.port.probe(this.lastDirectAddress ?? (address as DirectAddress));
    }
  }

  private evaluateAutoRoute(applyAndNotify: boolean, immediate = false): boolean {
    if (this.localPreference !== 'auto') return false;
    const { directRttMs, relayRttMs } = this.decisionRtts();
    const now = this.now();
    const cooldownMs = AUTO_SWITCH_COOLDOWN_BACKOFF_MS[Math.min(this.autoSwitchStreak, AUTO_SWITCH_COOLDOWN_BACKOFF_MS.length - 1)];
    const next = decideAutoPreferRelay({
      currentPreferRelay: this.autoPreferRelay,
      directRttMs,
      relayRttMs,
      msSinceLastSwitch: now - this.lastAutoSwitchAt,
      cooldownMs,
    });
    if (next === this.autoPreferRelay) {
      this.pendingAutoFlip = null;
      if (directRttMs !== null && relayRttMs !== null) this.autoDecided = true;
      return this.maybeReevaluatePeerAutoRelay(applyAndNotify, now, directRttMs, relayRttMs);
    }
    this.pendingPeerReleaseSince = null;
    if (this.busy && this.autoDecided && !immediate) {
      this.pendingAutoFlip = null;
      return false;
    }
    if (this.autoDecided && !immediate) {
      const pending = this.pendingAutoFlip;
      if (pending?.preferRelay !== next) {
        this.pendingAutoFlip = { preferRelay: next, since: now };
        return false;
      }
      if (now - pending.since < AUTO_CONFIRM_MS) return false;
    }
    this.pendingAutoFlip = null;
    this.autoDecided = true;
    this.autoPreferRelay = next;
    if (now - this.lastAutoSwitchAt >= AUTO_SWITCH_STREAK_RESET_MS) this.autoSwitchStreak = 0;
    else this.autoSwitchStreak = Math.min(this.autoSwitchStreak + 1, AUTO_SWITCH_COOLDOWN_BACKOFF_MS.length - 1);
    this.lastAutoSwitchAt = now;
    this.port.onRouteEvent?.({ kind: 'auto-switch', to: next ? 'relay' : 'direct', directRttMs, relayRttMs });
    if (applyAndNotify) {
      this.announcePathPreference();
      this.applyRoutePreference(true);
    }
    return true;
  }

  private maybeReevaluatePeerAutoRelay(
    applyAndNotify: boolean,
    now: number,
    directRttMs: number | null,
    relayRttMs: number | null,
  ): boolean {
    if (
      !applyAndNotify
      || this.autoPreferRelay
      || !this.peerAutoPreferRelay
      || this.peerPreference !== 'auto'
      || this.busy
      || now < this.directStallUntil
      || directRttMs === null
      || relayRttMs === null
    ) {
      this.pendingPeerReleaseSince = null;
      return false;
    }
    const directClearlyFaster = relayRttMs - directRttMs >= autoRelaySwitchMarginMs(directRttMs);
    if (!directClearlyFaster) {
      this.pendingPeerReleaseSince = null;
      return false;
    }
    if (now - this.peerReevaluateRequestedAt >= PEER_AUTO_RELAY_REEVALUATE_COOLDOWN_MS) {
      this.peerReevaluateRequestedAt = now;
      this.announcePathPreference(true);
    }
    if (now - this.peerAutoPreferRelayAt < PEER_AUTO_RELAY_STALE_MS) {
      this.pendingPeerReleaseSince = null;
      return false;
    }
    if (this.pendingPeerReleaseSince === null) {
      this.pendingPeerReleaseSince = now;
      return false;
    }
    if (now - this.pendingPeerReleaseSince < AUTO_CONFIRM_MS) return false;
    this.pendingPeerReleaseSince = null;
    this.peerAutoPreferRelay = false;
    this.peerAutoPreferRelayAt = Number.NEGATIVE_INFINITY;
    this.announcePathPreference(true);
    this.applyRoutePreference(true);
    return true;
  }

  private pickDirectTargets(): DirectAddress[] {
    const now = this.now();
    if (this.lastDirectAddress && this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now) === null) {
      this.lastDirectAddress = null;
    }
    const targets: DirectAddress[] = [];
    if (this.lastDirectAddress) targets.push(this.lastDirectAddress);
    const total = this.candidates.length;
    if (total > 0 && targets.length < PROBES_PER_ROUND) {
      let checked = 0;
      while (checked < total && targets.length < PROBES_PER_ROUND) {
        const candidate = this.candidates[this.nextCandidate % total];
        this.nextCandidate = (this.nextCandidate + 1) % total;
        checked++;
        if (!targets.some((item) => sameAddress(item, candidate))) targets.push(candidate);
      }
    }
    return targets;
  }

  private applyRoutePreference(triggerSwitch: boolean): void {
    if (this.port.closed()) return;
    const preferRelay = this.effectivePreferRelay();
    this.port.setPreferRelay(preferRelay);
    if (!triggerSwitch) return;
    const current = this.port.path();
    if (preferRelay && current === 'direct') {
      const relay = this.port.relayAddress();
      if (relay) this.port.probe(relay);
      this.reportRelayBlocker(this.relayPreferenceReason());
    } else if (preferRelay && current === 'relay') {
      this.reportRelayBlocker(this.relayPreferenceReason());
    } else if (!preferRelay && current === 'relay') {
      for (const target of this.pickDirectTargets()) this.port.probe(target);
    }
  }

  private relayPreferenceReason(): DirectConnectBlocker {
    if (this.localPreference === 'relay' || (this.localPreference === 'auto' && this.peerPreference === 'relay')) {
      return 'manual-prefer-relay';
    }
    return 'auto-prefer-relay';
  }

  private resetRelayDiagnostics(): void {
    this.probeRoundsAttempted = 0;
    this.directProbeAnswered = false;
    this.relayReprobeTicks = 0;
    this.lastReportedBlocker = null;
  }

  private reportRelayBlocker(reason: DirectConnectBlocker): void {
    if (!this.port.onRelayDiagnostics || this.port.closed() || this.lastReportedBlocker === reason) return;
    this.lastReportedBlocker = reason;
    let peerPublicCandidates = 0;
    let peerLocalCandidates = 0;
    for (const candidate of this.candidates) {
      if (isPrivateCandidateAddress(candidate.address)) peerLocalCandidates += 1;
      else peerPublicCandidates += 1;
    }
    const { directRttMs, relayRttMs } = this.pathMetrics();
    this.port.onRelayDiagnostics({
      reason,
      peerPublicCandidates,
      peerLocalCandidates,
      directRttMs,
      relayRttMs,
    });
  }

  private maybeReportRelayBlocker(): void {
    if (!this.port.onRelayDiagnostics || this.port.closed() || this.port.path() !== 'relay') return;
    if (this.effectivePreferRelay()) {
      this.reportRelayBlocker(this.relayPreferenceReason());
      return;
    }
    if (this.relayReprobeTicks < 2) return;
    if (this.candidates.length === 0) {
      this.reportRelayBlocker('no-peer-candidates');
    } else if (this.probeRoundsAttempted >= 2 && !this.directProbeAnswered) {
      this.reportRelayBlocker('probes-unanswered');
    }
  }

  private measureStandbyPath(): void {
    if (this.port.closed()) return;
    const current = this.port.path();
    if (current === 'direct') {
      const relay = this.port.relayAddress();
      if (relay) this.port.measure(relay);
    } else if (current === 'relay' && this.effectivePreferRelay()) {
      for (const target of this.pickDirectTargets()) this.port.measure(target);
    }
  }

  probeCandidates(): void {
    if (this.port.closed()) return;
    const count = Math.min(PROBES_PER_ROUND, this.candidates.length);
    if (count > 0) this.probeRoundsAttempted += 1;
    const measureFirst = this.localPreference === 'auto' && this.port.path() === 'relay' && this.port.relayAddress() !== null;
    for (let i = 0; i < count; i++) {
      const target = this.candidates[(this.nextCandidate + i) % this.candidates.length];
      if (measureFirst) this.port.measure(target);
      else this.port.probe(target);
    }
    this.nextCandidate = (this.nextCandidate + count) % Math.max(1, this.candidates.length);
  }
}
