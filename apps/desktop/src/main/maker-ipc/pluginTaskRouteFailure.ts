import { PluginTaskError } from './pluginTaskError.js';
import { SessionEffortUnsupportedError, SessionModelUnavailableError } from './sessionExecutionSelection.js';

export const PLUGIN_TASK_ROUTE_FALLBACK_MESSAGE = '任务模型不可用，请重新选择';

function isControlledRouteError(error: unknown): error is Error {
  return error instanceof PluginTaskError
    || error instanceof SessionModelUnavailableError
    || error instanceof SessionEffortUnsupportedError;
}

export function pluginTaskRouteFailure(error: unknown, recordFailure: (error: unknown) => void): PluginTaskError {
  if (isControlledRouteError(error)) return new PluginTaskError('ROUTE_UNAVAILABLE', error.message);
  recordFailure(error);
  return new PluginTaskError('ROUTE_UNAVAILABLE', PLUGIN_TASK_ROUTE_FALLBACK_MESSAGE);
}
