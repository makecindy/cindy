import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  access: vi.fn(async () => {}),
  run: vi.fn(async (_executable: string, args: string[], options: Record<string, unknown>) => {
    void options;
    return { stdout: args[0] === 'usage' ? JSON.stringify({ per1MonthPercentage: 0.2 }) : '' };
  }),
  dir: vi.fn(async () => '/temporary/isolated-bailian'),
  remove: vi.fn(async (_path: string) => {}),
  onQuit: vi.fn((fn: () => unknown) => { void fn; }),
  readdir: vi.fn(async () => [] as Array<{ isDirectory: () => boolean; name: string }>),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/test/user-data', once: vi.fn() } }));
vi.mock('node:fs/promises', () => ({
  access: mocks.access, mkdtemp: mocks.dir, readdir: mocks.readdir, rm: mocks.remove,
}));
vi.mock('../../lifecycle.js', () => ({ onQuit: (_name: string, fn: () => unknown) => mocks.onQuit(fn) }));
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

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mocks.readdir.mockResolvedValue([]);
  mocks.remove.mockReset();
});

describe('Desktop Bailian CLI authorization', () => {
  it.each(['linux', 'darwin'] as const)('limits the browser environment to Linux OAuth login (%s)', async platform => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    const desktop = {
      HOME: '/test/home', DISPLAY: ':91', WAYLAND_DISPLAY: 'wayland-test', XAUTHORITY: '/test/xauth',
      XDG_RUNTIME_DIR: '/test/run', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/test/run/bus',
      XDG_CURRENT_DESKTOP: 'GNOME', XDG_DATA_DIRS: '/test/share',
    };
    for (const [key, value] of Object.entries(desktop)) vi.stubEnv(key, value);
    vi.stubEnv('BAILIAN_CONFIG_DIR', '/test/other-account');
    vi.stubEnv('PATH', '/test/untrusted-bin');
    vi.stubEnv('DASHSCOPE_API_KEY', 'unrelated-test-value');

    const adapter = createBailianPersonalUsageAdapter(() => 'a');
    await expect(adapter.connect('a')).resolves.toMatchObject({ status: 'ready' });
    const isolated = {
      BAILIAN_CONFIG_DIR: '/temporary/isolated-bailian',
      PATH: expect.not.stringContaining('/test/untrusted-bin'),
    };
    expect(mocks.run.mock.calls[0]?.[2].env).toEqual(platform === 'linux' ? { ...isolated, ...desktop } : isolated);
    expect(mocks.run.mock.calls[1]?.[2].env).toEqual(isolated);
  });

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

  it('retains a failed disconnect for retry and keeps the stale snapshot actionable', async () => {
    const adapter = createBailianPersonalUsageAdapter(() => 'a');
    await adapter.connect('a');
    mocks.remove.mockRejectedValueOnce(new Error('profile still locked'));

    await expect(adapter.disconnect('a')).resolves.toMatchObject({ status: 'unavailable', error: 'unknown' });
    await expect(adapter.read('a', false)).resolves.toMatchObject({
      status: 'ready', stale: true, snapshot: { kind: 'bailian-personal-quota', usedPercent: 20 },
    });

    await expect(adapter.disconnect('a')).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.remove).toHaveBeenCalledTimes(2);
  });

  it('registers graceful shutdown cleanup with the central lifecycle', async () => {
    const adapter = createBailianPersonalUsageAdapter(() => 'a');
    await adapter.connect('a');
    expect(mocks.onQuit).toHaveBeenCalledTimes(1);
    const onQuit = mocks.onQuit.mock.calls[0]?.[0] as (() => Promise<unknown>) | undefined;
    await onQuit?.();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await expect(adapter.read('a', false)).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
  });

  it('sweeps abandoned Bailian profiles at startup', async () => {
    const instanceTag = createHash('sha256').update('/test/user-data').digest('hex').slice(0, 16);
    const abandoned = `cindy-bailian-${instanceTag}-999999-abcdef`;
    mocks.readdir.mockResolvedValue([{ isDirectory: () => true, name: abandoned }]);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
    });

    createBailianPersonalUsageAdapter(() => 'a');
    await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(expect.stringContaining(abandoned), expect.anything()));
    killSpy.mockRestore();
  });

  it('continues cleanup and can connect when one abandoned profile is locked', async () => {
    const tag = createHash('sha256').update('/test/user-data').digest('hex').slice(0, 16);
    const locked = `cindy-bailian-${tag}-999998-abcdef`;
    const removable = `cindy-bailian-${tag}-999999-abcdef`;
    const entries = [locked, removable].map(name => ({ isDirectory: () => true, name }));
    mocks.readdir.mockResolvedValueOnce(entries).mockResolvedValueOnce([entries[0]!]);
    const error = Object.assign(new Error('profile still locked'), { code: 'EBUSY' });
    mocks.remove.mockImplementation(async path => { if (path.endsWith(locked)) throw error; });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
    });
    try {
      const adapter = createBailianPersonalUsageAdapter(() => 'a');
      await expect(adapter.connect('a')).resolves.toMatchObject({ status: 'ready' });
      expect(mocks.remove).toHaveBeenNthCalledWith(1, expect.stringContaining(locked), expect.anything());
      expect(mocks.remove).toHaveBeenNthCalledWith(2, expect.stringContaining(removable), expect.anything());
      expect(mocks.remove).toHaveBeenNthCalledWith(3, expect.stringContaining(locked), expect.anything());
    } finally {
      killSpy.mockRestore();
    }
  });
});
