import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_LINK_INVOKE, DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc';
import { createRemoteReadBridge } from '../../../preload/remoteReadBridge';
import { createOptionalReadProbeFence } from '../optionalReadProbeFence';

const HISTORY_CHANNEL = 'local-db:history:query';

function createTwoWindowHarness(options?: { delayPeerLinkClosedToB?: boolean }) {
  const windowAEvents = new EventEmitter();
  const windowBEvents = new EventEmitter();
  const epochs = new Map<string, number>();
  const delayedPushesForB: Array<{ channel: string; payload: unknown }> = [];
  const fence = createOptionalReadProbeFence((deviceId) => epochs.get(deviceId) ?? 0);

  const sentEpochs: number[] = [];
  const pendingInvokes = new Map<
    string,
    {
      epoch: number;
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
    }
  >();

  const broadcast = (channel: string, payload: unknown) => {
    windowAEvents.emit(channel, {}, payload);
    if (options?.delayPeerLinkClosedToB && channel === DEVICE_LINK_PUSH.PEER_LINK_CLOSED) {
      delayedPushesForB.push({ channel, payload });
      return;
    }
    windowBEvents.emit(channel, {}, payload);
  };

  const mainInvoke = vi.fn(
    async (
      windowKey: number,
      deviceId: string,
      args: unknown[],
      scheduling?: unknown,
    ) => {
      const admission = fence.admit(windowKey, deviceId, scheduling);
      try {
        if (
          admission.capturedCloseEpoch !== undefined &&
          (epochs.get(deviceId) ?? 0) !== admission.capturedCloseEpoch
        ) {
          throw new Error('[DEVICE_LINK_NOT_CONNECTED] link closed while waiting for capability probe');
        }
        const epoch = epochs.get(deviceId) ?? 0;
        sentEpochs.push(epoch);
        const tag = String(args[0] ?? '');
        if (tag.startsWith('hold:')) {
          return await new Promise<unknown>((resolve, reject) => {
            pendingInvokes.set(tag, { epoch, resolve, reject });
          });
        }
        return { tag, epoch };
      } finally {
        admission.release?.();
      }
    },
  );

  const mainCloseLink = (deviceId: string, closeToken?: string) => {
    const next = (epochs.get(deviceId) ?? 0) + 1;
    epochs.set(deviceId, next);
    broadcast(
      DEVICE_LINK_PUSH.PEER_LINK_CLOSED,
      { deviceId, closeEpoch: next, ...(closeToken && { closeToken }) },
    );
    for (const [key, pending] of [...pendingInvokes.entries()]) {
      if (pending.epoch !== next) {
        pendingInvokes.delete(key);
        pending.reject(new Error('[DEVICE_LINK_NOT_CONNECTED] link closed while waiting to reconnect'));
      }
    }
    return { ok: true as const, closeEpoch: next };
  };

  const makeBridge = (windowKey: number, events: EventEmitter) =>
    createRemoteReadBridge({
      invoke: async (method: string, payload: Record<string, unknown>) => {
        if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) {
          return mainCloseLink(String(payload.deviceId), typeof payload.closeToken === 'string' ? payload.closeToken : undefined);
        }
        if (method === DEVICE_LINK_INVOKE.INVOKE) {
          return mainInvoke(windowKey, String(payload.deviceId), (payload.args as unknown[]) ?? [], payload.scheduling);
        }
        return { ok: true };
      },
      on: events.on.bind(events),
    });

  const bridgeA = makeBridge(1, windowAEvents);
  const bridgeB = makeBridge(2, windowBEvents);

  const flushDelayedPushesForB = () => {
    for (const item of delayedPushesForB.splice(0)) {
      windowBEvents.emit(item.channel, {}, item.payload);
    }
  };

  return {
    bridgeA,
    bridgeB,
    epochs,
    fence,
    mainInvoke,
    sentEpochs,
    pendingInvokes,
    flushDelayedPushesForB,
  };
}

describe('multi-window optional read probe closeEpoch fencing', () => {
  it('blocks Window B queued follower when Window A closes the link (cross-window closeLink P1)', async () => {
    const h = createTwoWindowHarness();

    const bLeader = h.bridgeB.invoke('peer-1', HISTORY_CHANNEL, ['hold:b1']);
    const bFollower = h.bridgeB.invoke('peer-1', HISTORY_CHANNEL, ['b2']);
    expect(h.sentEpochs).toEqual([0]);

    await h.bridgeA.closeLink('peer-1');

    await expect(bLeader).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    await expect(bFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(h.sentEpochs).toEqual([0]);

    const fresh1 = h.bridgeB.invoke('peer-1', HISTORY_CHANNEL, ['fresh-1']);
    const fresh2 = h.bridgeB.invoke('peer-1', HISTORY_CHANNEL, ['fresh-2']);
    await expect(fresh1).resolves.toEqual({ tag: 'fresh-1', epoch: 1 });
    await expect(fresh2).resolves.toEqual({ tag: 'fresh-2', epoch: 1 });
    expect(h.sentEpochs).toEqual([0, 1, 1]);
  });

  it.each(['resolve', 'transient-timeout'] as const)(
    'rejects Window B follower at Main closeEpoch fence even when PEER_LINK_CLOSED arrives after leader %s',
    async (leaderOutcome) => {
      const h = createTwoWindowHarness({ delayPeerLinkClosedToB: true });

      const bLeader = h.bridgeB.invoke('peer-race', HISTORY_CHANNEL, ['hold:race-leader']);
      const bFollower = h.bridgeB.invoke('peer-race', HISTORY_CHANNEL, ['race-follower']);
      expect(h.sentEpochs).toEqual([0]);

      const pendingLeader = h.pendingInvokes.get('hold:race-leader')!;
      h.pendingInvokes.delete('hold:race-leader');

      if (leaderOutcome === 'resolve') {
        pendingLeader.resolve({ tag: 'race-leader', epoch: 0 });
      } else {
        pendingLeader.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
      }

      await h.bridgeA.closeLink('peer-race');

      if (leaderOutcome === 'resolve') {
        await expect(bLeader).resolves.toEqual({ tag: 'race-leader', epoch: 0 });
      } else {
        await expect(bLeader).rejects.toThrow('[DEVICE_LINK_TIMEOUT]');
      }

      await expect(bFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
      expect(h.sentEpochs).toEqual([0]);

      h.flushDelayedPushesForB();
      await expect(h.bridgeB.invoke('peer-race', HISTORY_CHANNEL, ['post-close'])).resolves.toEqual({
        tag: 'post-close',
        epoch: 1,
      });
      expect(h.sentEpochs).toEqual([0, 1]);
    },
  );

  it('drops tracked probe entries when a window is destroyed and does not resurrect them on late release', () => {
    let epoch = 0;
    const fence = createOptionalReadProbeFence(() => epoch);
    const leader = fence.admit(42, 'peer-z', { optionalReadProbe: { token: 'w42:1' } });
    fence.clearWindow(42);
    leader.release?.();

    epoch = 1;
    expect(() =>
      fence.admit(42, 'peer-z', { optionalReadProbe: { followToken: 'w42:1' } }),
    ).toThrow('[DEVICE_LINK_NOT_CONNECTED]');
  });
});
