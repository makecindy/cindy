import { z } from 'zod';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

export const TRANSFER_FILE_BETWEEN_DEVICES_TOOL_NAME = 'transfer_file_between_devices';

export interface CrossDeviceFileTransferParams {
  action: 'send' | 'receive' | 'status' | 'resume' | 'cancel' | 'list';
  deviceId?: string;
  localPath?: string;
  remoteWorkdir?: string;
  remoteRelPath?: string;
  targetKind?: 'workdir' | 'inbox';
  conflictPolicy?: 'rename' | 'reject' | 'overwrite';
  transferId?: string;
}

export interface CrossDeviceFileTransferCallbacks {
  execute(
    context: LiziMcpSessionContext,
    params: CrossDeviceFileTransferParams,
    signal?: AbortSignal,
  ): Promise<ControlResult<Record<string, unknown>, string>>;
}

/**
 * Cross-device bidirectional resumable file transfer tool for `cindy_helper`.
 * Follows agent-user-parity.md: same-account computers only; governed by task permission mode
 * (Full Access / Auto / Ask), never open to shared-task guests or cross-account peers.
 */
export function registerCrossDeviceFileTransferTool(
  registry: XdtHelperToolRegistry,
  callbacks: CrossDeviceFileTransferCallbacks,
  getSessionContext: () => LiziMcpSessionContext,
): void {
  registry.register({
    name: TRANSFER_FILE_BETWEEN_DEVICES_TOOL_NAME,
    category: 'files',
    description:
      '同账号电脑间双向大文件断点续传（分片传输 + SHA-256 校验 + 暂停/续传/取消）。作用范围：当前账号名下已开启远程控制的电脑（先用 list_machines 获取精确 device_id），不适用于共享任务访客、供应商分享受邀者或跨账号设备。支持 action：send（把本任务工作目录内的文件发往目标电脑的 workdir 或安全收件箱 inbox）、receive（从目标电脑 workdir 拉取文件到本任务工作目录或 inbox）、status/list（查询进度与已接收字节偏移）、resume（按 transfer_id 断点续传）、cancel（取消并清理暂存残片）。默认 conflict_policy 为 rename（不静默覆盖同名文件）。',
    inputShape: {
      action: z.enum(['send', 'receive', 'status', 'resume', 'cancel', 'list']),
      device_id: z.string().trim().min(1).max(256).optional(),
      local_path: z.string().trim().min(1).max(4096).optional(),
      remote_workdir: z.string().trim().min(1).max(4096).optional(),
      remote_rel_path: z.string().trim().min(1).max(4096).optional(),
      target_kind: z.enum(['workdir', 'inbox']).optional(),
      conflict_policy: z.enum(['rename', 'reject', 'overwrite']).optional(),
      transfer_id: z.string().trim().min(1).max(128).optional(),
    },
    handler: async (args, signal) => {
      const ctx = getSessionContext();
      if (ctx.hostCaller?.kind === 'plugin') {
        return errorPayload(
          'UNSUPPORTED_CAPABILITY',
          'Cross-device file transfer is restricted to active user tasks',
        );
      }
      if (!ctx.sessionId) {
        return errorPayload('NO_SESSION_CONTEXT', 'An active task is required');
      }
      try {
        const result = await callbacks.execute(
          ctx,
          {
            action: args.action,
            deviceId: args.device_id,
            localPath: args.local_path,
            remoteWorkdir: args.remote_workdir,
            remoteRelPath: args.remote_rel_path,
            targetKind: args.target_kind,
            conflictPolicy: args.conflict_policy,
            transferId: args.transfer_id,
          },
          signal,
        );
        if (!result.ok) return errorPayload(result.errorCode, result.message);
        const { ok: _ok, ...rest } = result;
        return okPayload(rest);
      } catch {
        return errorPayload(
          'FILE_TRANSFER_UNAVAILABLE',
          '跨电脑文件传输未完成；请核对目标电脑在线状态、远控权限与工作目录路径。',
        );
      }
    },
  });
}
