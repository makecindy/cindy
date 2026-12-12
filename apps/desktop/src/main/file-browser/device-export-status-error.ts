import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';

export function isTransientDeviceExportStatusError(error: unknown): boolean {
  return isTransientRemoteError(error) || /connection lost/i.test(String(error));
}
