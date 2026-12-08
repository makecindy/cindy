import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { DesktopBiometry } from '../../shared/awayGuard';

const WORDS: readonly string[] = ['touchid', 'faceid', 'opticid', 'none'];

function asWord(line: string): DesktopBiometry | undefined {
  const word = line.trim();
  return WORDS.includes(word) ? (word as DesktopBiometry) : undefined;
}

export function probeBiometry(
  binary: string,
  runtime: {
    spawn: (binary: string, args: string[]) => ChildProcessWithoutNullStreams;
  } = {
    spawn: (file, args) => spawn(file, args, { stdio: 'pipe', windowsHide: true }),
  },
): Promise<DesktopBiometry | undefined> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = runtime.spawn(binary, ['--biometry']);
    } catch {
      return resolve(undefined);
    }
    let buffer = '';
    let settled = false;
    const finish = (value: DesktopBiometry | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), 5000);
    timer.unref();
    child.stderr?.resume();
    child.on('error', () => finish(undefined));
    child.on('close', () => finish(asWord(buffer.split('\n')[0] ?? '')));
    child.stdout.on('data', (data: Buffer) => {
      buffer += data.toString();
      if (buffer.length > 1024) return finish(undefined);
      if (!buffer.includes('\n')) return;
      finish(asWord(buffer.slice(0, buffer.indexOf('\n'))));
    });
  });
}
