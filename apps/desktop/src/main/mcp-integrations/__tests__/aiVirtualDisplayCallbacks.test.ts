import { describe, expect, it, vi } from 'vitest';
import { AI_VIRTUAL_DISPLAY_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import {
  AiVirtualDisplayService,
  type AiVirtualDisplayBackend,
} from '../../ai-virtual-display/index.js';
import { TaskActionAuthorizationError } from '../../maker-ipc/taskActionAuthorization.js';
import { createAiVirtualDisplayToolCallbacks, type AiVirtualDisplayCallbacksDeps } from '../aiVirtualDisplayCallbacks.js';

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

function remoteCallbacks(invokeRemote: NonNullable<AiVirtualDisplayCallbacksDeps['invokeRemote']>) {
  return createAiVirtualDisplayToolCallbacks({
    localService: { handleRequest: vi.fn() },
    isSessionSharedTaskActive: () => false,
    isAppSessionBoundaryPending: () => false,
    activeOwnerScopeKey: () => 'account-a',
    assertTaskActionCurrent: async () => undefined,
    captureTaskActionSyncGuard: () => undefined,
    invokeRemote,
  });
}

describe('createAiVirtualDisplayToolCallbacks', () => {
  it('returns each remote display result without repeating the operation', async () => {
    const { backend, createSpy, destroySpy, routeWindowSpy } = makeBackend();
    const remote = new AiVirtualDisplayService(backend);
    const target = { callerSessionId: 'session-1', device: 'dev-remote' };
    const invoke = vi.fn(async (device: string, channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      expect(device).toBe(target.device);
      expect(channel).toBe(AI_VIRTUAL_DISPLAY_CHANNEL);
      return { ok: true, result: await remote.handleRequest(args[0]) };
    });
    const callbacks = remoteCallbacks(invoke);
    const started = await callbacks.start({ ...target, width: 1280, height: 720 });
    const status = await callbacks.getStatus(target);
    const routed = await callbacks.routeWindow({ ...target, target: 'window', pid: 42 });
    const stopped = await callbacks.stop(target);

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(routeWindowSpy).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(4);
    const success = { ok: true, scope: 'remote', device: target.device };
    expect(started).toMatchObject({ ...success, created: true, status: { active: true } });
    expect(status).toMatchObject({ ...success, status: { active: true, display: { displayId: '42' } } });
    expect(routed).toMatchObject({ ...success, result: { moved: true, displayId: '42' } });
    expect(stopped).toMatchObject({ ...success, destroyed: true, status: { active: false } });
  });

  it('distinguishes a target refusal from an older host that rejects the channel', async () => {
    const target = { callerSessionId: 'session-1', device: 'dev-remote' };
    const refusal = { ok: false, errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED', message: 'Control disabled.' };
    const denied = remoteCallbacks(async () => ({ ok: true, result: refusal }));
    expect(await denied.getStatus(target)).toEqual(refusal);

    const legacy = remoteCallbacks(async () => ({
      ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'channel not allowed' },
    }));
    expect(await legacy.getStatus(target)).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_BY_HOST' });

    const remoteDisabled = remoteCallbacks(async () => ({
      ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' },
    }));
    expect(await remoteDisabled.getStatus(target)).toEqual({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      message: 'remote control disabled',
    });

    const accessRevoked = remoteCallbacks(async () => ({
      ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' },
    }));
    expect(await accessRevoked.getStatus(target)).toEqual({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      message: 'access revoked by target device',
    });

    const ipcErr = remoteCallbacks(async () => ({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[VIRTUAL_DISPLAY_DEPENDENCY_MISSING] Xvfb is not installed' },
    }));
    expect(await ipcErr.getStatus(target)).toEqual({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
      message: 'Xvfb is not installed',
    });
  });

  it('rejects empty and mismatched remote replies', async () => {
    for (const result of [null, { ok: true, op: 'destroy', destroyed: true }]) {
      const callbacks = remoteCallbacks(async () => ({ ok: true, result }));
      expect(await callbacks.getStatus({ callerSessionId: 'session-1', device: 'dev-remote' }))
        .toMatchObject({ ok: false, errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
    }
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
      ) => {
        enteredInvoke.resolve();
        if (shouldHoldSend) {
          await releaseSend.promise;
        }
        options?.preSend?.();
        sentFrames.push({ channel, args });
        return { ok: true, result: { ok: true, op: 'destroy', destroyed: true, status: { active: false } } } satisfies InvokeResultPayload;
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
