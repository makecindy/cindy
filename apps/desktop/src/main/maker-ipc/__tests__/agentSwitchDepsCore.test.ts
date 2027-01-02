import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  row: {
    id: 's1',
    agentKind: 'codex',
    workingDir: '/Users/alice/private-repo',
    workspaceKind: 'project',
    projectDir: '/Users/alice/private-repo',
    model: 'gpt-5.5',
    providerId: 'openai',
    effort: null,
    fastMode: false,
    permissionMode: 'default',
    planModeEnabled: false,
    title: 'Test Session',
    sdkSessionId: null,
    remoteHostId: null,
    orcaRole: null,
  } as Record<string, unknown> | undefined,
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (state.row ? [state.row] : []),
          }),
        }),
      }),
    },
  }),
}));

import { createSwitchedSessionBootstrap, type SwitchedSessionBootstrapPorts } from '../agentSwitchDepsCore.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { WorkingDirectoryNotReadyError } from '../workingDirectoryPreflight.js';

function makePorts(overrides: Partial<SwitchedSessionBootstrapPorts> = {}): SwitchedSessionBootstrapPorts {
  return {
    getActiveAppSession: () => ({ generation: 1 }),
    buildCreateOptsWithStderr: (opts) => opts,
    resolveSwitchedSessionVendorOptions: () => undefined,
    synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => {}),
    readSessionExtraDirsFromDb: vi.fn(async () => []),
    directoryGrantsForRuntime: () => ({}),
    readSessionWritableDirsFromDb: vi.fn(async () => []),
    prepareWorkingDirForStart: vi.fn(async () => true),
    ensureRemoteReadyForSessionStart: vi.fn(async () => {}),
    bootstrapSession: vi.fn(async () => {}),
    broadcastSessionCreated: vi.fn(),
    log: { warn: vi.fn() },
    ...overrides,
  };
}

describe('createSwitchedSessionBootstrap', () => {
  beforeEach(() => {
    state.row = {
      id: 's1',
      agentKind: 'codex',
      workingDir: '/Users/alice/private-repo',
      workspaceKind: 'project',
      projectDir: '/Users/alice/private-repo',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: null,
      fastMode: false,
      permissionMode: 'default',
      planModeEnabled: false,
      title: 'Test Session',
      sdkSessionId: null,
      remoteHostId: null,
      orcaRole: null,
    };
  });

  it('stops before remote readiness and engine bootstrap when prepareWorkingDirForStart returns false', async () => {
    const ports = makePorts({
      prepareWorkingDirForStart: vi.fn(async () => false),
    });
    const bootstrap = createSwitchedSessionBootstrap(ports);

    const err = await bootstrap('s1').catch((error: unknown) => error);
    expect(err).toBeInstanceOf(WorkingDirectoryNotReadyError);
    expect((err as WorkingDirectoryNotReadyError).code).toBe('WORKDIR_MISSING');
    expect((err as Error).message).toContain('[WORKDIR_MISSING]');
    expect((err as Error).message).not.toContain('/Users/alice/private-repo');
    expect(ports.ensureRemoteReadyForSessionStart).not.toHaveBeenCalled();
    expect(ports.bootstrapSession).not.toHaveBeenCalled();
    expect(ports.broadcastSessionCreated).not.toHaveBeenCalled();
  });

  it('wraps prepareWorkingDirForStart filesystem rejections without leaking paths and does not start the engine', async () => {
    const cause = Object.assign(new Error('EIO: /Users/alice/private-repo unavailable'), { code: 'EIO' });
    const ports = makePorts({
      prepareWorkingDirForStart: vi.fn(async () => {
        throw cause;
      }),
    });
    const bootstrap = createSwitchedSessionBootstrap(ports);

    const err = await bootstrap('s1').catch((error: unknown) => error);
    expect(err).toBeInstanceOf(WorkingDirectoryNotReadyError);
    expect((err as WorkingDirectoryNotReadyError).cause).toBe(cause);
    expect((err as Error).message).toContain('[WORKDIR_MISSING]');
    expect((err as Error).message).not.toContain('/Users/alice/private-repo');
    expect(ports.log.warn).toHaveBeenCalledWith(
      'agent-switch bootstrap: working directory check failed',
      { sessionId: 's1', code: 'EIO' },
    );
    expect(ports.ensureRemoteReadyForSessionStart).not.toHaveBeenCalled();
    expect(ports.bootstrapSession).not.toHaveBeenCalled();
    expect(ports.broadcastSessionCreated).not.toHaveBeenCalled();
  });

  it('preserves non-directory IPC and plain admission errors without misclassifying them as WORKDIR_MISSING', async () => {
    const ipcError = createIpcError('UNSUPPORTED_CAPABILITY', 'host lacks capability');
    const ipcPorts = makePorts({
      prepareWorkingDirForStart: vi.fn(async () => {
        throw ipcError;
      }),
    });
    await expect(createSwitchedSessionBootstrap(ipcPorts)('s1')).rejects.toBe(ipcError);
    expect(ipcPorts.ensureRemoteReadyForSessionStart).not.toHaveBeenCalled();
    expect(ipcPorts.bootstrapSession).not.toHaveBeenCalled();

    const plainError = new Error('[UNSUPPORTED_CAPABILITY] host provider group unsupported');
    const plainPorts = makePorts({
      prepareWorkingDirForStart: vi.fn(async () => {
        throw plainError;
      }),
    });
    await expect(createSwitchedSessionBootstrap(plainPorts)('s1')).rejects.toBe(plainError);
    expect(plainPorts.log.warn).not.toHaveBeenCalled();
    expect(plainPorts.bootstrapSession).not.toHaveBeenCalled();
  });

  it('preserves owner-change rejection precedence when the account switches during preflight', async () => {
    let generation = 1;
    const ports = makePorts({
      getActiveAppSession: () => ({ generation }),
      prepareWorkingDirForStart: vi.fn(async () => {
        generation = 2;
        throw new Error('disk failure');
      }),
    });

    await expect(createSwitchedSessionBootstrap(ports)('s1')).rejects.toThrow('REMOTE_AGENT_ACCOUNT_CHANGED');
    expect(ports.ensureRemoteReadyForSessionStart).not.toHaveBeenCalled();
    expect(ports.bootstrapSession).not.toHaveBeenCalled();
  });

  it('starts the engine in order and forwards preferFallbackOnMissing when ready', async () => {
    const order: string[] = [];
    const ports = makePorts({
      prepareWorkingDirForStart: vi.fn(async () => {
        order.push('workdir');
        return true;
      }),
      ensureRemoteReadyForSessionStart: vi.fn(async () => {
        order.push('remote');
      }),
      bootstrapSession: vi.fn(async () => {
        order.push('bootstrap');
      }),
      broadcastSessionCreated: vi.fn(() => {
        order.push('created');
      }),
    });

    await createSwitchedSessionBootstrap(ports)('s1', { preferFallbackOnMissing: true });
    expect(order).toEqual(['workdir', 'remote', 'bootstrap', 'created']);
    expect(ports.prepareWorkingDirForStart).toHaveBeenCalledWith(
      's1',
      '/Users/alice/private-repo',
      'codex',
      undefined,
      { preferFallbackOnMissing: true, assertWritable: expect.any(Function) },
    );
  });
});
