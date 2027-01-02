import {
  isPluginTaskPermissionMode, PLUGIN_TASK_PERMISSION_EXCEEDED_REASON,
  type PluginTaskErrorDetails, type PluginTaskPermissionMode,
} from '../../shared/pluginTasks.js';

export class PluginTaskError extends Error {
  readonly reason?: PluginTaskErrorDetails['reason'];
  readonly requiredPermissionMode?: PluginTaskPermissionMode;
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    details?: PluginTaskErrorDetails,
  ) {
    super(message);
    this.name = 'PluginTaskError';
    if (details?.reason !== undefined) this.reason = details.reason;
    if (details?.requiredPermissionMode !== undefined) this.requiredPermissionMode = details.requiredPermissionMode;
  }
}

function requiredPublicPermissionMode(value: unknown): PluginTaskPermissionMode | undefined {
  if (isPluginTaskPermissionMode(value)) return value;
  if (value === 'acceptEdits') return 'auto';
  if (value === 'default' || value === 'plan') return 'ask';
  return undefined;
}

export function pluginTaskPermissionCeilingDetails(requiredPermissionMode: unknown): PluginTaskErrorDetails {
  const required = requiredPublicPermissionMode(requiredPermissionMode);
  return {
    reason: PLUGIN_TASK_PERMISSION_EXCEEDED_REASON,
    ...(required ? { requiredPermissionMode: required } : {}),
  };
}

export function pluginTaskPermissionCeilingError(
  requiredPermissionMode: unknown,
  message = 'Requested permission exceeds plugin dispatch policy',
): PluginTaskError {
  return new PluginTaskError('PERMISSION_DENIED', message, false, pluginTaskPermissionCeilingDetails(requiredPermissionMode));
}
