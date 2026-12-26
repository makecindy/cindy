#!/usr/bin/env node
import { spawn } from 'node:child_process';

import {
  applyDesktopDevStartupConfig,
  normalizeElectronForgeStartArgs,
} from '../../../scripts/shared/desktop-dev-region.mjs';
import { desktopDevLaunch, withDesktopDevNodeOptions } from '../../../scripts/shared/desktop-dev-node-options.mjs';

const [command, ...rawArgs] = process.argv.slice(2);
if (!command) {
  console.error('usage: node scripts/dev-remote-env.mjs <command> [args...]');
  process.exit(2);
}

const startupConfig = applyDesktopDevStartupConfig({ argv: rawArgs, mode: 'remote' });
const args = normalizeElectronForgeStartArgs(command, rawArgs);
const env = withDesktopDevNodeOptions({
  ...process.env,
  XDT_DESKTOP_DEV_MODE: 'remote',
  VITE_CINDY_AUTH_REGION: startupConfig.region,
});
delete env.CINDY_DEV_TERMINAL_SPAWNED;
const launch = desktopDevLaunch(command, args);

const quote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);
const child = process.platform === 'win32' && launch.command !== process.execPath
  ? spawn([launch.command, ...launch.args].map(quote).join(' '), { stdio: 'inherit', env, shell: true })
  : spawn(launch.command, launch.args, { stdio: 'inherit', env });

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
child.on('error', (err) => {
  console.error(`[dev-remote-env] failed to launch ${command}: ${err.message}`);
  process.exit(1);
});
