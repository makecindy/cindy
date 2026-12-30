import { readCloudGuestSync } from '@cindy/auth-client/linux-cloud';

export function isUnattendedCloudGuest(readGuest: () => unknown = readCloudGuestSync): boolean {
  try {
    return readGuest() !== null;
  } catch {
    return true;
  }
}
