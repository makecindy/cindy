import { parseRemoteDesktopRequest, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { SetupLink } from './setupMigrationCore.js';

function unavailable(): never {
  return throwIpcError('PERMISSION_DENIED', 'Viewer connection expired');
}

export async function relayViewer(
  current: () => Pick<SetupLink, 'captureRemoteAgentAccess' | 'invokeRemoteWorker'> | null,
  request: HostIpcHandlerContext, args: unknown[], holdGeneration: () => number,
) {
  const [peer, raw] = args;
  if (request.caller !== 'local' || !request.callerDocument || !request.assertCallerAuthorized ||
      !request.registerReplyCheck || typeof peer !== 'string' || !peer.trim() || peer.trim() !== peer) unavailable();
  const generation = holdGeneration();
  const message = parseRemoteDesktopRequest(raw);
  const link = current() ?? unavailable();
  const authorized = link.captureRemoteAgentAccess(peer);
  let delivery: ReturnType<typeof link.captureRemoteAgentAccess> | undefined;
  const check = () => {
    request.signal.throwIfAborted();
    request.assertCallerAuthorized?.();
    if (generation !== holdGeneration() || current() !== link) unavailable();
    authorized();
  };
  const checkReply = () => {
    check();
    (delivery ?? unavailable()).assertDeliveryCurrent();
  };
  check();
  const result = await link.invokeRemoteWorker(peer, REMOTE_DESKTOP_CHANNEL, [message], () => {
    check();
    delivery = link.captureRemoteAgentAccess(peer, true);
  }, true);
  let stopped = false;
  const compensate = async () => {
    if (stopped || message.op !== 'start' || !result.ok || !result.result ||
        typeof result.result !== 'object' || !('lease' in result.result) ||
        typeof result.result.lease !== 'string' || !result.result.lease) return;
    stopped = true;
    const samePeer = () => {
      if (current() !== link) unavailable();
      (delivery ?? unavailable()).assertDeliveryCurrent();
    };
    try {
      samePeer();
      const stop = { op: 'stop', lease: result.result.lease, ...(message.lockOnExit ? { lockScreen: true } : {}) };
      await link.invokeRemoteWorker(peer, REMOTE_DESKTOP_CHANNEL, [stop], samePeer, true);
    } catch {}
  };
  try { checkReply(); } catch (error) {
    await compensate();
    throw error;
  }
  request.registerReplyCheck(() => {
    try { checkReply(); return true; } catch { void compensate(); return false; }
  });
  return result;
}
