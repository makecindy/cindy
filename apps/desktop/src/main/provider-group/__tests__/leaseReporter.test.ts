import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderGroupBinding } from '../bindings.desktop';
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
  const reporter = createProviderGroupLeaseReporter({
    listRemoteBindings: () => bindings,
    isTurnRunning: (id) => running.has(id),
    send,
    now: () => Date.now(),
    log: { warn: vi.fn() },
  });
  return { reporter, running, send, bindings };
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
