import type { FileDiff } from '@/lib/gitReview.types';
import { toWorkdirRel } from '@/../shared/workdirPath';

import { toOsAbsolutePath } from '../lib/fileMeta';

export function resolveChangeOpenRelPath(
  workdir: string,
  repoRoot: string | null,
  diff: FileDiff,
): string | null {
  if (!repoRoot || diff.status === 'deleted' || diff.isSubmodule) return null;
  if (repoRoot === workdir) return diff.path;
  return toWorkdirRel(workdir, toOsAbsolutePath(repoRoot, diff.path));
}
