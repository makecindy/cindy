import { workingDirComparisonKey } from '../../shared/workingDir.js';
import { groupFor, type ClassifyEnv } from './classify.js';
import { withDirectoryProbe } from './directoryProbe.js';
import type { ImportCandidate } from './types.js';

export async function scanCandidateDirectories(
  candidates: ImportCandidate[],
  env: ClassifyEnv,
  force: boolean,
): Promise<ReadonlySet<ImportCandidate>> {
  const directories = new Map<string, { cwd: string; candidates: ImportCandidate[] }>();
  for (const candidate of candidates) {
    if (!candidate.cwd || candidate.dialogue) continue;
    const key = workingDirComparisonKey(candidate.cwd, { windows: env.platform === 'win32' }) ?? candidate.cwd;
    const entry = directories.get(key);
    if (entry) entry.candidates.push(candidate);
    else directories.set(key, { cwd: candidate.cwd, candidates: [candidate] });
  }

  const pending = directories.values();
  const timedOut = new Set<ImportCandidate>();
  const consume = () => withDirectoryProbe<string, void>(async probe => {
    for (const entry of pending) {
      const info = await probe(entry.cwd);
      for (const candidate of entry.candidates) {
        if (info === 'timeout') {
          candidate.missingDir = true;
          timedOut.add(candidate);
          continue;
        }
        candidate.missingDir = info?.exists == null ? null : !info.exists;
        if (info?.worktreeRoot) Object.assign(candidate, groupFor(candidate.cwd, false, env, info.worktreeRoot));
      }
    }
  }, force);
  await Promise.all([consume(), consume()]);
  return timedOut;
}
