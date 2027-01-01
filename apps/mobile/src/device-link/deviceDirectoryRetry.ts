import { isProviderAccessDeniedError } from '@cindy/device-link';

export function isRetryableDeviceDirectoryError(error: unknown): boolean {
  if (isProviderAccessDeniedError(error)) return false;
  const row = error && typeof error === 'object' ? error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown } : {};
  const status = row.statusCode ?? row.status;
  return status === 0 || status === 429 || (typeof status === 'number' && status >= 500 && status < 600)
    || row.code === 'NOT_CONNECTED' || row.code === 'NETWORK_ERROR'
    || (status === undefined && /^(Network request failed|Failed to fetch)$/.test(String(row.message)));
}
