import { createLogger, type Logger } from '../logger.js';
import { PluginTaskError } from '../maker-ipc/pluginTaskError.js';

export type PluginTargetFailureStage =
  | 'capability'
  | 'authorization'
  | 'delegation'
  | 'operation'
  | 'request'
  | 'capabilities'
  | 'list'
  | 'resolve'
  | 'send'
  | 'get';

export type PluginTargetFailureCode =
  | 'PERMISSION_DENIED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'HOST_NOT_READY'
  | 'INVALID_PARAMS'
  | 'INVALID_REQUEST'
  | 'INVALID_ATTACHMENTS'
  | 'INVALID_INVOCATION'
  | 'TASK_BUSY'
  | 'TARGET_UNAVAILABLE'
  | 'SUPERSEDED'
  | 'REQUEST_KEY_CONFLICT'
  | 'DELIVERY_UNCERTAIN'
  | 'DELIVERY_REJECTED'
  | 'STALE_REVISION'
  | 'ROUTE_UNAVAILABLE'
  | 'WORKTREE_UNAVAILABLE';

const failureStages: readonly PluginTargetFailureStage[] = [
  'capability', 'authorization', 'delegation', 'operation', 'request',
  'capabilities', 'list', 'resolve', 'send', 'get',
];
const failureCodes: readonly PluginTargetFailureCode[] = [
  'PERMISSION_DENIED', 'UNSUPPORTED_CAPABILITY', 'HOST_NOT_READY', 'INVALID_PARAMS', 'INVALID_REQUEST',
  'INVALID_ATTACHMENTS', 'INVALID_INVOCATION', 'TASK_BUSY', 'TARGET_UNAVAILABLE', 'SUPERSEDED',
  'REQUEST_KEY_CONFLICT', 'DELIVERY_UNCERTAIN', 'DELIVERY_REJECTED', 'STALE_REVISION', 'ROUTE_UNAVAILABLE',
  'WORKTREE_UNAVAILABLE',
];

const log = createLogger('plugin-targets');

export function pluginTargetRequestStage(kind: unknown): PluginTargetFailureStage {
  if (kind === 'capabilities' || kind === 'list' || kind === 'resolve' || kind === 'send' || kind === 'get') return kind;
  return kind === 'cancel' ? 'operation' : 'request';
}

export function notePluginTargetFailure(
  stage: PluginTargetFailureStage,
  rawCode: unknown,
  sink: Pick<Logger, 'warn'> = log,
): void {
  if (!failureStages.includes(stage)) return;
  const code = failureCodes.includes(rawCode as PluginTargetFailureCode)
    ? rawCode as PluginTargetFailureCode
    : 'HOST_NOT_READY';
  sink.warn('plugin target request failed', { stage, code });
}

export function pluginTargetErrorResponse(error: unknown): { code: string; message: string; retryable: boolean } {
  const rawCode = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.message : '');
  const code = ['PERMISSION_DENIED', 'UNSUPPORTED_CAPABILITY', 'HOST_NOT_READY', 'INVALID_PARAMS', 'INVALID_ATTACHMENTS', 'INVALID_INVOCATION', 'TASK_BUSY', 'TARGET_UNAVAILABLE', 'SUPERSEDED', 'REQUEST_KEY_CONFLICT', 'DELIVERY_UNCERTAIN', 'DELIVERY_REJECTED', 'STALE_REVISION', 'ROUTE_UNAVAILABLE', 'WORKTREE_UNAVAILABLE'].includes(String(rawCode)) ? String(rawCode) : 'HOST_NOT_READY';
  const rawMessage = (error as { message?: unknown })?.message;
  const message = error instanceof PluginTaskError && String(rawCode) === code && typeof rawMessage === 'string' && rawMessage.trim() !== '' && rawMessage !== code
    ? rawMessage
    : code;
  return { code, message, retryable: code === 'TASK_BUSY' };
}
