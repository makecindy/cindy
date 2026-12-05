/**
 * Tier: unit
 * Coverage: `createAiVirtualDisplayToolCallbacks` authorization re-verification across
 * queued local operations (`AiVirtualDisplayService` serialized queue) and remote
 * device-link `preSend` boundaries when task-action authorization is revoked (e.g. Plan
 * mode switch) or the active account boundary changes mid-flight.
 */
import { describe, expect, it, vi } from 'vitest';
import { AI_VIRTUAL_DISPLAY_CHANNEL } from '@cindy/device-link';
import {
  AiVirtualDisplayService,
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

describe('createAiVirtualDisplayToolCallbacks', () => {
  it('blocks queued local mutations when task-action authorization is revoked while an earlier operation is in flight', async () => {
    const createGate = Promise.withResolvers<void>();
    const { backend, destroySpy, routeWindowSpy } = makeBackend(createGate.promise);
    const service = new AiVirtualDisplayService(backend);

    let stopAuthorized = true;
    let routeAuthorized = true;
    const guards = [
      () => undefined, // start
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
    // Let start enter runExclusive and pause inside backend.create.
    await Promise.resolve();
    await Promise.resolve();

    const queuedStopPromise = callbacks.stop({ callerSessionId: 'session-1' });
    const queuedRoutePromise = callbacks.routeWindow({
      callerSessionId: 'session-1',
      target: 'window',
      pid: 1234,
    });
    await Promise.resolve();

    // User switches the task to Plan mode / revokes task authorization before queued turns run.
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

    // Account switch starts while create is mid-flight and routeWindow is waiting in the queue.
    boundaryPending = true;
    ownerScope = 'account-b';
    createGate.resolve();

    // Mid-flight start rolls back its newly created display without broadcasting active status,
    // and queued routeWindow fails closed without executing.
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
        return { ok: true, op: 'destroy', destroyed: true, status: { active: false } };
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

    // 1. Confirm invokeRemote has been entered and suspended BEFORE revoking task authorization.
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

    // 2. Confirm invokeRemote has been entered and suspended BEFORE switching accounts.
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

    // 3. When authorization stays intact through preSend, the remote call dispatches on AI_VIRTUAL_DISPLAY_CHANNEL.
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
