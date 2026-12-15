#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyDesktopDevStartupConfig,
  normalizeElectronForgeStartArgs,
} from '../../../scripts/shared/desktop-dev-region.mjs';
import { desktopDevLaunch, withDesktopDevNodeOptions } from '../../../scripts/shared/desktop-dev-node-options.mjs';
import { generateEndpointLocalFile } from '../../../scripts/shared/endpoint-local-file.mjs';

const [command, ...rawArgs] = process.argv.slice(2);
if (!command) {
  console.error('usage: node scripts/dev-local-env.mjs <command> [args...]');
  process.exit(2);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const env = withDesktopDevNodeOptions({ ...process.env, XDT_DESKTOP_DEV_MODE: 'local' });
delete env.CINDY_DEV_TERMINAL_SPAWNED;
const startupConfig = applyDesktopDevStartupConfig({ argv: rawArgs, env, mode: 'local' });
const args = normalizeElectronForgeStartArgs(command, rawArgs);
if (!env.XDT_ENDPOINT_MANIFEST_FILE?.trim()) {
  env.XDT_ENDPOINT_MANIFEST_FILE = generateEndpointLocalFile({
    repoRoot,
    region: startupConfig.region,
  });
  console.log(`[dev-local-env] endpoint manifest → ${env.XDT_ENDPOINT_MANIFEST_FILE}`);
}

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
  console.error(`[dev-local-env] failed to launch ${command}: ${err.message}`);
  process.exit(1);
});
