export const WOL_WAKE_CHANNEL = 'device-link:wol:wake:v1';
export const WOL_PROTOCOL_VERSION = 1;
export const WOL_DEFAULT_PORT = 9 as const;
export const WOL_ALLOWED_PORTS = [7, 9] as const;
export const WOL_WAKE_TIMEOUT_MS = 15_000;
export const WOL_PROBE_TIMEOUT_MS = 6_000;
export const WOL_MAGIC_PACKET_BYTES = 102;
export const WOL_MAX_INTERFACES_PER_DEVICE = 8;

export const WOL_RATE_LIMIT_TARGET_COOLDOWN_MS = 10_000;
export const WOL_RATE_LIMIT_TARGET_WINDOW_MS = 300_000;
export const WOL_RATE_LIMIT_TARGET_MAX_IN_WINDOW = 5;
export const WOL_RATE_LIMIT_CONTROLLER_WINDOW_MS = 300_000;
export const WOL_RATE_LIMIT_CONTROLLER_MAX_IN_WINDOW = 10;
export const WOL_POWER_COOLDOWN_MS = 30_000;

export type WolPort = (typeof WOL_ALLOWED_PORTS)[number];
export type WolPowerAction = 'sleep' | 'restart' | 'shutdown';
export const WOL_LEGACY_POWER_ACTIONS: readonly WolPowerAction[] = ['sleep', 'restart'];
export const WOL_ALL_POWER_ACTIONS: readonly WolPowerAction[] = ['sleep', 'restart', 'shutdown'];

export function isWolPowerAction(value: unknown): value is WolPowerAction {
  return value === 'sleep' || value === 'restart' || value === 'shutdown';
}

export function resolveSupportedWolPowerActions(
  remotePowerEnabled: boolean,
  supported?: readonly WolPowerAction[],
): WolPowerAction[] {
  if (!remotePowerEnabled) return [];
  if (!supported) return [...WOL_LEGACY_POWER_ACTIONS];
  const deduped: WolPowerAction[] = [];
  for (const action of supported) {
    if (isWolPowerAction(action) && !deduped.includes(action)) {
      deduped.push(action);
    }
  }
  return deduped;
}

export interface WolInterfaceTarget {
  mac: string;
  broadcastAddress: string;
  subnetCidr: string;
}

export interface WolWakeableTargetSummary {
  deviceId: string;
  subnetCidrs: string[];
  updatedAt: number;
}

export type WolRequest =
  | { op: 'profile' }
  | { op: 'probe' }
  | { op: 'wake'; targetDeviceId: string; port?: WolPort }
  | { op: 'power'; action: WolPowerAction };

export interface WolProfileReply {
  version: number;
  interfaces: WolInterfaceTarget[];
  remotePowerEnabled: boolean;
  supportedPowerActions?: WolPowerAction[];
}

export interface WolProbeReply {
  version: number;
  selfSubnets: string[];
  wakeableTargets: WolWakeableTargetSummary[];
  remotePowerEnabled: boolean;
  supportedPowerActions?: WolPowerAction[];
}

export interface WolWakeReply {
  version: number;
  targetDeviceId: string;
  proxyDeviceId: string;
  alreadyOnline: boolean;
  packetsSent: number;
  port: WolPort;
  subnetCidrs: string[];
  sentAt: number;
}

export interface WolPowerReply {
  version: number;
  action: WolPowerAction;
  accepted: true;
  scheduledAt: number;
}

export type WolErrorCode =
  | 'WOL_INVALID_PARAMS'
  | 'WOL_INVALID_TARGET'
  | 'WOL_TARGET_NOT_REGISTERED'
  | 'WOL_TARGET_UNKNOWN'
  | 'WOL_INVALID_MAC'
  | 'WOL_LAN_MISMATCH'
  | 'WOL_RATE_LIMITED'
  | 'WOL_SEND_FAILED'
  | 'WOL_POWER_CONTROL_DISABLED'
  | 'WOL_POWER_UNSUPPORTED'
  | 'WOL_PROFILE_FORBIDDEN'
  | 'WOL_ACCESS_REVOKED'
  | 'WOL_UNAVAILABLE'
  | 'WOL_PROXY_UPDATE_REQUIRED';

export interface NetworkInterfaceEntryLike {
  address?: string;
  netmask?: string;
  family?: string | number;
  mac?: string;
  internal?: boolean;
}

const WOL_ERROR_CODES: ReadonlySet<string> = new Set<WolErrorCode>([
  'WOL_INVALID_PARAMS',
  'WOL_INVALID_TARGET',
  'WOL_TARGET_NOT_REGISTERED',
  'WOL_TARGET_UNKNOWN',
  'WOL_INVALID_MAC',
  'WOL_LAN_MISMATCH',
  'WOL_RATE_LIMITED',
  'WOL_SEND_FAILED',
  'WOL_POWER_CONTROL_DISABLED',
  'WOL_POWER_UNSUPPORTED',
  'WOL_PROFILE_FORBIDDEN',
  'WOL_ACCESS_REVOKED',
  'WOL_UNAVAILABLE',
  'WOL_PROXY_UPDATE_REQUIRED',
]);

const MAC_PATTERN = /^([0-9a-fA-F]{2})([:-])([0-9a-fA-F]{2})\2([0-9a-fA-F]{2})\2([0-9a-fA-F]{2})\2([0-9a-fA-F]{2})\2([0-9a-fA-F]{2})$/;

const VIRTUAL_OR_TUNNEL_INTERFACE_PATTERNS: readonly RegExp[] = [
  /^lo\d*$/i,
  /loopback/i,
  /^utun\d*$/i,
  /^tun\d*$/i,
  /^tap\d*$/i,
  /^ppp\d*$/i,
  /^ipsec\d*$/i,
  /^wg\d*$/i,
  /wireguard/i,
  /tailscale/i,
  /zerotier/i,
  /^zt[a-z0-9]+$/i,
  /openvpn/i,
  /nordlynx/i,
  /wintun/i,
  /tap-windows/i,
  /clash/i,
  /mihomo/i,
  /sing-box/i,
  /cloudflare/i,
  /warp/i,
  /hamachi/i,
  /^awdl\d*$/i,
  /^llw\d*$/i,
  /^ap\d+$/i,
  /^anpi\d*$/i,
  /^bridge\d*$/i,
  /^gif\d*$/i,
  /^stf\d*$/i,
  /^xhc\d*$/i,
  /^vhc\d*$/i,
  /^feth\d*$/i,
  /^vmenet\d*$/i,
  /^pktap\d*$/i,
  /^docker\d*$/i,
  /^br-[0-9a-f]+$/i,
  /^virbr\d*$/i,
  /^veth/i,
  /^cni\d*$/i,
  /^flannel/i,
  /^kube/i,
  /^podman/i,
  /^lxc/i,
  /^lxd/i,
  /^vboxnet\d*$/i,
  /^vmnet\d*$/i,
  /^dummy\d*$/i,
  /^sit\d*$/i,
  /^gre\d*$/i,
  /^erspan/i,
  /^cilium/i,
  /^cali/i,
  /vethernet/i,
  /hyper-v/i,
  /\bwsl\b/i,
  /vmware/i,
  /virtualbox/i,
  /\bvbox\b/i,
  /teredo/i,
  /isatap/i,
  /6to4/i,
  /bluetooth/i,
  /npcap/i,
  /virtual/i,
  /pseudo-interface/i,
  /miniport/i,
  /km-test/i,
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isVirtualOrTunnelInterfaceName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  return VIRTUAL_OR_TUNNEL_INTERFACE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function normalizeWolMac(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = MAC_PATTERN.exec(trimmed);
  if (!match) return null;
  const octets = [match[1], match[3], match[4], match[5], match[6], match[7]].map((part) =>
    Number.parseInt(part!, 16),
  );
  if (octets.every((byte) => byte === 0)) return null;
  if (octets.every((byte) => byte === 0xff)) return null;
  if ((octets[0]! & 0x01) !== 0) return null;
  return octets.map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join(':');
}

export function parseWolMacBytes(raw: unknown): Uint8Array | null {
  const normalized = normalizeWolMac(raw);
  if (!normalized) return null;
  const parts = normalized.split(':');
  const bytes = new Uint8Array(6);
  for (let i = 0; i < 6; i += 1) {
    bytes[i] = Number.parseInt(parts[i]!, 16);
  }
  return bytes;
}

export function buildWolMagicPacket(mac: string): Uint8Array {
  const macBytes = parseWolMacBytes(mac);
  if (!macBytes) {
    throw new Error('[WOL_INVALID_MAC] Invalid unicast MAC address');
  }
  const packet = new Uint8Array(WOL_MAGIC_PACKET_BYTES);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    packet.set(macBytes, 6 + i * 6);
  }
  return packet;
}

export function parseIpv4ToUint32(ip: unknown): number | null {
  if (typeof ip !== 'string') return null;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return null;
    result = ((result << 8) | octet) >>> 0;
  }
  return result >>> 0;
}

export function uint32ToIpv4(value: number): string {
  const v = value >>> 0;
  return `${(v >>> 24) & 0xff}.${(v >>> 16) & 0xff}.${(v >>> 8) & 0xff}.${v & 0xff}`;
}

export function isPrivateLanIpv4(ipUint32: number): boolean {
  const v = ipUint32 >>> 0;
  const first = (v >>> 24) & 0xff;
  const second = (v >>> 16) & 0xff;
  if (first === 10) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  return false;
}

function parseContiguousPrefixLength(maskUint32: number): number | null {
  const mask = maskUint32 >>> 0;
  let seenZero = false;
  let ones = 0;
  for (let bit = 31; bit >= 0; bit -= 1) {
    const isOne = ((mask >>> bit) & 1) === 1;
    if (isOne) {
      if (seenZero) return null;
      ones += 1;
    } else {
      seenZero = true;
    }
  }
  return ones;
}

function prefixLengthToMask(prefixLength: number): number {
  if (prefixLength <= 0) return 0;
  if (prefixLength >= 32) return 0xffffffff;
  return (~((1 << (32 - prefixLength)) - 1)) >>> 0;
}

export function computeIpv4Subnet(
  address: string,
  netmask: string,
): { subnetCidr: string; broadcastAddress: string; prefixLength: number } | null {
  const ipInt = parseIpv4ToUint32(address);
  const maskInt = parseIpv4ToUint32(netmask);
  if (ipInt === null || maskInt === null) return null;
  if (!isPrivateLanIpv4(ipInt)) return null;
  const prefixLength = parseContiguousPrefixLength(maskInt);
  if (prefixLength === null || prefixLength < 8 || prefixLength > 30) return null;
  const networkInt = (ipInt & maskInt) >>> 0;
  const broadcastInt = (networkInt | (~maskInt >>> 0)) >>> 0;
  if (!isPrivateLanIpv4(networkInt) || !isPrivateLanIpv4(broadcastInt)) return null;
  if (ipInt === networkInt || ipInt === broadcastInt) return null;
  return {
    subnetCidr: `${uint32ToIpv4(networkInt)}/${prefixLength}`,
    broadcastAddress: uint32ToIpv4(broadcastInt),
    prefixLength,
  };
}

export function parseSubnetCidrBroadcast(cidr: unknown): { subnetCidr: string; broadcastAddress: string } | null {
  if (typeof cidr !== 'string') return null;
  const match = /^([^/\s]+)\/(\d{1,2})$/.exec(cidr.trim());
  if (!match) return null;
  const ipInt = parseIpv4ToUint32(match[1]!);
  const prefixLength = Number.parseInt(match[2]!, 10);
  if (ipInt === null || !Number.isInteger(prefixLength) || prefixLength < 8 || prefixLength > 30) {
    return null;
  }
  const maskInt = prefixLengthToMask(prefixLength);
  const networkInt = (ipInt & maskInt) >>> 0;
  const broadcastInt = (networkInt | (~maskInt >>> 0)) >>> 0;
  if (!isPrivateLanIpv4(networkInt) || !isPrivateLanIpv4(broadcastInt)) return null;
  return {
    subnetCidr: `${uint32ToIpv4(networkInt)}/${prefixLength}`,
    broadcastAddress: uint32ToIpv4(broadcastInt),
  };
}

export function collectWolInterfacesFromNetworkMap(
  networkMap: Readonly<Record<string, readonly NetworkInterfaceEntryLike[] | undefined>>,
): WolInterfaceTarget[] {
  const results: WolInterfaceTarget[] = [];
  const seen = new Set<string>();
  const names = Object.keys(networkMap).sort();

  for (const name of names) {
    if (isVirtualOrTunnelInterfaceName(name)) continue;
    const entries = networkMap[name];
    if (!entries) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      if (!entry.address || !entry.netmask) continue;
      const mac = normalizeWolMac(entry.mac);
      if (!mac) continue;
      const subnet = computeIpv4Subnet(entry.address, entry.netmask);
      if (!subnet) continue;
      const key = `${mac}|${subnet.subnetCidr}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        mac,
        broadcastAddress: subnet.broadcastAddress,
        subnetCidr: subnet.subnetCidr,
      });
      if (results.length >= WOL_MAX_INTERFACES_PER_DEVICE) {
        return results;
      }
    }
  }
  return results;
}

export function parseWolInterfaceTarget(value: unknown): WolInterfaceTarget | null {
  const root = asRecord(value);
  if (!root) return null;
  const mac = normalizeWolMac(root.mac);
  const cidrInfo = parseSubnetCidrBroadcast(root.subnetCidr);
  if (!mac || !cidrInfo) return null;
  const broadcastInt = parseIpv4ToUint32(root.broadcastAddress);
  const expectedInt = parseIpv4ToUint32(cidrInfo.broadcastAddress);
  if (broadcastInt === null || expectedInt === null || broadcastInt !== expectedInt) {
    return null;
  }
  return {
    mac,
    broadcastAddress: cidrInfo.broadcastAddress,
    subnetCidr: cidrInfo.subnetCidr,
  };
}

export function matchWolInterfacesBySubnet(
  proxyInterfaces: readonly WolInterfaceTarget[],
  targetInterfaces: readonly WolInterfaceTarget[],
): WolInterfaceTarget[] {
  const proxySubnets = new Set<string>();
  for (const iface of proxyInterfaces) {
    const parsed = parseSubnetCidrBroadcast(iface.subnetCidr);
    if (parsed) proxySubnets.add(parsed.subnetCidr);
  }
  if (proxySubnets.size === 0) return [];

  const matched: WolInterfaceTarget[] = [];
  const seen = new Set<string>();
  for (const raw of targetInterfaces) {
    const target = parseWolInterfaceTarget(raw);
    if (!target) continue;
    if (!proxySubnets.has(target.subnetCidr)) continue;
    const key = `${target.mac}|${target.subnetCidr}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(target);
  }
  return matched;
}

export function parseWolRequest(value: unknown): WolRequest | null {
  const root = asRecord(value);
  if (!root) return null;
  if (root.op === 'profile') return { op: 'profile' };
  if (root.op === 'probe') return { op: 'probe' };
  if (root.op === 'wake') {
    if (typeof root.targetDeviceId !== 'string') return null;
    const targetDeviceId = root.targetDeviceId.trim();
    if (!targetDeviceId || targetDeviceId.length > 256) return null;
    if ('mac' in root || 'broadcastAddress' in root || 'subnetCidr' in root) return null;
    let port: WolPort | undefined;
    if (root.port !== undefined) {
      if (root.port !== 7 && root.port !== 9) return null;
      port = root.port;
    }
    return port !== undefined
      ? { op: 'wake', targetDeviceId, port }
      : { op: 'wake', targetDeviceId };
  }
  if (root.op === 'power') {
    if (!isWolPowerAction(root.action)) return null;
    return { op: 'power', action: root.action };
  }
  return null;
}

function parseSupportedPowerActionsField(raw: unknown): WolPowerAction[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const actions: WolPowerAction[] = [];
  for (const item of raw) {
    if (isWolPowerAction(item) && !actions.includes(item)) {
      actions.push(item);
    }
  }
  return actions;
}

export function parseWolProfileReply(value: unknown): WolProfileReply | null {
  const root = asRecord(value);
  if (!root || !Array.isArray(root.interfaces)) return null;
  const interfaces: WolInterfaceTarget[] = [];
  const seen = new Set<string>();
  for (const item of root.interfaces) {
    const parsed = parseWolInterfaceTarget(item);
    if (!parsed) continue;
    const key = `${parsed.mac}|${parsed.subnetCidr}`;
    if (seen.has(key)) continue;
    seen.add(key);
    interfaces.push(parsed);
    if (interfaces.length >= WOL_MAX_INTERFACES_PER_DEVICE) break;
  }
  const supportedPowerActions = parseSupportedPowerActionsField(root.supportedPowerActions);
  return {
    version: typeof root.version === 'number' ? root.version : WOL_PROTOCOL_VERSION,
    interfaces,
    remotePowerEnabled: root.remotePowerEnabled === true,
    ...(supportedPowerActions !== undefined ? { supportedPowerActions } : {}),
  };
}

export function parseWolProbeReply(value: unknown): WolProbeReply | null {
  const root = asRecord(value);
  if (!root || !Array.isArray(root.selfSubnets) || !Array.isArray(root.wakeableTargets)) {
    return null;
  }
  const selfSubnets: string[] = [];
  const seenSubnets = new Set<string>();
  for (const item of root.selfSubnets) {
    const parsed = parseSubnetCidrBroadcast(item);
    if (!parsed || seenSubnets.has(parsed.subnetCidr)) continue;
    seenSubnets.add(parsed.subnetCidr);
    selfSubnets.push(parsed.subnetCidr);
    if (selfSubnets.length >= WOL_MAX_INTERFACES_PER_DEVICE) break;
  }

  const wakeableTargets: WolWakeableTargetSummary[] = [];
  const seenTargets = new Set<string>();
  for (const item of root.wakeableTargets) {
    const entry = asRecord(item);
    if (!entry || typeof entry.deviceId !== 'string') continue;
    const deviceId = entry.deviceId.trim();
    if (!deviceId || deviceId.length > 256 || seenTargets.has(deviceId)) continue;
    if (!Array.isArray(entry.subnetCidrs)) continue;
    const cidrs: string[] = [];
    for (const cidr of entry.subnetCidrs) {
      const parsed = parseSubnetCidrBroadcast(cidr);
      if (parsed && !cidrs.includes(parsed.subnetCidr)) {
        cidrs.push(parsed.subnetCidr);
      }
    }
    if (cidrs.length === 0) continue;
    const updatedAt =
      typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0
        ? entry.updatedAt
        : 0;
    seenTargets.add(deviceId);
    wakeableTargets.push({ deviceId, subnetCidrs: cidrs, updatedAt });
  }

  const supportedPowerActions = parseSupportedPowerActionsField(root.supportedPowerActions);
  return {
    version: typeof root.version === 'number' ? root.version : WOL_PROTOCOL_VERSION,
    selfSubnets,
    wakeableTargets,
    remotePowerEnabled: root.remotePowerEnabled === true,
    ...(supportedPowerActions !== undefined ? { supportedPowerActions } : {}),
  };
}

export function parseWolWakeReply(value: unknown): WolWakeReply | null {
  const root = asRecord(value);
  if (!root) return null;
  if (typeof root.targetDeviceId !== 'string' || !root.targetDeviceId.trim()) return null;
  if (typeof root.proxyDeviceId !== 'string' || !root.proxyDeviceId.trim()) return null;
  if (
    typeof root.packetsSent !== 'number'
    || !Number.isInteger(root.packetsSent)
    || root.packetsSent < 0
  ) {
    return null;
  }
  const port = root.port === 7 || root.port === 9 ? root.port : WOL_DEFAULT_PORT;
  const subnetCidrs = Array.isArray(root.subnetCidrs)
    ? root.subnetCidrs.filter((item): item is string => typeof item === 'string' && parseSubnetCidrBroadcast(item) !== null)
    : [];
  const sentAt =
    typeof root.sentAt === 'number' && Number.isFinite(root.sentAt) && root.sentAt >= 0
      ? root.sentAt
      : 0;
  return {
    version: typeof root.version === 'number' ? root.version : WOL_PROTOCOL_VERSION,
    targetDeviceId: root.targetDeviceId.trim(),
    proxyDeviceId: root.proxyDeviceId.trim(),
    alreadyOnline: root.alreadyOnline === true,
    packetsSent: root.packetsSent,
    port,
    subnetCidrs,
    sentAt,
  };
}

export function parseWolPowerReply(value: unknown): WolPowerReply | null {
  const root = asRecord(value);
  if (!root) return null;
  if (!isWolPowerAction(root.action)) return null;
  if (root.accepted !== true) return null;
  const scheduledAt =
    typeof root.scheduledAt === 'number' && Number.isFinite(root.scheduledAt) && root.scheduledAt >= 0
      ? root.scheduledAt
      : 0;
  return {
    version: typeof root.version === 'number' ? root.version : WOL_PROTOCOL_VERSION,
    action: root.action,
    accepted: true,
    scheduledAt,
  };
}

const TRANSPORT_OR_POLICY_DENIAL_RE =
  /encrypted transport|untrusted transport|transport disabled|host policy|shared provider|account-owned|revoked|remote control disabled/i;

function isLegacyChannelNotAllowedMessage(message: string): boolean {
  if (!message || TRANSPORT_OR_POLICY_DENIAL_RE.test(message)) return false;
  return /not allowed remotely/i.test(message);
}

export function extractWolErrorCode(error: unknown): WolErrorCode | null {
  const obj = error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown }) : null;
  const rawCode = typeof obj?.code === 'string' ? obj.code : '';
  const message = error instanceof Error ? error.message : typeof obj?.message === 'string' ? obj.message : String(error ?? '');
  if (rawCode === 'UNSUPPORTED_CAPABILITY') {
    return 'WOL_PROXY_UPDATE_REQUIRED';
  }
  if (rawCode === 'CHANNEL_NOT_ALLOWED' || rawCode === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
    return isLegacyChannelNotAllowedMessage(message) ? 'WOL_PROXY_UPDATE_REQUIRED' : 'WOL_UNAVAILABLE';
  }
  if (WOL_ERROR_CODES.has(rawCode)) {
    return rawCode as WolErrorCode;
  }
  if (/\bUNSUPPORTED_CAPABILITY\b/.test(message)) {
    return 'WOL_PROXY_UPDATE_REQUIRED';
  }
  if (/\b(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\b/.test(message)) {
    return isLegacyChannelNotAllowedMessage(message) ? 'WOL_PROXY_UPDATE_REQUIRED' : 'WOL_UNAVAILABLE';
  }
  const bracketed = /\b(WOL_[A-Z_]+)\b/.exec(message)?.[1];
  if (bracketed && WOL_ERROR_CODES.has(bracketed)) {
    return bracketed as WolErrorCode;
  }
  return null;
}

export const WOL_PEER_VERDICT_TTL_MS = 15 * 60_000;

export interface WolPeerLinkIdentity {
  readonly carrier: object;
  readonly connection: object;
  readonly connectionEpoch: number;
  readonly linkGeneration: number;
  readonly sessionGeneration: number;
}

export interface WolPeerLinkSource {
  connectionFor(deviceId: string): {
    getConnectionEpoch(): number;
    getPeerLinkGeneration(deviceId: string): number;
    getPeerLinkCounters?(deviceId: string): {
      readonly connection: object;
      readonly connectionEpoch: number;
      readonly deviceLinkGeneration: number;
      readonly sessionGeneration: number;
    };
  };
}

export function readWolPeerLinkIdentity(
  source: WolPeerLinkSource | null | undefined,
  deviceId: string,
): WolPeerLinkIdentity | null {
  const carrier = source?.connectionFor(deviceId);
  if (!carrier) return null;
  const counters = carrier.getPeerLinkCounters?.(deviceId);
  if (counters) {
    return {
      carrier,
      connection: counters.connection,
      connectionEpoch: counters.connectionEpoch,
      linkGeneration: counters.deviceLinkGeneration,
      sessionGeneration: counters.sessionGeneration,
    };
  }
  return {
    carrier,
    connection: carrier,
    connectionEpoch: carrier.getConnectionEpoch(),
    linkGeneration: carrier.getPeerLinkGeneration(deviceId),
    sessionGeneration: 0,
  };
}

export function isSameWolPeerLink(a: WolPeerLinkIdentity | null, b: WolPeerLinkIdentity | null): boolean {
  if (!a || !b) return a === b;
  return a.carrier === b.carrier
    && a.connection === b.connection
    && a.connectionEpoch === b.connectionEpoch
    && a.linkGeneration === b.linkGeneration
    && a.sessionGeneration === b.sessionGeneration;
}

export interface WolPeerVerdict {
  readonly link: WolPeerLinkIdentity | null;
  readonly appVersion?: string;
  readonly recordedAt: number;
}

export function createWolPeerVerdict(
  linkAtRequest: WolPeerLinkIdentity | null,
  linkAtReply: WolPeerLinkIdentity | null,
  appVersionAtRequest: string | null | undefined,
  now: number,
): WolPeerVerdict | null {
  if (!isSameWolPeerLink(linkAtRequest, linkAtReply)) return null;
  const appVersion = normalizeWolPeerAppVersion(appVersionAtRequest);
  return appVersion ? { link: linkAtRequest, appVersion, recordedAt: now } : { link: linkAtRequest, recordedAt: now };
}

export function isWolPeerVerdictCurrent(
  verdict: WolPeerVerdict,
  current: WolPeerLinkIdentity | null,
  appVersion: string | null | undefined,
  now: number,
): boolean {
  const age = now - verdict.recordedAt;
  if (!(age >= 0 && age < WOL_PEER_VERDICT_TTL_MS)) return false;
  if (!isSameWolPeerLink(verdict.link, current)) return false;
  const observed = normalizeWolPeerAppVersion(appVersion);
  return !observed || observed === verdict.appVersion;
}

export function normalizeWolPeerAppVersion(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
}

export interface WolRateLimitCheckResult {
  allowed: boolean;
  retryAfterMs: number;
}

export interface WolRateLimiterOptions {
  now?: () => number;
  targetCooldownMs?: number;
  targetWindowMs?: number;
  targetMaxInWindow?: number;
  controllerWindowMs?: number;
  controllerMaxInWindow?: number;
  powerCooldownMs?: number;
}

export class WolRateLimiter {
  private readonly now: () => number;
  private readonly targetCooldownMs: number;
  private readonly targetWindowMs: number;
  private readonly targetMaxInWindow: number;
  private readonly controllerWindowMs: number;
  private readonly controllerMaxInWindow: number;
  private readonly powerCooldownMs: number;
  private readonly targetHits = new Map<string, number[]>();
  private readonly controllerHits = new Map<string, number[]>();
  private lastPowerAt = 0;

  constructor(options: WolRateLimiterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.targetCooldownMs = options.targetCooldownMs ?? WOL_RATE_LIMIT_TARGET_COOLDOWN_MS;
    this.targetWindowMs = options.targetWindowMs ?? WOL_RATE_LIMIT_TARGET_WINDOW_MS;
    this.targetMaxInWindow = options.targetMaxInWindow ?? WOL_RATE_LIMIT_TARGET_MAX_IN_WINDOW;
    this.controllerWindowMs = options.controllerWindowMs ?? WOL_RATE_LIMIT_CONTROLLER_WINDOW_MS;
    this.controllerMaxInWindow = options.controllerMaxInWindow ?? WOL_RATE_LIMIT_CONTROLLER_MAX_IN_WINDOW;
    this.powerCooldownMs = options.powerCooldownMs ?? WOL_POWER_COOLDOWN_MS;
  }

  private prune(list: number[] | undefined, windowMs: number, current: number): number[] {
    if (!list || list.length === 0) return [];
    const cutoff = current - windowMs;
    return list.filter((ts) => ts > cutoff);
  }

  checkWake(controllerId: string, targetDeviceId: string): WolRateLimitCheckResult {
    const current = this.now();
    const tHits = this.prune(this.targetHits.get(targetDeviceId), this.targetWindowMs, current);
    if (tHits.length > 0) {
      this.targetHits.set(targetDeviceId, tHits);
      const lastTarget = tHits[tHits.length - 1]!;
      const cooldownLeft = lastTarget + this.targetCooldownMs - current;
      if (cooldownLeft > 0) {
        return { allowed: false, retryAfterMs: cooldownLeft };
      }
      if (tHits.length >= this.targetMaxInWindow) {
        return {
          allowed: false,
          retryAfterMs: Math.max(1, tHits[0]! + this.targetWindowMs - current),
        };
      }
    } else {
      this.targetHits.delete(targetDeviceId);
    }

    const cHits = this.prune(this.controllerHits.get(controllerId), this.controllerWindowMs, current);
    if (cHits.length > 0) {
      this.controllerHits.set(controllerId, cHits);
      if (cHits.length >= this.controllerMaxInWindow) {
        return {
          allowed: false,
          retryAfterMs: Math.max(1, cHits[0]! + this.controllerWindowMs - current),
        };
      }
    } else {
      this.controllerHits.delete(controllerId);
    }

    return { allowed: true, retryAfterMs: 0 };
  }

  recordWake(controllerId: string, targetDeviceId: string): void {
    const current = this.now();
    const tHits = this.prune(this.targetHits.get(targetDeviceId), this.targetWindowMs, current);
    tHits.push(current);
    this.targetHits.set(targetDeviceId, tHits);

    const cHits = this.prune(this.controllerHits.get(controllerId), this.controllerWindowMs, current);
    cHits.push(current);
    this.controllerHits.set(controllerId, cHits);
  }

  checkPower(): WolRateLimitCheckResult {
    const current = this.now();
    if (this.lastPowerAt > 0) {
      const left = this.lastPowerAt + this.powerCooldownMs - current;
      if (left > 0) return { allowed: false, retryAfterMs: left };
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  recordPower(): void {
    this.lastPowerAt = this.now();
  }

  reset(): void {
    this.targetHits.clear();
    this.controllerHits.clear();
    this.lastPowerAt = 0;
  }
}
