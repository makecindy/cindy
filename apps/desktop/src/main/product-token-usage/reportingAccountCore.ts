import { createHash } from 'node:crypto';
import type { AuthRegion } from '@cindy/auth-client';

export function reportingAccountKey(realm: AuthRegion, membershipId: string): string {
  if ((realm !== 'cn' && realm !== 'global') || typeof membershipId !== 'string' || !membershipId) {
    throw new TypeError('Invalid reporting account');
  }
  return createHash('sha256').update(JSON.stringify([realm, membershipId])).digest('hex');
}
