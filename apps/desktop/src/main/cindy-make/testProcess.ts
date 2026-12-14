import type { IPty } from 'node-pty';

export function stopMakeTestProcess(
  child: Pick<IPty, 'pid' | 'kill'>,
  platform: NodeJS.Platform = process.platform,
  kill: typeof process.kill = process.kill,
): void {
  if (platform !== 'win32' && Number.isSafeInteger(child.pid) && child.pid > 0) {
    try {
      kill(-child.pid, 'SIGKILL');
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      } else {
        try {
          child.kill();
          return;
        } catch {
          throw error;
        }
      }
    }
  }
  child.kill();
}
