import type { BigIntStats } from 'node:fs';

export function sameLibraryFilesystemEntry(actual: BigIntStats, expected: BigIntStats): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino && actual.birthtimeNs === expected.birthtimeNs;
}
