import fs from 'node:fs';
import path from 'node:path';

/**
 * Desktop entry basename for a packaged Debian installation (/usr/lib/<pkg>/<Exe>
 * symlinked from /usr/bin/<pkg>). Electron defaults desktopName to `${app.getName()}.desktop`
 * ("Cindy.desktop"), which does not match `/usr/share/applications/cindy.desktop` on
 * case-sensitive Linux desktops and prevents Unity LauncherEntry badge counts from matching.
 */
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
