import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { readBoundedFileFollowLinks } from '../utils/readBoundedFile.js';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index.js';

export interface GitHeadInfo {
  kind: 'branch' | 'detached';
  branch: string | null;
  shortSha: string | null;
}

export interface GitHeadLocation {
  headPath: string;
  gitDir: string;
}

const MAX_WALK_UP = 50;

const GIT_METADATA_MAX_BYTES = 4096;

export async function resolveHeadLocation(workdir: string): Promise<GitHeadLocation | null> {
  let dir = path.resolve(workdir);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    const dotGit = path.join(dir, '.git');
    const stat = await fs.stat(dotGit).catch(() => null);
    if (stat) {
      if (stat.isDirectory()) {
        return { headPath: path.join(dotGit, 'HEAD'), gitDir: dotGit };
      }
      if (stat.isFile()) {
        const content = (await readBoundedFileFollowLinks(dotGit, GIT_METADATA_MAX_BYTES).catch(() => null))
          ?.toString('utf8');
        const m = content?.match(/^gitdir:\s*(.+)\s*$/m);
        if (!m) return null;
        const gitDir = path.resolve(dir, m[1].trim());
        return { headPath: path.join(gitDir, 'HEAD'), gitDir };
      }
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

export function parseHeadContent(content: string): GitHeadInfo | null {
  const line = content.split('\n', 1)[0]?.trim() ?? '';
  const refMatch = line.match(/^ref:\s*refs\/heads\/(.+)$/);
  if (refMatch) {
    return { kind: 'branch', branch: refMatch[1], shortSha: null };
  }
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(line)) {
    return { kind: 'detached', branch: null, shortSha: line.slice(0, 8) };
  }
  return null;
}

export async function mayBeInsideLinkedWorktree(workdir: string): Promise<boolean> {
  if (
    process.env.GIT_DIR ||
    process.env.GIT_WORK_TREE ||
    process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM
  ) {
    return true;
  }
  try {
    return await runBoundedWorkdirOperation(
      workdir,
      `linked-worktree-precheck:${path.resolve(workdir)}`,
      5_000,
      async () => {
        let dir: string;
        try {
          dir = await fs.realpath(workdir);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            return false;
          }
          return true;
        }
        for (let i = 0; i < MAX_WALK_UP; i++) {
          const dotGit = path.join(dir, '.git');
          try {
            const stat = await fs.lstat(dotGit);
            if (stat.isDirectory()) return false;
            return true;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') return true;
          }
          const parent = path.dirname(dir);
          if (parent === dir) return false;
          dir = parent;
        }
        return true;
      },
    );
  } catch {
    return true;
  }
}

export async function resolveGitCommonDir(gitDir: string): Promise<string> {
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileFollowLinks(path.join(gitDir, 'commondir'), GIT_METADATA_MAX_BYTES);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return gitDir;
    throw err;
  }
  if (bytes === null) throw new Error('commondir is not a regular file within the size limit');
  const value = bytes.toString('utf8').split(/\r?\n/, 1)[0]?.trim();
  return value ? path.resolve(gitDir, value) : gitDir;
}

export interface ReadGitHeadOptions {
  authorizeGitDir?: (gitDir: string) => Promise<boolean>;
}

export async function readGitHead(
  workdir: string,
  options?: ReadGitHeadOptions,
): Promise<GitHeadInfo | null> {
  const content = await readGitHeadContent(workdir, options);
  return content === null ? null : parseHeadContent(content);
}

export async function hasReadableGitHead(workdir: string, authorizeGitDir: NonNullable<ReadGitHeadOptions['authorizeGitDir']>): Promise<boolean> {
  return (await readGitHeadContent(workdir, { authorizeGitDir })) !== null;
}

async function readGitHeadContent(workdir: string, options?: ReadGitHeadOptions): Promise<string | null> {
  const authorize = options?.authorizeGitDir;
  const loc = authorize
    ? await runBoundedWorkdirOperation(workdir, 'git-head-location:' + workdir, 5_000, () => resolveHeadLocation(workdir))
      .catch(() => null)
    : await resolveHeadLocation(workdir);
  if (!loc) return null;
  let content: string | null;
  if (authorize) {
    const gitDir = await runBoundedWorkdirOperation(loc.gitDir, 'git-head-realpath:' + loc.gitDir, 5_000, () => fs.realpath(loc.gitDir))
      .catch(() => null);
    if (!gitDir || !(await authorize(gitDir))) return null;
    content = await runBoundedWorkdirOperation(gitDir, 'git-head-read:' + gitDir, 5_000, async () => {
      const headPath = path.join(gitDir, 'HEAD');
      if (!(await fs.lstat(headPath)).isFile()) return null;
      const file = await fs.open(headPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > GIT_METADATA_MAX_BYTES) return null;
        const data = Buffer.alloc(GIT_METADATA_MAX_BYTES + 1);
        const { bytesRead } = await file.read(data, 0, data.length, 0);
        return bytesRead <= GIT_METADATA_MAX_BYTES ? data.toString('utf8', 0, bytesRead) : null;
      } finally {
        await file.close();
      }
    }).catch(() => null);
  } else {
    content = await fs.readFile(loc.headPath, 'utf8').catch(() => null);
  }
  return content;
}
