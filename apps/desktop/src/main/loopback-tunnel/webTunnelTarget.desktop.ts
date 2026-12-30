import { createLogger } from '../logger.js';
import { connectLoopback } from './connectLoopback.js';
import { isOwnLoopbackPort } from './ownLoopbackPorts.js';
import { pluginPreviewAddresses } from './pluginPreviewAddresses.js';
import { createWebTunnelTarget, type WebTunnelTarget } from './webTunnelTarget.js';
import { readWebTunnelTask, taskMentionsWebAddress } from './webTunnelTask.js';

let target: WebTunnelTarget | null = null;

export function currentWebTunnelTarget(): WebTunnelTarget | null {
  return target;
}

export function createDesktopWebTunnelTarget(direct: (deviceId: string) => boolean): WebTunnelTarget {
  target?.closeAll();
  target = createWebTunnelTarget({
    task: (sessionId) => readWebTunnelTask(sessionId),
    mentions: (sessionId, address) => taskMentionsWebAddress(sessionId, address),
    preview: (sessionId, address) => pluginPreviewAddresses.find(sessionId, address),
    ownPort: isOwnLoopbackPort,
    relayed: (controller) => !direct(controller),
    connect: connectLoopback,
    log: createLogger('web-tunnel'),
  });
  return target;
}
