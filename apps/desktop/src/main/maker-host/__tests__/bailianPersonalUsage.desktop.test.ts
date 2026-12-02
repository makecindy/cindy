/**
 * Unit, #13056. Verify the real Desktop adapter does not run a command before
 * opt-in and that one CLI receipt supplies concurrent surfaces, with explicit
 * disconnect and owner changes invalidating its cache. Parser tests cannot
 * detect CLI process, owner-lifecycle or cache regressions.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  access: vi.fn(async () => {}),
  run: vi.fn(async (_executable: string, args: string[], _options: Record<string, unknown>) => ({
    stdout: args[0] === 'usage' ? JSON.stringify({ per1MonthPercentage: 0.2 }) : '',
  })),
  dir: vi.fn(async () => '/temporary/isolated-bailian'),
  remove: vi.fn(async () => {}),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/test/user-data', once: vi.fn() } }));
vi.mock('node:fs/promises', () => ({
  access: mocks.access, mkdtemp: mocks.dir, readdir: vi.fn(async () => []), rm: mocks.remove,
}));
vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    execFile: (exe: string, args: string[], options: Record<string, unknown>, callback: (error: unknown, stdout: string) => void) => {
      const child = new EventEmitter();
      void mocks.run(exe, args, options).then(result => callback(null, result.stdout), error => callback(error, ''))
        .finally(() => child.emit('close'));
      return child;
    },
  };
});

import { createBailianPersonalUsageAdapter } from '../bailian-personal-usage.desktop';

afterEach(() => vi.clearAllMocks());

describe('Desktop Bailian CLI authorization', () => {
  it('reads once for all displays after explicit connection, with an isolated CLI profile', async () => {
    const adapter = createBailianPersonalUsageAdapter(() => 'a');
    await expect(adapter.read('a', false)).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.run).not.toHaveBeenCalled();
    await expect(adapter.connect('a')).resolves.toMatchObject({
      status: 'ready', snapshot: { kind: 'bailian-personal-quota', usedPercent: 20 },
    });
    await Promise.all([adapter.read('a', false), adapter.read('a', true)]);
    expect(mocks.run.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([['auth', 'login'], ['usage', 'token-plan']]);
    expect(mocks.run.mock.calls[0]?.[2].env).toMatchObject({ BAILIAN_CONFIG_DIR: '/temporary/isolated-bailian' });
    await adapter.disconnect('a');
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await expect(adapter.read('a', false)).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('does not show the old owner’s result after the active Cindy account changes', async () => {
    let owner = 'a';
    const adapter = createBailianPersonalUsageAdapter(() => owner);
    await adapter.connect('a');
    owner = 'b';
    await expect(adapter.read('b', false)).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });
});
