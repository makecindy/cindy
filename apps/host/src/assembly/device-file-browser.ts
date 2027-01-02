import { FILE_BROWSER_REMOTE_OP_CHANNEL } from '@cindy/device-link';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import type { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { setTopicsReleasedListener, setTopicsSubscribedListener } from '../../../desktop/src/main/device-link/subscriptions.js';
import type { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createDeviceFileBrowser, type DeviceFilePorts } from '../agent/deviceFileBrowserCore.js';
import { evaluateTaskCopyPeerAttachmentPolicy } from '../device-link/taskCopyPeerAttachmentCore.js';
import { createDeviceFileUpload } from './device-file-upload.js';
import type { WorktreesServices } from './wiring/worktrees.js';

type Source = Pick<WorktreesServices, 'account' | 'agentGraph' | 'hostWriteRefusal' | 'serverApi'>;
const sources = new WeakMap<Source['hostWriteRefusal'], { ports: Source; upload: ReturnType<typeof createDeviceFileUpload> }>();
let listening: object | null = null;

export function wireDeviceFileSource(ports: Source): void {
  if (typeof ports.hostWriteRefusal === 'function') sources.set(ports.hostWriteRefusal, { ports, upload: createDeviceFileUpload(ports) });
}

export function registerDeviceFileBrowser(options: Omit<DeviceFilePorts, 'logger' | 'rgPath' | 'upload' | 'assertUploadAllowed'> & {
  inspectDeviceLinkSettings: ReturnType<typeof createDeviceLinkSettingsStore>['inspectDeviceLinkSettings'];
  hostWriteRefusal?: Source['hostWriteRefusal'];
  registry: Pick<ReturnType<typeof createInvokeRegistry>, 'register'>;
}) {
  const { hostWriteRefusal, inspectDeviceLinkSettings, registry, ...ports } = options;
  const wired = () => hostWriteRefusal && sources.get(hostWriteRefusal);
  const files = createDeviceFileBrowser({
    ...ports,
    logger: createLogger('device-file-browser'),
    rgPath() {
      const graph = wired()?.ports.agentGraph;
      if (!graph) throw new Error('Host agent runtime unavailable');
      return graph.getRipgrepBinaryPath();
    },
    assertUploadAllowed() {
      const settings = inspectDeviceLinkSettings();
      const { blockedReason } = evaluateTaskCopyPeerAttachmentPolicy({
        profileDir: ports.profileDir, ownerId: getActiveAppSession().dataOwnerId ?? '', peerDeviceId: null,
        settingsReady: settings.status === 'ready', settings: settings.status === 'ready' ? settings.value : {},
        encryptedTransportActive: false, directTransportActive: false,
      });
      if (blockedReason) throwIpcError('UNSUPPORTED_CAPABILITY', `This computer cannot upload files for another device now: ${blockedReason}`);
    },
    async upload(file, uploading) {
      const source = wired();
      if (!source) throw new Error('Host file transfer unavailable');
      return source.upload.uploadLocalFile(file, uploading);
    },
  });
  registry.register(FILE_BROWSER_REMOTE_OP_CHANNEL, files.invoke);
  listening = files;
  setTopicsSubscribedListener(files.subscribed);
  setTopicsReleasedListener(files.released);
  return {
    ...files,
    dispose() {
      files.dispose();
      if (listening !== files) return;
      listening = null;
      setTopicsSubscribedListener(null);
      setTopicsReleasedListener(null);
    },
  };
}
