/**
 * Node Host registration for file, path, @-resource, and file-browser Device Link channels.
 *
 * Channels wired here (PR A):
 *   1. `text-file:read-preview`   — read-only text preview with system blocklist + realpath check + 10 MiB / transferRequired bounds
 *   2. `fs:resolve-path`          — read-only workspace path resolver (direct / ~ / bounded async BFS)
 *   3. `maker:scan-at-resources`  — read-only `@` palette resource & Claude project-agent scan
 *   4. `file-browser:remote-op`   — local workdir file-browser operations (v1 without `fs-watch` subscription/watcher;
 *                                   `fs-watch:<workdir>` subscribes remain silent no-ops in subscriptions.ts,
 *                                   so controllers degrade gracefully to manual refresh)
 *
 * Profile coexistence (coexistence plan A):
 *   All read-only channels and read-only ops inside `file-browser:remote-op` stay allowed while a Desktop
 *   holds the profile; write ops inside `file-browser:remote-op` are refused via `refuseWhileHeld()`.
 */

import path from 'node:path';
import { FILE_BROWSER_REMOTE_OP_CHANNEL } from '@cindy/device-link';
import { MAKER_INVOKE } from '../../desktop/src/main/maker-ipc/channels.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import {
  getSystemPathBlocklistWithRealpaths,
  isPathAllowedAgainst,
} from '../../desktop/src/main/filePathPolicy.js';
import { readTextFilePreview } from '../../desktop/src/main/text-file-preview.js';
import { resolveWorkspacePathCached } from '../../desktop/src/main/pathResolver.js';
import {
  scanAtResourcesCore,
  type ScanAtResourcesMakerPort,
} from '../../desktop/src/main/maker-ipc/scanAtResourcesCore.js';
import { checkRemoteWorkingDir } from '../../desktop/src/main/device-link/remote-workdir-guard.js';
import {
  createFileBrowserRemoteOpHandler,
  type RemoteOpArgs,
} from '../../desktop/src/main/file-browser/deviceOpCore.js';
import { createAgentRuntimeConfigs } from '../../desktop/src/main/maker-host/runtimeConfigsCore.js';
import { hostRuntimeLayout } from './runtime-layout.mjs';

export interface HostDeviceLinkFileOpsPorts {
  /** Live Maker port for `maker:scan-at-resources`. Omitted/null returns a structured unavailable response. */
  getMaker?: () => ScanAtResourcesMakerPort | null;
  /** Bundled ripgrep path for `file-browser:remote-op` (`listAllFiles` / `searchCollect`). */
  getRipgrepBinaryPath?: () => string | null;
}

export interface HostFileOpRegistrationDeps extends HostDeviceLinkFileOpsPorts {
  profileDir: string;
  assertCurrent: () => void;
  refuseWhileHeld: () => void;
}

export interface HostInvokeRegistrar {
  register(channel: string, handler: (args: unknown[]) => unknown): void;
}

const log = createLogger('host-device-link-file-ops');

function isPathAllowed(filePath: string): boolean {
  return isPathAllowedAgainst(filePath, getSystemPathBlocklistWithRealpaths());
}

/**
 * Register the 4 file/path Device Link channels on the Node Host invoke registry.
 */
export function registerHostFileOpChannels(
  registry: HostInvokeRegistrar,
  deps: HostFileOpRegistrationDeps,
): void {
  let fallbackRipgrepResolver: (() => string) | null = null;
  const resolveRipgrepBinaryPath = (): string => {
    const injected = deps.getRipgrepBinaryPath?.();
    if (injected) return injected;
    if (!fallbackRipgrepResolver) {
      const harnessRoot = hostRuntimeLayout().harnessRoot;
      const runtimeConfigs = createAgentRuntimeConfigs({
        userDataPath: () => deps.profileDir,
        ripgrepCandidates: (key) => [path.join(harnessRoot, 'ripgrep-bin', key)],
        codexBinaryPath: () => undefined,
      });
      fallbackRipgrepResolver = runtimeConfigs.getRipgrepBinaryPath;
    }
    return fallbackRipgrepResolver();
  };

  // 1. Narrow read-only text preview (system blocklist + symlink realpath + non-regular file guard).
  // Node Host does not serve `device-link:media:fetch` (fetchLocalMediaToOss is unbound), so pass
  // `canServeFileTransfer: false` to return structured `oversize` instead of `transferRequired: true`.
  registry.register('text-file:read-preview', async ([params]) => {
    deps.assertCurrent();
    const result = await readTextFilePreview(params, {
      isPathAllowed,
      canServeFileTransfer: false,
    });
    deps.assertCurrent();
    return result;
  });

  // 2. Read-only workspace path resolver (direct / ~ / bounded async BFS).
  registry.register('fs:resolve-path', async ([raw]) => {
    deps.assertCurrent();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 'none' as const, candidates: [] as string[] };
    }
    const params = raw as { href?: unknown; workingDir?: unknown; refresh?: unknown };
    if (typeof params.href !== 'string' || typeof params.workingDir !== 'string') {
      return { status: 'none' as const, candidates: [] as string[] };
    }
    try {
      const result = await resolveWorkspacePathCached(params.href, params.workingDir, {
        isPathAllowed,
        refresh: params.refresh === true,
      });
      deps.assertCurrent();
      return result;
    } catch (err) {
      log.warn('fs:resolve-path failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { status: 'none' as const, candidates: [] as string[] };
    }
  });

  // 3. Read-only `@` palette resource scan (workspace files + Claude project agents).
  // Remote invokes never prepare project skill links (matching Desktop register.ts).
  registry.register(MAKER_INVOKE.SCAN_AT_RESOURCES, async ([agentKind, params]) => {
    deps.assertCurrent();
    const maker = deps.getMaker?.() ?? null;
    if (!maker) {
      return {
        success: false,
        error: 'Agent runtime is unavailable',
        items: [],
        truncated: false,
      };
    }
    const result = await scanAtResourcesCore(maker, agentKind, params, { log });
    deps.assertCurrent();
    return result;
  });

  // 4. Local workdir file-browser operations (v1 without `fs-watch` watcher).
  // Desktop-only media/export capabilities (fileUrl / exportFile / exportDir / folderAttachment)
  // are explicitly advertised as false so controllers fall back cleanly instead of invoking them.
  const handleFileBrowserRemoteOp = createFileBrowserRemoteOpHandler({
    checkRemoteWorkingDir: (dir) => checkRemoteWorkingDir(dir),
    getRipgrepBinaryPath: () => resolveRipgrepBinaryPath(),
    assertWriteAllowed: () => deps.refuseWhileHeld(),
    assertCurrent: () => deps.assertCurrent(),
    capabilities: {
      fileRead: false,
      dirExport: false,
      folderAttachment: false,
    },
  });

  registry.register(FILE_BROWSER_REMOTE_OP_CHANNEL, async ([args]) =>
    handleFileBrowserRemoteOp(args as RemoteOpArgs),
  );
}
