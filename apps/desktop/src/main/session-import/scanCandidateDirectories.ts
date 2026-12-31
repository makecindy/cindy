import { workingDirComparisonKey } from '../../shared/workingDir.js';
import { groupFor, type ClassifyEnv } from './classify.js';
import { withDirectoryProbe } from './directoryProbe.js';
import type { ImportCandidate } from './types.js';

export function directoryKey(cwd: string, env: ClassifyEnv): string {
  return workingDirComparisonKey(cwd, { windows: env.platform === 'win32' }) ?? cwd;
}

export async function scanCandidateDirectories(
  candidates: ImportCandidate[],
  env: ClassifyEnv,
  force: boolean,
  deadline: number,
): Promise<void> {
  const directories = new Map<string, { cwd: string; candidates: ImportCandidate[] }>();
  const unconfirmedFirst = [...candidates].sort((a, b) => Number(a.missingDir !== null) - Number(b.missingDir !== null));
  for (const candidate of unconfirmedFirst) {
    if (!candidate.cwd || candidate.dialogue) continue;
    const key = directoryKey(candidate.cwd, env);
    const entry = directories.get(key);
    if (entry) entry.candidates.push(candidate);
    else directories.set(key, { cwd: candidate.cwd, candidates: [candidate] });
  }

  const pending = directories.values();
  const consume = () => withDirectoryProbe<string, void>(async probe => {
    for (const entry of pending) {
      const info = await probe(entry.cwd, deadline);
      if (!info) continue;
      for (const candidate of entry.candidates) {
        if (info.exists !== null) candidate.missingDir = !info.exists;
        if (info.worktreeRoot || (info.exists !== null && !info.incomplete)) Object.assign(candidate, groupFor(candidate.cwd, false, env, info.worktreeRoot));
      }
    }
  }, { waitForSlowDirectory: force });
  await Promise.all([consume(), consume()]);
}
