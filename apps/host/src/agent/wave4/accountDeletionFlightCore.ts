import { realpathSync } from 'node:fs';
import { AuthApiError } from '@cindy/auth-client';

const busy = new Set<string>();

export function beginDeletionWrite(profileDir: string) {
  const profile = realpathSync.native(profileDir);
  if (busy.has(profile)) throw new AuthApiError('ACCOUNT_DELETION_BUSY', 409, 'Account deletion in progress');
  busy.add(profile);
  return () => { busy.delete(profile); };
}
