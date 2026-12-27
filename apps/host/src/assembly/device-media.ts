import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import type { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createDeviceMedia, type DeviceMediaPorts } from '../agent/deviceMediaCore.js';
import { evaluateTaskCopyPeerAttachmentPolicy } from '../device-link/taskCopyPeerAttachmentCore.js';
import { createDeviceFileUpload } from './device-file-upload.js';
import type { WorktreesServices } from './wiring/worktrees.js';

type Source = Pick<WorktreesServices, 'account' | 'hostWriteRefusal' | 'serverApi'>;
const sources = new WeakMap<Source['hostWriteRefusal'], ReturnType<typeof createDeviceFileUpload>>();

export function wireDeviceMediaSource(ports: Source) {
  if (typeof ports.hostWriteRefusal === 'function') sources.set(ports.hostWriteRefusal, createDeviceFileUpload(ports));
  return {};
}

export function assembleDeviceMedia(options: Pick<DeviceMediaPorts, 'access'> & {
  profileDir: string;
  hostWriteRefusal?: Source['hostWriteRefusal'];
  inspectDeviceLinkSettings: ReturnType<typeof createDeviceLinkSettingsStore>['inspectDeviceLinkSettings'];
}) {
  function transfer() {
    const source = options.hostWriteRefusal && sources.get(options.hostWriteRefusal);
    if (!source) throw new Error('Host file transfer unavailable');
    return source;
  }
  return createDeviceMedia({
    access: options.access,
    uploadLocalFile: async (...args) => transfer().uploadLocalFile(...args),
    removeRemote: async (...args) => transfer().removeRemote(...args),
    assertUploadAllowed() {
      const settings = options.inspectDeviceLinkSettings();
      const { blockedReason } = evaluateTaskCopyPeerAttachmentPolicy({
        profileDir: options.profileDir, ownerId: getActiveAppSession().dataOwnerId ?? '', peerDeviceId: null,
        settingsReady: settings.status === 'ready', settings: settings.status === 'ready' ? settings.value : {},
        encryptedTransportActive: false, directTransportActive: false,
      });
      if (blockedReason) throwIpcError('UNSUPPORTED_CAPABILITY', `This computer cannot send files to another device now: ${blockedReason}`);
    },
  });
}
