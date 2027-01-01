import { createLogger, type Logger } from '../logger.js';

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
