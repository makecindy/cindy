import { FILE_BROWSER_REMOTE_OP_CHANNEL } from '@cindy/device-link';
import type { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { setTopicsReleasedListener, setTopicsSubscribedListener } from '../../../desktop/src/main/device-link/subscriptions.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createDeviceFileBrowser, type DeviceFilePorts } from '../agent/deviceFileBrowserCore.js';
import type { WorktreesServices } from './wiring/worktrees.js';

type Source = Pick<WorktreesServices, 'agentGraph' | 'hostWriteRefusal'>;
const sources = new WeakMap<Source['hostWriteRefusal'], Source>();
let listening: object | null = null;

export function wireDeviceFileSource(ports: Source): void {
  if (typeof ports.hostWriteRefusal === 'function') sources.set(ports.hostWriteRefusal, ports);
}

export function registerDeviceFileBrowser(options: Omit<DeviceFilePorts, 'logger' | 'rgPath'> & {
  hostWriteRefusal?: Source['hostWriteRefusal'];
  registry: Pick<ReturnType<typeof createInvokeRegistry>, 'register'>;
}) {
  const { hostWriteRefusal, registry, ...ports } = options;
  const files = createDeviceFileBrowser({
    ...ports,
    logger: createLogger('device-file-browser'),
    rgPath() {
      const graph = hostWriteRefusal && sources.get(hostWriteRefusal)?.agentGraph;
      if (!graph) throw new Error('Host agent runtime unavailable');
      return graph.getRipgrepBinaryPath();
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
