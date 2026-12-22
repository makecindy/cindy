import { isProviderAccessDeniedError } from '@cindy/device-link';

const TEMPORARY_CODES = new Set([
  'NETWORK_ERROR', 'NOT_CONNECTED', 'DEVICE_LINK_NOT_CONNECTED', 'DEVICE_OFFLINE',
  'DEVICE_UNRESPONSIVE', 'TIMEOUT', 'INVOKE_TIMEOUT', 'BACKPRESSURE', 'PEER_RESET',
  'LINK_CLOSED', 'LINK_NOT_OPEN', 'RATE_LIMITED', 'SERVICE_UNAVAILABLE',
]);

function extractFailureCode(error: unknown): { code: unknown; message: unknown } {
  const row = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
  const code = row.code === undefined || row.code === 'IPC_ERROR'
    ? typeof row.message === 'string' ? /^\[([A-Z_]+)\]/.exec(row.message)?.[1] : undefined : row.code;
  return { code, message: row.message };
}

export function isTemporaryProviderMetadataFailure(error: unknown): boolean {
  const row = error && typeof error === 'object' ? error as { status?: unknown; statusCode?: unknown } : {};
  const { code, message } = extractFailureCode(error);
  if (typeof code === 'string' && /REVOKED|DENIED|REMOVED|PAUSED|DISABLED|UNAUTHORIZED|FORBIDDEN|INVALID|SCOPE_CHANGED/.test(code)) return false;
  if (typeof code === 'string' && TEMPORARY_CODES.has(code)) return true;
  if (code === 'UNAVAILABLE') return !/Fast policy/i.test(String(message ?? ''));
  const status = row.statusCode ?? row.status;
  return status === 0 || status === 429 || (typeof status === 'number' && status >= 500 && status < 600);
}

export function isProviderMetadataNotReady(error: unknown): boolean {
  const row = error && typeof error === 'object' ? error as { name?: unknown } : {};
  if (row.name === 'ProviderMetadataBudgetExpiredError') return false;
  const { code, message } = extractFailureCode(error);
  return code === 'MODEL_VISIBILITY_NOT_READY' && !/snapshot expired/i.test(String(message ?? ''));
}

export function isProviderMetadataDenial(error: unknown): boolean {
  const status = error && typeof error === 'object'
    ? (error as { statusCode?: unknown }).statusCode ?? (error as { status?: unknown }).status
    : undefined;
  return isProviderAccessDeniedError(error) || status === 401 || status === 403;
}

export function isProviderMetadataCapabilityRefusal(error: unknown): boolean {
  const { code } = extractFailureCode(error);
  return typeof code === 'string'
    && /^(DEVICE_LINK_)?CHANNEL_NOT_ALLOWED$|^INVALID_PARAMS$|^UNKNOWN_CHANNEL$|(^|_)(UNSUPPORTED|NOT_SUPPORTED)$/.test(code);
}
