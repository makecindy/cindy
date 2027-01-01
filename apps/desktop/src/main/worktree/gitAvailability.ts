import { currentPathEnv, isPathEnvCwdIndependent } from './existingDirectory';
import { GitExecError, type GitExecOpts, type gitExec } from './gitExec';

export function isGitSpawnEnoent(error: unknown): error is GitExecError {
  return (
    error instanceof GitExecError &&
    error.exitCode === null &&
    !error.timedOut &&
    !error.aborted &&
    error.cause?.code === 'ENOENT'
  );
}

export function createGitUnavailableCheck(exec: typeof gitExec, opts: GitExecOpts) {
  let checked = false;
  return async (error: unknown): Promise<boolean> => {
    if (checked || !isGitSpawnEnoent(error) || process.platform === 'win32') return false;
    const pathEnv = currentPathEnv();
    if (!isPathEnvCwdIndependent(pathEnv)) return false;

    checked = true;
    try {
      await exec(['--version'], undefined, { ...opts, repairSafeDirectory: false, avoidMacGitInstallPrompt: true });
      return false;
    } catch (probeError) {
      return isGitSpawnEnoent(probeError) && currentPathEnv() === pathEnv;
    }
  };
}
