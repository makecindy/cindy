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

export function pluginTaskPermissionCeilingDetails(requiredPermissionMode: unknown): PluginTaskErrorDetails {
  return {
    reason: PLUGIN_TASK_PERMISSION_EXCEEDED_REASON,
    ...(isPluginTaskPermissionMode(requiredPermissionMode) ? { requiredPermissionMode } : {}),
  };
}

export function pluginTaskPermissionCeilingError(
  requiredPermissionMode: unknown,
  message = 'Requested permission exceeds plugin dispatch policy',
): PluginTaskError {
  return new PluginTaskError('PERMISSION_DENIED', message, false, pluginTaskPermissionCeilingDetails(requiredPermissionMode));
}
