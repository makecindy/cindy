import { throwIpcError } from '../utils/ipcValidate.js';
import { formatRemoteError, isAccessRevokedRemoteError } from '@cindy/maker-shared/device-link-contract';

/** A directory refusal belongs to the model computer, even when the Worker is created via another host. */
export function revokedWorkerModelAccess(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  if (message !== 'access revoked by target device' && !isAccessRevokedRemoteError(formatRemoteError(err))) return null;
  return {
    ok: false, errorCode: 'DEVICE_LINK_ACCESS_REVOKED',
    message: 'The model computer has revoked access from the task computer.',
  } as const;
}

const MODEL_DISCOVERY_CONNECTION_ERRORS = new Set([
  'DEVICE_OFFLINE', 'DEVICE_UNRESPONSIVE', 'INVOKE_TIMEOUT', 'LINK_NOT_OPEN',
  'NOT_CONNECTED', 'PEER_RESET', 'BACKPRESSURE',
]);

/** list_available_models 的宿主错误转换；位置发现失败仍需返回结构化原因。 */
export function orcaModelDiscoveryFailure(err: unknown, executionDevice: boolean): {
  ok: false; errorCode: string; message: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  const code = /^\[([A-Z_]+)\]/.exec(message)?.[1];
  let errorCode = 'INTERNAL';
  if (executionDevice && code) {
    if (MODEL_DISCOVERY_CONNECTION_ERRORS.has(code)) errorCode = 'REMOTE_AGENT_DEVICE_UNREACHABLE';
    else if (code === 'PROVIDER_ROUTE_UNAVAILABLE') errorCode = code;
    else if (code === 'HOST_NOT_READY' || code === 'UNSUPPORTED_CAPABILITY' || code.startsWith('REMOTE_AGENT_')) errorCode = code;
  }
  return { ok: false, errorCode, message };
}

/** Orca service result 到 IPC 错误协议的统一翻译，避免不同 handler 的错误码漂移。 */
export function throwOrcaServiceFailure(result: { ok: false; errorCode: string; message: string }): never {
  switch (result.errorCode) {
    case 'INVALID_PARAMS':
      return throwIpcError('INVALID_PARAMS', result.message);
    case 'NOT_FOUND':
      return throwIpcError('NOT_FOUND', result.message);
    case 'ALREADY_EXISTS':
      return throwIpcError('ALREADY_EXISTS', result.message);
    case 'DUPLICATE_LABEL':
      return throwIpcError('DUPLICATE_LABEL', result.message);
    case 'WORKER_CREATION_IN_PROGRESS':
      return throwIpcError('WORKER_CREATION_IN_PROGRESS', result.message);
    case 'WORKER_LIMIT_HARD_EXCEEDED':
      return throwIpcError('WORKER_LIMIT_HARD_EXCEEDED', result.message);
    case 'WORKER_NOT_FOUND':
      return throwIpcError('WORKER_NOT_FOUND', result.message);
    case 'ALREADY_IDLE':
      return throwIpcError('ALREADY_IDLE', result.message);
    case 'WORKER_STATE_CHANGED':
      return throwIpcError('WORKER_STATE_CHANGED', result.message);
    case 'BUDGET_MODEL_REQUIRES_API_MODE':
      return throwIpcError('BUDGET_MODEL_REQUIRES_API_MODE', result.message);
    case 'NO_PROVIDER_FOR_AGENT':
      return throwIpcError('NO_PROVIDER_FOR_AGENT', result.message);
    case 'PROVIDER_ROUTE_UNAVAILABLE':
      return throwIpcError('PROVIDER_ROUTE_UNAVAILABLE', result.message);
    case 'DEVICE_LINK_ACCESS_REVOKED':
      return throwIpcError('DEVICE_LINK_ACCESS_REVOKED', result.message);
    case 'BUSY':
      return throwIpcError('SESSION_RUNNING', result.message);
    // The execution computer already distinguishes these directory failures.
    // Preserve the existing IPC codes for both first and subsequent Workers.
    case 'REMOTE_WORKDIR_NOT_FOUND':
    case 'REMOTE_WORKDIR_NOT_DIRECTORY':
    case 'REMOTE_WORKDIR_INVALID':
    case 'REMOTE_WORKDIR_UNAVAILABLE':
      return throwIpcError(result.errorCode, result.message);
    // 协同远端 Worker：运行设备不可达 / 版本过旧。device-link 控制端按既有规则降级。
    case 'REMOTE_AGENT_DEVICE_UNREACHABLE':
      return throwIpcError('REMOTE_AGENT_DEVICE_UNREACHABLE', result.message);
    // Worker 用分享来的供应商：分享已暂停 / 已不可用 / 暂时不可用。
    case 'REMOTE_AGENT_SHARE_PAUSED':
      return throwIpcError('REMOTE_AGENT_SHARE_PAUSED', result.message);
    case 'REMOTE_AGENT_SHARE_REMOVED':
      return throwIpcError('REMOTE_AGENT_SHARE_REMOVED', result.message);
    case 'REMOTE_AGENT_SHARE_UNAVAILABLE':
      return throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', result.message);
    case 'REMOTE_AGENT_SHARE_LEGACY_DISABLED':
      return throwIpcError('REMOTE_AGENT_SHARE_LEGACY_DISABLED', result.message);
    case 'UNSUPPORTED_CAPABILITY':
      return throwIpcError('UNSUPPORTED_CAPABILITY', result.message);
    case 'DELIVERY_UNKNOWN':
      throw new Error(`[DELIVERY_UNKNOWN] ${result.message}`);
    default:
      return throwIpcError('INTERNAL', result.message);
  }
}
