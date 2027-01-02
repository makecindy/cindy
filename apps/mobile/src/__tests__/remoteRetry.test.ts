import { describe, expect, it, vi } from 'vitest';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';

const noSleep = async () => {};

describe('remoteRetry', () => {
  it('classifies transient and permanent remote errors', () => {
    expect(isTransientRemoteError(new Error('DbClient not ready'))).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('client is not ready'), { code: 'NOT_CONNECTED' }))).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('target offline'), { code: 'DEVICE_OFFLINE' }))).toBe(true);
    expect(isTransientRemoteError('[DEVICE_LINK_TIMEOUT] no result')).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('remote disabled'), { code: 'REMOTE_DISABLED' }))).toBe(false);
    expect(isTransientRemoteError("[CHANNEL_NOT_ALLOWED] channel 'x' not allowed")).toBe(false);
    expect(isTransientRemoteError(new Error('unexpected'))).toBe(false);
  });

  it('retries transient failures until success', async () => {
    const op = vi.fn()
      .mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockRejectedValueOnce(Object.assign(new Error('not connected'), { code: 'NOT_CONNECTED' }))
      .mockResolvedValueOnce('ok');

    await expect(withTransientRemoteRetry(op, { sleep: noSleep })).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(3);
  });

  it('does not retry permanent failures', async () => {
    const op = vi.fn().mockRejectedValue(new Error('[REMOTE_DISABLED] remote control disabled'));
    await expect(withTransientRemoteRetry(op, { sleep: noSleep })).rejects.toThrow('remote control disabled');
    expect(op).toHaveBeenCalledTimes(1);
  });
});

describe('remoteRetry while the app on the other computer is not running', () => {
  const NOT_RUNNING = () => Object.assign(new Error('CINDY_UPSTREAM_DISCONNECTED'), { code: 'IPC_ERROR' });
  const clock = () => {
    const state = { now: 0, sleeps: [] as number[] };
    return Object.assign(state, {
      sleep: async (ms: number) => { state.sleeps.push(ms); state.now += ms; },
    });
  };

  it('stops after two retries when the app stays closed', async () => {
    const time = clock();
    const op = vi.fn().mockRejectedValue(NOT_RUNNING());
    await expect(withTransientRemoteRetry(op, { sleep: time.sleep })).rejects.toThrow('CINDY_UPSTREAM_DISCONNECTED');
    expect(op).toHaveBeenCalledTimes(3);
    expect(time.sleeps).toEqual([1_750, 5_000]);
  });

  it.each([1_000, 3_000, 6_500])('recovers by itself when the app is back after %i ms', async (backAfterMs) => {
    const time = clock();
    const op = vi.fn(async () => {
      if (time.now < backAfterMs) throw NOT_RUNNING();
      return 'ok';
    });
    await expect(withTransientRemoteRetry(op, { sleep: time.sleep })).resolves.toBe('ok');
    expect(op.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it.each(['CINDY_APP_UPGRADING', 'CINDY_DAEMON_UPGRADING', '[DEVICE_OFFLINE] offline', '[INVOKE_TIMEOUT] no result'])(
    'keeps the retry schedule for %s',
    async (message) => {
      const time = clock();
      const op = vi.fn().mockRejectedValue(new Error(message));
      await expect(withTransientRemoteRetry(op, { sleep: time.sleep })).rejects.toThrow(message);
      expect(op).toHaveBeenCalledTimes(6);
      expect(time.sleeps).toEqual([250, 500, 1_000, 2_000, 3_000]);
    },
  );

  it('keeps retrying the reconnect that follows a restart', async () => {
    const time = clock();
    const op = vi.fn()
      .mockRejectedValueOnce(NOT_RUNNING())
      .mockRejectedValueOnce(NOT_RUNNING())
      .mockRejectedValueOnce(new Error('[NOT_CONNECTED] reconnecting'))
      .mockResolvedValueOnce('ok');
    await expect(withTransientRemoteRetry(op, { sleep: time.sleep })).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(4);
  });

  it('keeps smaller limits and caller vetoes', async () => {
    const time = clock();
    const twice = vi.fn().mockRejectedValue(NOT_RUNNING());
    await expect(withTransientRemoteRetry(twice, { sleep: time.sleep, maxAttempts: 2 })).rejects.toThrow();
    expect(twice).toHaveBeenCalledTimes(2);
    const vetoed = vi.fn().mockRejectedValue(NOT_RUNNING());
    await expect(withTransientRemoteRetry(vetoed, { sleep: time.sleep, shouldRetry: () => false })).rejects.toThrow();
    expect(vetoed).toHaveBeenCalledTimes(1);
  });
});
