import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface DirectoryInfo {
  exists: boolean;
  worktreeRoot: string | null;
}

export function* gitMarkers(cwd: string, platform: NodeJS.Platform): Generator<string> {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  let dir = paths.normalize(cwd);
  const share = platform === 'win32'
    ? /^(?:\\\\\?\\UNC\\|\\\\(?![?.]\\))[^\\]+\\[^\\]+/i.exec(dir)?.[0]
    : undefined;
  for (let depth = 0; depth < 12; depth++) {
    yield paths.join(dir, '.git');
    if (share && dir.replace(/\\$/, '').length <= share.length) break;
    const parent = paths.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

export async function inspectDirectory(cwd: string): Promise<DirectoryInfo> {
  const directory = await fs.stat(cwd).catch(() => null);
  if (!directory?.isDirectory()) return { exists: false, worktreeRoot: null };
  for (const marker of gitMarkers(cwd, process.platform)) {
    const stat = await fs.stat(marker).catch(() => null);
    if (!stat) continue;
    if (stat.isFile() && stat.size <= 65_536) {
      const content = await fs.readFile(marker, 'utf8').catch(() => '');
      const gitdir = /^gitdir:\s*(.+)$/m.exec(content)?.[1]?.trim();
      if (gitdir) {
        const absolute = path.resolve(path.dirname(marker), gitdir).replace(/\\/g, '/');
        const root = /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(absolute)?.[1];
        if (root) return { exists: true, worktreeRoot: root };
      }
    }
    break;
  }
  return { exists: true, worktreeRoot: null };
}

const port = process.parentPort;
port?.on('message', async ({ data }) => {
  if (typeof data === 'string') port.postMessage(await inspectDirectory(data));
});
