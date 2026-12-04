/**
 * 跨电脑只读宿主诊断发送端（经既有 `maker:session:handoff` 通道）。
 *
 * - 先探测 `task-action-capability` 的 `hostDiagnosticsVersion === 1`，旧版电脑或未接入宿主明确
 *   返回 `REMOTE_UNSUPPORTED`，不新增 Device Link 通道或中继依赖。
 * - 只读接口，不修改目标电脑状态；返回结果统一带 `scope: 'remote'` 与 `deviceId`。
 */
import {
  DeviceLinkError,
  DL_SESSION_HANDOFF_CHANNEL,
  type InvokeResultPayload,
} from '@cindy/device-link';

import type { HostDiagnosticsLogOptions } from '../diagnostics/hostDiagnosticsCore.js';

export interface RemoteHostDiagnosticsDeps {
  captureAccess(): () => void;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload>;
}

export interface RemoteHostDiagnosticsClient {
  getPluginRuntimeStatus(deviceId: string, pluginId?: string): Promise<Record<string, unknown>>;
  readHostLogs(deviceId: string, options?: HostDiagnosticsLogOptions): Promise<Record<string, unknown>>;
}

function encodedIpcCode(message: string): string | null {
  return /(?:^|:\s*(?:Error:\s*)?)\[([A-Z0-9_]+)]/.exec(message)?.[1] ?? null;
}

function mapFailure(code: string, message: string): { ok: false; errorCode: string; message: string } {
  const actual = code === 'IPC_ERROR' ? (encodedIpcCode(message) ?? code) : code;
  switch (actual) {
    case 'CHANNEL_NOT_ALLOWED':
    case 'VERSION_MISMATCH':
    case 'UNSUPPORTED_CAPABILITY':
      return {
        ok: false,
        errorCode: 'REMOTE_UNSUPPORTED',
        message: '目标电脑的 Cindy 版本较旧，暂不支持跨电脑只读诊断（请更新目标电脑）。',
      };
    case 'DEVICE_OFFLINE':
      return { ok: false, errorCode: 'REMOTE_DEVICE_OFFLINE', message: '目标电脑不在线。' };
    case 'ACCESS_REVOKED':
      return { ok: false, errorCode: 'REMOTE_ACCESS_REVOKED', message: '目标电脑已撤销远程控制授权。' };
    case 'PERMISSION_DENIED':
    case 'REMOTE_DISABLED':
    case 'DEVICE_LINK_CONTROL_DISABLED':
      return { ok: false, errorCode: 'REMOTE_DISABLED', message: '目标电脑未允许本机远程控制。' };
    case 'INVALID_PARAMS':
      if (/Unknown handoff action/.test(message)) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑的 Cindy 版本较旧，暂不支持跨电脑只读诊断（请更新目标电脑）。',
        };
      }
      return { ok: false, errorCode: 'INVALID_ARGS', message: '目标电脑拒绝了诊断请求参数。' };
    default:
      return { ok: false, errorCode: 'REMOTE_UNAVAILABLE', message: '暂时无法连接目标电脑或请求超时。' };
  }
}

function mapThrown(error: unknown): { ok: false; errorCode: string; message: string } {
  if (error instanceof DeviceLinkError) return mapFailure(error.code, error.message);
  const code = (error as { code?: unknown } | null)?.code;
  const msg = error instanceof Error ? error.message : String(error);
  if (typeof code === 'string') return mapFailure(code, msg);
  return { ok: false, errorCode: 'REMOTE_UNAVAILABLE', message: msg };
}

export function createRemoteHostDiagnostics(deps: RemoteHostDiagnosticsDeps): RemoteHostDiagnosticsClient {
  const runAction = async (
    deviceId: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    let assertAccess: () => void;
    try {
      assertAccess = deps.captureAccess();
    } catch (error) {
      return { ...mapThrown(error), scope: 'remote', deviceId };
    }
    try {
      const capRes = await deps.invoke(
        deviceId,
        DL_SESSION_HANDOFF_CHANNEL,
        [{ action: 'task-action-capability' }],
        { preSend: assertAccess },
      );
      assertAccess();
      if (!capRes.ok) {
        return {
          ...mapFailure(capRes.error?.code ?? 'REMOTE_UNAVAILABLE', capRes.error?.message ?? ''),
          scope: 'remote',
          deviceId,
        };
      }
      const cap = capRes.result as { hostDiagnosticsVersion?: unknown } | null;
      if (!cap || cap.hostDiagnosticsVersion !== 1) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑的 Cindy 版本较旧，暂不支持跨电脑只读诊断（请更新目标电脑）。',
          scope: 'remote',
          deviceId,
        };
      }
      const res = await deps.invoke(
        deviceId,
        DL_SESSION_HANDOFF_CHANNEL,
        [payload],
        { preSend: assertAccess },
      );
      assertAccess();
      if (!res.ok) {
        return {
          ...mapFailure(res.error?.code ?? 'REMOTE_UNAVAILABLE', res.error?.message ?? ''),
          scope: 'remote',
          deviceId,
        };
      }
      if (res.result && typeof res.result === 'object' && !Array.isArray(res.result)) {
        return { ...(res.result as Record<string, unknown>), scope: 'remote', deviceId };
      }
      return {
        ok: false,
        errorCode: 'REMOTE_UNAVAILABLE',
        message: '目标电脑返回了无效的诊断响应。',
        scope: 'remote',
        deviceId,
      };
    } catch (error) {
      return { ...mapThrown(error), scope: 'remote', deviceId };
    }
  };

  return {
    getPluginRuntimeStatus: (deviceId, pluginId) => runAction(deviceId, {
      action: 'host-diagnostics-plugins',
      ...(pluginId ? { pluginId } : {}),
    }),
    readHostLogs: (deviceId, options = {}) => runAction(deviceId, {
      action: 'host-diagnostics-logs',
      options,
    }),
  };
}
