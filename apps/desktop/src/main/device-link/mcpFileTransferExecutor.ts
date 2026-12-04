/**
 * Production initiator executor for `transfer_file_between_devices` (`cindy_helper` MCP tool).
 * Zero Electron imports so it can be shared between `mcp-providers.ts` and unit tests.
 *
 * Security invariants:
 * - Same-account owner tasks only (rejects shared-task and provider-share peers/tasks).
 * - Resolves the caller task's execution location from the trusted session snapshot before
 *   reading or writing any local filesystem path.
 * - Rejects SSH tasks (`context.remoteHostId` or DB `row.remoteHostId`) from reading or
 *   writing Desktop's local filesystem even when a local directory has the same path.
 * - Fails closed when the caller session cannot be verified or is deleted.
 */

import {
  extractFileTransferErrorCode,
  isProviderSharePeer,
  isSharedTaskPeer,
  type FileConflictPolicy,
  type ResumableTransferSource,
  type ResumableTransferTarget,
} from '@cindy/device-link';
import {
  resolveSafeDestinationDir,
  resolveSafeSourceFile,
  type ManagedTransferRecord,
} from './resumableFileTransferCore.js';
import { isSessionExecutedLocally } from './resumableFileTransferRoots.js';

export interface McpFileTransferContext {
  sessionId?: string;
  workingDir?: string;
  remoteHostId?: string;
}

export interface McpFileTransferParams {
  action: 'send' | 'receive' | 'status' | 'resume' | 'cancel' | 'list';
  deviceId?: string;
  localPath?: string;
  remoteWorkdir?: string;
  remoteRelPath?: string;
  targetKind?: 'workdir' | 'inbox';
  conflictPolicy?: FileConflictPolicy;
  transferId?: string;
}

export interface TrustedTransferSessionSnapshot {
  status?: string | null;
  workingDir?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  executionDeviceId?: string | null;
}

export interface McpFileTransferManagerLike {
  list(): ManagedTransferRecord[];
  get(id: string): ManagedTransferRecord | null;
  resume(id: string): boolean;
  cancel(id: string): boolean;
  sendFile(params: {
    peerDeviceId: string;
    localFilePath: string;
    target?: ResumableTransferTarget;
    conflictPolicy?: FileConflictPolicy;
  }): Promise<ManagedTransferRecord>;
  receiveFile(params: {
    peerDeviceId: string;
    source: ResumableTransferSource;
    localDestDir?: string;
    conflictPolicy?: FileConflictPolicy;
  }): Promise<ManagedTransferRecord>;
}

export interface McpFileTransferExecutorDeps {
  isSessionSharedTaskActive(sessionId: string): boolean;
  isAppSessionBoundaryPending(): boolean;
  getSessionSnapshot(sessionId: string): Promise<TrustedTransferSessionSnapshot | null>;
  getSelfDeviceId?: () => string | null | undefined;
  getTransferManager(): Promise<McpFileTransferManagerLike>;
}

type TrustedLocalWorkdirResolution =
  | { ok: true; localWorkingDir: string | null }
  | { ok: false; errorCode: 'PERMISSION_DENIED' | 'UNSUPPORTED_CAPABILITY'; message: string };

async function resolveTrustedLocalTaskWorkdir(
  context: McpFileTransferContext,
  deps: McpFileTransferExecutorDeps,
  direction: 'send' | 'receive',
): Promise<TrustedLocalWorkdirResolution> {
  const callerSessionId = context.sessionId;
  if (!callerSessionId) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: 'An active local task is required',
    };
  }

  // Reject immediately if runtime context already marks the session as running over SSH.
  if (typeof context.remoteHostId === 'string' && context.remoteHostId.trim() !== '') {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
      message:
        direction === 'send'
          ? 'Cross-device file transfer from an SSH remote working directory is not supported yet'
          : 'Cross-device file transfer into an SSH remote working directory is not supported yet; use target_kind="inbox" or run from a local task',
    };
  }

  // Verify execution location and authoritative working directory against the trusted local DB.
  const snapshot = await deps.getSessionSnapshot(callerSessionId).catch(() => null);
  if (!snapshot || snapshot.status === 'deleted') {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: 'Unable to verify local task execution context',
    };
  }

  const selfDeviceId = deps.getSelfDeviceId?.() ?? null;
  if (!isSessionExecutedLocally(snapshot, selfDeviceId)) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
      message:
        direction === 'send'
          ? 'Cross-device file transfer from a remote-executed task working directory is not supported on this device'
          : 'Cross-device file transfer into a remote-executed task working directory is not supported on this device; use target_kind="inbox" or run from a local task',
    };
  }

  const localWorkingDir =
    typeof snapshot.workingDir === 'string' && snapshot.workingDir.trim()
      ? snapshot.workingDir.trim()
      : null;

  return { ok: true, localWorkingDir };
}

export function createMcpFileTransferExecutor(deps: McpFileTransferExecutorDeps) {
  return async (
    context: McpFileTransferContext,
    params: McpFileTransferParams,
  ) => {
    const callerSessionId = context.sessionId;
    if (
      !callerSessionId ||
      deps.isSessionSharedTaskActive(callerSessionId) ||
      deps.isAppSessionBoundaryPending()
    ) {
      return {
        ok: false as const,
        errorCode: 'PERMISSION_DENIED',
        message: 'Cross-device file transfer is only available to same-account owner tasks',
      };
    }

    if (
      params.deviceId &&
      (isSharedTaskPeer(params.deviceId) || isProviderSharePeer(params.deviceId))
    ) {
      return {
        ok: false as const,
        errorCode: 'PERMISSION_DENIED',
        message: 'Cross-device file transfer is not allowed for shared-task or provider-share peers',
      };
    }

    const manager = await deps.getTransferManager();

    if (params.action === 'list') {
      const items = manager.list();
      const transfers = params.deviceId
        ? items.filter((item) => item.peerDeviceId === params.deviceId)
        : items;
      return { ok: true as const, scope: 'same-account', transfers };
    }

    if (params.action === 'status') {
      if (!params.transferId) {
        return {
          ok: false as const,
          errorCode: 'INVALID_PARAMS',
          message: 'transfer_id is required for status',
        };
      }
      const item = manager.get(params.transferId);
      if (!item) {
        return {
          ok: false as const,
          errorCode: 'FILE_TRANSFER_NOT_FOUND',
          message: 'Transfer not found',
        };
      }
      return { ok: true as const, transfer: item };
    }

    if (params.action === 'resume') {
      if (!params.transferId) {
        return {
          ok: false as const,
          errorCode: 'INVALID_PARAMS',
          message: 'transfer_id is required for resume',
        };
      }
      const resumed = manager.resume(params.transferId);
      if (!resumed) {
        return {
          ok: false as const,
          errorCode: 'FILE_TRANSFER_NOT_FOUND',
          message: 'Transfer is not paused or resumable',
        };
      }
      return { ok: true as const, transfer: manager.get(params.transferId) };
    }

    if (params.action === 'cancel') {
      if (!params.transferId) {
        return {
          ok: false as const,
          errorCode: 'INVALID_PARAMS',
          message: 'transfer_id is required for cancel',
        };
      }
      const cancelled = manager.cancel(params.transferId);
      return { ok: true as const, cancelled, transfer: manager.get(params.transferId) };
    }

    if (!params.deviceId) {
      return {
        ok: false as const,
        errorCode: 'INVALID_PARAMS',
        message:
          'device_id is required (use list_machines to find the exact same-account computer ID)',
      };
    }

    if (params.action === 'send') {
      if (!params.localPath) {
        return {
          ok: false as const,
          errorCode: 'INVALID_PARAMS',
          message: 'local_path (relative to the current task working directory) is required',
        };
      }
      const resolved = await resolveTrustedLocalTaskWorkdir(context, deps, 'send');
      if (!resolved.ok) {
        return { ok: false as const, errorCode: resolved.errorCode, message: resolved.message };
      }
      if (!resolved.localWorkingDir) {
        return {
          ok: false as const,
          errorCode: 'PERMISSION_DENIED',
          message: 'Current task has no local working directory',
        };
      }
      try {
        const safeSource = await resolveSafeSourceFile(resolved.localWorkingDir, params.localPath);
        const target: ResumableTransferTarget =
          params.targetKind === 'workdir' && params.remoteWorkdir
            ? {
                kind: 'workdir',
                workdir: params.remoteWorkdir,
                ...(params.remoteRelPath ? { relDir: params.remoteRelPath } : {}),
              }
            : { kind: 'inbox' };
        const record = await manager.sendFile({
          peerDeviceId: params.deviceId,
          localFilePath: safeSource,
          target,
          conflictPolicy: params.conflictPolicy ?? 'rename',
        });
        return { ok: true as const, transfer: record };
      } catch (error) {
        const code = extractFileTransferErrorCode(error) ?? 'FILE_TRANSFER_UNAVAILABLE';
        return {
          ok: false as const,
          errorCode: code,
          message: `File transfer send failed (${code})`,
        };
      }
    }

    if (params.action === 'receive') {
      if (!params.remoteWorkdir || !params.remoteRelPath) {
        return {
          ok: false as const,
          errorCode: 'INVALID_PARAMS',
          message: 'remote_workdir and remote_rel_path are required for receive',
        };
      }
      let localDestDir: string | undefined;
      if (params.targetKind !== 'inbox') {
        const resolved = await resolveTrustedLocalTaskWorkdir(context, deps, 'receive');
        if (!resolved.ok) {
          return {
            ok: false as const,
            errorCode: resolved.errorCode,
            message: resolved.message,
          };
        }
        if (resolved.localWorkingDir) {
          try {
            localDestDir = await resolveSafeDestinationDir(
              resolved.localWorkingDir,
              params.localPath,
              false,
            );
          } catch (error) {
            const code = extractFileTransferErrorCode(error) ?? 'FILE_TRANSFER_UNAVAILABLE';
            return {
              ok: false as const,
              errorCode: code,
              message: `File transfer receive failed (${code})`,
            };
          }
        } else if (params.targetKind === 'workdir' || params.localPath) {
          return {
            ok: false as const,
            errorCode: 'PERMISSION_DENIED',
            message: 'Current task has no local working directory',
          };
        }
      }

      try {
        const record = await manager.receiveFile({
          peerDeviceId: params.deviceId,
          source: {
            kind: 'workdir',
            workdir: params.remoteWorkdir,
            relPath: params.remoteRelPath,
          },
          localDestDir,
          conflictPolicy: params.conflictPolicy ?? 'rename',
        });
        return { ok: true as const, transfer: record };
      } catch (error) {
        const code = extractFileTransferErrorCode(error) ?? 'FILE_TRANSFER_UNAVAILABLE';
        return {
          ok: false as const,
          errorCode: code,
          message: `File transfer receive failed (${code})`,
        };
      }
    }

    return { ok: false as const, errorCode: 'INVALID_PARAMS', message: 'Unsupported action' };
  };
}
