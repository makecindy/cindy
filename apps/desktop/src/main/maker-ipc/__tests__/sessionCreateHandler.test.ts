import { runSessionCreationAttempt, captureSessionCreationCancellation } from '../../localDb/sessionRuntimeCleanup';
import { describe, expect, it, vi } from 'vitest';
import { providerShareGuestPeer } from '@cindy/device-link';

import { MAKER_INVOKE } from '../channels';
import { registerMakerSessionCreateHandler } from '../sessionCreateHandler';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { IpcHarness } from './helpers/ipcHarness';
import { CredentialModeSwitchBusyError } from '../../maker-host/codex-credential-switch';

const getSessionRowSnapshotStrict = vi.hoisted(() => vi.fn());
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({ getSessionRowSnapshotStrict }));

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...actual,
    createLogger: (scope: string) => scope === 'maker-ipc:session-create'
      ? { ...actual.createLogger(scope), warn }
      : actual.createLogger(scope),
  };
});

function createSessionStub(overrides: Record<string, unknown> = {}) {
  return {
    id: 'session-1',
    agentKind: 'codex',
    workDir: 'C:\\repo',
    capabilities: { sameTurnSteer: { supported: true } },
    ...overrides,
  };
}

function createDeps(overrides: Record<string, unknown> = {}) {
  return {
    bootstrapSession: vi.fn().mockResolvedValue({
      session: createSessionStub(),
      didCreateSessionRow: true,
      didInjectOrcaInstructions: false,
      didInjectProjectContext: true,
    }),
    markOrcaRoleIfNeeded: vi.fn(),
    markKnownNonOrcaIfApplicable: vi.fn(),
    sendWorkerReadyMessage: vi.fn(),
    notifyPluginSessionCreated: vi.fn(),
    broadcastSessionCreated: vi.fn(),
    logCreateSession: vi.fn(),
    warnStderr: vi.fn(),
    ...overrides,
  };
}

describe('maker session CREATE_SESSION IPC handler', () => {
  it.each([false, true])('notifies plugins once for a remote ACP dialogue retried with the same id (defer=%s)', async deferRuntimeStart => {
    const harness = new IpcHarness();
    const deps = createDeps({ prepareSession: vi.fn() });
    const session = createSessionStub({ agentKind: 'acp' });
    deps.bootstrapSession.mockResolvedValueOnce({ session, didCreateSessionRow: true })
      .mockResolvedValueOnce({ session, didCreateSessionRow: false });
    registerMakerSessionCreateHandler(harness, deps);
    const args = { id: session.id, agentKind: 'acp', providerId: 'acp-plugin:test:harness',
      workspaceKind: 'dialogue', workingDir: '/dialogue', model: 'm', deferRuntimeStart };
    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, args);
    expect(deps.notifyPluginSessionCreated).toHaveBeenCalledExactlyOnceWith({ sessionId: session.id });
    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, args);
    expect(deps.notifyPluginSessionCreated).toHaveBeenCalledOnce();
    expect(deps.broadcastSessionCreated).toHaveBeenCalledTimes(2);
  });

  it('durably opens a deferred dialogue without starting the Agent', async () => {
    const harness = new IpcHarness();
    const prepared = {
      sessionId: 'session-1',
      agentKind: 'codex',
      workDir: '/dialogues/session-1',
      session: { id: 'session-1', workingDir: '/dialogues/session-1', source: null },
    };
    const prepareSession = vi.fn().mockResolvedValue(prepared);
    const deps = createDeps({ prepareSession, bootstrapSession: vi.fn(() => new Promise(() => {})) });
    registerMakerSessionCreateHandler(harness, deps);
    const pending = harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      id: 'session-1',
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '/dialogues/session-1',
      model: 'gpt-5.4',
      deferRuntimeStart: true,
    });
    await vi.waitFor(() => expect(prepareSession).toHaveBeenCalledOnce());
    await expect(pending).resolves.toEqual(prepared);
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.notifyPluginSessionCreated).not.toHaveBeenCalled();
    expect(deps.logCreateSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'codex',
      model: 'gpt-5.4',
      workDir: '/dialogues/session-1',
      deferredRuntimeStart: true,
    }));
    expect(deps.markKnownNonOrcaIfApplicable).toHaveBeenCalledWith('session-1', expect.objectContaining({ id: 'session-1' }));
    expect(deps.broadcastSessionCreated).toHaveBeenCalledWith('session-1');
  });

  it.each([
    {},
    { deferRuntimeStart: true, workspaceKind: 'project' },
    { deferRuntimeStart: true, remoteHostId: 'ssh-host' },
    { deferRuntimeStart: true, agentDeviceId: 'other-pc' },
    { deferRuntimeStart: true, orcaRole: 'lead' },
    { deferRuntimeStart: true, resumeSessionId: 'native-thread' },
    { deferRuntimeStart: true, agentKind: 'acp', providerId: 'acp-plugin:test:harness' },
  ])('keeps native creation for callers outside ordinary deferred dialogues: %j', async (patch) => {
    const harness = new IpcHarness();
    const prepareSession = vi.fn();
    const deps = createDeps({ prepareSession });
    registerMakerSessionCreateHandler(harness, deps);
    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      id: 'session-1',
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '/dialogue',
      model: 'gpt-5.4',
      ...patch,
    });
    expect(prepareSession).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).toHaveBeenCalledOnce();
    expect(deps.notifyPluginSessionCreated).toHaveBeenCalledTimes('resumeSessionId' in patch || 'orcaRole' in patch ? 0 : 1);
  });

  it('falls back for existing tasks and never acknowledges failed deferred persistence', async () => {
    const harness = new IpcHarness();
    const prepareSession = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('disk full'));
    const deps = createDeps({ prepareSession });
    registerMakerSessionCreateHandler(harness, deps);
    const args = {
      id: 'session-1',
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '/dialogue',
      model: 'gpt-5.4',
      deferRuntimeStart: true,
    };
    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, args);
    expect(deps.bootstrapSession).toHaveBeenCalledOnce();
    deps.broadcastSessionCreated.mockClear();
    await expect(harness.invoke(MAKER_INVOKE.CREATE_SESSION, args)).rejects.toThrow('disk full');
    expect(deps.bootstrapSession).toHaveBeenCalledOnce();
    expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
  });

  it.each([true, false])('passes initial plan mode %s to the creation transaction', async (planMode) => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);
    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      agentKind: 'codex', workingDir: 'C:\\repo', model: 'gpt-5.4', planMode,
    });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ planMode }));
    expect(deps.bootstrapSession.mock.invocationCallOrder[0]).toBeLessThan(
      deps.broadcastSessionCreated.mock.invocationCallOrder[0],
    );
  });

  it('rejects invalid plan flags before creation and propagates persistence failures', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);
    const args = { agentKind: 'codex', workingDir: 'C:\\repo', model: 'gpt-5.4' };
    await expect(harness.invoke(MAKER_INVOKE.CREATE_SESSION, { ...args, planMode: 'true' }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    deps.bootstrapSession.mockRejectedValue(new Error('storage unavailable'));
    await expect(harness.invoke(MAKER_INVOKE.CREATE_SESSION, { ...args, planMode: true }))
      .rejects.toThrow('storage unavailable');
    expect(deps.notifyPluginSessionCreated).not.toHaveBeenCalled();
    expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
  });

  it('bootstraps a session and returns the public create-session payload', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
        workspaceKind: 'dialogue',
      }),
    ).resolves.toEqual({
      sessionId: 'session-1',
      agentKind: 'codex',
      workDir: 'C:\\repo',
      capabilities: { sameTurnSteer: { supported: true } },
      usedProjectContext: true,
    });

    expect(deps.bootstrapSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
        workspaceKind: 'dialogue',
        vendorOptions: expect.objectContaining({ onStderrLine: expect.any(Function) }),
      }),
    );
    expect(deps.logCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        model: 'gpt-5.4',
        workDir: 'C:\\repo',
        usedProjectContext: true,
      }),
    );
    expect(deps.markKnownNonOrcaIfApplicable).toHaveBeenCalled();
    expect(deps.broadcastSessionCreated).toHaveBeenCalledWith('session-1');
  });

  it('allocates a controlled dialogue workspace before bootstrapping folderless dialogue sessions', async () => {
    const harness = new IpcHarness();
    const allocateDialogueWorkspace = vi.fn(
      (sessionId: string, nowMs: number) => `/userData/dialogues/${nowMs}/${sessionId}`,
    );
    const bootstrapSession = vi.fn(async (opts: { id?: string; workingDir: string }) => ({
      session: createSessionStub({ id: opts.id, workDir: opts.workingDir }),
      didInjectOrcaInstructions: false,
      didInjectProjectContext: false,
    }));
    const deps = createDeps({
      allocateDialogueWorkspace,
      bootstrapSession,
      createSessionId: () => 'dialogue-session-1',
      now: () => 1710000000000,
    });
    registerMakerSessionCreateHandler(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
        agentKind: 'codex',
        workspaceKind: 'dialogue',
        model: 'gpt-5.4',
      }),
    ).resolves.toEqual({
      sessionId: 'dialogue-session-1',
      agentKind: 'codex',
      workDir: '/userData/dialogues/1710000000000/dialogue-session-1',
      capabilities: { sameTurnSteer: { supported: true } },
      usedProjectContext: false,
    });

    expect(allocateDialogueWorkspace).toHaveBeenCalledWith('dialogue-session-1', 1710000000000);
    expect(bootstrapSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'dialogue-session-1',
        workspaceKind: 'dialogue',
        workingDir: '/userData/dialogues/1710000000000/dialogue-session-1',
      }),
    );
  });

  it('rejects invalid create-session payloads before bootstrapping', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
        agentKind: 'codex',
        workingDir: 'C:\\repo',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('maps credential mode busy from bootstrap to CREDENTIAL_SWITCH_BUSY', async () => {
    warn.mockClear();
    const harness = new IpcHarness();
    const deps = createDeps({
      bootstrapSession: vi
        .fn()
        .mockRejectedValue(new CredentialModeSwitchBusyError(['busy-session'])),
    });
    registerMakerSessionCreateHandler(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
      }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_SWITCH_BUSY' });

    expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
    expect(deps.sendWorkerReadyMessage).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['[REMOTE_PROVIDER_UPDATING] provider "p" credentials are being updated; retry in a moment', 'REMOTE_PROVIDER_UPDATING'],
    ['[REMOTE_PROVIDER_UNSUPPORTED] provider "p" has no claude-code route on this desktop', 'REMOTE_PROVIDER_UNSUPPORTED'],
    ['[REMOTE_NATIVE_OAUTH_UNAVAILABLE] Anthropic subscription is not connected on this desktop', 'REMOTE_NATIVE_OAUTH_UNAVAILABLE'],
    ['[CLAUDE_SUBSCRIPTION_WORKSPACE_OVERRIDE] /repo/.claude/settings.json sets ANTHROPIC_BASE_URL', 'CLAUDE_SUBSCRIPTION_WORKSPACE_OVERRIDE'],
    ['[REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE] Remote Pi sessions need the XD gateway endpoint issued after sign-in (runtimeConfig.remoteEndpoint is empty)', 'REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE'],
  ])('maps remote route error %s to %s', async (message, code) => {
    warn.mockClear();
    const harness = new IpcHarness();
    const deps = createDeps({
      bootstrapSession: vi.fn().mockRejectedValue(new Error(message, {
        cause: new Error('private credential diagnostic'),
      })),
    });
    registerMakerSessionCreateHandler(harness, deps);

    const result = harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      agentKind: 'claude-code',
      workingDir: 'C:\\repo',
      model: 'claude-opus-4-6',
    });
    await expect(result).rejects.toMatchObject({ code, message: `[${code}] ${message}` });
    await expect(result).rejects.not.toHaveProperty('cause');
    if (code === 'REMOTE_PROVIDER_UPDATING') expect(warn).not.toHaveBeenCalled();
    else expect(warn).toHaveBeenCalledExactlyOnceWith('session create route admission failed %j', { code });
  });

  it('rethrows non-remote errors unchanged', async () => {
    const harness = new IpcHarness();
    const deps = createDeps({
      bootstrapSession: vi.fn().mockRejectedValue(new Error('some other failure')),
    });
    registerMakerSessionCreateHandler(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
        agentKind: 'claude-code',
        workingDir: 'C:\\repo',
        model: 'claude-opus-4-6',
      }),
    ).rejects.toThrow('some other failure');
  });

  it('preserves explicit providerId=null through create-session parsing', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
      providerId: null,
    });

    expect(deps.bootstrapSession).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: null,
      }),
    );
  });

  it('marks lead role inside create-session', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
      orcaRole: 'lead',
    });
    expect(deps.markOrcaRoleIfNeeded).toHaveBeenCalledWith('session-1', 'lead');
    expect(deps.notifyPluginSessionCreated).not.toHaveBeenCalled();
  });

  it('does not mark worker role until addWorker creates the team link', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();

    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
      orcaRole: 'worker',
    });
    expect(deps.markOrcaRoleIfNeeded).not.toHaveBeenCalled();
    expect(deps.notifyPluginSessionCreated).not.toHaveBeenCalled();
    expect(deps.sendWorkerReadyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'session-1' }),
    );
  });

  it('runs an explicit-id create transaction under the injected session lock', async () => {
    const harness = new IpcHarness();
    const order: string[] = [];
    const withSessionLock = vi.fn(async (sessionId: string, task: () => Promise<unknown>) => {
      order.push(`lock:${sessionId}:start`);
      const result = await task();
      order.push(`lock:${sessionId}:end`);
      return result;
    });
    const deps = createDeps({
      withSessionLock,
      bootstrapSession: vi.fn(async (opts: { id?: string }) => {
        order.push(`bootstrap:${opts.id}`);
        return {
          session: createSessionStub({ id: opts.id }),
          didInjectOrcaInstructions: false,
          didInjectProjectContext: false,
        };
      }),
    });
    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      id: 'preset-session-1',
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
    });

    expect(withSessionLock).toHaveBeenCalledWith('preset-session-1', expect.any(Function));
    expect(order).toEqual([
      'lock:preset-session-1:start',
      'bootstrap:preset-session-1',
      'lock:preset-session-1:end',
    ]);
  });

  it('logs providerId, agentDeviceId, and inferred routeSource for remote agent device bootstrap', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'model-m2',
      providerId: 'provider-p2',
      agentDeviceId: 'computer-b',
    });

    expect(deps.logCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'pi',
        model: 'model-m2',
        providerId: 'provider-p2',
        agentDeviceId: 'computer-b',
        routeSource: 'remote-agent-device',
      }),
    );
  });

  it('logs providerId, agentDeviceId=null, and routeSource=direct on deferred dialogue creation', async () => {
    const harness = new IpcHarness();
    const prepared = {
      sessionId: 'session-deferred',
      agentKind: 'pi',
      workDir: '/dialogues/session-deferred',
      session: { id: 'session-deferred', workingDir: '/dialogues/session-deferred', source: null },
    };
    const deps = createDeps({ prepareSession: vi.fn().mockResolvedValue(prepared) });
    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      id: 'session-deferred',
      agentKind: 'pi',
      workspaceKind: 'dialogue',
      workingDir: '/dialogues/session-deferred',
      model: 'model-m1',
      providerId: 'provider-p1',
      deferRuntimeStart: true,
    });

    expect(deps.logCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'pi',
        model: 'model-m1',
        providerId: 'provider-p1',
        agentDeviceId: null,
        routeSource: 'direct',
        deferredRuntimeStart: true,
      }),
    );
  });

  it('infers routeSource for model-group and plugin-engine sessions', async () => {
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      providerId: 'openai',
      modelGroup: 'group-default',
    });
    expect(deps.logCreateSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: 'openai',
        agentDeviceId: null,
        routeSource: 'model-group',
      }),
    );

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      agentKind: 'acp',
      workingDir: '/repo',
      model: 'default',
      providerId: 'acp-plugin:demo:harness',
    });
    expect(deps.logCreateSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: 'acp-plugin:demo:harness',
        agentDeviceId: null,
        routeSource: 'plugin-engine',
      }),
    );
  });

  it('infers model-group provenance from an existing session model-group binding when modelGroup is not passed on opts', async () => {
    const harness = new IpcHarness();
    const deps = createDeps({
      bootstrapSession: vi.fn(async (opts: { id?: string }) => ({
        session: createSessionStub({ id: opts.id ?? 'bound-session' }),
        didInjectOrcaInstructions: false,
        didInjectProjectContext: true,
      })),
      isModelGroupBound: vi.fn((sessionId: string) => sessionId === 'bound-session' || sessionId === 'bound-deferred'),
      prepareSession: vi.fn(async (opts) => ({
        sessionId: opts.id ?? 'bound-deferred',
        agentKind: opts.agentKind,
        workDir: opts.workingDir,
        session: { id: opts.id ?? 'bound-deferred', workingDir: opts.workingDir },
      })),
    });
    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      id: 'bound-session',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      providerId: 'openai',
      agentDeviceId: 'studio-1',
    });
    expect(deps.logCreateSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: 'openai',
        agentDeviceId: 'studio-1',
        routeSource: 'model-group',
      }),
    );

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
      id: 'bound-deferred',
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '/dialogue',
      model: 'gpt-5.4',
      providerId: 'openai',
      deferRuntimeStart: true,
    });
    expect(deps.logCreateSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: 'openai',
        agentDeviceId: null,
        routeSource: 'model-group',
        deferredRuntimeStart: true,
      }),
    );
  });
});

describe('remote create-session project memory inheritance', () => {
  const invokeRemoteCreate = (harness: IpcHarness, args: Record<string, unknown>,
    context: { controllerDeviceId?: string; sharedTask?: true } = {}) =>
    runDeviceLinkInvokeContext({
      controllerDeviceId: context.controllerDeviceId ?? 'controller-a',
      channel: 'maker:create-session',
      ...(context.sharedTask ? { sharedTask: {} as never } : {}),
    }, () => harness.invoke(MAKER_INVOKE.CREATE_SESSION, args));

  const remoteProjectArgs = (patch: Record<string, unknown> = {}) => ({
    id: 'session-1',
    agentKind: 'codex',
    workspaceKind: 'project',
    workingDir: '/repo',
    model: 'gpt-5.4',
    agentDeviceId: 'agent-pc',
    ...patch,
  });

  it('provides a fresh-task probe to the remote proxy when the controller omits makerMemoryEnabled', async () => {
    getSessionRowSnapshotStrict.mockReset().mockResolvedValue(null);
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await invokeRemoteCreate(harness, remoteProjectArgs());

    const opts = deps.bootstrapSession.mock.calls[0]![0] as {
      makerMemoryEnabled?: boolean; agentDeviceId?: string; isNewMakerTask?: () => Promise<boolean>;
    };
    expect(opts.makerMemoryEnabled).toBeUndefined();
    expect(opts.agentDeviceId).toBe('agent-pc');
    await expect(opts.isNewMakerTask?.()).resolves.toBe(true);
    expect(getSessionRowSnapshotStrict).toHaveBeenCalledWith('session-1');
  });

  it('treats a create without workspaceKind as a project session', async () => {
    getSessionRowSnapshotStrict.mockReset().mockResolvedValue(null);
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await invokeRemoteCreate(harness, { ...remoteProjectArgs(), workspaceKind: undefined });

    const opts = deps.bootstrapSession.mock.calls[0]![0] as { isNewMakerTask?: () => Promise<boolean> };
    await expect(opts.isNewMakerTask?.()).resolves.toBe(true);
  });

  it('reports an already persisted task as not new', async () => {
    getSessionRowSnapshotStrict.mockReset().mockResolvedValue({ status: 'active' });
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await invokeRemoteCreate(harness, remoteProjectArgs());

    const opts = deps.bootstrapSession.mock.calls[0]![0] as { isNewMakerTask?: () => Promise<boolean> };
    await expect(opts.isNewMakerTask?.()).resolves.toBe(false);
  });

  it('treats a create without a caller-provided id as a new task without reading the database', async () => {
    getSessionRowSnapshotStrict.mockReset().mockRejectedValue(new Error('DbClient not ready'));
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await invokeRemoteCreate(harness, remoteProjectArgs({ id: undefined }));

    const opts = deps.bootstrapSession.mock.calls[0]![0] as { isNewMakerTask?: () => Promise<boolean> };
    await expect(opts.isNewMakerTask?.()).resolves.toBe(true);
    expect(getSessionRowSnapshotStrict).not.toHaveBeenCalled();
  });

  it.each([
    ['explicit enabled', { makerMemoryEnabled: true }],
    ['explicit disabled', { makerMemoryEnabled: false }],
    ['dialogue', { workspaceKind: 'dialogue' }],
    ['resume', { resumeSessionId: 'native-thread' }],
    ['review', { reviewMode: true }],
    ['bot', { botRuntimeProfile: { botId: 'bot-1' } }],
    ['read only', { readOnlyTools: true }],
  ])('does not attach the probe for %s creates', async (_name, patch) => {
    getSessionRowSnapshotStrict.mockReset();
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await invokeRemoteCreate(harness, remoteProjectArgs(patch));

    const opts = deps.bootstrapSession.mock.calls[0]![0] as { isNewMakerTask?: () => Promise<boolean> };
    expect(opts.isNewMakerTask).toBeUndefined();
  });

  it.each([
    ['a shared-task invoke context', { sharedTask: true as const }],
    ['a scoped share controller', { controllerDeviceId: providerShareGuestPeer('share-1', 'member-1', 'controller-a') }],
  ])('does not attach the probe for %s', async (_name, context) => {
    getSessionRowSnapshotStrict.mockReset();
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await invokeRemoteCreate(harness, remoteProjectArgs(), context);

    const opts = deps.bootstrapSession.mock.calls[0]![0] as { isNewMakerTask?: () => Promise<boolean> };
    expect(opts.isNewMakerTask).toBeUndefined();
  });

  it('does not attach the probe without a device-link invoke context', async () => {
    getSessionRowSnapshotStrict.mockReset();
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await harness.invoke(MAKER_INVOKE.CREATE_SESSION, remoteProjectArgs());

    const opts = deps.bootstrapSession.mock.calls[0]![0] as { isNewMakerTask?: () => Promise<boolean> };
    expect(opts.isNewMakerTask).toBeUndefined();
  });

  it('refuses the probe for a provider share target', async () => {
    getSessionRowSnapshotStrict.mockReset().mockResolvedValue(null);
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await invokeRemoteCreate(harness, remoteProjectArgs({ agentDeviceId: 'share:share-1' }));

    const opts = deps.bootstrapSession.mock.calls[0]![0] as { isNewMakerTask?: () => Promise<boolean> };
    await expect(opts.isNewMakerTask?.()).resolves.toBe(false);
    expect(getSessionRowSnapshotStrict).not.toHaveBeenCalled();
  });

  it('refuses the probe after a model group route switches to a provider share target', async () => {
    getSessionRowSnapshotStrict.mockReset().mockResolvedValue(null);
    const harness = new IpcHarness();
    const deps = createDeps();
    registerMakerSessionCreateHandler(harness, deps);

    await invokeRemoteCreate(harness, remoteProjectArgs());

    const opts = deps.bootstrapSession.mock.calls[0]![0] as {
      agentDeviceId?: string; isNewMakerTask?: () => Promise<boolean>;
    };
    opts.agentDeviceId = 'share:share-1';
    await expect(opts.isNewMakerTask?.()).resolves.toBe(false);
    expect(getSessionRowSnapshotStrict).not.toHaveBeenCalled();
  });
});

it('a late terminal cancellation snapshot cannot cancel a replacement or sibling creation', async () => {
  const owner = {};
  let finishOld!: () => void, finishNew!: () => void, finishSibling!: () => void;
  const old = runSessionCreationAttempt('same', () => owner, () => new Promise<void>(done => { finishOld = done; }));
  const cancelOld = captureSessionCreationCancellation(owner, 'same');
  finishOld(); await old;
  let newState = 'pending', siblingState = 'pending';
  const replacement = runSessionCreationAttempt('same', () => owner, () => new Promise<void>(done => { finishNew = done; }))
    .then(() => { newState = 'resolved'; }, () => { newState = 'rejected'; });
  const sibling = runSessionCreationAttempt('sibling', () => owner, () => new Promise<void>(done => { finishSibling = done; }))
    .then(() => { siblingState = 'resolved'; }, () => { siblingState = 'rejected'; });
  cancelOld(); await Promise.resolve(); await Promise.resolve();
  expect(newState).toBe('pending'); expect(siblingState).toBe('pending');
  finishNew(); finishSibling(); await Promise.all([replacement, sibling]);
  expect(newState).toBe('resolved'); expect(siblingState).toBe('resolved');
});

it('closes the returned instance once when terminal cancellation interrupts publication', async () => {
  const harness = new IpcHarness(), owner = {};
  let finishRole!: () => void;
  const role = new Promise<void>(done => { finishRole = done; });
  const close = vi.fn(async () => {});
  const deps = createDeps({ creationOwner: () => owner,
    closeCancelledSession: close,
    markOrcaRoleIfNeeded: vi.fn(() => role),
  });
  registerMakerSessionCreateHandler(harness, deps);
  let failure: unknown;
  const pending = harness.invoke(MAKER_INVOKE.CREATE_SESSION, {
    id: 'session-1', agentKind: 'codex', model: 'm', workingDir: '/fixture', orcaRole: 'lead',
  }).catch(error => { failure = error; });
  await vi.waitFor(() => expect(deps.markOrcaRoleIfNeeded).toHaveBeenCalledOnce(), { interval: 1 });
  captureSessionCreationCancellation(owner, 'session-1')();
  await pending;
  expect(String(failure)).toContain('REMOTE_AGENT_EXPIRED');
  expect(close).toHaveBeenCalledExactlyOnceWith((await deps.bootstrapSession.mock.results[0]!.value).session);
  finishRole(); await Promise.resolve(); await Promise.resolve();
  expect(deps.notifyPluginSessionCreated).not.toHaveBeenCalled();
  expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
  expect(deps.sendWorkerReadyMessage).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
