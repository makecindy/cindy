import { execFile } from 'node:child_process';

const READ_TIMEOUT_MS = 1_000;

export function isNetworkWakeDisabled(): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), READ_TIMEOUT_MS);
    const finish = (disabled: boolean) => {
      clearTimeout(timer);
      resolve(disabled);
    };
    try {
      execFile(
        '/usr/bin/pmset',
        ['-g'],
        { timeout: READ_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16_384 },
        (error, stdout) => {
          const current = stdout?.split('Currently in use:')[1];
          finish(!error && current !== undefined && /^\s*womp\s+0\s*$/m.test(current));
        },
      );
    } catch {
      finish(false);
    }
  });
}
