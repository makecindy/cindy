import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderGroupBinding } from '../bindings.desktop';
import { PROVIDER_GROUP_LEASE_TTL_MS } from '../externalLoad';
import {
  createProviderGroupLeaseReporter,
  PROVIDER_GROUP_LEASE_DEBOUNCE_MS,
  PROVIDER_GROUP_LEASE_HEARTBEAT_MS,
  PROVIDER_GROUP_LEASE_RETRY_MS,
} from '../leaseReporter';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const bindings: Record<string, ProviderGroupBinding> = {
    s1: { providerId: 'anthropic', memberKey: 'device:studio:a', groupDeviceId: 'mini', at: 1 },
    s2: { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini', at: 1 },
    s3: { providerId: 'openai', memberKey: 'local', groupDeviceId: 'other', at: 1 },
  };
  const running = new Set<string>();
  const send = vi.fn(async (_owner: string, _seq: number, _entries: unknown[]) => undefined);
  const warn = vi.fn();
  const reporter = createProviderGroupLeaseReporter({
    listRemoteBindings: () => bindings,
    isTurnRunning: (id) => running.has(id),
    send,
    now: () => Date.now(),
    log: { warn },
  });
  return { reporter, running, send, bindings, warn };
}

describe('provider group lease reporter', () => {
  it('reports the running tasks per group computer after a short debounce', async () => {
    const { reporter, running, send } = setup();
    running.add('s1');
    reporter.notify('s1');
    reporter.notify('s1');
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('mini', expect.any(Number), [
      { sessionId: 's1', providerId: 'anthropic', memberKey: 'device:studio:a' },
    ]);
    reporter.dispose();
  });

  it('sends a heartbeat while tasks run and one empty report once they stop', async () => {
    const { reporter, running, send } = setup();
    running.add('s1');
    reporter.notify('s1');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_HEARTBEAT_MS);
    expect(send).toHaveBeenCalledTimes(2);
    running.clear();
    reporter.notify('s1');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), []);
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_HEARTBEAT_MS * 3);
    reporter.notify('s2');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(3);
    reporter.dispose();
  });

  it('numbers reports so a later one always has a larger sequence, even across restarts', async () => {
    const { reporter, running, send } = setup();
    running.add('s1');
    reporter.notify('s1');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    running.add('s2');
    reporter.notify('s2');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    const seqs = send.mock.calls.map((call) => call[1] as number);
    expect(seqs[1]).toBeGreaterThan(seqs[0]);
    reporter.dispose();
    const restarted = setup();
    restarted.running.add('s1');
    restarted.reporter.notify('s1');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    expect(restarted.send.mock.calls[0][1] as number).toBeGreaterThan(seqs[1]);
    restarted.reporter.dispose();
  });

  it('retries the final empty report when it fails, even with no heartbeat running', async () => {
    const { reporter, running, send } = setup();
    running.add('s1');
    reporter.notify('s1');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    running.clear();
    send.mockRejectedValueOnce(new Error('offline'));
    reporter.notify('s1');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), []);
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_RETRY_MS);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), []);
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_HEARTBEAT_MS * 2);
    expect(send).toHaveBeenCalledTimes(3);
    reporter.dispose();
  });

  it('stops retrying removed bindings after the acknowledged lease expires and reports renewed activity', async () => {
    const { reporter, running, bindings, send, warn } = setup();
    try {
      running.add('s1');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      running.clear();
      const binding = bindings.s1;
      delete bindings.s1;
      delete bindings.s2;
      send.mockRejectedValue(new Error('offline'));
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_TTL_MS);
      const attempts = Math.ceil(PROVIDER_GROUP_LEASE_TTL_MS / PROVIDER_GROUP_LEASE_RETRY_MS);
      expect(warn).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect([send.mock.calls.length, warn.mock.calls.length, vi.getTimerCount()]).toEqual([1 + attempts, attempts, 0]);

      bindings.s1 = binding;
      running.add('s1');
      send.mockResolvedValue(undefined);
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(2 + attempts);
      expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), [expect.objectContaining({ sessionId: 's1' })]);
    } finally {
      reporter.dispose();
    }
  });

  it('keeps retrying through a delayed active acknowledgement and its full TTL without disturbing other heartbeats', async () => {
    const { reporter, running, send } = setup();
    const active = Promise.withResolvers<undefined>();
    const releases = () => send.mock.calls.filter(([owner, , entries]) => owner === 'mini' && !entries.length).length;
    try {
      send.mockImplementationOnce(() => active.promise);
      send.mockImplementation(async (owner) => {
        if (owner === 'mini') throw new Error('offline');
        return undefined;
      });
      running.add('s1');
      running.add('s3');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      running.delete('s1');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_TTL_MS * 2);
      const pending = releases();
      expect(pending).toBeGreaterThan(1);
      active.resolve(undefined);
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_TTL_MS);
      expect(releases()).toBeGreaterThan(pending);
      const expired = releases();
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_TTL_MS);
      expect(releases()).toBe(expired);
      expect(send.mock.calls.filter(([owner]) => owner === 'other')).toHaveLength(
        1 + Math.floor(4 * PROVIDER_GROUP_LEASE_TTL_MS / PROVIDER_GROUP_LEASE_HEARTBEAT_MS),
      );
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      reporter.dispose();
      active.resolve(undefined);
      await active.promise;
    }
  });

  it('does not let an older acknowledgement expire a later unconfirmed heartbeat', async () => {
    const { reporter, running, send } = setup();
    const first = Promise.withResolvers<undefined>();
    try {
      send.mockImplementationOnce(() => first.promise).mockRejectedValue(new Error('timeout'));
      running.add('s1');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS + PROVIDER_GROUP_LEASE_HEARTBEAT_MS);
      first.resolve(undefined);
      running.clear();
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS + PROVIDER_GROUP_LEASE_TTL_MS);
      const attempts = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_RETRY_MS);
      expect(send).toHaveBeenCalledTimes(attempts + 1);
      expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), []);
    } finally {
      reporter.dispose();
      first.resolve(undefined);
      await first.promise;
    }
  });

  it('does not rearm retries when a release rejects after expiry', async () => {
    const { reporter, running, send } = setup();
    const release = Promise.withResolvers<undefined>();
    try {
      running.add('s1');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      send.mockImplementationOnce(() => release.promise);
      running.clear();
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS + PROVIDER_GROUP_LEASE_TTL_MS);
      expect(send).toHaveBeenCalledTimes(2);
      release.reject(new Error('offline'));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      reporter.dispose();
      release.resolve(undefined);
      await release.promise.catch(() => undefined);
    }
  });

  it('does nothing when no task runs through a group on another computer', async () => {
    const { reporter, send } = setup();
    reporter.notify('s1');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_HEARTBEAT_MS);
    expect(send).not.toHaveBeenCalled();
    reporter.dispose();
  });

  it('does not starve active lease heartbeats when unrelated notifications arrive', async () => {
    const { reporter, running, send } = setup();
    try {
      running.add('s1');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(1);

      for (let step = 0; step < 4; step++) {
        await vi.advanceTimersByTimeAsync(45_000);
        reporter.notify(`unrelated-local-${step}`);
      }

      expect(send.mock.calls.length).toBeGreaterThanOrEqual(4);
    } finally {
      reporter.dispose();
    }
  });

  it('retries a failed active lease report at the retry interval while tasks are running', async () => {
    const { reporter, running, send } = setup();
    try {
      running.add('s1');
      send.mockRejectedValueOnce(new Error('offline'));
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_RETRY_MS);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), [
        { sessionId: 's1', providerId: 'anthropic', memberKey: 'device:studio:a' },
      ]);
    } finally {
      reporter.dispose();
    }
  });

  it('retries a failed release for one owner at the retry interval while another owner still runs', async () => {
    const { reporter, running, send } = setup();
    try {
      running.add('s1');
      running.add('s3');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(2);

      running.delete('s1');
      send.mockRejectedValueOnce(new Error('mini-offline'));
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(3);
      expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), []);

      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_RETRY_MS);
      expect(send).toHaveBeenCalledTimes(4);
      expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), []);
    } finally {
      reporter.dispose();
    }
  });

  it('keeps retry backoff across unrelated notifications and immediately sends changed owner state', async () => {
    const { reporter, running, send } = setup();
    try {
      running.add('s1');
      send.mockRejectedValueOnce(new Error('offline'));
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_000);
      reporter.notify('unrelated-local');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_RETRY_MS - 3_000);
      expect(send).toHaveBeenCalledTimes(2);

      send.mockRejectedValueOnce(new Error('offline-again'));
      running.add('s2');
      reporter.notify('s2');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(3);

      running.clear();
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(4);
      expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), []);

      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_RETRY_MS * 2);
      expect(send).toHaveBeenCalledTimes(4);
    } finally {
      reporter.dispose();
    }
  });

  it('ignores a late rejection from a superseded report so newer acknowledged state is preserved', async () => {
    const { reporter, running, send } = setup();
    let rejectFirst!: (error: Error) => void;
    let settled = false;
    try {
      send.mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => {
        rejectFirst = (error) => {
          settled = true;
          reject(error);
        };
      }));
      running.add('s1');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(1);

      running.clear();
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith('mini', expect.any(Number), []);

      rejectFirst(new Error('stale-timeout'));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_RETRY_MS * 2);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      if (!settled) rejectFirst?.(new Error('cleanup'));
      reporter.dispose();
    }
  });

  it('keeps sequence numbers strictly increasing when the clock steps backward', async () => {
    const bindings: Record<string, ProviderGroupBinding> = {
      s1: { providerId: 'anthropic', memberKey: 'device:studio:a', groupDeviceId: 'mini', at: 1 },
      s2: { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini', at: 1 },
    };
    const running = new Set<string>();
    const send = vi.fn(async (_owner: string, _seq: number, _entries: unknown[]) => undefined);
    let now = 10_000;
    const reporter = createProviderGroupLeaseReporter({
      listRemoteBindings: () => bindings,
      isTurnRunning: (id) => running.has(id),
      send,
      now: () => now,
      log: { warn: vi.fn() },
    });
    try {
      running.add('s1');
      reporter.notify('s1');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      now = 5_000;
      running.add('s2');
      reporter.notify('s2');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
      const seqs = send.mock.calls.map((call) => call[1] as number);
      expect(seqs).toHaveLength(2);
      expect(seqs[1]).toBeGreaterThan(seqs[0]);
    } finally {
      reporter.dispose();
    }
  });

  it('cancels pending retry timers on dispose', async () => {
    const { reporter, running, send } = setup();
    running.add('s1');
    send.mockRejectedValueOnce(new Error('offline'));
    reporter.notify('s1');
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);

    reporter.dispose();
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_LEASE_RETRY_MS * 2);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
