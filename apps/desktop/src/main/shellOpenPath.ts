/** Resolve user-openable local paths without exposing media-store paths to renderer. */

import * as cindyMediaBlobStore from './cindy-media/blobStore.desktop.js';
import { resolveAbsoluteLocalPathTarget } from './pluginFileOpenerPath.js';

export {
  isLocalOriginalForPluginOpen,
  resolveAbsoluteLocalPathTarget,
  resolveLocalOriginalForPluginOpen,
} from './pluginFileOpenerPath.js';

/**
 * Chat history persists managed media as a stable `cindy-media://` reference.
 * Resolve that reference inside main immediately before a user-initiated OS
 * open; ordinary callers retain the existing absolute-path contract.
 */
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
