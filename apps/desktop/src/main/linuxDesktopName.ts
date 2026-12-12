import fs from 'node:fs';
import path from 'node:path';

export function recognizeLinuxDebDesktopName(
  exePath: string,
  resolveRealpath: (target: string) => string = fs.realpathSync,
): string | null {
  try {
    const exe = resolveRealpath(exePath);
    const directory = path.dirname(exe);
    if (path.dirname(directory) !== '/usr/lib') return null;
    const packageName = path.basename(directory);
    if (!/^[a-z0-9][a-z0-9.+-]*$/.test(packageName)) return null;
    if (resolveRealpath(`/usr/bin/${packageName}`) !== exe) return null;
    return `${packageName}.desktop`;
  } catch {
    return null;
  }
}
