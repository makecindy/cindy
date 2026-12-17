import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isManagedWorktreeDirectoryName } from '@cindy/maker-shared/worktree-paths';
import { LOCAL_AGENT_CLIENT, type StartSessionOptions } from '../base-agent.js';
import { isWindowsReviewLocalPath } from './review-read-tools.js';

export function needsWindowsSnapshotCwd(opts: StartSessionOptions, platform: NodeJS.Platform = process.platform): boolean {
  const query = opts.imProjectQuery;
  if (platform !== 'win32' || !opts.readOnlyTools || opts.reviewMode || opts.remoteHostId ||
      opts.deviceHosted || opts.botRuntimeProfile || opts[LOCAL_AGENT_CLIENT] ||
      opts.extraDirs?.length || opts.writableDirs?.length || opts.reviewReadPaths?.length ||
      !query?.invoke || query.requested || !query.snapshot || query.snapshot.activated ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(query.snapshot.commit)) return false;
  const unc = opts.workingDir.replaceAll('\\', '/');
  const parts = unc.slice(2).split('/');
  return /^\/\/(?:wsl\.localhost|wsl\$)\/[a-z0-9][a-z0-9._-]*\//i.test(unc)
    && !unc.includes(':') && !unc.includes('\0')
    && !parts.some(part => !part || part === '.' || part === '..')
    && parts.length >= 5 && isManagedWorktreeDirectoryName(parts[parts.length - 2]);
}

export async function createWindowsSnapshotCwd(source: string) {
  const base = tmpdir();
  if (!path.win32.isAbsolute(base) || !isWindowsReviewLocalPath(base, base)) {
    throw new Error('Codex snapshot requires a local Windows temporary directory');
  }
  const parent = await realpath(base);
  if (!isWindowsReviewLocalPath(parent, base)) {
    throw new Error('Codex snapshot temporary directory must resolve to a local drive');
  }
  const cwd = await mkdtemp(path.join(parent, 'cindy-codex-snapshot-'));
  let released = false;
  return {
    source, cwd,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      await rmdir(cwd).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    },
  };
}
