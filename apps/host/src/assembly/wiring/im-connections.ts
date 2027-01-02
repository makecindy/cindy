import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type {
  ImColdSettingsLaneRuntime,
  ImColdSettingsScope,
} from '../../agent/imColdSettingsCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { ImServices } from './im.js';
import type { SessionsServices } from './sessions.js';
import type { SharedWiringServices } from './services.js';

export type ImConnectionsServices = Pick<
  SharedWiringServices,
  | 'admission'
  | 'agentGraph'
  | 'captureDocument'
  | 'hostLog'
  | 'hostWriteRefusal'
  | 'inputQueue'
  | 'profileDir'
  | 'readSessionOwnerStamp'
  | 'sessionControlAdmission'
  | 'taskWriteAdmission'
> & Pick<ImServices, 'telegram'> & Pick<SessionsServices, 'interactionBroker'> & {
  readonly readCompanionRoute?: ImColdSettingsScope['readCompanionRoute'];
  readonly runtimeSelection?: {
    capturePendingSwitchForRestart(sessionId: string): Promise<unknown>;
    clearPendingSwitchForRestart(sessionId: string, captured: unknown): Promise<boolean>;
    publishPendingSwitchCleared(sessionId: string): void;
  };
};

export function wireImConnections(ports: ImConnectionsServices) {
  return {
    captureImColdSettings(caller: HostIpcHandlerContext): ImColdSettingsScope {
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
      const assertIdentity = () => {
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
      };
      const assertDelivery = () => {
        assertIdentity();
        const deliveryLease = lease as { assertDeliveryCurrent?(): void; assertCurrent(): void };
        if (typeof deliveryLease.assertDeliveryCurrent === 'function') deliveryLease.assertDeliveryCurrent();
        else deliveryLease.assertCurrent();
      };
      const assertCurrent = () => {
        assertIdentity();
        if (ports.hostWriteRefusal()) {
          throwIpcError('PRECONDITION_FAILED', 'Host profile is on hold');
        }
        if (ports.taskWriteAdmission.profileHoldGeneration() !== holdGeneration) {
          throwIpcError('PRECONDITION_FAILED', 'Profile hold changed during request');
        }
        lease.assertCurrent();
      };
      assertCurrent();
      registerReplyCheck(() => {
        try {
          assertDelivery();
          return true;
        } catch {
          return false;
        }
      });
      const initialQueue = ports.inputQueue;
      const laneRuntimeView: ImColdSettingsLaneRuntime | null = initialQueue ? {
        isTurnRunning: sessionId =>
          initialQueue.isTurnRunning(sessionId)
          || ports.agentGraph?.maker.getSession(sessionId)?.isTurnRunning?.() === true,
        resetAutoResumeForExplicitStop: sessionId => initialQueue.resetAutoResumeForExplicitStop(sessionId),
        pauseGoalForExplicitStop: sessionId => initialQueue.pauseGoalForExplicitStop(sessionId),
        stop: (sessionId, options, lifecycle, assertAuthority) =>
          initialQueue.stop(sessionId, options, lifecycle, assertAuthority),
        recovery: () => initialQueue.contextRecoveryRollover(),
        detachInteractions: sessionId => ports.interactionBroker?.detach(sessionId, 'session_closed'),
        onSessionClosed: sessionId => initialQueue.orcaCoordinator().onSessionClosed(sessionId),
        capturePendingSwitch: sessionId =>
          ports.runtimeSelection?.capturePendingSwitchForRestart(sessionId) ?? Promise.resolve(undefined),
        clearPendingSwitch: (sessionId, captured) =>
          ports.runtimeSelection?.clearPendingSwitchForRestart(sessionId, captured) ?? Promise.resolve(false),
        onPendingSwitchCleared: sessionId => ports.runtimeSelection?.publishPendingSwitchCleared(sessionId),
      } : null;
      return {
        profileDir: ports.profileDir,
        readCompanionRoute: ports.readCompanionRoute,
        owner: { ...owner },
        signal: AbortSignal.any([signal, lifetime, docScope.signal]),
        assertCurrent,
        assertDelivery,
        readDbSnapshot: () => getCurrentDbClientSnapshot(),
        telegram: () => ports.telegram,
        laneRuntime: () => (ports.inputQueue === initialQueue ? laneRuntimeView : null),
        warn: message => ports.hostLog.warn(message),
      };
    },
  };
}
