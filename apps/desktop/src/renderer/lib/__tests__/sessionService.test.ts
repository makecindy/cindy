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
