import { extractIpcError } from '../../shared/ipcError.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function throwMcpAppFailure(error: unknown): never {
  const message = error instanceof Error
    ? (extractIpcError(new Error(error.message))?.message ?? error.message) : '';
  const code = /^(?:MCP_APP_[A-Z_]+|MCP_PLUGIN_(?:UNAVAILABLE|CSP_DOMAIN_NOT_DECLARED))$/.test(message)
    ? message : 'MCP_APP_REQUEST_FAILED';
  throwIpcError('PRECONDITION_FAILED', code);
}

export function isMcpAppHostBusy(error: unknown): boolean {
  return /\bMCP_APP_HOST_BUSY\b|\bHOST_PROFILE_IN_USE_BY_DESKTOP: /.test(String(error));
}
