import path from 'node:path';
import { isManagedWorktreeDirectoryName } from '../../shared/managedWorktreePaths.js';

export function managedWorktreeRoot(value: string): string | null {
  if (!value.trim()) return null;
  let current = path.resolve(value);
  for (;;) {
    const parent = path.dirname(current);
    if (isManagedWorktreeDirectoryName(path.basename(parent))) return current;
    if (parent === current) return null;
    current = parent;
  }
}

