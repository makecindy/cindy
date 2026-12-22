import type { BigIntStats } from 'node:fs';

type DirectoryStat = Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'isDirectory' | 'isSymbolicLink'>;

export class MediaDirectoryChangedError extends Error {
  constructor() {
    super('Media directory changed during inspection');
  }
}

export function assertSameMediaDirectory(before: DirectoryStat, after: DirectoryStat | null): void {
  if (!after || after.isSymbolicLink() || !after.isDirectory()
    || before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs) {
    throw new MediaDirectoryChangedError();
  }
}
