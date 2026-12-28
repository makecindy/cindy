import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORCA_REMOTE_WORKER_OPEN_CHANNEL, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL } from '@cindy/device-link';

const { owner, openSessionMock, statMock, realpathMock } = vi.hoisted(() => ({
  owner: {},
  openSessionMock: vi.fn(),
  statMock: vi.fn(),
  realpathMock: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const promises = { ...actual.promises, stat: statMock, realpath: realpathMock };
  return { ...actual, default: { ...actual, promises }, promises };
});
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  stat: statMock,
  realpath: realpathMock,
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => owner }));
vi.mock('../../localDb/sessionOpening.js', () => ({ openSession: openSessionMock }));
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({
  getSessionRowSnapshotStrict: vi.fn(async () => null),
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({}) }));
vi.mock('../sendToSessionLock.js', () => ({
  withSendToSessionLock: async <T>(_sessionId: string, task: () => Promise<T>) => task(),
}));
vi.mock('../pluginEngineSessionAdmission.js', () => ({
  admitDispatchedPluginEngineTarget: vi.fn(),
}));
vi.mock('../pluginEnginesIpc.js', () => ({
  listPluginEngineViewsForAdmission: vi.fn(async () => []),
}));

const hostModulePath = '../../../../../host/src/agent/orca-remote-worker.js';
type HostModule = {
  createHostRemoteWorker(
    ports: unknown,
    request: unknown,
  ): { open(raw: unknown): Promise<{ workingDir: string }> };
  createHostRemoteWorkingDirGuard?: (probeOptions?: {
    stat?: (dir: string) => Promise<{ isDirectory(): boolean }>;
    pathApi?: typeof path.posix;
  }) => (
    dir: string,
    context?: { channel?: string; remoteHostId?: unknown },
  ) => Promise<{ allowed: boolean; reason?: string; workingDir?: string; source?: string }>;
};
async function loadHostModule(): Promise<HostModule> {
  return await import(/* @vite-ignore */ hostModulePath) as HostModule;
}

function fsError(code: string) {
  return Object.assign(new Error(code), { code });
}

function createHost(createHostRemoteWorker: HostModule['createHostRemoteWorker']) {
  const ports = {
    input: {
      profileHoldGeneration: () => 1,
      assertOrcaDispatchAllowed: () => {},
    },
    modelGroups: {},
    assertProviderExecutionSupported: vi.fn(),
    admitLocalRoute: vi.fn(),
    publish: vi.fn(),
  };
  return createHostRemoteWorker(ports as never, {
    caller: { controllerDeviceId: 'lead-pc', controllerName: 'Lead' },
    assertAccess: () => {},
    onWriteStarted: () => {},
    isSelfDeviceId: () => false,
    readModels: async () => ({}) as never,
  });
}

beforeEach(() => {
  openSessionMock.mockReset();
  statMock.mockReset();
  realpathMock.mockReset();
  openSessionMock.mockImplementation(async (input: { id?: string; body?: { workingDir?: string } }) => ({
    row: {
      id: input.id ?? 'w_remote_1',
      workingDir: input.body?.workingDir ?? '',
      model: 'model-1',
      agentKind: 'cc',
      effort: null,
      fastMode: false,
      hiddenAt: null,
    },
    value: undefined,
  }));
});

describe('Host remote Worker open with a validated trailing-space directory', () => {
  let hostModule: HostModule;
  beforeAll(async () => {
    hostModule = await loadHostModule();
  }, 60_000);

  it('hands the validated canonical directory to the open callback when a later stat would fail', async () => {
    const link = path.resolve('/work/link');
    const linkedTarget = path.resolve('/work/Interview ');
    let statCalls = 0;
    realpathMock.mockImplementation(async (target: string) => {
      if (target === link) return linkedTarget;
      throw fsError('ENOENT');
    });
    statMock.mockImplementation(async (target: string) => {
      statCalls += 1;
      if (target !== linkedTarget) throw fsError('ENOENT');
      if (statCalls > 1) throw fsError('EIO');
      return { isDirectory: () => true };
    });

    const { createHostRemoteWorker } = hostModule;
    const host = createHost(createHostRemoteWorker);
    const result = await host.open({
      sessionId: 'w_remote_1',
      agentKind: 'claude-code',
      model: 'model-1',
      providerId: 'provider-1',
      permissionMode: 'auto',
      title: 'Worker',
      workingDir: link,
      lead: { leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'dev' },
    });

    expect(result.workingDir).toBe(linkedTarget);
    expect(realpathMock).toHaveBeenCalledTimes(1);
    expect(realpathMock).toHaveBeenCalledWith(link);
    expect(statMock).toHaveBeenCalledTimes(1);
    expect(statMock).toHaveBeenCalledWith(linkedTarget);
    expect(openSessionMock).toHaveBeenCalledTimes(1);
    expect(openSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ workingDir: linkedTarget }) }),
      expect.any(Function),
    );
  });

  it('Host 前置目录守卫在 open 通道选择修剪后的目录，并保留原有拒绝（线上 f1a33c3dc66c 无回退会失败）', async () => {
    const guard = hostModule.createHostRemoteWorkingDirGuard!({ stat: statMock, pathApi: path.posix });
    const raw = '/work/Interview ';
    const plain = '/work/Interview';
    statMock.mockImplementation(async (target: string) => {
      if (target === plain) return { isDirectory: () => true };
      throw fsError('ENOENT');
    });
    await expect(guard(raw, { channel: ORCA_REMOTE_WORKER_OPEN_CHANNEL })).resolves.toEqual({
      allowed: true,
      source: 'filesystem',
      workingDir: plain,
    });
    expect(statMock.mock.calls.map(([target]) => target)).toEqual([raw, plain]);

    statMock.mockClear();
    await expect(guard(raw, { channel: ORCA_REMOTE_WORKER_WORKTREE_CHANNEL })).resolves.toEqual({
      allowed: true,
      source: 'filesystem',
      workingDir: plain,
    });
    expect(statMock.mock.calls.map(([target]) => target)).toEqual([raw, plain]);

    statMock.mockClear();
    await expect(guard(raw, { channel: 'maker:create-session' })).resolves.toEqual({
      allowed: false,
      reason: 'not-found',
    });
    expect(statMock.mock.calls.map(([target]) => target)).toEqual([raw]);

    statMock.mockClear();
    expect(await guard(raw, { channel: ORCA_REMOTE_WORKER_OPEN_CHANNEL, remoteHostId: 'other-host' })).toEqual({
      allowed: false,
      reason: 'unavailable',
    });
    expect(statMock).not.toHaveBeenCalled();

    statMock.mockClear();
    statMock.mockImplementation(async (target: string) => {
      if (target === raw) throw fsError('EACCES');
      return { isDirectory: () => true };
    });
    await expect(guard(raw, { channel: ORCA_REMOTE_WORKER_OPEN_CHANNEL })).resolves.toEqual({
      allowed: false,
      reason: 'unavailable',
    });
    expect(statMock.mock.calls.map(([target]) => target)).toEqual([raw]);
  });

  it('uses the ordinary Host path rule when the guard writes back a stripped candidate', async () => {
    const raw = '/work/link/../Project ';
    const stripped = '/work/link/../Project';
    const folded = path.resolve(stripped);
    statMock.mockImplementation(async (target: string) => {
      if (target === stripped || target === folded) return { isDirectory: () => true };
      throw fsError('ENOENT');
    });
    realpathMock.mockImplementation(async (target: string) => {
      if (target === folded) return folded;
      throw fsError('ENOENT');
    });

    const guard = hostModule.createHostRemoteWorkingDirGuard!({ stat: statMock, pathApi: path.posix });
    const guardResult = await guard(raw, { channel: ORCA_REMOTE_WORKER_OPEN_CHANNEL });
    expect(guardResult).toEqual({ allowed: true, source: 'filesystem', workingDir: stripped });
    const writtenBack = (guardResult as { workingDir?: string }).workingDir;
    expect(writtenBack).toBe(stripped);

    statMock.mockClear();
    realpathMock.mockClear();
    const host = createHost(hostModule.createHostRemoteWorker);
    const result = await host.open({
      sessionId: 'w_remote_guard_written_back',
      agentKind: 'claude-code',
      model: 'model-1',
      providerId: 'provider-1',
      permissionMode: 'auto',
      title: 'Worker',
      workingDir: writtenBack,
      lead: { leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'dev' },
    });

    expect(result.workingDir).toBe(folded);
    expect(realpathMock).toHaveBeenCalledExactlyOnceWith(folded);
    expect(statMock.mock.calls.map(([target]) => target)).toEqual([folded]);
    expect(openSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ workingDir: folded }) }),
      expect.any(Function),
    );
  });

  it('times out the canonical directory check after 5 seconds without opening the Worker', async () => {
    const raw = '/work/link/../Project ';
    const canonical = '/other/Project ';
    const { promise: stalled, resolve: release } = Promise.withResolvers<{ isDirectory(): boolean }>();
    statMock.mockImplementation(async (target: string) => {
      if (target === raw) return { isDirectory: () => true };
      if (target === canonical) return stalled;
      throw fsError('ENOENT');
    });
    realpathMock.mockImplementation(async (target: string) => {
      if (target === raw) return canonical;
      throw fsError('ENOENT');
    });

    vi.useFakeTimers();
    let opening: Promise<unknown> | undefined;
    try {
      const host = createHost(hostModule.createHostRemoteWorker);
      const outcome = vi.fn();
      opening = host.open({
        sessionId: 'w_remote_canonical_timeout',
        agentKind: 'claude-code',
        model: 'model-1',
        providerId: 'provider-1',
        permissionMode: 'auto',
        title: 'Worker',
        workingDir: raw,
        lead: { leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'dev' },
      }).then(
        result => outcome({ result }),
        (error: Error & { code?: string }) => outcome({ code: error.code, message: error.message }),
      );
      await vi.advanceTimersByTimeAsync(4_999);
      expect(outcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toHaveBeenCalledExactlyOnceWith({
        code: 'INVALID_PARAMS',
        message: '[INVALID_PARAMS] Remote working directory check timed out. Reconnect the network drive and try again.',
      });
      expect(statMock.mock.calls.map(([target]) => target)).toEqual([raw, canonical]);
      expect(realpathMock).toHaveBeenCalledExactlyOnceWith(raw);
      expect(openSessionMock).not.toHaveBeenCalled();
      release({ isDirectory: () => true });
      await opening;
    } finally {
      release({ isDirectory: () => true });
      await opening;
      vi.useRealTimers();
    }
  });
});
