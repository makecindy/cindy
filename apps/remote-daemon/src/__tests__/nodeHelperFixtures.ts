import { vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => {
  const child = await importOriginal<typeof import('node:child_process')>();
  if (process.platform !== 'win32') return child;
  const { promisify } = await import('node:util');
  const launch = (run: (...args: never[]) => unknown) =>
    (file: string, args: readonly string[], ...rest: unknown[]) =>
      Reflect.apply(run, undefined, file.endsWith('.fixture.cjs')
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
