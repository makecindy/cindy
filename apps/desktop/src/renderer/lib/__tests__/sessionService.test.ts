import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestFork } from '@/lib/sessionService';
import { makerApiFor } from '@/lib/makerTransport';

vi.mock('@/lib/makerTransport', () => ({
  makerApiFor: vi.fn(),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: vi.fn(),
}));
const stickyOrigin = vi.hoisted(() => ({ get: vi.fn((): string | null => null) }));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: stickyOrigin.get,
}));

type SessionLike = { id: string };

// Review 6108147671: production requestFork adapter + raw IPC failures, unit.
// Hooks mock this adapter, so only these inputs can distinguish refusal from
// transport uncertainty and catch a second, separately constructed denial.
describe('sessionService recoverable fork errors', () => {
  const request = { version: 1 as const, action: 'create' as const,
    requestId: 'request', sourceSessionId: 'source', messageClientId: 'anchor' };
  const fork = vi.fn();
  beforeEach(() => {
    fork.mockReset();
    vi.mocked(makerApiFor).mockReturnValue({ fork } as unknown as ReturnType<typeof makerApiFor>);
  });
  it.each(['PERMISSION_DENIED', 'NOT_FOUND', 'INVALID_PARAMS'])('throws an explicit %s refusal without claiming a failed receipt or querying status', async code => {
    fork.mockRejectedValue(new Error(`[${code}] refused`));
    await expect(requestFork(request)).rejects.toMatchObject({ code });
    expect(fork).toHaveBeenCalledExactlyOnceWith(request);
  });
  it('shows the actual lookup refusal while preserving the uncertain write', async () => {
    fork.mockRejectedValueOnce(new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost'))
      .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] lookup refused'));
    await expect(requestFork(request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(fork.mock.calls.map(call => call[0].action)).toEqual(['create', 'status']);
  });
  it.each(['failed', 'not-sent', 'unknown', 'complete'])('uses the authoritative %s receipt after a lost response', async state => {
    const receipt = { state, ...(state === 'complete' ? { session: { id: 'committed' } } : {}) };
    fork.mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] reply lost')).mockResolvedValueOnce(receipt);
    expect(await requestFork(request)).toMatchObject(receipt);
    expect(fork.mock.calls[1]![0]).toEqual({ ...request, action: 'status' });
    expect(fork).toHaveBeenCalledTimes(2);
  });
  it('does not claim failure when both responses are lost', async () => {
    fork.mockRejectedValue(new Error('[NOT_CONNECTED] connection lost'));
    expect(await requestFork(request)).toEqual({ state: 'unknown' });
    expect(fork).toHaveBeenCalledTimes(2);
  });
  it('does not repeat an explicit status query', async () => {
    fork.mockRejectedValue(new Error('[INVOKE_TIMEOUT] lookup lost'));
    await expect(requestFork({ ...request, action: 'status' })).rejects.toThrow('[INVOKE_TIMEOUT] lookup lost');
    expect(fork).toHaveBeenCalledTimes(1);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function loadSessionService() {
  vi.resetModules();
  return import('@/lib/sessionService');
}

describe('sessionService.get in-flight deduplication', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shares one IPC request for concurrent reads of the same session', async () => {
    const pending = deferred<SessionLike>();
    const get = vi.fn(() => pending.promise);
    vi.stubGlobal('window', { electronAPI: { localDb: { sessions: { get } } } });
    const service = await loadSessionService();

    const first = service.get('session-1');
    const second = service.get('session-1');
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('session-1');
    expect(first).toBe(second);

    const session = { id: 'session-1' };
    pending.resolve(session);
    await expect(first).resolves.toBe(session);
    await expect(second).resolves.toBe(session);
  });

  it('keeps different session ids independent', async () => {
    const requests = new Map<string, ReturnType<typeof deferred<SessionLike>>>();
    const get = vi.fn((id: string) => {
      const request = deferred<SessionLike>();
      requests.set(id, request);
      return request.promise;
    });
    vi.stubGlobal('window', { electronAPI: { localDb: { sessions: { get } } } });
    const service = await loadSessionService();

    const first = service.get('session-a');
    const second = service.get('session-b');
    expect(get).toHaveBeenCalledTimes(2);

    requests.get('session-a')?.resolve({ id: 'session-a' });
    requests.get('session-b')?.resolve({ id: 'session-b' });
    await expect(first).resolves.toMatchObject({ id: 'session-a' });
    await expect(second).resolves.toMatchObject({ id: 'session-b' });
  });

  it('removes settled requests instead of retaining stale metadata', async () => {
    const get = vi.fn(async (id: string) => ({ id }));
    vi.stubGlobal('window', { electronAPI: { localDb: { sessions: { get } } } });
    const service = await loadSessionService();

    await service.get('session-1');
    await service.get('session-1');

    expect(get).toHaveBeenCalledTimes(2);
  });

  it('clears rejected requests so the next read can retry', async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error('[NOT_FOUND] missing'))
      .mockResolvedValueOnce({ id: 'session-1' });
    vi.stubGlobal('window', { electronAPI: { localDb: { sessions: { get } } } });
    const service = await loadSessionService();

    const first = service.get('session-1');
    const second = service.get('session-1');
    expect(first).toBe(second);
    await expect(first).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(second).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(service.get('session-1')).resolves.toMatchObject({ id: 'session-1' });
    expect(get).toHaveBeenCalledTimes(2);
  });

  // Value: sessionService.get and direct local readers (WorktreeContext / useTurnElapsed)
  // share one local IPC flight per owner generation, while account switches and local writes
  // fence new reads away from pre-switch or pre-write flights.
  // Gap: verifies cross-caller coalescing, owner-generation isolation, and write invalidation.
  // Minimal input: concurrent readLocalSessionInFlight + sessionService.get, owner bump, update; tier: unit.
  it('coalesces sessionService.get with readLocalSessionInFlight and fences owner switches and writes', async () => {
    const firstPending = deferred<SessionLike>();
    const secondPending = deferred<SessionLike>();
    const thirdPending = deferred<SessionLike>();
    const get = vi
      .fn()
      .mockReturnValueOnce(firstPending.promise)
      .mockReturnValueOnce(secondPending.promise)
      .mockReturnValueOnce(thirdPending.promise);
    const update = vi.fn(async () => ({ id: 'session-1', title: 'renamed' }));
    vi.stubGlobal('window', { electronAPI: { localDb: { sessions: { get, update } } } });
    const service = await loadSessionService();
    const { readLocalSessionInFlight } = await import('@/lib/localSessionReadFlight');
    const { setDataOwnerGeneration } = await import('@/contexts/dataOwnerGeneration');

    setDataOwnerGeneration('user-a', 1);
    const a = service.get('session-1');
    const b = readLocalSessionInFlight('session-1');
    expect(get).toHaveBeenCalledTimes(1);

    // Switching account generation must not join user-a's in-flight request.
    setDataOwnerGeneration('user-b', 2);
    const c = readLocalSessionInFlight('session-1');
    expect(get).toHaveBeenCalledTimes(2);

    // Writing session-1 invalidates user-b's pre-write flight so a post-write read hits IPC.
    await service.update('session-1', { title: 'renamed' });
    const d = service.get('session-1');
    expect(get).toHaveBeenCalledTimes(3);

    firstPending.resolve({ id: 'session-1', title: 'user-a' } as SessionLike);
    secondPending.resolve({ id: 'session-1', title: 'user-b-old' } as SessionLike);
    thirdPending.resolve({ id: 'session-1', title: 'renamed' } as SessionLike);
    await expect(a).resolves.toMatchObject({ title: 'user-a' });
    await expect(b).resolves.toMatchObject({ title: 'user-a' });
    await expect(c).resolves.toMatchObject({ title: 'user-b-old' });
    await expect(d).resolves.toMatchObject({ title: 'renamed' });
  });

  // Value: main-driven session writes (turn completion, sideChatPromoted, agent switch) announce
  // via sessionsPush.onPatched; the shared flight must invalidate on current-owner patches while
  // preserving distinct error shapes for sessionService.get (ApiError) vs raw readLocalSessionInFlight.
  // Gap: covers push-driven invalidation, stale-owner push ignoring, and shared rejection error shapes.
  // Minimal input: in-flight read + stale/current onPatched push + concurrent rejected read; tier: unit.
  it('invalidates in-flight reads on current-owner sessions:patched pushes and preserves caller error shapes', async () => {
    type PatchedListener = (
      payload: { sessionId: string; patch: Record<string, unknown> },
      ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number },
    ) => void;
    let patchedListener: PatchedListener | undefined;
    const prePatch = deferred<SessionLike>();
    const postPatch = deferred<SessionLike>();
    const get = vi
      .fn()
      .mockReturnValueOnce(prePatch.promise)
      .mockReturnValueOnce(postPatch.promise)
      .mockRejectedValueOnce(new Error('[NOT_FOUND] gone'));
    const onPatched = vi.fn((cb: PatchedListener) => {
      patchedListener = cb;
      return () => {
        patchedListener = undefined;
      };
    });
    vi.stubGlobal('window', {
      electronAPI: { localDb: { sessions: { get }, sessionsPush: { onPatched } } },
    });
    const service = await loadSessionService();
    const { readLocalSessionInFlight, resetLocalSessionReadFlightForTests } = await import(
      '@/lib/localSessionReadFlight'
    );
    const { setDataOwnerGeneration } = await import('@/contexts/dataOwnerGeneration');

    try {
      setDataOwnerGeneration('user-a', 1);
      const first = readLocalSessionInFlight('session-1');
      expect(get).toHaveBeenCalledTimes(1);
      expect(onPatched).toHaveBeenCalledTimes(1);

      // Stale owner push must not invalidate current owner's in-flight read.
      patchedListener?.(
        { sessionId: 'session-1', patch: { title: 'other-user' } },
        { dataOwnerId: 'user-other', ownerGeneration: 1 },
      );
      const stillShared = readLocalSessionInFlight('session-1');
      expect(stillShared).toBe(first);
      expect(get).toHaveBeenCalledTimes(1);

      // Current owner push must fence subsequent reads away from the pre-patch flight.
      patchedListener?.(
        { sessionId: 'session-1', patch: { lastTurnEndedAt: 2000 } },
        { dataOwnerId: 'user-a', ownerGeneration: 1 },
      );
      const fresh = readLocalSessionInFlight('session-1');
      expect(fresh).not.toBe(first);
      expect(get).toHaveBeenCalledTimes(2);

      prePatch.resolve({ id: 'session-1', title: 'stale' } as SessionLike);
      postPatch.resolve({ id: 'session-1', title: 'fresh' } as SessionLike);
      await expect(first).resolves.toMatchObject({ title: 'stale' });
      await expect(fresh).resolves.toMatchObject({ title: 'fresh' });

      // Concurrent rejection: sessionService.get wraps to ApiError while raw caller keeps raw IPC Error.
      const wrappedRead = service.get('session-1');
      const rawRead = readLocalSessionInFlight('session-1');
      expect(get).toHaveBeenCalledTimes(3);
      await expect(wrappedRead).rejects.toMatchObject({ name: 'ApiError', code: 'NOT_FOUND', message: 'gone' });
      await expect(rawRead).rejects.toThrow('[NOT_FOUND] gone');
    } finally {
      resetLocalSessionReadFlightForTests();
    }
  });
});

describe('sessionService.patchMeta routing', () => {
  beforeEach(() => {
    stickyOrigin.get.mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    stickyOrigin.get.mockReturnValue(null);
  });

  function stub(update: ReturnType<typeof vi.fn>) {
    const invoke = vi.fn(async () => ({ id: 'session-1' }));
    vi.stubGlobal('window', {
      electronAPI: { localDb: { sessions: { update } }, deviceLink: { invoke } },
    });
    return { invoke };
  }

  it('writes notificationsMuted locally even when the session has a sticky remote origin', async () => {
    const update = vi.fn(async () => ({ id: 'session-1' }));
    const { invoke } = stub(update);
    stickyOrigin.get.mockReturnValue('device-a');
    const service = await loadSessionService();

    await service.patchMeta('session-1', { notificationsMuted: true });

    expect(update).toHaveBeenCalledWith('session-1', { notificationsMuted: true });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('still tunnels the other metadata writes for a sticky remote session', async () => {
    const update = vi.fn(async () => ({ id: 'session-1' }));
    const { invoke } = stub(update);
    stickyOrigin.get.mockReturnValue('device-a');
    const service = await loadSessionService();

    await service.patchMeta('session-1', { status: 'archived' });

    expect(invoke).toHaveBeenCalledWith('device-a', 'local-db:sessions:patch-meta', [
      'session-1',
      { status: 'archived' },
    ]);
    expect(update).not.toHaveBeenCalled();
  });
});
