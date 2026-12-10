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
    try {
      for (const entry of pending) {
        child ??= startProbe();
        const current = child;
        const info = await new Promise<DirectoryInfo>((resolve, reject) => {
          const finish = () => {
            clearTimeout(timer);
            current.removeListener('message', receive);
            current.removeListener('exit', exited);
          };
          const receive = (info: DirectoryInfo) => {
            finish();
            resolve(info);
          };
          const exited = (code: number) => {
            finish();
            child = undefined;
            reject(new Error('Session import directory process exited: ' + code));
          };
          const timer = setTimeout(() => {
            finish();
            child = undefined;
            current.kill();
            resolve(unavailable);
          }, 2000);
          current.once('exit', exited);
          current.once('message', receive);
          try {
            current.postMessage(entry.cwd);
          } catch (error) {
            finish();
            reject(error);
          }
        });
        for (const candidate of entry.candidates) {
          candidate.missingDir = !info.exists;
          if (info.worktreeRoot) Object.assign(candidate, groupFor(candidate.cwd, false, env, info.worktreeRoot));
        }
      }
    } finally {
      child?.kill();
    }
  }
  const outcomes = await Promise.allSettled([consume(), consume()]);
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
}
