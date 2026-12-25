import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

import {
  formatUploadCode,
  UPLOAD_CODE_ALPHABET,
  UPLOAD_CODE_LENGTH,
} from '../../shared/logUpload';

export type RandomBytes = (size: number) => Uint8Array;

export function generateUploadCode(randomBytes: RandomBytes, region: CindyRegion): string {
  const alphabet = UPLOAD_CODE_ALPHABET;
  const limit = Math.floor(256 / alphabet.length) * alphabet.length;
  const chars: string[] = [];
  while (chars.length < UPLOAD_CODE_LENGTH) {
    const bytes = randomBytes(UPLOAD_CODE_LENGTH * 2);
    for (const byte of bytes) {
      if (byte >= limit) continue;
      chars.push(alphabet[byte % alphabet.length]);
      if (chars.length >= UPLOAD_CODE_LENGTH) break;
    }
  }
  return formatUploadCode(chars.join(''), region);
}
