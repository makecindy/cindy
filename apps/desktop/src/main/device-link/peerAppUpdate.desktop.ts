import { app } from 'electron';

import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { readRelaunchActivityStatus, readRelaunchBlockingActivity } from '../relaunchBusyActivityIpc.js';
import {
  applyConfirmedAppUpdateForAgent,
  checkAppUpdateForAgent,
  readAutoUpdatePolicyForPeer,
  readIdleInstallBlockReasonForPeer,
  writeAutoUpdatePolicyForPeer,
} from '../updateService.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from './broadcast-tap.js';
import {
  SELF_REQUESTER_ID,
  createPeerAppUpdateHandler,
  peerIdleWait,
  type PeerAppUpdateHandler,
} from './peerAppUpdate.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';

const log = createLogger('peer-app-update');

let instance: PeerAppUpdateHandler | null = null;

export function getDesktopPeerAppUpdateHandler(options: {
  remotelyUsed(ignoredViewerDeviceId?: string): boolean;
}): PeerAppUpdateHandler {
  instance ??= createPeerAppUpdateHandler({
    platform: process.platform,
    runtimeKind: 'desktop',
    appVersion: () => app.getVersion(),
    check: checkAppUpdateForAgent,
    apply: applyConfirmedAppUpdateForAgent,
    isBusy: async () => (await readRelaunchBlockingActivity()).busy,
    readActivity: readRelaunchActivityStatus,
    readIdleWait: async (requesterDeviceId, targetVersion) => {
      const viewer = requesterDeviceId === SELF_REQUESTER_ID ? undefined : requesterDeviceId;
      return peerIdleWait(await readIdleInstallBlockReasonForPeer(viewer, targetVersion), {
        tasksRunning: async () => (await readRelaunchBlockingActivity()).busy,
        remotelyUsed: () => options.remotelyUsed(viewer),
      });
    },
    allowsRequester: (requesterDeviceId) => {
      if (requesterDeviceId === SELF_REQUESTER_ID) return true;
      const settings = readDeviceLinkSettings();
      return settings.remoteControlEnabled && !settings.revokedControllers.includes(requesterDeviceId);
    },
    readPolicy: readAutoUpdatePolicyForPeer,
    writePolicy: writeAutoUpdatePolicyForPeer,
    captureScope: () => {
      if (isAppSessionBoundaryPending()) return () => false;
      const scope = captureDataOwnerBroadcastScope();
      return () => !isAppSessionBoundaryPending() && isDataOwnerBroadcastScopeCurrent(scope);
    },
    now: () => Date.now(),
    log: {
      info: (message, meta) => log.info(message, meta ?? {}),
      warn: (message, meta) => log.warn(message, meta ?? {}),
    },
  });
  return instance;
}
