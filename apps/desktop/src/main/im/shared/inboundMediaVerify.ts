import { sniffMediaMime } from '../../cindy-media/sniffMediaMime';
import { UnsupportedInboundMediaError } from '@cindy/im';

export function verifiedInboundMediaMime(buffer: Uint8Array, declared: string, kind: 'image' | 'av'): string {
  const sniffed = sniffMediaMime(buffer, declared.split(';')[0].trim().toLowerCase());
  const matches =
    sniffed !== null &&
    (kind === 'image' ? sniffed.startsWith('image/') : sniffed.startsWith('video/') || sniffed.startsWith('audio/'));
  if (!matches) throw new UnsupportedInboundMediaError(kind);
  return sniffed;
}
