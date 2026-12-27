import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
});
