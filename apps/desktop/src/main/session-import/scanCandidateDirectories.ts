import path from 'node:path';
import { utilityProcess } from 'electron';
import { workingDirComparisonKey } from '../../shared/workingDir.js';
import { groupFor, type ClassifyEnv } from './classify.js';
import type { DirectoryInfo } from './importDirectoryProcess.js';
import type { ImportCandidate } from './types.js';

const unavailable: DirectoryInfo = { exists: false, worktreeRoot: null };

function startProbe() {
  return utilityProcess.fork(path.join(__dirname, 'importDirectoryProcess.js'), [], {
    serviceName: 'cindy-session-import-directories',
    stdio: 'ignore',
  });
}

export async function scanCandidateDirectories(
  candidates: ImportCandidate[],
  env: ClassifyEnv,
): Promise<void> {
  const directories = new Map<string, { cwd: string; candidates: ImportCandidate[] }>();
  for (const candidate of candidates) {
    if (!candidate.cwd || candidate.dialogue) continue;
    const key = workingDirComparisonKey(candidate.cwd, { windows: env.platform === 'win32' }) ?? candidate.cwd;
    const entry = directories.get(key);
    if (entry) entry.candidates.push(candidate);
    else directories.set(key, { cwd: candidate.cwd, candidates: [candidate] });
  }

  const pending = directories.values();
  async function consume() {
    let child: Electron.UtilityProcess | undefined;
    async function probe(cwd: string): Promise<DirectoryInfo> {
      try {
        child ??= startProbe();
        const current = child;
        return await new Promise<DirectoryInfo>((resolve, reject) => {
          const finish = () => {
            clearTimeout(timer);
            current.removeListener('message', receive);
            current.removeListener('exit', failed);
            current.removeListener('error', failed);
          };
          const receive = (info: DirectoryInfo) => {
            finish();
            resolve(info);
          };
          const failed = () => {
            finish();
            reject(new Error('Directory probe unavailable'));
          };
          const timer = setTimeout(failed, 2000);
          current.once('error', failed);
          current.once('exit', failed);
          current.once('message', receive);
          try {
            current.postMessage(cwd);
          } catch {
            failed();
          }
        });
      } catch {
        child?.kill();
        child = undefined;
        return unavailable;
      }
    }
    try {
      for (const entry of pending) {
        const info = await probe(entry.cwd);
        for (const candidate of entry.candidates) {
          candidate.missingDir = !info.exists;
          if (info.worktreeRoot) Object.assign(candidate, groupFor(candidate.cwd, false, env, info.worktreeRoot));
        }
      }
    } finally {
      child?.kill();
    }
  }
  await Promise.all([consume(), consume()]);
}
