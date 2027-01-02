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
          const current = stdout?.split(/^Currently in use:[ \t]*\n/m) ?? [];
          const settings = current[1]?.match(/^[ \t]*womp\b.*$/gm) ?? [];
          finish(!error && current.length === 2 && !/^\S/m.test(current[1]!)
            && settings.length === 1 && /^\s*womp\s+0\s*$/.test(settings[0]!));
        },
      );
    } catch {
      finish(false);
    }
  });
}
