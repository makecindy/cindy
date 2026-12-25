import fs from 'node:fs';

export function ensureMacPackageManagerPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isDirectory: (directory: string) => boolean = (directory) => {
    try { return fs.statSync(directory).isDirectory(); } catch { return false; }
  },
): void {
  if (platform !== 'darwin') return;
  const current = env.PATH?.split(':') ?? [];
  for (const directory of ['/opt/homebrew/bin', '/usr/local/bin']) {
    if (!current.includes(directory) && isDirectory(directory)) current.push(directory);
  }
  if (current.length) env.PATH = current.join(':');
}
