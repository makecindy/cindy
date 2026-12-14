import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';
import { selfDeviceName } from '@/components/settings/deviceLabels';
import type { DeviceLinkAgentNetPeerRouteView, DeviceLinkPeerPathPreference } from '../../../shared/deviceLinkIpc';

export type TopologyStatus = 'direct' | 'relay' | 'connecting' | 'unlinked' | 'attention' | 'offline';
export type AttentionReason = 'peer-control-off' | 'unresponsive' | 'identity-untrusted';
export type TopologyGroupKey = TopologyStatus;
export type TopologySide = 1 | -1;

export const GROUP_ORDER: readonly TopologyGroupKey[] = ['direct', 'relay', 'connecting', 'unlinked', 'attention', 'offline'];
export const SPLIT_THRESHOLD = 6;
export const FOLD_OFFLINE_MIN = 2;
export const DENSE_MIN = 9;
export const OFFLINE_FOLD_ID = 'offgroup';
export const FLOW_WINDOW_MS = 4_000;
export const LABEL_HOLD_MS = 15_000;

export type TopologyFlow = 'out' | 'in' | 'both';

export type LinkTransport = 'udp' | 'websocket' | 'webrtc';

export interface TopologyNode {
  id: string;
  encrypted?: boolean;
  name: string;
  platform: string | null;
  app?: string;
  modelLabel: string | null;
  isMobile: boolean;
  status: TopologyStatus;
  path: 'direct' | 'relay' | null;
  transport?: LinkTransport | null;
  controlLinkOpen: boolean;
  rttMs: number | null;
  directRttMs?: number | null;
  relayRttMs?: number | null;
  pathPreference?: DeviceLinkPeerPathPreference;
  flow: TopologyFlow | null;
  flowText: TopologyFlow | null;
  busy: boolean;
  lastSeenAt: string | null;
  controlling: boolean;
  attention: AttentionReason | null;
  remoteControlEnabled: boolean;
  controlEnabled: boolean;
  appVersion: string | null;
}

export interface TopologyGroup {
  key: TopologyGroupKey;
  id: string;
  side: TopologySide;
  ids: string[];
  rows: string[];
  collapsed: boolean;
  viaRelay?: boolean;
}

export interface TopologyRelay {
  protocol?: DeviceLinkPeerLinksSnapshot['relayProtocol'];
  transport?: DeviceLinkPeerLinksSnapshot['relayTransport'];
  name: string;
  selfHosted: boolean;
  rttMs: number | null;
  flow: TopologyFlow | null;
}

export interface TopologyStats {
  total: number;
  online: number;
  direct: number;
  relay: number;
  unlinked: number;
  attention: number;
  offline: number;
}

export interface TopologyModel {
  self: { name: string; platform: string | null; appVersion?: string | null } | null;
  nodes: TopologyNode[];
  byId: Map<string, TopologyNode>;
  groups: TopologyGroup[];
  relay: TopologyRelay;
  stats: TopologyStats;
  dense: boolean;
}

export interface BuildTopologyInput {
  devices: readonly DeviceLinkDeviceView[];
  links: readonly DeviceLinkPeerLinkView[];
  agentNetRoutes?: readonly DeviceLinkAgentNetPeerRouteView[];
  relayRttMs: number | null;
  relayName: string;
  relayProtocol?: DeviceLinkPeerLinksSnapshot['relayProtocol'];
  relayTransport?: DeviceLinkPeerLinksSnapshot['relayTransport'];
  selfHosted: boolean;
  controlledBy: readonly string[];
  unresponsive: readonly string[];
  untrustedTransport?: readonly string[];
  showOffline: boolean;
}

function deriveTransport(
  status: TopologyStatus,
  path: 'direct' | 'relay' | null,
  encrypted: boolean | undefined,
  peerRelayVia: DeviceLinkAgentNetPeerRouteView['peerRelayVia'],
  directTransport: DeviceLinkAgentNetPeerRouteView['directTransport'],
): LinkTransport | null {
  if (!path || status === 'offline' || encrypted === undefined) return null;
  if (encrypted) {
    if (path === 'direct') return directTransport ?? 'udp';
    return peerRelayVia ?? null;
  }
  return path === 'direct' ? 'webrtc' : 'websocket';
}

export function derivePeerNode(
  d: DeviceLinkDeviceView,
  link: DeviceLinkPeerLinkView | undefined,
  route: DeviceLinkAgentNetPeerRouteView | undefined,
  controlling: boolean,
  unresponsive: boolean,
  identityUntrusted = false,
): TopologyNode {
  const isMobile = isMobilePlatform(d.platform);
  const control = link?.open ? link : undefined;
  const agentNetPath = route?.path === 'connecting' ? null : route?.path ?? null;
  const path = control?.path ?? agentNetPath;
  const online = d.online || route !== undefined;
  let attention: AttentionReason | null = null;
  if (online && identityUntrusted) attention = 'identity-untrusted';
  else if (online && unresponsive) attention = 'unresponsive';
  else if (online && isCindyApp(d.app) && !isMobile && !d.remoteControlEnabled) attention = 'peer-control-off';
  const status: TopologyStatus = !online
    ? 'offline'
    : attention
      ? 'attention'
      : path ?? (route?.path === 'connecting' ? 'connecting' : 'unlinked');
  const encrypted = control ? control.encrypted : agentNetPath ? true : undefined;
  return {
    id: d.deviceId,
    name: d.name,
    platform: d.platform,
    app: d.app,
    modelLabel: d.deviceInfo?.modelLabel?.trim() || null,
    isMobile,
    status,
    path,
    transport: deriveTransport(status, path, encrypted, route?.peerRelayVia, route?.directTransport),
    controlLinkOpen: control !== undefined,
    encrypted,
    rttMs: control ? control.rttMs : route?.rttMs ?? null,
    ...(route?.directRttMs !== undefined ? { directRttMs: route.directRttMs } : {}),
    ...(route?.relayRttMs !== undefined ? { relayRttMs: route.relayRttMs } : {}),
    ...(route?.pathPreference !== undefined ? { pathPreference: route.pathPreference } : {}),
    flow: control && (status === 'direct' || status === 'relay') ? flowOf(control) : null,
    flowText: control && (status === 'direct' || status === 'relay') ? flowTextOf(control) : null,
    busy: d.busy,
    lastSeenAt: d.lastSeenAt,
    controlling,
    attention,
    remoteControlEnabled: d.remoteControlEnabled,
    controlEnabled: d.controlEnabled,
    appVersion: d.appVersion,
  };
}

export function flowOf(link: Pick<DeviceLinkPeerLinkView, 'sentAgoMs' | 'receivedAgoMs'>): TopologyFlow | null {
  const out = link.sentAgoMs !== null && link.sentAgoMs <= FLOW_WINDOW_MS;
  const inbound = link.receivedAgoMs !== null && link.receivedAgoMs <= FLOW_WINDOW_MS;
  if (out && inbound) return 'both';
  if (out) return 'out';
  return inbound ? 'in' : null;
}

export function flowTextOf(link: Pick<DeviceLinkPeerLinkView, 'sentAgoMs' | 'receivedAgoMs'>): TopologyFlow | null {
  const flow = flowOf(link);
  if (flow !== 'out' && flow !== 'in') return flow;
  const other = flow === 'out' ? link.receivedAgoMs : link.sentAgoMs;
  return other !== null && other <= LABEL_HOLD_MS ? 'both' : flow;
}

export function mergeFlows(flows: ReadonlyArray<TopologyFlow | null>): TopologyFlow | null {
  let out = false;
  let inbound = false;
  for (const f of flows) {
    if (f === 'out' || f === 'both') out = true;
    if (f === 'in' || f === 'both') inbound = true;
  }
  if (out && inbound) return 'both';
  if (out) return 'out';
  return inbound ? 'in' : null;
}

export function compareNodes(a: TopologyNode, b: TopologyNode): number {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || a.id.localeCompare(b.id);
}

export function assignSides(groups: readonly { rows: string[] }[]): TopologySide[] {
  let right = 0;
  let left = 0;
  return groups.map((g) => {
    const side: TopologySide = right <= left ? 1 : -1;
    if (side === 1) right += g.rows.length;
    else left += g.rows.length;
    return side;
  });
}

export function buildTopology(input: BuildTopologyInput): TopologyModel {
  const self = input.devices.find((d) => d.isSelf) ?? null;
  const others = input.devices.filter((d) => !d.isSelf);
  const linkById = new Map(input.links.map((l) => [l.deviceId, l] as const));
  const routeById = new Map(input.agentNetRoutes?.map((route) => [route.deviceId, route] as const));
  const controlledBy = new Set(input.controlledBy);
  const unresponsive = new Set(input.unresponsive);
  const untrustedTransport = new Set(input.untrustedTransport ?? []);
  const nodes = others
    .map((d) =>
      derivePeerNode(
        d,
        linkById.get(d.deviceId),
        routeById.get(d.deviceId),
        controlledBy.has(d.deviceId),
        unresponsive.has(d.deviceId),
        untrustedTransport.has(d.deviceId),
      ),
    )
    .sort(compareNodes);
  const byId = new Map(nodes.map((n) => [n.id, n] as const));

  const byKey = new Map<TopologyGroupKey, string[]>();
  for (const n of nodes) {
    const list = byKey.get(n.status) ?? [];
    list.push(n.id);
    byKey.set(n.status, list);
  }

  const raw: Omit<TopologyGroup, 'side'>[] = [];
  for (const key of GROUP_ORDER) {
    const ids = byKey.get(key);
    if (!ids?.length) continue;
    if (key === 'offline' && ids.length >= FOLD_OFFLINE_MIN && !input.showOffline) {
      raw.push({ key, id: key, ids, rows: [OFFLINE_FOLD_ID], collapsed: true });
      continue;
    }
    if (key === 'relay') {
      const sharedRelayIds = ids.filter((id) => byId.get(id)?.transport !== 'webrtc');
      const turnRelayIds = ids.filter((id) => byId.get(id)?.transport === 'webrtc');
      if (sharedRelayIds.length) {
        raw.push({ key, id: key, ids: sharedRelayIds, rows: sharedRelayIds, collapsed: false });
      }
      if (turnRelayIds.length > SPLIT_THRESHOLD) {
        const half = Math.ceil(turnRelayIds.length / 2);
        raw.push({ key, id: `${key}#webrtc`, ids: turnRelayIds.slice(0, half), rows: turnRelayIds.slice(0, half), collapsed: false, viaRelay: false });
        raw.push({ key, id: `${key}#webrtc#2`, ids: turnRelayIds.slice(half), rows: turnRelayIds.slice(half), collapsed: false, viaRelay: false });
      } else if (turnRelayIds.length) {
        raw.push({ key, id: `${key}#webrtc`, ids: turnRelayIds, rows: turnRelayIds, collapsed: false, viaRelay: false });
      }
      continue;
    }
    if (ids.length > SPLIT_THRESHOLD) {
      const half = Math.ceil(ids.length / 2);
      raw.push({ key, id: key, ids: ids.slice(0, half), rows: ids.slice(0, half), collapsed: false });
      raw.push({ key, id: `${key}#2`, ids: ids.slice(half), rows: ids.slice(half), collapsed: false });
      continue;
    }
    raw.push({ key, id: key, ids, rows: ids, collapsed: false });
  }
  const sides = assignSides(raw);
  const groups: TopologyGroup[] = raw.map((g, i) => ({ ...g, side: sides[i] ?? 1 }));

  const count = (status: TopologyStatus) => nodes.filter((n) => n.status === status).length;
  const stats: TopologyStats = {
    total: nodes.length,
    online: nodes.filter((n) => n.status !== 'offline').length,
    direct: count('direct'),
    relay: count('relay'),
    unlinked: count('unlinked'),
    attention: count('attention'),
    offline: count('offline'),
  };

  return {
    self: self ? {
      name: selfDeviceName(self),
      platform: self.platform,
      appVersion: self.appVersion ?? null,
    } : null,
    nodes,
    byId,
    groups,
    relay: {
      name: input.relayName,
      protocol: input.relayProtocol,
      transport: input.relayProtocol ? input.relayTransport : undefined,
      selfHosted: input.selfHosted,
      rttMs: input.relayRttMs,
      flow: mergeFlows(
        nodes.filter((n) => n.status === 'relay' && n.transport !== 'webrtc').map((n) => n.flow),
      ),
    },
    stats,
    dense: nodes.length >= DENSE_MIN,
  };
}
