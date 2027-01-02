import { createHash } from 'node:crypto';

export function bootNamed(name: string): string {
  const id = createHash('sha256').update(name).digest('hex');
  return 'darwin:' + [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20, 32)].join('-');
}
