import fs from 'node:fs/promises';

export async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export async function resolveExistingDirectory(
  dirPath: string,
  realpathFn: (p: string) => Promise<string> = (p) => fs.realpath(p),
): Promise<string | null> {
  try {
    const physical = await realpathFn(dirPath);
    const stat = await fs.stat(physical);
    return stat.isDirectory() ? physical : null;
  } catch {
    return null;
  }
}

export function currentPathEnv(): string {
  return process.platform === 'win32'
    ? (process.env.PATH ?? process.env.Path ?? '')
    : (process.env.PATH ?? '');
}

export function isPathEnvCwdIndependent(
  pathEnv: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!pathEnv) return false;
  if (platform === 'win32') {
    let hasAbsoluteEntry = false;
    for (const rawSegment of pathEnv.split(';')) {
      if (rawSegment === '') continue;
      const unquoted = rawSegment.replace(/"/g, '');
      if (unquoted.length === 0) return false;
      const isDriveRooted = /^[a-zA-Z]:[\\/]/.test(unquoted);
      const isUncRooted = /^\\\\[^\\/]+[\\/][^\\/]+/.test(unquoted);
      if (!isDriveRooted && !isUncRooted) return false;
      hasAbsoluteEntry = true;
    }
    return hasAbsoluteEntry;
  }
  return pathEnv.split(':').every((segment) => segment.length > 0 && segment.startsWith('/'));
}
