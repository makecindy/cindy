import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';

export interface DirtySubmoduleScanOptions {
  timeoutMs: number;
  extraEnv: Record<string, string>;
  maxBuffer?: number;
}

export interface DirtySubmoduleGitExec {
  (
    args: readonly string[],
    cwd: string,
    opts: DirtySubmoduleScanOptions,
  ): Promise<{ stdout: string }>;
}

export function parseDirtySubmodulePorcelainV2(stdout: string): boolean {
  return /^[12u] \S{2} S[.C](?:M[.U]|\.U) /m.test(stdout);
}

export async function hasDirtySubmodule(
  repo: string,
  exec: DirtySubmoduleGitExec,
  scanOpts: DirtySubmoduleScanOptions,
): Promise<boolean> {
  const { stdout } = await exec(
    ['status', '--porcelain=v2', '--ignore-submodules=none', '--untracked-files=normal'],
    repo,
    { ...scanOpts, maxBuffer: GIT_LISTING_MAX_BUFFER },
  );
  return parseDirtySubmodulePorcelainV2(stdout);
}
