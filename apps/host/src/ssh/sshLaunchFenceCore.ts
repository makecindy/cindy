import type { CutoverReleaseIdentity } from '../../../desktop/src/main/hostReleaseIdentityCore.js';

export interface SshLaunchFence {
  readonly profileDirs: readonly string[];
  assertCurrent(): void;
}

export function createReleasedSshLaunchFence(release: () => CutoverReleaseIdentity | null) {
  return (_sshDir: string): SshLaunchFence | null => {
    const bound = release();
    if (!bound?.version || !bound.commit) return null;
    return { profileDirs: [], assertCurrent() {} };
  };
}
