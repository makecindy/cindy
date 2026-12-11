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

    const adapter = createBailianPersonalUsageAdapter(() => 'a', 'token-plan', id => id);
    await expect(adapter.connect('a', 'one')).resolves.toMatchObject({ status: 'ready' });
    const isolated = {
      BAILIAN_CONFIG_DIR: '/temporary/isolated-bailian',
      PATH: expect.not.stringContaining('/test/untrusted-bin'),
    };
    expect(mocks.run.mock.calls[0]?.[2].env).toEqual(platform === 'linux' ? { ...isolated, ...desktop } : isolated);
    expect(mocks.run.mock.calls[1]?.[2].env).toEqual(isolated);
  });

  it('reads once for all displays after explicit connection, with an isolated CLI profile', async () => {
    const adapter = createBailianPersonalUsageAdapter(() => 'a', 'token-plan', id => id);
    await expect(adapter.read('a', false, 'one')).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.run).not.toHaveBeenCalled();
    await expect(adapter.connect('a', 'one')).resolves.toMatchObject({
      status: 'ready', snapshot: { kind: 'bailian-personal-quota', usedPercent: 20 },
    });
    await Promise.all([adapter.read('a', false, 'one'), adapter.read('a', true, 'one')]);
    expect(mocks.run.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([['auth', 'login'], ['usage', 'token-plan']]);
    expect(mocks.run.mock.calls[0]?.[2].env).toMatchObject({ BAILIAN_CONFIG_DIR: '/temporary/isolated-bailian' });
    await adapter.disconnect('a', 'one');
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await expect(adapter.read('a', false, 'one')).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('keeps each connection in its own OAuth profile and drops a late read after disconnect', async () => {
    const dirA = '/temporary/connection-a';
    const dirB = '/temporary/connection-b';
    mocks.dir.mockResolvedValueOnce(dirA).mockResolvedValueOnce(dirB);
    const adapter = createBailianPersonalUsageAdapter(() => 'a', 'token-plan', id => id);
    await expect(adapter.connect('a', 'one')).resolves.toMatchObject({
      status: 'ready', snapshot: { usedPercent: 20 },
    });
    await expect(adapter.read('a', false, 'two')).resolves.toMatchObject({
      status: 'unavailable', error: 'no-credentials',
    });
    mocks.run.mockResolvedValueOnce({ stdout: '' }).mockResolvedValueOnce({ stdout: '{"per1MonthPercentage":0.65}' });
    await expect(adapter.connect('a', 'two')).resolves.toMatchObject({
      status: 'ready', snapshot: { usedPercent: 65 },
    });
    expect(mocks.run.mock.calls.map(([, , opts]) => opts.cwd)).toEqual([dirA, dirA, dirB, dirB]);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    const late = Promise.withResolvers<{ stdout: string }>();
    mocks.run.mockReturnValueOnce(late.promise);
    const reading = adapter.read('a', true, 'one');
    const disconnecting = adapter.disconnect('a', 'one');
    late.resolve({ stdout: '{"per1MonthPercentage":0.99}' });
    await expect(reading).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    await disconnecting;
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.remove).toHaveBeenCalledWith(dirA, expect.anything());
    await expect(adapter.read('a', false, 'two')).resolves.toMatchObject({
      status: 'ready', snapshot: { usedPercent: 65 },
    });
    now.mockRestore();
    await adapter.clear();
    expect(mocks.remove).toHaveBeenLastCalledWith(dirB, expect.anything());
  });

  it('retires only the changed connection while its OAuth flow is finishing', async () => {
    let stampA = 'one-v1';
    const dirs = ['/temporary/change-a', '/temporary/change-b'];
    mocks.dir.mockResolvedValueOnce(dirs[0]!).mockResolvedValueOnce(dirs[1]!);
    const adapter = createBailianPersonalUsageAdapter(() => 'a', 'token-plan', id => id === 'one' ? stampA : id);
    const started = Promise.withResolvers<void>();
    const login = Promise.withResolvers<{ stdout: string }>();
    mocks.run.mockImplementationOnce(() => { started.resolve(); return login.promise; });
    const connecting = adapter.connect('a', 'one');
    await started.promise;
    await expect(adapter.connect('a', 'two')).resolves.toMatchObject({ status: 'ready' });
    stampA = 'one-v2';
    const invalidating = adapter.clearIneligible();
    login.resolve({ stdout: '' });
    await expect(connecting).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    await invalidating;
    expect(mocks.run.mock.calls.filter(([, args, opts]) => opts.cwd === dirs[0] && args[0] === 'usage')).toHaveLength(0);
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.remove).toHaveBeenCalledWith(dirs[0], expect.anything());
    await expect(adapter.read('a', true, 'two')).resolves.toMatchObject({ status: 'ready' });
    await expect(adapter.read('a', false, 'one')).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
  });

  it('does not show the old owner’s result after the active Cindy account changes', async () => {
    let owner = 'a';
    const adapter = createBailianPersonalUsageAdapter(() => owner, 'token-plan', id => id);
    await adapter.connect('a', 'one');
    owner = 'b';
    await expect(adapter.read('b', false, 'one')).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it('retains a failed disconnect for cleanup retry without returning the old snapshot', async () => {
    let owner = 'a';
    const adapter = createBailianPersonalUsageAdapter(() => owner, 'token-plan', id => id);
    await adapter.connect('a', 'one');
    mocks.remove.mockRejectedValueOnce(new Error('profile still locked'));

    await expect(adapter.disconnect('a', 'one')).resolves.toEqual({ status: 'unavailable', error: 'unknown' });
    await expect(adapter.read('a', false, 'one')).resolves.toEqual({ status: 'unavailable', error: 'unknown' });
    await expect(adapter.read('a', true, 'two')).resolves.toEqual({ status: 'unavailable', error: 'no-credentials' });
    owner = 'b';
    await expect(adapter.read('b', false, 'one')).resolves.toEqual({ status: 'unavailable', error: 'no-credentials' });
    owner = 'a';
    expect(mocks.remove).toHaveBeenCalledTimes(1);

    let finishCleanup!: () => void;
    mocks.remove.mockImplementationOnce(() => new Promise<void>(resolve => { finishCleanup = resolve; }));
    const disconnecting = adapter.disconnect('a', 'one');
    await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(2));
    const reading = adapter.read('a', false, 'one');
    finishCleanup();
    await expect(disconnecting).resolves.toEqual({ status: 'unavailable', error: 'no-credentials' });
    await expect(reading).resolves.toEqual({ status: 'unavailable', error: 'no-credentials' });
    await expect(adapter.read('a', false, 'one')).resolves.toEqual({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.remove).toHaveBeenCalledTimes(2);
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it('registers graceful shutdown cleanup with the central lifecycle', async () => {
    const adapter = createBailianPersonalUsageAdapter(() => 'a', 'token-plan', id => id);
    await adapter.connect('a', 'one');
    expect(mocks.onQuit).toHaveBeenCalledTimes(1);
    const onQuit = mocks.onQuit.mock.calls[0]?.[0] as (() => Promise<unknown>) | undefined;
    await onQuit?.();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await expect(adapter.read('a', false, 'one')).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
  });

  it('sweeps abandoned Bailian profiles at startup', async () => {
    const instanceTag = createHash('sha256').update('/test/user-data').digest('hex').slice(0, 16);
    const abandoned = `cindy-bailian-${instanceTag}-999999-abcdef`;
    mocks.readdir.mockResolvedValue([{ isDirectory: () => true, name: abandoned }]);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
    });

    createBailianPersonalUsageAdapter(() => 'a', 'token-plan', id => id);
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
      const adapter = createBailianPersonalUsageAdapter(() => 'a', 'token-plan', id => id);
      await expect(adapter.connect('a', 'one')).resolves.toMatchObject({ status: 'ready' });
      expect(mocks.remove).toHaveBeenNthCalledWith(1, expect.stringContaining(locked), expect.anything());
      expect(mocks.remove).toHaveBeenNthCalledWith(2, expect.stringContaining(removable), expect.anything());
      expect(mocks.remove).toHaveBeenNthCalledWith(3, expect.stringContaining(locked), expect.anything());
    } finally {
      killSpy.mockRestore();
    }
  });
});
