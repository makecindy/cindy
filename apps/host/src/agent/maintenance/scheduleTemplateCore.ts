import { isScopedPeer } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, peekCommittedAppSession,
} from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import {
  captureTemplateAuthority, templateCreateChannel, templateSender,
} from '../../../../desktop/src/main/maker-ipc/scheduleTemplateCreateCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { createHostScheduler } from '../scheduler.js';

interface Target {
  createFromTemplate: ReturnType<typeof createHostScheduler>['createFromTemplate'] | null;
  deliver(): void;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original schedule template caller required');
}

export function createScheduleTemplateTarget(capture: () => Target | null) {
  async function create(args: readonly unknown[], sender: () => void, reply?: HostIpcHandlerContext['registerReplyCheck']) {
    if (args.length !== 1) throwIpcError('INVALID_PARAMS', 'One schedule template request required');
    const authority = captureTemplateAuthority(sender, peekCommittedAppSession, getCurrentDbClientSnapshot, isAppSessionBoundaryPending);
    const target = capture();
    if (!target?.createFromTemplate) throwIpcError('PRECONDITION_FAILED', 'Schedule template writer unavailable');
    const deliver = () => { authority.deliver(); target.deliver(); };
    reply?.(() => { try { deliver(); return true; } catch { return false; } });
    const result = await target.createFromTemplate(args[0], authority);
    deliver();
    return result;
  }

  return {
    async native(args: readonly unknown[], request: HostIpcHandlerContext) {
      const { nativeHostInstance, callerDocument, signal, registerReplyCheck, assertCallerAuthorized } = request;
      if (getDeviceLinkInvokeContext() || !nativeHostInstance || !callerDocument || !registerReplyCheck || !assertCallerAuthorized) deny();
      const lifetime = getHostDocumentLifetime(request);
      const owner = { ...request.owner };
      return create(args, templateSender(false, undefined, () => {
        signal.throwIfAborted();
        assertCallerAuthorized();
        return !getDeviceLinkInvokeContext() && request.caller === 'local' && request.callerDocument === callerDocument &&
          request.nativeHostInstance === nativeHostInstance && request.signal === signal && !lifetime.aborted &&
          getHostDocumentLifetime(request) === lifetime && matchesHostIpcOwnerStamp(owner, request.owner) &&
          matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp());
      }), registerReplyCheck);
    },
    async device(...args: unknown[]) {
      const origin = getDeviceLinkInvokeContext();
      if (!origin || origin.channel !== templateCreateChannel || origin.sharedTask || isScopedPeer(origin.controllerDeviceId)) deny();
      const peer = origin.controllerDeviceId;
      const check = templateSender(true, peer, () => false);
      return create(args, () => {
        if (origin.channel !== templateCreateChannel || origin.controllerDeviceId !== peer || origin.sharedTask) deny();
        check();
      });
    },
  };
}
