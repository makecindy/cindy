import fs from 'node:fs';
import { vi } from 'vitest';

function isNodeScriptFixture(file: string): boolean {
  if (file.endsWith('.fixture.cjs')) return true;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const header = Buffer.alloc(2);
      return fs.readSync(fd, header, 0, 2, 0) === 2 && header.toString() === '#!';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

vi.mock('node:child_process', async (importOriginal) => {
  const child = await importOriginal<typeof import('node:child_process')>();
  if (process.platform !== 'win32' && !/\s/.test(process.execPath)) return child;
  const { promisify } = await import('node:util');
  const launch = (run: (...args: never[]) => unknown) =>
    (file: string, args: readonly string[], ...rest: unknown[]) =>
      Reflect.apply(run, undefined, isNodeScriptFixture(file)
        ? [process.execPath, [file, ...args], ...rest]
        : [file, args, ...rest]);
  return {
    ...child,
    spawn: launch(child.spawn),
    execFile: Object.assign(launch(child.execFile), {
      [promisify.custom]: launch(promisify(child.execFile)),
    }),
  };
});
