import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRemoteContentRecovery } from '../features/cc-agent/hooks/remoteContentRecovery';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
afterEach(() => vi.useRealTimers());
describe('remote content recovery', () => {
  it('keeps cleanup passive until a new eligible trigger, then coalesces recovery behind the stale request', async () => {
    vi.useFakeTimers();
    const old = deferred<boolean>();
    const ack = deferred<void>();
    const reconcile = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(true);
    const subscribe = vi.fn().mockResolvedValueOnce(undefined).mockReturnValue(ack.promise);
    const changed = vi.fn();
    const recovery = createRemoteContentRecovery({ subscribe, reconcile, changed, completed: vi.fn() });
    recovery.request();
    await vi.advanceTimersByTimeAsync(0);
    recovery.invalidate(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalledWith('ready');
    recovery.request(true);
    recovery.request(true);
    expect(subscribe).toHaveBeenCalledTimes(1);
    old.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).not.toHaveBeenCalledWith('ready');
    expect(subscribe).toHaveBeenCalledTimes(2);
    recovery.request(true);
    expect(subscribe).toHaveBeenCalledTimes(2);
    ack.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toHaveBeenLastCalledWith('ready');
    recovery.dispose();
    recovery.request(true);
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it('waits for both subscription ACK and an applied snapshot, coalescing triggers', async () => {
    vi.useFakeTimers();
    const ack = deferred<void>();
    const snapshot = deferred<boolean>();
    const changed = vi.fn();
    const reconcile = vi.fn(() => snapshot.promise);
    const subscribe = vi.fn(() => ack.promise);
    const recovery = createRemoteContentRecovery({
      subscribe,
      reconcile,
      changed,
      completed: vi.fn(),
    });
    recovery.request();
    recovery.request();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
    ack.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).not.toHaveBeenCalledWith('ready');
    snapshot.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toHaveBeenCalledWith('ready');
    recovery.dispose();
  });

  it('retries rejected subscriptions and skipped snapshots without claiming success', async () => {
    vi.useFakeTimers();
    const subscribe = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(undefined);
    const reconcile = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const changed = vi.fn();
    const recovery = createRemoteContentRecovery({
      subscribe,
      reconcile,
      changed,
      completed: vi.fn(),
      retryMs: 10,
    });
    recovery.request();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).not.toHaveBeenCalledWith('ready');
    expect(reconcile).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(changed).toHaveBeenCalledWith('ready');
    recovery.dispose();
  });

  it('discards an old snapshot after disconnect and retries only when online again', async () => {
    vi.useFakeTimers();
    const old = deferred<boolean>();
    const current = deferred<boolean>();
    const reconcile = vi
      .fn()
      .mockImplementationOnce(() => old.promise)
      .mockImplementationOnce(() => current.promise);
    const changed = vi.fn();
    const recovery = createRemoteContentRecovery({
      subscribe: async () => {},
      reconcile,
      changed,
      completed: vi.fn(),
    });
    recovery.request();
    await vi.advanceTimersByTimeAsync(0);
    recovery.invalidate(false);
    old.resolve(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changed).not.toHaveBeenCalledWith('ready');
    expect(reconcile).toHaveBeenCalledTimes(1);
    recovery.invalidate(true);
    recovery.request();
    await vi.advanceTimersByTimeAsync(0);
    recovery.dispose();
    current.resolve(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changed).not.toHaveBeenCalledWith('ready');
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['NOT_FOUND', new Error('[NOT_FOUND] History is unavailable')],
    ['PERMISSION_DENIED', new Error('[PERMISSION_DENIED] SharedTask task access denied')],
    ['DEVICE_LINK_ACCESS_REVOKED', new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked')],
    ['IPC_ERROR-wrapped NOT_FOUND', { code: 'IPC_ERROR', message: '[NOT_FOUND] Session does not exist' }],
  ])('halts retry backoff on deterministic terminal rejection (%s) while keeping transient retries active', async (_label, terminalError) => {
    vi.useFakeTimers();
    const reconcile = vi.fn().mockRejectedValue(terminalError);
    const subscribe = vi.fn().mockResolvedValue(undefined);
    const changed = vi.fn();
    const onHalted = vi.fn();
    const recovery = createRemoteContentRecovery({
      subscribe,
      reconcile,
      changed,
      completed: vi.fn(),
      onHalted,
      retryMs: 3_000,
    });
    recovery.request();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(recovery.isHalted()).toBe(true);
    expect(onHalted).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalledWith('ready');

    recovery.request(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(subscribe).toHaveBeenCalledTimes(1);

    reconcile.mockRejectedValueOnce(new Error('[NOT_FOUND] History range changed')).mockResolvedValueOnce(true);
    recovery.invalidate(true);
    expect(recovery.isHalted()).toBe(false);
    recovery.request(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery.isHalted()).toBe(false);
    expect(changed).not.toHaveBeenCalledWith('ready');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(changed).toHaveBeenLastCalledWith('ready');
    recovery.dispose();
  });

  it.each(['subscribe', 'reconcile'] as const)('keeps halted state when an in-flight %s resolves after external halt and recovers after invalidate', async (phase) => {
    vi.useFakeTimers();
    const pendingSubscribe = deferred<void>();
    const pendingReconcile = deferred<boolean>();
    const subscribe = phase === 'subscribe'
      ? vi.fn().mockReturnValueOnce(pendingSubscribe.promise).mockResolvedValue(undefined)
      : vi.fn().mockResolvedValue(undefined);
    const reconcile = phase === 'reconcile'
      ? vi.fn().mockReturnValueOnce(pendingReconcile.promise).mockResolvedValue(true)
      : vi.fn().mockResolvedValue(true);
    const changed = vi.fn();
    const onHalted = vi.fn();
    const recovery = createRemoteContentRecovery({
      subscribe,
      reconcile,
      changed,
      completed: vi.fn(),
      onHalted,
      retryMs: 100,
    });
    recovery.request();
    await vi.advanceTimersByTimeAsync(0);
    const genBeforeHalt = recovery.generation();
    expect(recovery.halt(new Error('[NOT_FOUND] Session does not exist'), genBeforeHalt)).toBe(true);
    expect(recovery.isHalted()).toBe(true);
    expect(recovery.generation()).toBeGreaterThan(genBeforeHalt);
    expect(onHalted).toHaveBeenCalledTimes(1);

    if (phase === 'subscribe') pendingSubscribe.resolve();
    else pendingReconcile.resolve(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recovery.isHalted()).toBe(true);
    expect(recovery.isReady()).toBe(false);
    expect(changed).not.toHaveBeenCalledWith('ready');
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(phase === 'reconcile' ? 1 : 0);

    recovery.invalidate(true);
    recovery.request(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery.isHalted()).toBe(false);
    expect(recovery.isReady()).toBe(true);
    expect(changed).toHaveBeenLastCalledWith('ready');
    recovery.dispose();
  });

  it('ignores stale generation halt calls and stale in-flight terminal rejections after invalidate', async () => {
    vi.useFakeTimers();
    let rejectOld!: (err: Error) => void;
    const oldReconcile = new Promise<boolean>((_resolve, reject) => {
      rejectOld = reject;
    });
    const reconcile = vi.fn().mockReturnValueOnce(oldReconcile).mockResolvedValue(true);
    const subscribe = vi.fn().mockResolvedValue(undefined);
    const changed = vi.fn();
    const onHalted = vi.fn();
    const recovery = createRemoteContentRecovery({
      subscribe,
      reconcile,
      changed,
      completed: vi.fn(),
      onHalted,
    });
    recovery.request();
    await vi.advanceTimersByTimeAsync(0);
    const oldGen = recovery.generation();

    recovery.invalidate(true);
    recovery.request(true);
    expect(recovery.halt(new Error('[NOT_FOUND] stale'), oldGen)).toBe(false);
    expect(recovery.isHalted()).toBe(false);

    rejectOld(new Error('[NOT_FOUND] Session does not exist'));
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery.isHalted()).toBe(false);
    expect(onHalted).not.toHaveBeenCalled();
    expect(recovery.isReady()).toBe(true);
    expect(changed).toHaveBeenLastCalledWith('ready');
    expect(recovery.halt(new Error('[NOT_FOUND] late again'), oldGen)).toBe(false);
    expect(recovery.isReady()).toBe(true);
    recovery.dispose();
  });

  it('allows cooldown-bounded re-probe after halt while keeping background timers stopped', async () => {
    vi.useFakeTimers();
    const subscribe = vi.fn().mockResolvedValue(undefined);
    const reconcile = vi.fn()
      .mockRejectedValueOnce(new Error('[NOT_FOUND] Session does not exist'))
      .mockRejectedValueOnce(new Error('[NOT_FOUND] Session still missing'))
      .mockResolvedValueOnce(true);
    const changed = vi.fn();
    const onHalted = vi.fn();
    const onUnhalted = vi.fn();
    const recovery = createRemoteContentRecovery({
      subscribe,
      reconcile,
      changed,
      completed: vi.fn(),
      onHalted,
      onUnhalted,
      retryMs: 3_000,
    });

    recovery.request(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery.isHalted()).toBe(true);
    expect(onHalted).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(recovery.probeIfCooldownElapsed(true)).toBe(false);
    expect(subscribe).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(recovery.probeIfCooldownElapsed(false)).toBe(false);
    expect(recovery.probeIfCooldownElapsed(true)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUnhalted).toHaveBeenCalledTimes(1);
    expect(onHalted).toHaveBeenCalledTimes(2);
    expect(recovery.isHalted()).toBe(true);
    expect(subscribe).toHaveBeenCalledTimes(2);

    expect(recovery.probeIfCooldownElapsed(true)).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(recovery.probeIfCooldownElapsed(true)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery.isHalted()).toBe(false);
    expect(recovery.isReady()).toBe(true);
    expect(changed).toHaveBeenLastCalledWith('ready');
    recovery.dispose();
  });
});
