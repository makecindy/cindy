import { describe, expect, it, vi } from 'vitest';

import * as botRuntime from '../shared/botImConnectionRuntime';
import { createSerializedConnectionLifecycle } from '../connectionLifecycle';

vi.mock('../../localDb/ipc/bots', () => ({ archiveBotChannelLanes: vi.fn() }));
vi.mock('../../localDb/client/current', () => ({ getDbClient: vi.fn() }));
vi.mock('../ownerScopedStorage', () => ({ ownerScopedImSecrets: {} }));
vi.mock('../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: {}, BrowserWindow: { getAllWindows: () => [] } }));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('serialized IM connection lifecycle', () => {
  it('waits for an in-flight start before stopping the connection', async () => {
    const starting = deferred();
    const events: string[] = [];
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection: async () => {
        events.push('start:begin');
        await starting.promise;
        events.push('start:end');
      },
      stopConnection: async () => {
        events.push('stop');
      },
      onStartError: vi.fn(),
    });

    lifecycle.start();
    await vi.waitFor(() => expect(events).toEqual(['start:begin']));
    const stopping = lifecycle.stop();

    starting.resolve();
    await stopping;

    expect(events).toEqual(['start:begin', 'start:end', 'stop']);
    expect(lifecycle.isStarted()).toBe(false);
  });

  it('still closes the transport after pre-stop cleanup fails', async () => {
    const failure = new Error('cleanup failed');
    const events: string[] = [];
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection: async () => undefined,
      beforeStopConnection: async () => { events.push('cleanup'); throw failure; },
      stopConnection: async () => { events.push('stop'); },
      onStartError: vi.fn(),
    });
    lifecycle.start();
    await expect(lifecycle.stop('logout')).rejects.toBe(failure);
    expect(events).toEqual(['cleanup', 'stop']);
    expect(lifecycle.isStarted()).toBe(false);
  });

  it('is idempotent within one login and reconnects after logout', async () => {
    const startConnection = vi.fn(async () => undefined);
    const stopConnection = vi.fn(async () => undefined);
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection,
      stopConnection,
      onStartError: vi.fn(),
    });

    lifecycle.start();
    lifecycle.start();
    await vi.waitFor(() => expect(startConnection).toHaveBeenCalledTimes(1));
    await lifecycle.stop();
    await lifecycle.stop();
    lifecycle.start();
    await vi.waitFor(() => expect(startConnection).toHaveBeenCalledTimes(2));
    await lifecycle.stop();

    expect(startConnection).toHaveBeenCalledTimes(2);
    expect(stopConnection).toHaveBeenCalledTimes(2);
  });

  it('forwards the stop reason to the serialized connection teardown', async () => {
    const stopConnection = vi.fn(async (_reason?: string) => undefined);
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection: vi.fn(async () => undefined),
      stopConnection,
      onStartError: vi.fn(),
    });

    lifecycle.start();
    await vi.waitFor(() => expect(lifecycle.isStarted()).toBe(true));
    await lifecycle.stop('quit');

    expect(stopConnection).toHaveBeenCalledWith('quit');
  });

  it('cancels a queued start when logout wins the race', async () => {
    const startConnection = vi.fn(async () => undefined);
    const stopConnection = vi.fn(async () => undefined);
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection,
      stopConnection,
      onStartError: vi.fn(),
    });

    lifecycle.start();
    await lifecycle.stop();

    expect(startConnection).not.toHaveBeenCalled();
    expect(stopConnection).toHaveBeenCalledOnce();
    expect(lifecycle.isStarted()).toBe(false);
  });

  it('keeps an unconfirmed transport shutdown pending for the handover caller', async () => {
    const closing = deferred();
    const stopConnection = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('socket still active'))
      .mockImplementationOnce(() => closing.promise);
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection: async () => {}, stopConnection, onStartError: vi.fn(),
    });
    lifecycle.start();
    await expect(lifecycle.stop('quit')).rejects.toThrow('socket still active');
    let confirmed = false;
    const retry = lifecycle.stop('profile-handover').then(() => { confirmed = true; });
    await vi.waitFor(() => expect(stopConnection).toHaveBeenCalledTimes(2));
    expect(confirmed).toBe(false);
    closing.resolve();
    await retry;
    expect(confirmed).toBe(true);
  });

  it('recovers after a failed start without poisoning later operations', async () => {
    const startError = new Error('connect failed');
    const startConnection = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(startError)
      .mockResolvedValueOnce(undefined);
    const onStartError = vi.fn();
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection,
      stopConnection: vi.fn(async () => undefined),
      onStartError,
    });

    lifecycle.start();
    await vi.waitFor(() => expect(onStartError).toHaveBeenCalledWith(startError));
    expect(lifecycle.isStarted()).toBe(false);

    lifecycle.start();
    await vi.waitFor(() => expect(startConnection).toHaveBeenCalledTimes(2));
    await lifecycle.stop();
    expect(startConnection).toHaveBeenCalledTimes(2);
  });

  it('serializes account-scoped operations and cancels queued work on logout', async () => {
    const starting = deferred();
    const operation = vi.fn(async () => 'connected' as const);
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection: async () => starting.promise,
      stopConnection: vi.fn(async () => undefined),
      onStartError: vi.fn(),
    });

    lifecycle.start();
    const reconnecting = lifecycle.runWhileStarted(operation);
    const stopping = lifecycle.stop();
    starting.resolve();

    await expect(reconnecting).rejects.toThrow('[IM_NOT_READY]');
    await stopping;
    expect(operation).not.toHaveBeenCalled();
  });

  it('waits for an in-flight account operation before stopping its transport', async () => {
    const operationGate = deferred();
    const events: string[] = [];
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection: async () => {
        events.push('start');
      },
      stopConnection: async () => {
        events.push('stop');
      },
      onStartError: vi.fn(),
    });

    lifecycle.start();
    await vi.waitFor(() => expect(events).toEqual(['start']));
    const saving = lifecycle.runWhileStarted(async () => {
      events.push('save:begin');
      await operationGate.promise;
      events.push('save:end');
    });
    await vi.waitFor(() => expect(events).toContain('save:begin'));

    const stopping = lifecycle.stop();
    expect(events).toEqual(['start', 'save:begin']);

    operationGate.resolve();
    await saving;
    await stopping;

    expect(events).toEqual(['start', 'save:begin', 'save:end', 'stop']);
  });
});

it('freezes new bot starts and rejects queued connection adds when the profile retires', async () => {
  const queued = botRuntime.addBotImConnection({ botId: 'fixture', channel: 'telegram', token: 'fixture', ownerUserId: '1' });
  const drain = botRuntime.beginBotImRetirement();
  await expect(queued).rejects.toThrow('IM_RETIRED');
  await drain;
  await expect(botRuntime.startBotImConnections()).rejects.toThrow('IM_RETIRED');
});
