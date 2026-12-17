import { createHash } from 'node:crypto';

export function projectToken(workingDir: string): string {
  return createHash('sha256').update(workingDir, 'utf8').digest('hex').slice(0, 24);
}
