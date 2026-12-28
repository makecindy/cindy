import { createHash } from 'node:crypto';
import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

export function officialAccountFingerprint(packageRegion: CindyRegion, userId: string): string {
  return createHash('sha256').update(`${packageRegion}\0${userId}`).digest('base64url').slice(0, 22);
}
