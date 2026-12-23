import type { PeerLinks } from '@cindy/agent-net';
import { isProviderSharePeer, isScopedPeer } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated,
} from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';

type Check = () => void;
export interface RemoteAnswerRequest {
  signal: AbortSignal;
  owner: HostIpcOwnerStamp;
  assertCallerAuthorized: Check;
  registerReplyCheck(check: () => boolean): void;
}

export interface DeviceAnswerPort {
  remote(request: RemoteAnswerRequest, sessionId: string, raw: unknown): Promise<unknown>;
}

export interface DeviceAnswerBinding {
  port: DeviceAnswerPort | undefined;
  onAccessChanged(listener: (scope: 'all' | { deviceId: string }) => void): Check;
  client(): Pick<PeerLinks, 'onFrame' | 'onInboundPeerReleased' | 'onPeerStreamAccepted' | 'onPeerRouteStateChanged'> & {
    connectionFor(peer: string): Pick<PeerLinks, 'onStatusChange'>;
  };
  captureLink(peer: string): () => boolean;
  captureAccess(peer: string): Check & { assertDeliveryCurrent: Check };
}

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'ANSWER_CALL_AUTHORIZATION_EXPIRED');
}

function origin(sessionId: unknown) {
  const source = getDeviceLinkInvokeContext();
  const peer = source?.controllerDeviceId;
  if (!source || source.channel !== RICH_ANSWER_CALL_CHANNEL || source.sharedTask ||
      typeof peer !== 'string' || !peer.trim() || isProviderSharePeer(peer) || isScopedPeer(peer)) {
    throwIpcError('PRECONDITION_FAILED', 'ANSWER_CALL_OWNER_ONLY');
  }
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throwIpcError('INVALID_PARAMS', 'ANSWER_CALL_INVALID_REQUEST');
  }
  return { source, peer, sessionId };
}

export function createDeviceAnswer(args: {
  deviceAnswer?: DeviceAnswerBinding;
  answerPluginCall?(caller: string, sessionId: string, raw: unknown, check: Check): Promise<unknown>;
  assertCurrent: Check;
  refuseWhileHeld: Check;
}) {
  const active = new Set<AbortController>();
  const binding = args.deviceAnswer;
  let disposed = false;

  async function invoke([value, raw]: unknown[]) {
    if (disposed) denied();
    args.refuseWhileHeld();
    args.assertCurrent();
    const { source, peer, sessionId } = origin(value);
    if (binding === undefined) {
      const legacy = args.answerPluginCall ?? denied();
      const check = () => {
        if (disposed) denied();
        args.assertCurrent();
        args.refuseWhileHeld();
      };
      const result = await legacy(`device:${peer}`, sessionId, raw, check);
      if (disposed) denied();
      args.assertCurrent();
      return result;
    }
    if (typeof binding?.port?.remote !== 'function') denied();
    const owner = Object.freeze({ ...getActiveDataOwnerPushStamp() });
    const snapshot = getCurrentDbClientSnapshot();
    const link = binding.captureLink(peer);
    const access = binding.captureAccess(peer);
    const client = binding.client();
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort();
    const checks: Array<() => boolean> = [];
    const releases: Check[] = [];
    const assertCallerAuthorized = () => {
      const context = getDeviceLinkInvokeContext();
      if (disposed || signal.aborted || (context && context !== source) || source.controllerDeviceId !== peer ||
          source.channel !== RICH_ANSWER_CALL_CHANNEL || source.sharedTask || !owner.dataOwnerId ||
          isAppSessionBoundaryPending() || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp()) ||
          !snapshot || snapshot.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== snapshot ||
          binding.client() !== client || !link()) denied();
      args.assertCurrent();
      access.assertDeliveryCurrent();
    };
    const revalidate = () => {
      try { if (!link()) abort(); } catch { abort(); }
    };
    const request: RemoteAnswerRequest = {
      signal, owner, assertCallerAuthorized,
      registerReplyCheck(check) {
        if (signal.aborted || typeof check !== 'function') denied();
        checks.push(check);
      },
    };
    active.add(controller);
    try {
      releases.push(onAppSessionInvalidated(abort));
      releases.push(onCurrentDbClientInstalled(abort));
      releases.push(client.onInboundPeerReleased(id => { if (id === peer) abort(); }));
      releases.push(client.onPeerRouteStateChanged(change => {
        if (change.deviceId === peer && change.state === 'offline') abort();
      }));
      releases.push(binding.onAccessChanged(scope => { if (scope === 'all' || scope.deviceId === peer) abort(); }));
      releases.push(client.onPeerStreamAccepted(id => { if (id === peer) revalidate(); }));
      releases.push(client.connectionFor(peer).onStatusChange(status => { if (status !== 'online') abort(); }));
      releases.push(client.onFrame(frame => {
        if (frame.src !== peer) return;
        if (frame.kind === 'link-close') abort();
        if (frame.kind === 'link-open') revalidate();
      }));
      assertCallerAuthorized();
      args.refuseWhileHeld();
      access();
      const result = await binding.port.remote(request, sessionId, raw);
      if (!checks.length || !checks.every(check => check() === true)) denied();
      assertCallerAuthorized();
      return result;
    } finally {
      active.delete(controller);
      for (const release of releases) release();
      abort();
    }
  }

  return {
    invoke,
    dispose() {
      disposed = true;
      for (const controller of active) controller.abort();
      active.clear();
    },
  };
}
