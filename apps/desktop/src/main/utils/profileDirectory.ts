import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

export function captureProfileDirectory(root: string) {
  const logical = path.resolve(root);
  const physical = realpathSync.native(logical);
  const initial = lstatSync(physical, { bigint: true });
  if (!initial.isDirectory() || !initial.ino) throw new Error('Invalid profile directory');

  function isCurrent(): boolean {
    try {
      const current = lstatSync(physical, { bigint: true, throwIfNoEntry: false });
      return !!current?.isDirectory() && current.dev === initial.dev && current.ino === initial.ino
        && realpathSync.native(logical) === physical;
    } catch {
      return false;
    }
  }

  return { logical, physical, isCurrent };
}
