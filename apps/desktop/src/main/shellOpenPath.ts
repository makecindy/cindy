import * as cindyMediaBlobStore from './cindy-media/blobStore.desktop.js';
import { resolveAbsoluteLocalPathTarget } from './pluginFileOpenerPath.js';

export {
  isLocalOriginalForPluginOpen,
  resolveAbsoluteLocalPathTarget,
  resolveLocalOriginalForPluginOpen,
} from './pluginFileOpenerPath.js';

export function resolveShellOpenPathTarget(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!value) return null;
  const localTarget = resolveAbsoluteLocalPathTarget(value, platform);
  if (localTarget !== null) return localTarget;
  if (value.startsWith('cindy-media://')) return cindyMediaBlobStore.resolveSafe(value).absPath;
  return null;
}
