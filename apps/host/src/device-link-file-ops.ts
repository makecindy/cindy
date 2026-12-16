import { FILE_BROWSER_REMOTE_OP_CHANNEL } from '@cindy/device-link';
import { createLogger } from '../../desktop/src/main/logger.js';
import {
  getSystemPathBlocklistWithRealpaths,
  isPathAllowedAgainst,
} from '../../desktop/src/main/filePathPolicy.js';
import { readTextFilePreview } from '../../desktop/src/main/text-file-preview.js';
import { resolveWorkspacePathCached } from '../../desktop/src/main/pathResolver.js';
import { checkRemoteWorkingDir } from '../../desktop/src/main/device-link/remote-workdir-guard.js';
import { isIpcError } from '../../desktop/src/shared/ipc-errors.js';
import {
  createFileBrowserRemoteOpHandler,
  READ_ONLY_FILE_BROWSER_REMOTE_OPS,
  type RemoteOpArgs,
} from '../../desktop/src/main/file-browser/deviceOpCore.js';

export interface HostDeviceLinkFileOpsPorts {
  getRipgrepBinaryPath?: () => string | null;
}

export interface HostFileOpRegistrationDeps extends HostDeviceLinkFileOpsPorts {
  assertCurrent: () => void;
  assertCaller: (channel: string) => void;
  captureAccess: (write: boolean) => () => void;
  captureWriteAdmission: () => () => void;
}

export interface HostInvokeRegistrar {
  register(channel: string, handler: (args: unknown[]) => unknown): void;
}

const log = createLogger('host-device-link-file-ops');
const TEXT_PREVIEW_ChanNEL = 'text-file:read-preview';
const FS_RESOLVE_PATH_ChanNEL = 'fs:resolve-path';

function isPathAllowed(filePath: string): boolean {
  return isPathAllowedAgainst(filePath, getSystemPathBlocklistWithRealpaths());
}

export function registerHostFileOpChannels(
  registry: HostInvokeRegistrar,
  deps: HostFileOpRegistrationDeps,
): void {
  const resolveRipgrepBinaryPath = (): string => {
    const injected = deps.getRipgrepBinaryPath?.();
    if (!injected) throw new Error('Host agent runtime unavailable');
    return injected;
  };

  registry.register(TEXT_PREVIEW_ChanNEL, async ([params]) => {
    deps.assertCaller(TEXT_PREVIEW_ChanNEL);
    const checkAccess = deps.captureAccess(false);
    checkAccess();
    const result = await readTextFilePreview(params, {
      isPathAllowed,
      canServeFileTransfer: false,
    });
    checkAccess();
    return result;
  });

  registry.register(FS_RESOLVE_PATH_ChanNEL, async ([raw]) => {
    deps.assertCaller(FS_RESOLVE_PATH_ChanNEL);
    const checkAccess = deps.captureAccess(false);
    checkAccess();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 'none' as const, candidates: [] as string[] };
    }
    const params = raw as { href?: unknown; workingDir?: unknown; refresh?: unknown };
    if (typeof params.href !== 'string' || typeof params.workingDir !== 'string') {
      return { status: 'none' as const, candidates: [] as string[] };
    }
    const result = await resolveWorkspacePathCached(params.href, params.workingDir, {
      isPathAllowed,
      refresh: params.refresh === true,
    }).catch((err) => {
      if (isIpcError(err)) throw err;
      log.warn('fs:resolve-path failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
    checkAccess();
    if (result === null) return { status: 'none' as const, candidates: [] as string[] };
    return result;
  });

  const handleFileBrowserRemoteOp = createFileBrowserRemoteOpHandler({
    checkRemoteWorkingDir: (dir) => checkRemoteWorkingDir(dir),
    getRipgrepBinaryPath: () => resolveRipgrepBinaryPath(),
    captureWriteAdmission: () => deps.captureWriteAdmission(),
    assertCurrent: () => deps.assertCurrent(),
    capabilities: {
      fileRead: false,
      dirExport: false,
      folderAttachment: false,
    },
    resolveWorkdirExecution: (_workdir, localProbe) =>
      Promise.resolve(
        localProbe.allowed
          ? { kind: 'local' as const }
          : localProbe.reason === 'timeout' || localProbe.reason === 'unavailable'
            ? { kind: 'unavailable' as const, reason: localProbe.reason }
            : { kind: 'local' as const },
      ),
  });

  registry.register(FILE_BROWSER_REMOTE_OP_CHANNEL, async ([args]) => {
    const op = (args as RemoteOpArgs | undefined)?.op;
    const checkAccess = deps.captureAccess(
      !(typeof op === 'string' && READ_ONLY_FILE_BROWSER_REMOTE_OPS.has(op)),
    );
    checkAccess();
    const result = await handleFileBrowserRemoteOp(args as RemoteOpArgs);
    checkAccess();
    return result;
  });
}
