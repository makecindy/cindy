import { outboundOnSession, type AgentNetSessionLinks } from '@cindy/agent-net';
import { isScopedPeer, type DeviceLinkClient } from '@cindy/device-link';

export function filePeerSessionStream(client: DeviceLinkClient, links: AgentNetSessionLinks): (peer: string) => boolean {
  return (peer) => !isScopedPeer(peer) && outboundOnSession(client, links, peer);
}
