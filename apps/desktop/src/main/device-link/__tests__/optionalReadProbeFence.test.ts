/**
 * 测试价值
 * - 生产入口与可观察结果：经由两套真实 preload `createRemoteReadBridge`（模拟主窗口与分离侧栏/副窗）+
 *   真实主进程 `createOptionalReadProbeFence` 围栏，验证跨窗口 `closeLink` 时另一窗口排队中的可选读跟随者
 *   绝不会跨越 `openLinkCloseEpochs` 重开已关闭链路，且即便 `PEER_LINK_CLOSED` 广播在 IPC 管道上晚于
 *   leader 回包到达，主进程 closeEpoch 围栏仍会权威拦截。
 * - Bug／规则依据：跨窗口断开竞态（窗口 A 调用 `closeLink` 递增 `openLinkCloseEpochs`，窗口 B 的单飞跟随者
 *   在 leader 结算后发送 IPC 捕获新代次），违反 `device-link/index.ts` 不变量 6（显式断开后不得重建链路）。
 * - 现有覆盖缺口：单实例 `remoteReadBridge.test.ts` 仅验证同窗口取消，未覆盖双窗口共享主进程 `openLinkCloseEpochs`
 *   及 `PEER_LINK_CLOSED` 延迟于 leader 回包的极端管道交错。
 * - 最小失败输入：窗口 B 对未证实 `local-db:history:query` 发起 2 条并发读，窗口 A 随后调用 `closeLink`；
 *   修复前窗口 B 跟随者在 epoch 1 发送并成功（发送代次 `[0, 1]`），修复后仅 `[0]`。
 * - tier：unit（纯内存 `EventEmitter` + 真实生产 `createOptionalReadProbeFence` / `createRemoteReadBridge`）。
 * - 实测耗时：0.62s（`pnpm --dir apps/desktop exec vitest run src/main/device-link/__tests__/optionalReadProbeFence.test.ts`）
 */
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

    // Fresh post-close concurrent reads from Window B work normally at epoch 1.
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

      // Leader settles at epoch 0 right before Window A closes the link, while PEER_LINK_CLOSED is still in flight to B.
      if (leaderOutcome === 'resolve') {
        pendingLeader.resolve({ tag: 'race-leader', epoch: 0 });
      } else {
        pendingLeader.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
      }

      // Window A closes the link synchronously -> Main bumps closeEpoch 0 -> 1 (PEER_LINK_CLOSED delayed to B).
      await h.bridgeA.closeLink('peer-race');

      if (leaderOutcome === 'resolve') {
        await expect(bLeader).resolves.toEqual({ tag: 'race-leader', epoch: 0 });
      } else {
        await expect(bLeader).rejects.toThrow('[DEVICE_LINK_TIMEOUT]');
      }

      // Even though B never received PEER_LINK_CLOSED yet, Main's optional-read probe fence blocks B's follower
      // before remote execution is ever invoked -> zero sends at epoch 1!
      await expect(bFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
      expect(h.sentEpochs).toEqual([0]);

      // Delivering the delayed PEER_LINK_CLOSED cleans B's state; subsequent post-close calls succeed at epoch 1.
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

    // After clearWindow + epoch bump, a stray followToken from that window is rejected fail-closed.
    epoch = 1;
    expect(() =>
      fence.admit(42, 'peer-z', { optionalReadProbe: { followToken: 'w42:1' } }),
    ).toThrow('[DEVICE_LINK_NOT_CONNECTED]');
  });
});
