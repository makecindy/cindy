import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolveBundledNativePath } from '../paths.js';

export function createDesktopMenu(onStop: () => void) {
  const executable = process.platform === 'darwin' && resolveBundledNativePath('cindy-remote-desktop-menu');
  let child: ChildProcessWithoutNullStreams | undefined;
  let last = -1;
  let retry = 0;
  return (mode: 0 | 1 | 2 | 3 | null) => {
    if (!executable) return;
    if (mode === null) {
      child?.stdin.end();
      child = undefined;
      return;
    }
    if (!child) {
      if (Date.now() < retry) return;
      retry = Date.now() + 10000;
      const menu = spawn(executable, [], { stdio: 'pipe' });
      child = menu;
      last = -1;
      menu.stderr.resume();
      menu.stdin.on('error', () => {});
      menu.once('error', () => {});
      menu.once('close', () => { if (child === menu) child = undefined; });
      menu.stdout.once('data', data => {
        if (child === menu && data.toString() === 'stop\n') onStop();
      });
    }
    if (mode !== last) child.stdin.write(Buffer.from([mode]));
    last = mode;
  };
}
