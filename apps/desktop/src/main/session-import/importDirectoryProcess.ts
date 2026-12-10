import { promises as fs, statSync } from 'node:fs';
import path from 'node:path';

export interface DirectoryInfo {
  exists: boolean | null;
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

async function directoryExists(cwd: string): Promise<boolean | null> {
  return fs.stat(cwd).then(
    stat => stat.isDirectory(),
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : null,
  );
}

export async function inspectDirectory(cwd: string, onChecked?: (info: DirectoryInfo) => void): Promise<DirectoryInfo> {
  const exists = await directoryExists(cwd);
  onChecked?.({ exists, worktreeRoot: null });
  for (const marker of gitMarkers(cwd, process.platform)) {
    const stat = await fs.stat(marker).catch(() => null);
    if (!stat) continue;
    if (stat.isFile() && stat.size <= 65_536) {
      const content = await fs.readFile(marker, 'utf8').catch(() => '');
      const gitdir = /^gitdir:\s*(.+)$/m.exec(content)?.[1]?.trim();
      if (gitdir) {
        const absolute = path.resolve(path.dirname(marker), gitdir).replace(/\\/g, '/');
        const root = /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(absolute)?.[1];
        if (root) return { exists, worktreeRoot: root };
      }
    }
    break;
  }
  return { exists, worktreeRoot: null };
}

function dirExistsSync(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function decodeDashedPath(name: string): string | null {
  const tokens = name.replace(/^-+/, '').split('-').filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  const leading = process.platform === 'win32' && /^[A-Za-z]$/.test(tokens[0]!) ? `${tokens.shift()}:` : '';
  let best: string | null = null;
  let budget = 4000;
  const walk = (i: number, current: string, segment: string): void => {
    if (best || budget-- <= 0) return;
    if (i === tokens.length) {
      const full = `${current}/${segment}`;
      if (dirExistsSync(full)) best = full;
      return;
    }
    const token = tokens[i]!;
    walk(i + 1, current, `${segment}-${token}`);
    const closed = `${current}/${segment}`;
    if (dirExistsSync(closed)) walk(i + 1, closed, token);
  };
  walk(1, leading, tokens[0]!);
  return best;
}

const port = process.parentPort;
port?.on('message', async ({ data }) => {
  if (typeof data?.encodedProject === 'string') port.postMessage(decodeDashedPath(data.encodedProject));
  else if (typeof data?.directory === 'string') port.postMessage(await directoryExists(data.directory));
  else if (typeof data === 'string') {
    const info = await inspectDirectory(data, partial => port.postMessage({ partial }));
    port.postMessage(info);
  }
});
