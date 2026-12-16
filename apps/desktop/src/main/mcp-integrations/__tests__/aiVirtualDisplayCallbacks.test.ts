import { describe, expect, it, vi } from 'vitest';
import { AI_VIRTUAL_DISPLAY_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import {
  AiVirtualDisplayService,
  createAiVirtualDisplayRemoteHandler,
  type AiVirtualDisplayBackend,
} from '../../ai-virtual-display/index.js';
import { TaskActionAuthorizationError } from '../../maker-ipc/taskActionAuthorization.js';
import { createAiVirtualDisplayToolCallbacks } from '../aiVirtualDisplayCallbacks.js';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

function makeBackend(createGate?: Promise<void>, onCreateStart?: () => void) {
  let active: ReturnType<AiVirtualDisplayBackend['getActiveDisplay']> = null;
  const createSpy = vi.fn(async (options) => {
    onCreateStart?.();
    if (createGate) await createGate;
    active = {
      displayId: '42',
      label: options.label,
      backend: 'macos-cg-virtual-display' as const,
      geometry: { x: 1920, y: 0, width: options.width, height: options.height, scaleFactor: 1 },
      createdAt: 1_700_000_000_000,
      remoteDesktopDisplayId: '42',
    };
    return active;
  });
  const destroySpy = vi.fn(async () => {
    active = null;
  });
  const routeWindowSpy = vi.fn(async () => ({
    moved: true,
    target: 'window' as const,
    displayId: '42',
    focusPreserved: true,
  }));

  const backend: AiVirtualDisplayBackend = {
    platform: 'darwin',
    probe: async () => ({
      supported: true,
      platform: 'darwin',
      backend: 'macos-cg-virtual-display',
      capabilities: {
        create: true,
        routeWindow: true,
        routeBrowser: true,
        remoteDesktopView: true,
        nonFocusStealing: true,
      },
    }),
    create: createSpy,
    getActiveDisplay: () => active,
    routeWindow: routeWindowSpy,
    destroy: destroySpy,
  };

  return { backend, createSpy, destroySpy, routeWindowSpy };
}

const remote = { callerSessionId: 'session-1', device: 'dev-remote' };

function setupRemote() {
  const target = makeBackend();
  const service = new AiVirtualDisplayService(target.backend);
  const isControllerAccessAllowed = vi.fn(() => true);
  const handleRemote = createAiVirtualDisplayRemoteHandler({
    service,
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true }),
    remoteControlAccessGeneration: () => 1,
    deviceAccessGeneration: () => 1,
    isControllerAccessAllowed,
    activeOwnerScopeKey: () => 'account-a',
    isAppSessionBoundaryPending: () => false,
  });
  const invokeRemote = vi.fn(async (
    _device: string,
    _channel: string,
    [request]: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload> => {
    options?.preSend?.();
    return { ok: true, result: await handleRemote('dev-local', request) };
  });
  const localService = { handleRequest: vi.fn() };
  const actionGuard = vi.fn();
  const callbacks = createAiVirtualDisplayToolCallbacks({
    localService,
    getLocalDeviceId: () => 'dev-local',
    isSessionSharedTaskActive: () => false,
    isAppSessionBoundaryPending: () => false,
    activeOwnerScopeKey: () => 'account-a',
    assertTaskActionCurrent: async () => undefined,
    captureTaskActionSyncGuard: () => actionGuard,
    invokeRemote,
  });
  return { callbacks, invokeRemote, localService, target, service, isControllerAccessAllowed, actionGuard };
}

describe('createAiVirtualDisplayToolCallbacks', () => {
  it('returns the remote lifecycle and window result with one dispatch per tool call', async () => {
    const { callbacks, invokeRemote, localService, target, service } = setupRemote();
    const scope = { ok: true, scope: 'remote', device: remote.device };
    const started = await callbacks.start({ ...remote, width: 1280, height: 720 });
    const status = await service.getStatus();
    expect(status).toMatchObject({ active: true, display: { geometry: { width: 1280, height: 720 } } });
    expect(started).toEqual({ ...scope, created: true, status });
    expect(await callbacks.getStatus(remote)).toEqual({ ...scope, status });
    expect(await callbacks.routeWindow({ ...remote, target: 'window', pid: 1234 })).toEqual({
      ...scope,
      result: { moved: true, target: 'window', displayId: '42', focusPreserved: true },
    });
    const stopped = await callbacks.stop(remote);
    expect(stopped).toEqual({ ...scope, destroyed: true, status: await service.getStatus() });
    expect(service.getActiveDisplay()).toBeNull();
    expect(invokeRemote.mock.calls.map(([device, channel, args]) => [device, channel, args])).toEqual([
      [remote.device, AI_VIRTUAL_DISPLAY_CHANNEL, [{ op: 'create', width: 1280, height: 720 }]],
      [remote.device, AI_VIRTUAL_DISPLAY_CHANNEL, [{ op: 'status' }]],
      [remote.device, AI_VIRTUAL_DISPLAY_CHANNEL, [{ op: 'route-window', target: 'window', pid: 1234 }]],
      [remote.device, AI_VIRTUAL_DISPLAY_CHANNEL, [{ op: 'destroy' }]],
    ]);
    expect(target.createSpy).toHaveBeenCalledTimes(1);
    expect(target.routeWindowSpy).toHaveBeenCalledTimes(1);
    expect(target.destroySpy).toHaveBeenCalledTimes(1);
    expect(localService.handleRequest).not.toHaveBeenCalled();
  });

  it('preserves a refusal from the target without creating a display', async () => {
    const { callbacks, isControllerAccessAllowed, target, invokeRemote } = setupRemote();
    isControllerAccessAllowed.mockReturnValue(false);
    expect(await callbacks.start(remote)).toEqual({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      message: 'Remote control is disabled or this controller has been revoked on the target computer.',
    });
    expect(target.createSpy).not.toHaveBeenCalled();
    expect(invokeRemote).toHaveBeenCalledTimes(1);
  });

  it('discards a successful reply if task authorization expires after dispatch', async () => {
    const { callbacks, actionGuard, service, target, invokeRemote } = setupRemote();
    service.onChanged(() => {
      actionGuard.mockImplementation(() => { throw new TaskActionAuthorizationError(); });
    });
    expect(await callbacks.start(remote)).toMatchObject({
      ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
    });
    expect(invokeRemote).toHaveBeenCalledTimes(1);
    expect(target.createSpy).toHaveBeenCalledTimes(1);
  });

  it('handles failed invokes and thrown transport errors without retrying', async () => {
    const { callbacks, invokeRemote } = setupRemote();
    invokeRemote
      .mockResolvedValueOnce({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not allowed' } })
      .mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: 'target failed' } })
      .mockRejectedValueOnce(new Error('link closed'));
    expect(await callbacks.start(remote)).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_BY_HOST' });
    for (const message of ['target failed', 'link closed']) {
      expect(await callbacks.start(remote)).toEqual({ ok: false, errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE', message });
    }
    expect(invokeRemote).toHaveBeenCalledTimes(3);
  });

  it('rejects empty, malformed and mismatched remote results', async () => {
    const { callbacks, invokeRemote, service } = setupRemote();
    for (const result of [null, {}, { ok: true, op: 'create', created: true, status: {} }]) {
      invokeRemote.mockResolvedValueOnce({ ok: true, result });
      expect(await callbacks.start(remote)).toMatchObject({ ok: false, errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
    }
    invokeRemote.mockResolvedValueOnce({ ok: true, result: await service.handleRequest({ op: 'status' }) });
    expect(await callbacks.start(remote)).toEqual({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
      message: 'Unexpected AI virtual display create reply.',
    });
    expect(invokeRemote).toHaveBeenCalledTimes(4);
  });

  it('blocks queued local mutations when task-action authorization is revoked while an earlier operation is in flight', async () => {
    const createGate = Promise.withResolvers<void>();
    const { backend, destroySpy, routeWindowSpy } = makeBackend(createGate.promise);
    const service = new AiVirtualDisplayService(backend);

    let stopAuthorized = true;
    let routeAuthorized = true;
    const guards = [
      () => undefined,
      () => {
        if (!stopAuthorized) throw new TaskActionAuthorizationError();
      },
      () => {
        if (!routeAuthorized) throw new TaskActionAuthorizationError();
      },
    ];
    let guardIdx = 0;

    const callbacks = createAiVirtualDisplayToolCallbacks({
      localService: service,
      isSessionSharedTaskActive: () => false,
      isAppSessionBoundaryPending: () => false,
      activeOwnerScopeKey: () => 'account-a',
      assertTaskActionCurrent: async () => undefined,
      captureTaskActionSyncGuard: () => guards[guardIdx++] ?? (() => undefined),
    });

    const startPromise = callbacks.start({ callerSessionId: 'session-1' });
    await Promise.resolve();
    await Promise.resolve();

    const queuedStopPromise = callbacks.stop({ callerSessionId: 'session-1' });
    const queuedRoutePromise = callbacks.routeWindow({
      callerSessionId: 'session-1',
      target: 'window',
      pid: 1234,
    });
    await Promise.resolve();

    stopAuthorized = false;
    routeAuthorized = false;
    createGate.resolve();

    expect(await startPromise).toMatchObject({ ok: true, scope: 'local', created: true });
    expect(await queuedStopPromise).toMatchObject({
      ok: false,
      errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
    });
    expect(await queuedRoutePromise).toMatchObject({
      ok: false,
      errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
    });
    expect(destroySpy).not.toHaveBeenCalled();
    expect(routeWindowSpy).not.toHaveBeenCalled();
    expect(service.getActiveDisplay()?.displayId).toBe('42');
  });

  it('blocks queued local mutations when an account switch begins while an earlier operation is in flight', async () => {
    const createStarted = Promise.withResolvers<void>();
    const createGate = Promise.withResolvers<void>();
    const { backend, destroySpy, routeWindowSpy } = makeBackend(
      createGate.promise,
      () => createStarted.resolve(),
    );
    const service = new AiVirtualDisplayService(backend);
    const onChanged = vi.fn();
    service.onChanged(onChanged);

    let boundaryPending = false;
    let ownerScope = 'account-a';

    const callbacks = createAiVirtualDisplayToolCallbacks({
      localService: service,
      isSessionSharedTaskActive: () => false,
      isAppSessionBoundaryPending: () => boundaryPending,
      activeOwnerScopeKey: () => ownerScope,
      assertTaskActionCurrent: async () => undefined,
      captureTaskActionSyncGuard: () => () => undefined,
    });

    const startPromise = callbacks.start({ callerSessionId: 'session-1' });
    await createStarted.promise;

    const queuedRoutePromise = callbacks.routeWindow({
      callerSessionId: 'session-1',
      target: 'window',
      pid: 1234,
    });
    await Promise.resolve();

    boundaryPending = true;
    ownerScope = 'account-b';
    createGate.resolve();

    expect(await startPromise).toMatchObject({ ok: false, errorCode: 'OWNER_SCOPE_CHANGED' });
    expect(await queuedRoutePromise).toMatchObject({ ok: false, errorCode: 'OWNER_SCOPE_CHANGED' });
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(routeWindowSpy).not.toHaveBeenCalled();
    expect(service.getActiveDisplay()).toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('re-checks task-action authorization and account scope inside remote preSend after entering invokeRemote', async () => {
    const { backend } = makeBackend();
    const service = new AiVirtualDisplayService(backend);
    await service.create({});

    let actionValid = true;
    let ownerScope = 'account-a';
    const sentFrames: unknown[] = [];
    let enteredInvoke = Promise.withResolvers<void>();
    let releaseSend = Promise.withResolvers<void>();
    let shouldHoldSend = true;

    const invokeRemote = vi.fn(
      async (
        _target: string,
        channel: string,
        args: unknown[],
        options?: { preSend?: () => void },
      ): Promise<InvokeResultPayload> => {
        enteredInvoke.resolve();
        if (shouldHoldSend) {
          await releaseSend.promise;
        }
        options?.preSend?.();
        sentFrames.push({ channel, args });
        return { ok: true, result: await service.handleRequest(args[0]) };
      },
    );

    const callbacks = createAiVirtualDisplayToolCallbacks({
      localService: service,
      getLocalDeviceId: () => 'dev-local',
      isSessionSharedTaskActive: () => false,
      isAppSessionBoundaryPending: () => false,
      activeOwnerScopeKey: () => ownerScope,
      assertTaskActionCurrent: async () => undefined,
      captureTaskActionSyncGuard: () => () => {
        if (!actionValid) throw new TaskActionAuthorizationError();
      },
      invokeRemote,
      captureRemoteControlTargetAccess: () => () => undefined,
    });

    const remoteStop = callbacks.stop({ callerSessionId: 'session-1', device: 'dev-remote' });
    await enteredInvoke.promise;
    expect(invokeRemote).toHaveBeenCalledTimes(1);
    actionValid = false;
    releaseSend.resolve();
    expect(await remoteStop).toMatchObject({
      ok: false,
      errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
    });
    expect(sentFrames).toHaveLength(0);

    actionValid = true;
    enteredInvoke = Promise.withResolvers<void>();
    releaseSend = Promise.withResolvers<void>();
    const remoteRoute = callbacks.routeWindow({
      callerSessionId: 'session-1',
      device: 'dev-remote',
      target: 'browser',
    });
    await enteredInvoke.promise;
    expect(invokeRemote).toHaveBeenCalledTimes(2);
    ownerScope = 'account-b';
    releaseSend.resolve();
    expect(await remoteRoute).toMatchObject({
      ok: false,
      errorCode: 'OWNER_SCOPE_CHANGED',
    });
    expect(sentFrames).toHaveLength(0);

    shouldHoldSend = false;
    enteredInvoke = Promise.withResolvers<void>();
    const okStop = await callbacks.stop({ callerSessionId: 'session-1', device: 'dev-remote' });
    expect(okStop).toMatchObject({ ok: true, scope: 'remote', device: 'dev-remote', destroyed: true });
    expect(sentFrames).toEqual([
      { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'destroy' }] },
    ]);
  });

  it('rejects shared-task guests immediately without touching local or remote backends', async () => {
    const { backend, createSpy } = makeBackend();
    const service = new AiVirtualDisplayService(backend);
    const invokeRemote = vi.fn();

    const callbacks = createAiVirtualDisplayToolCallbacks({
      localService: service,
      isSessionSharedTaskActive: () => true,
      isAppSessionBoundaryPending: () => false,
      activeOwnerScopeKey: () => 'account-a',
      assertTaskActionCurrent: async () => undefined,
      captureTaskActionSyncGuard: () => undefined,
      invokeRemote,
    });

    expect(await callbacks.start({ callerSessionId: 'guest-session' })).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
    expect(await callbacks.getStatus({ callerSessionId: 'guest-session', device: 'dev-remote' })).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(invokeRemote).not.toHaveBeenCalled();
  });
});
