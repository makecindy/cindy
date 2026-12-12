import {
  gitVersion,
  isGitVersionSupported,
  type GitExecutor,
} from './git.js';

export interface GitPreflightResult {
  ok: boolean;
  version: string | null;
}

export async function checkGitPreflight(
  executor?: GitExecutor,
): Promise<GitPreflightResult> {
  const version = await gitVersion(executor);
  if (!version) return { ok: false, version: null };
  return {
    ok: isGitVersionSupported(version),
    version: `${version.major}.${version.minor}`,
  };
}
