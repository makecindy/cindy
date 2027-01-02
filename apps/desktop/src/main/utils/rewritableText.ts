import { isUtf8 } from 'node:buffer';

export function isRewritableText(bytes: Buffer): boolean {
  return isUtf8(bytes) && !bytes.includes(0);
}
