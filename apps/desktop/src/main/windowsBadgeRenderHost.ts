import os from 'node:os';
import path from 'node:path';
import { utilityProcess } from 'electron';

import type { WindowsBadgeRenderChildLike } from './windowsBadgeIcon.js';

export function forkWindowsBadgeRenderProcess(): WindowsBadgeRenderChildLike {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
  ] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return utilityProcess.fork(path.join(__dirname, 'windowsBadgeRenderProcess.js'), [], {
    serviceName: 'cindy-windows-badge-renderer',
    env,
    cwd: os.tmpdir(),
    execArgv: ['--max-old-space-size=64', '--max-semi-space-size=4'],
    stdio: 'ignore',
  });
}
