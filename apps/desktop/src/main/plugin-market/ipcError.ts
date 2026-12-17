import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { isPluginMarketPassthroughErrorCode } from './api.js';

export function pluginMarketIpcError(error: unknown): Error | null {
  const code = typeof (error as { code?: unknown } | null)?.code === 'string'
    ? (error as { code: string }).code : null;
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  if (code && typeof statusCode === 'number' && isPluginMarketPassthroughErrorCode(code)) {
    return createIpcError(code, 'Plugin market operation failed');
  }
  if (isIpcError(error)) return error;
  return null;
}
