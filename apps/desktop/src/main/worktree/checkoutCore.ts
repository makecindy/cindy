export interface DirtySubmoduleScanOptions {
  timeoutMs: number;
  extraEnv: Record<string, string>;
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
    scanOpts,
  );
  return parseDirtySubmodulePorcelainV2(stdout);
}
