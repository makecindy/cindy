import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ImHookReadScope } from '../../agent/imHookReadsCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { bindHostOrgImLanes } from '../org-im-lanes.js';
import type { SharedWiringServices } from './services.js';

export type ImHookReadsServices = Pick<
  SharedWiringServices,
  | 'admission'
  | 'captureDocument'
  | 'captureOfficialIm'
  | 'captureOwnerCredentials'
  | 'hostWriteRefusal'
  | 'profileDir'
  | 'readSessionOwnerStamp'
  | 'sessionControlAdmission'
  | 'taskWriteAdmission'
>;

export function wireImHookReads(ports: ImHookReadsServices) {
  bindHostOrgImLanes(ports);
  return {
    captureImHookReads(caller: HostIpcHandlerContext): ImHookReadScope {
      if (getDeviceLinkInvokeContext()) {
        throwIpcError('PERMISSION_DENIED', 'Native local window required');
      }
      const { callerDocument, assertCallerAuthorized, registerReplyCheck, onReplyFinished, owner, signal } = caller;
      if (
        caller.caller !== 'local'
        || !callerDocument
        || !assertCallerAuthorized
        || !registerReplyCheck
        || !onReplyFinished
        || signal.aborted
      ) {
        throwIpcError('PERMISSION_DENIED', 'Native authenticated document required');
      }
      if (ports.hostWriteRefusal()) {
        throwIpcError('PRECONDITION_FAILED', 'Host profile is on hold');
      }
      const lease = ports.sessionControlAdmission?.current() ?? ports.admission;
      if (!lease) {
        throwIpcError('PRECONDITION_FAILED', 'Host admission lease unavailable');
      }
      lease.assertCurrent();
      const lifetime = getHostDocumentLifetime(caller);
      const docScope = ports.captureDocument(caller);
      if (!docScope) {
        throwIpcError('PERMISSION_DENIED', 'Native authenticated document required');
      }
      let physicalProfile: string;
      try {
        physicalProfile = realpathSync.native(ports.profileDir);
      } catch {
        throwIpcError('PERMISSION_DENIED', 'Profile directory is unavailable');
      }
      if (lease.profile !== physicalProfile) {
        throwIpcError('PRECONDITION_FAILED', 'Admission lease profile mismatch');
      }
      const holdGeneration = ports.taskWriteAdmission.profileHoldGeneration();
      const assertCurrent = () => {
        if (
          signal.aborted
          || lifetime.aborted
          || docScope.signal.aborted
          || caller.callerDocument !== callerDocument
          || getHostDocumentLifetime(caller) !== lifetime
        ) {
          throwIpcError('PRECONDITION_FAILED', 'Request document retired');
        }
        if (ports.taskWriteAdmission.isOwnerBoundaryPending()) {
          throwIpcError('OWNER_CHANGED', 'Active account is switching');
        }
        const liveStamp = ports.readSessionOwnerStamp();
        if (!liveStamp || !owner.dataOwnerId || !matchesHostIpcOwnerStamp(owner, liveStamp)) {
          throwIpcError('OWNER_CHANGED', 'Active account changed');
        }
        const currentLease = ports.sessionControlAdmission?.current() ?? ports.admission;
        if (currentLease !== lease || lease.profile !== physicalProfile) {
          throwIpcError('PRECONDITION_FAILED', 'Host admission lease changed');
        }
        assertCallerAuthorized();
        docScope.assertCurrent();
        if (ports.hostWriteRefusal()) {
          throwIpcError('PRECONDITION_FAILED', 'Host profile is on hold');
        }
        if (ports.taskWriteAdmission.profileHoldGeneration() !== holdGeneration) {
          throwIpcError('PRECONDITION_FAILED', 'Profile hold changed during read');
        }
        lease.assertCurrent();
      };
      assertCurrent();
      registerReplyCheck(() => {
        try {
          assertCurrent();
          return true;
        } catch {
          return false;
        }
      });
      return {
        profileDir: ports.profileDir,
        owner: { ...owner },
        assertCurrent,
        captureCredentialCodec: () => ports.captureOwnerCredentials('codec', assertCurrent),
        captureOfficial: () => ports.captureOfficialIm(),
        readDbSnapshot: () => getCurrentDbClientSnapshot(),
      };
    },
  };
}
