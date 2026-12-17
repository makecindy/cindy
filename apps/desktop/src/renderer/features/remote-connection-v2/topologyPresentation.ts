import { relativeTime as relativeTimeOf } from '@/components/settings/deviceLabels';

import type { LinkTransport, TopologyFlow, TopologyModel, TopologyNode } from './topologyModel';

export { platformLabel, relativeTime } from '@/components/settings/deviceLabels';

type T = (key: string, options?: Record<string, unknown>) => string;

export type ProtocolKind = 'agent-net' | 'device-link';

export function protocolKind(node: TopologyNode): ProtocolKind | null {
  if (!node.path || node.status === 'offline' || node.encrypted === undefined) return null;
  return node.encrypted ? 'agent-net' : 'device-link';
}

export function protocolLabel(node: TopologyNode, t: T): string | null {
  return protocolKindLabel(protocolKind(node), t);
}

export function protocolKindLabel(kind: ProtocolKind | null | undefined, t: T): string | null {
  if (!kind) return null;
  return t(kind === 'agent-net' ? 'settings.remoteControl.v2.protocol.agentNet' : 'settings.remoteControl.v2.protocol.deviceLink');
}

export function selfProtocolKind(model: Pick<TopologyModel, 'relay'>, linkStatus: string): ProtocolKind | null {
  return linkStatus === 'online' ? model.relay.protocol ?? null : null;
}

export function relayTransportLabel(relay: Pick<TopologyModel['relay'], 'transport'>, t: T): string | null {
  return linkTransportLabel(relay.transport, t);
}

export function linkTransportLabel(transport: LinkTransport | null | undefined, t: T): string | null {
  if (!transport) return null;
  if (transport === 'udp') return t('settings.remoteControl.v2.relayTransport.udp');
  if (transport === 'websocket') return t('settings.remoteControl.v2.relayTransport.websocket');
  return t('settings.remoteControl.v2.linkTransport.webrtc');
}

export function peerTransport(node: Pick<TopologyNode, 'status' | 'path' | 'encrypted' | 'transport'>): LinkTransport | null {
  if (node.transport !== undefined) return node.transport;
  if (!node.path || node.status === 'offline' || node.encrypted === undefined) return null;
  if (node.encrypted) return node.path === 'direct' ? 'udp' : null;
  return node.path === 'direct' ? 'webrtc' : 'websocket';
}

export function peerTransportLabel(
  node: Pick<TopologyNode, 'status' | 'path' | 'encrypted' | 'transport'>,
  t: T,
): string | null {
  return linkTransportLabel(peerTransport(node), t);
}

export function relayRouteLabel(relay: Pick<TopologyModel['relay'], 'protocol' | 'transport'>, t: T): string | null {
  const protocol = protocolKindLabel(relay.protocol, t);
  if (!protocol) return null;
  const transport = relayTransportLabel(relay, t);
  return transport ? `${protocol} · ${transport}` : protocol;
}

export function pathLabel(node: TopologyNode, relayName: string, t: T): string {
  if (node.status === 'offline') return t('settings.remoteControl.v2.path.offline');
  if (node.attention === 'identity-untrusted') return t('settings.remoteControl.v2.attention.identityUntrusted');
  if (node.attention === 'unresponsive') return t('settings.remoteControl.v2.attention.unresponsive');
  if (node.attention === 'peer-control-off') return t('settings.remoteControl.myDevices.peerControlOff');
  if (node.path === 'direct') return t('settings.remoteControl.v2.path.direct');
  if (node.path === 'relay') {
    return t('settings.remoteControl.v2.path.relay', {
      name: node.transport === 'webrtc' ? 'TURN' : relayName,
    });
  }
  if (node.status === 'connecting') return t('settings.devices.linkStatus.connecting');
  return t('settings.remoteControl.v2.path.unlinked');
}

export function flowLabel(flow: TopologyFlow, t: T): string {
  return t(`settings.remoteControl.v2.flow.${flow}`);
}

export type RowSubtitleTone = 'muted' | 'error' | 'live';

export function rowSubtitle(node: TopologyNode, t: T): { text: string; tone: RowSubtitleTone } {
  if (node.status === 'attention') return { text: pathLabel(node, '', t), tone: 'error' };
  if (node.status === 'connecting') return { text: pathLabel(node, '', t), tone: 'muted' };
  if (node.status === 'offline') {
    return { text: t('settings.devices.lastSeen', { time: relativeTimeOf(node.lastSeenAt, t) }), tone: 'muted' };
  }
  if (node.flow) return { text: flowLabel(node.flowText ?? node.flow, t), tone: 'live' };
  const parts = [node.busy ? t('settings.devices.status.busy') : null, node.modelLabel].filter(Boolean);
  return { text: parts.join(' · '), tone: 'muted' };
}

export function formatRtt(ms: number, t: T): string {
  return t('settings.remoteControl.v2.ms', { value: Math.round(ms) });
}
