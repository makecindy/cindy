import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { startupHostSupport } from './package-lib.mjs';

const succeeds = (command, args) => spawnSync(command, args, { stdio: 'ignore' }).status === 0;

function physicalArch() {
  if (process.platform !== 'darwin') return process.arch;
  const result = spawnSync('sysctl', ['-in', 'hw.optional.arm64'], { encoding: 'utf8' });
  return result.stdout?.trim() === '1' ? 'arm64' : 'x64';
}

function missingLinuxTools() {
  if (process.platform !== 'linux') return [];
  return ['xvfb-run', 'xauth', 'dbus-run-session', 'dpkg-deb', 'timeout']
    .filter((tool) => !succeeds('sh', ['-c', `command -v ${tool}`]));
}

export function startupSupport(target) {
  return startupHostSupport(target, {
    platform: process.platform,
    arch: physicalArch(),
    rosetta: process.platform === 'darwin' && target.arch === 'x64' && succeeds('arch', ['-x86_64', '/usr/bin/true']),
    missingTools: missingLinuxTools(),
  });
}

const INHERITED = /^(?:XDT_|CINDY_|VITE_|ELECTRON_|APPLE_)|^XDG_\w+_HOME$|TOKEN|SECRET|PASSWORD|CREDENTIAL|_KEY(?:_|$)/i;

export function startupEnv(isolated, { home, platform = process.platform, disableSandbox = false }) {
  const env = Object.fromEntries(Object.entries(isolated).filter(([key]) => !INHERITED.test(key)));
  if (platform === 'darwin') env.CFFIXED_USER_HOME = home;
  if (platform === 'win32') {
    env.APPDATA = path.join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  }
  if (disableSandbox) env.ELECTRON_DISABLE_SANDBOX = '1';
  return env;
}

export function linuxStartupCommand(command, seconds, sandbox = succeeds('unshare', ['--user', '--map-root-user', 'true'])) {
  return [
    'timeout', '--signal=KILL', String(seconds),
    'dbus-run-session', '--', 'xvfb-run', '-a', '--server-args=-screen 0 1440x900x24',
    ...command, ...(sandbox ? [] : ['--disable-sandbox']),
  ];
}
