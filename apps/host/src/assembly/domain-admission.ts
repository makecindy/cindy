import { realpathSync } from 'node:fs';

// Borrowed from the profile owner. Only the owner can retire/release the process-wide lease.
export interface DomainAdmissionLease {
  readonly profile: string;
  assertCurrent(): void;
}

export function captureDomainAdmission(profileDir: string, lease?: DomainAdmissionLease | null) {
  if (!lease) throw new Error('HOST_ADMISSION_UNAVAILABLE');
  lease.assertCurrent();
  if (lease.profile !== realpathSync.native(profileDir)) throw new Error('HOST_ADMISSION_PROFILE_MISMATCH');
  return () => lease.assertCurrent();
}
