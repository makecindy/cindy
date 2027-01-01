import { connectLoopback } from '../../desktop/src/main/loopback-tunnel/connectLoopback.js';
import { isOwnLoopbackPort } from '../../desktop/src/main/loopback-tunnel/ownLoopbackPorts.js';
import {
  createWebTunnelTarget,
  type WebTunnelTarget,
  type WebTunnelTargetPorts,
} from '../../desktop/src/main/loopback-tunnel/webTunnelTarget.js';
import { pluginPreviewAddresses } from '../../desktop/src/main/loopback-tunnel/pluginPreviewAddresses.js';
import { readWebTunnelTask, taskMentionsWebAddress } from '../../desktop/src/main/loopback-tunnel/webTunnelTask.js';
import { createLogger } from '../../desktop/src/main/logger.js';

export type HostWebTunnelMachine = Pick<WebTunnelTargetPorts, 'connect' | 'ownPort'>;

export function nodeWebTunnelMachine(): HostWebTunnelMachine {
  return { connect: connectLoopback, ownPort: isOwnLoopbackPort };
}

export function createHostWebTunnelTarget(machine: HostWebTunnelMachine, direct: (peer: string) => boolean): WebTunnelTarget {
  return createWebTunnelTarget({
    ...machine,
    task: (sessionId) => readWebTunnelTask(sessionId),
    mentions: (sessionId, address) => taskMentionsWebAddress(sessionId, address),
    preview: (sessionId, address) => pluginPreviewAddresses.find(sessionId, address),
    relayed: (controller) => !direct(controller),
    log: createLogger('web-tunnel'),
  });
}
