import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { isPluginMarketPassthroughErrorCode } from './api.js';

/**
 * The one redacted conversion from a Plugin market failure to the error a window may see.
 * Desktop `registerIpc` and the Host binding both use it, so an allowlisted server code
 * survives on either transport. Anything else returns null and keeps the caller's
 * INTERNAL fallback; the detailed message stays in the main log.
 *
 * The server check comes first: a ServerApiError's code can already be a valid IPC code
 * (the passthrough codes are), but its message is not the typed `[CODE] message` the Host
 * route parses, so passing it through unchanged would surface as INTERNAL there. The
 * shape check mirrors `httpStatus` in api.ts instead of a class identity, which is
 * fragile across the Host's and desktop's module graphs.
 */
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
