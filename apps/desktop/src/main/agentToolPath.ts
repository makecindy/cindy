import fs from 'node:fs';
import { shellEnvSync } from 'shell-env';
import stripAnsi from 'strip-ansi';

let desktopShellNvmBin: string | undefined;

export function repairDesktopShellPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  readShellEnvironment: () => Readonly<NodeJS.ProcessEnv> = shellEnvSync,
): void {
  if (platform === 'win32') return;
  const { PATH: shellPath, NVM_BIN: shellNvmBin } = readShellEnvironment();
  desktopShellNvmBin = shellNvmBin;
  env.PATH = (shellPath && stripAnsi(shellPath)) || [
    './node_modules/.bin',
    '/.nodebrew/current/bin',
    '/usr/local/bin',
    env.PATH,
  ].join(':');
}

export function getDesktopShellNvmBin(): string | undefined {
  return desktopShellNvmBin;
}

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
