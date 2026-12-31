import childProcess, { type ExecFileOptions } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

type Query = [file: string, args: string[], options: ExecFileOptions];

const marker = process.env.CINDY_HOST_TEST_SLOW_LISTING;
const real = childProcess.execFile as typeof childProcess.execFile & { [promisify.custom]: (...query: Query) => Promise<unknown> };
let limits: number[] = [];
let slow = 0;

function takeSlow() {
  if (marker && fs.existsSync(marker)) {
    fs.unlinkSync(marker);
    return true;
  }
  return slow > 0 && slow-- > 0;
}

function answer(...[file, args, options]: Query): Query {
  if (!/(?:^|\/)ps$/.test(file) || !args.some(arg => /^-A/.test(arg))) return [file, args, options];
  limits.push(options.timeout!);
  return takeSlow() ? ['/bin/sleep', ['60'], { ...options, timeout: 20 }] : [file, args, options];
}

const execFile = ((...call: Parameters<typeof real>) => (real as (...values: unknown[]) => unknown)(...call)) as unknown as typeof real;
Object.defineProperty(execFile, promisify.custom, { value: (...query: Query) => real[promisify.custom](...answer(...query)) });
childProcess.execFile = execFile;
syncBuiltinESMExports();

export function slowListings(count: number) {
  slow = count;
  return limits = [];
}
