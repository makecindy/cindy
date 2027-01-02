import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { resolveBundledNativePath } from '../paths.js';

const STOP_MESSAGE = 'stop\n';

export function createDesktopMenu(onStop: () => void, platform = process.platform) {
  const windows = platform === 'win32';
  const executable = windows ? resolveBundledNativePath('cindy-remote-launcher.exe')
    : platform === 'darwin' && resolveBundledNativePath('cindy-remote-desktop-menu');
  let child: ChildProcessWithoutNullStreams | undefined;
  let last = -1;
  let retry = 0;
  return (mode: 0 | 1 | 2 | 3 | null) => {
    if (!executable) return;
    if (mode === null) {
      child?.stdin.end();
      child = undefined;
      retry = 0;
      return;
    }
    if (!child) {
      if (Date.now() < retry) return;
      retry = Date.now() + 10000;
      const command = windows && executable.length >= 260 ? path.win32.toNamespacedPath(executable) : executable;
      const menu = spawn(command, windows ? ['--desktop-menu'] : [], { stdio: 'pipe', windowsHide: true });
      child = menu;
      last = -1;
      menu.stderr.resume();
      menu.stdin.on('error', () => {});
      menu.once('error', () => {});
      menu.once('close', () => { if (child === menu) child = undefined; });
      let response = '';
      menu.stdout.on('data', (data: Buffer) => {
        if (child !== menu || response.length >= STOP_MESSAGE.length) return;
        response += data.toString();
        if (response === STOP_MESSAGE) onStop();
      });
    }
    if (mode !== last) child.stdin.write(Buffer.from([mode]));
    last = mode;
  };
}
