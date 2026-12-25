import { describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, providerShareHostPeer, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import {
  BREAKER_FAILURE_THRESHOLD,
  BREAKER_PROBE_BACKOFF_BASE_MS,
} from '@cindy/maker-shared/device-responsiveness';
import {
  DEVICE_RESPONSIVENESS_PROBE_CHANNEL,
  OPEN_LINK_OBSERVATION_CHANNEL,
  PEER_ACTIVE_DELIVERY_PATIENCE_MS,
  classifyDeviceSendFailure,
  classifyDeviceSendSuccess,
  createResponsivenessTracker,
  isDeviceResponsivenessProbeEligible,
  isProviderShareHostProbeEligible,
} from '../responsivenessTracker';

const DEV = 'device-under-test';
const OTHER_DEV = 'other-device';

function timeoutError(): DeviceLinkError {
  return new DeviceLinkError('INVOKE_TIMEOUT', 'no invoke-result within 12000ms');
}

function heldByPeerError(): DeviceLinkError {
  const error = new DeviceLinkError('BACKPRESSURE', 'request expired before socket write within 10000ms');
  error.inFlight = false;
  error.awaitingPeerAckMs = 30_000;
  return error;
}

function harness(overrides?: {
  probeInvoke?: ReturnType<typeof vi.fn>;
  isProbeEligible?: () => boolean;
  confirmRelayForTimeout?: (deviceId: string) => boolean;
  isPeerDeliveringTraffic?: (deviceId: string, elapsedMs: number) => boolean;
  canUpgradeLink?: (deviceId: string) => boolean;
  recoverLink?: ReturnType<typeof vi.fn>;
}) {
  let at = 1_000_000;
  const probeInvoke = overrides?.probeInvoke ?? vi.fn(async () => [{ id: 's1' }]);
  const onUnresponsiveChanged = vi.fn();
  const tracker = createResponsivenessTracker({
    probeInvoke,
    onUnresponsiveChanged,
    isProbeEligible: overrides?.isProbeEligible ?? (() => true),
    recoverLink: overrides?.recoverLink,
    confirmRelayForTimeout: overrides?.confirmRelayForTimeout,
    isPeerDeliveringTraffic: overrides?.isPeerDeliveringTraffic,
    canUpgradeLink: overrides?.canUpgradeLink,
    now: () => at,
  });
  return {
    tracker,
    probeInvoke,
    onUnresponsiveChanged,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

async function openBreaker(
  h: ReturnType<typeof harness>,
  deviceId = DEV,
): Promise<void> {
  for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
    await expect(
      h.tracker.guardInvoke(deviceId, 'local-db:sessions:list', () =>
        Promise.reject(timeoutError()),
      ),
    ).rejects.toThrow('no invoke-result');
    h.advance(1_100);
  }
  expect(h.tracker.isUnresponsive(deviceId)).toBe(true);
}

describe('responsivenessTracker', () => {
  it.each(['group-owner', 'executor-m'])('probes the actual scoped Agent service for %s without reading its task database', async device => {
    const target = providerShareHostPeer('shared', device);
    const h = harness(); await openBreaker(h, target);
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS); h.tracker.probeTick();
    await Promise.resolve(); await Promise.resolve();
    expect(h.probeInvoke).toHaveBeenCalledWith(target, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }]);
    expect(h.tracker.isUnresponsive(target)).toBe(false);
  });
  it('does not open peer breakers or reopen links during an unconfirmed shared outage', async () => {
    const confirmRelayForTimeout = vi.fn(() => false);
    const recoverLink = vi.fn(async () => {});
    const h = harness({ confirmRelayForTimeout, recoverLink });
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
      for (const peer of [DEV, OTHER_DEV])
        await expect(h.tracker.guardInvoke(peer, 'local-db:sessions:list', async () => { throw timeoutError(); }))
          .rejects.toThrow('no invoke-result');
      h.advance(1100);
    }
    expect(h.tracker.getUnresponsiveDeviceIds()).toEqual([]);
    expect(recoverLink).not.toHaveBeenCalled();
    confirmRelayForTimeout.mockReturnValue(true);
    await openBreaker(h);
    expect(h.tracker.isUnresponsive(DEV)).toBe(true);
    expect(h.tracker.isUnresponsive(OTHER_DEV)).toBe(false);
  });
  it('local socket queue expiry neither opens the peer circuit nor starts link recovery', async () => {
    const recoverLink = vi.fn(async () => undefined);
    const h = harness({ recoverLink });
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD + 2; i++) {
      await expect(h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () =>
        Promise.reject(new DeviceLinkError('BACKPRESSURE', 'request expired before socket write')),
      )).rejects.toMatchObject({ code: 'BACKPRESSURE' });
      h.advance(1_100);
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
    expect(recoverLink).not.toHaveBeenCalled();
    await expect(h.tracker.guardInvoke(OTHER_DEV, 'local-db:sessions:list', async () => ['healthy']))
      .resolves.toEqual(['healthy']);
  });

  it('requests held back by an unacknowledging peer open its circuit even while it keeps pushing', async () => {
    const h = harness({ isPeerDeliveringTraffic: () => true, probeInvoke: vi.fn(async () => { throw heldByPeerError(); }) });
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
      expect(h.tracker.isUnresponsive(DEV)).toBe(false);
      await expect(h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () => Promise.reject(heldByPeerError())))
        .rejects.toMatchObject({ code: 'BACKPRESSURE' });
      h.advance(10_000);
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(true);
    expect(h.tracker.isUnresponsive(OTHER_DEV)).toBe(false);
    await h.tracker.probeDevice(DEV);
    expect(h.probeInvoke).toHaveBeenCalledTimes(1);
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    await h.tracker.probeDevice(DEV);
    expect(h.probeInvoke).toHaveBeenCalledTimes(1);
  });

  it('does not count a request held back by the peer while the relay itself is unconfirmed', async () => {
    const h = harness({ confirmRelayForTimeout: () => false });
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD + 1; i++) {
      await expect(h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () => Promise.reject(heldByPeerError()))).rejects.toThrow();
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
  });

  it('probes as soon as the peer acknowledges again, at most once per interval after a failure', async () => {
    const probeInvoke = vi.fn<() => Promise<unknown>>(async () => { throw timeoutError(); });
    const h = harness({ probeInvoke });
    h.tracker.notePeerSendProgress(DEV);
    await openBreaker(h);
    expect(probeInvoke).not.toHaveBeenCalled();
    h.tracker.notePeerSendProgress(DEV);
    h.tracker.notePeerSendProgress(DEV);
    expect(probeInvoke).toHaveBeenCalledTimes(1);
    h.advance(30_000);
    await h.tracker.probeDevice(DEV);
    h.advance(9_999);
    h.tracker.notePeerSendProgress(DEV);
    expect(probeInvoke).toHaveBeenCalledTimes(1);
    probeInvoke.mockResolvedValueOnce([]);
    h.advance(1);
    h.tracker.notePeerSendProgress(DEV);
    expect(probeInvoke).toHaveBeenCalledTimes(2);
    await h.tracker.probeDevice(DEV);
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
  });

  it('send progress cannot restart a probe that keeps failing locally more than once per interval', async () => {
    const probeInvoke = vi.fn<() => Promise<unknown>>(async () => { throw new DeviceLinkError('BACKPRESSURE', 'local queue full'); });
    const h = harness({ probeInvoke });
    await openBreaker(h);
    for (let i = 0; i < 20; i++) {
      h.tracker.notePeerSendProgress(DEV);
      h.tracker.probeTick();
      await new Promise<void>((resolve) => setImmediate(resolve));
      h.advance(400);
    }
    expect(probeInvoke.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('keeps the interval on regular ticks after a prompt probe fails locally', async () => {
    const probeInvoke = vi.fn<() => Promise<unknown>>(async () => { throw new DeviceLinkError('BACKPRESSURE', 'local queue full'); });
    const h = harness({ probeInvoke });
    await openBreaker(h);
    h.tracker.notePeerSendProgress(DEV);
    for (let i = 0; i < 9; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      h.advance(1_000);
      h.tracker.probeTick();
    }
    expect(probeInvoke).toHaveBeenCalledTimes(1);
    h.advance(1_000);
    h.tracker.probeTick();
    expect(probeInvoke).toHaveBeenCalledTimes(2);
  });

  it('keeps backing off when the peer only accepts the recovery handshake without acknowledging', async () => {
    const probeInvoke = vi.fn<() => Promise<unknown>>(async () => { throw timeoutError(); });
    let noteProgress = (): void => {};
    const recoverLink = vi.fn(async () => { await Promise.resolve(); noteProgress(); });
    const h = harness({ probeInvoke, recoverLink });
    noteProgress = () => h.tracker.notePeerSendProgress(DEV);
    await openBreaker(h);
    for (let i = 0; i < 120; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      h.advance(5_000);
      h.tracker.probeTick();
    }
    expect(recoverLink.mock.calls.length).toBeGreaterThan(3);
    expect(probeInvoke.mock.calls.length).toBeLessThanOrEqual(7);
  });

  it('remembers a single acknowledgement that arrives during the interval and probes once it ends', async () => {
    const probeInvoke = vi.fn<() => Promise<unknown>>(async () => { throw timeoutError(); });
    const h = harness({ probeInvoke });
    await openBreaker(h);
    for (let i = 0; i < 3; i++) {
      h.advance(BREAKER_PROBE_BACKOFF_BASE_MS * 2 ** i);
      await h.tracker.probeDevice(DEV);
    }
    expect(probeInvoke).toHaveBeenCalledTimes(3);
    h.advance(5_000);
    h.tracker.notePeerSendProgress(DEV);
    h.tracker.probeTick();
    expect(probeInvoke).toHaveBeenCalledTimes(3);
    probeInvoke.mockResolvedValueOnce([]);
    h.advance(5_000);
    h.tracker.probeTick();
    expect(probeInvoke).toHaveBeenCalledTimes(4);
    await h.tracker.probeDevice(DEV);
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
  });

  it('late probe timeout cannot recover a newly opened lifecycle', async () => {
    const recoverLink = vi.fn(async () => {});
    const h = harness({ recoverLink });
    await openBreaker(h);
    let reject!: (err: Error) => void;
    h.probeInvoke.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    h.tracker.probeTick();
    h.tracker.clearDevice(DEV);
    await openBreaker(h);
    recoverLink.mockClear();
    reject(timeoutError());
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(recoverLink).not.toHaveBeenCalled();
    expect(h.tracker.isUnresponsive(DEV)).toBe(true);
  });

  it('clearing one failed peer does not signal recovery or disturb a healthy peer', async () => {
    const h = harness();
    await openBreaker(h);
    h.tracker.clearDevice(DEV);
    expect(h.onUnresponsiveChanged).toHaveBeenLastCalledWith(DEV, false, false);
    await expect(h.tracker.guardInvoke(OTHER_DEV, 'local-db:sessions:list', async () => ['healthy']))
      .resolves.toEqual(['healthy']);
  });

  it.each(['clearDevice', 'resetAll'] as const)('late business timeout after %s cannot restart recovery', async (action) => {
    const recoverLink = vi.fn(async () => {});
    const h = harness({ recoverLink });
    let reject!: (err: Error) => void;
    const request = h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () =>
      new Promise((_resolve, fail) => { reject = fail; }));
    if (action === 'clearDevice') h.tracker.clearDevice(DEV);
    else h.tracker.resetAll();
    reject(timeoutError());
    await expect(request).rejects.toThrow();
    expect(recoverLink).not.toHaveBeenCalled();
  });
  it('重连清空 presence 后 unknown 仍允许单飞探测,明确 false 与其它硬门继续阻止', () => {
    const base = {
      relayOnline: true,
      ownsRelay: true,
      revoked: false,
      locallyDisabled: false,
    };

    expect(isDeviceResponsivenessProbeEligible({
      ...base,
      presenceAvailable: undefined,
    })).toBe(true);
    expect(isDeviceResponsivenessProbeEligible({
      ...base,
      presenceAvailable: true,
    })).toBe(true);
    expect(isDeviceResponsivenessProbeEligible({
      ...base,
      presenceAvailable: false,
    })).toBe(false);
    expect(isDeviceResponsivenessProbeEligible({
      ...base,
      presenceAvailable: undefined,
      relayOnline: false,
    })).toBe(false);
    expect(isDeviceResponsivenessProbeEligible({
      ...base,
      presenceAvailable: undefined,
      ownsRelay: false,
    })).toBe(false);
    expect(isDeviceResponsivenessProbeEligible({
      ...base,
      presenceAvailable: undefined,
      revoked: true,
    })).toBe(false);
    expect(isDeviceResponsivenessProbeEligible({
      ...base,
      presenceAvailable: undefined,
      locallyDisabled: true,
    })).toBe(false);
  });

  it('成功请求直通,不改变状态', async () => {
    const h = harness();
    await expect(
      h.tracker.guardInvoke(DEV, 'local-db:sessions:list', async () => 'result'),
    ).resolves.toBe('result');
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
    expect(h.onUnresponsiveChanged).not.toHaveBeenCalled();
  });

  it('连续超时达到阈值 → open,通知 UI,后续请求快速失败且不再上管道', async () => {
    const h = harness();
    await openBreaker(h);
    expect(h.onUnresponsiveChanged).toHaveBeenCalledWith(DEV, true, false);
    expect(h.tracker.getUnresponsiveDeviceIds()).toEqual([DEV]);

    const run = vi.fn(async () => 'never');
    await expect(h.tracker.guardInvoke(DEV, 'local-db:sessions:list', run)).rejects.toThrow(
      'unresponsive',
    );
    expect(run).not.toHaveBeenCalled();
  });

  it('非超时失败(NOT_CONNECTED 等)不定论,不累计熔断', async () => {
    const h = harness();
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD + 1; i++) {
      await expect(
        h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () =>
          Promise.reject(new DeviceLinkError('NOT_CONNECTED', 'relay connection lost')),
        ),
      ).rejects.toThrow('relay connection lost');
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
  });

  it('首次业务超时触发一次 peer link 重开,并对并发超时去重', async () => {
    const recoverLink = vi.fn(() => new Promise<void>(() => {}));
    const h = harness({ recoverLink });
    for (let i = 0; i < 2; i++) {
      await expect(
        h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () => Promise.reject(timeoutError())),
      ).rejects.toThrow();
    }
    expect(recoverLink).toHaveBeenCalledTimes(1);
    expect(recoverLink).toHaveBeenCalledWith(DEV);
  });

  it('同一设备的独立并发超时分别计数,避免吞掉独立故障', async () => {
    const h = harness();
    const requests = Array.from({ length: BREAKER_FAILURE_THRESHOLD }, () =>
      h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () => Promise.reject(timeoutError())),
    );
    await expect(Promise.all(requests)).rejects.toThrow('no invoke-result');
    expect(h.tracker.isUnresponsive(DEV)).toBe(true);
  });

  it('启动只读 fan-out 同批超时只计一次,跨批次仍按独立故障熔断', async () => {
    const h = harness();
    const channels = [
      'maker:get-capabilities',
      'maker:get-capabilities',
      'maker:get-capabilities',
      'maker:provider:list',
      'maker:git-safety:get',
      'maker:list-agent-skills',
      'maker:scan-at-resources',
    ];
    const timeoutBatch = async (): Promise<void> => {
      const results = await Promise.allSettled(
        channels.map((channel) =>
          h.tracker.guardInvoke(DEV, channel, () => Promise.reject(timeoutError())),
        ),
      );
      expect(results.every((result) => result.status === 'rejected')).toBe(true);
    };

    await timeoutBatch();
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);

    h.advance(250);
    await timeoutBatch();
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);

    h.advance(250);
    await timeoutBatch();
    expect(h.tracker.isUnresponsive(DEV)).toBe(true);
  });

  it('探测窗口未到 / 前置条件不满足时 probeTick 不发探测;窗口到且合格才单飞', async () => {
    let eligible = false;
    const h = harness({ isProbeEligible: () => eligible });
    await openBreaker(h);

    h.tracker.probeTick();
    expect(h.probeInvoke).not.toHaveBeenCalled();

    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    const run = vi.fn(async () => 'business-result');
    await expect(h.tracker.guardInvoke(DEV, 'maker:send', run)).rejects.toThrow('unresponsive');
    expect(run).not.toHaveBeenCalled();
    h.tracker.probeTick();
    expect(h.probeInvoke).not.toHaveBeenCalled();

    eligible = true;
    let resolveProbe!: (v: unknown) => void;
    h.probeInvoke.mockImplementationOnce(
      () => new Promise((res) => {
        resolveProbe = res;
      }),
    );
    h.tracker.probeTick();
    expect(h.probeInvoke).toHaveBeenCalledTimes(1);
    expect(h.probeInvoke).toHaveBeenCalledWith(
      DEV,
      DEVICE_RESPONSIVENESS_PROBE_CHANNEL,
      [1, 'all', { includePinned: false }],
    );
    h.tracker.probeTick();
    expect(h.probeInvoke).toHaveBeenCalledTimes(1);

    resolveProbe([]);
    await vi.waitFor(() => {
      expect(h.tracker.isUnresponsive(DEV)).toBe(false);
    });
    expect(h.onUnresponsiveChanged).toHaveBeenLastCalledWith(DEV, false, true);
  });

  it('熔断已 open 时 relay 换代把 presence 从 false 清为 unknown,下一拍恢复单飞探测', async () => {
    let presenceAvailable: boolean | undefined = false;
    const h = harness({
      isProbeEligible: () => isDeviceResponsivenessProbeEligible({
        relayOnline: true,
        ownsRelay: true,
        presenceAvailable,
        revoked: false,
        locallyDisabled: false,
      }),
    });
    await openBreaker(h);
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);

    h.tracker.probeTick();
    expect(h.probeInvoke).not.toHaveBeenCalled();

    presenceAvailable = undefined;
    h.tracker.probeTick();
    await vi.waitFor(() => expect(h.probeInvoke).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.tracker.isUnresponsive(DEV)).toBe(false));
  });

  it('探测超时 → 保持 open 并加深退避(下个基础窗口不再探测)', async () => {
    const h = harness();
    await openBreaker(h);
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    h.probeInvoke.mockRejectedValueOnce(timeoutError());
    h.tracker.probeTick();
    await vi.waitFor(() => {
      expect(h.probeInvoke).toHaveBeenCalledTimes(1);
    });
    expect(h.tracker.isUnresponsive(DEV)).toBe(true);

    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    h.tracker.probeTick();
    expect(h.probeInvoke).toHaveBeenCalledTimes(1);
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    h.tracker.probeTick();
    expect(h.probeInvoke).toHaveBeenCalledTimes(2);
  });

  it('探测超时会再次重开该 peer link,不影响其它设备', async () => {
    let resolveInitialRecovery!: () => void;
    const initialRecovery = new Promise<void>((resolve) => {
      resolveInitialRecovery = resolve;
    });
    const recoverLink = vi
      .fn()
      .mockImplementationOnce(() => initialRecovery)
      .mockResolvedValue(undefined);
    const h = harness({ recoverLink });
    await openBreaker(h);
    expect(recoverLink).toHaveBeenCalledTimes(1);
    expect(recoverLink).toHaveBeenCalledWith(DEV);

    await expect(
      h.tracker.guardInvoke(OTHER_DEV, 'local-db:sessions:list', async () => 'other-ok'),
    ).resolves.toBe('other-ok');
    resolveInitialRecovery();
    await initialRecovery;

    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    h.probeInvoke.mockRejectedValueOnce(timeoutError());
    h.tracker.probeTick();
    await vi.waitFor(() => {
      expect(recoverLink).toHaveBeenCalledTimes(2);
    });
    expect(recoverLink).toHaveBeenNthCalledWith(2, DEV);
    expect(h.tracker.isUnresponsive(OTHER_DEV)).toBe(false);
    await expect(
      h.tracker.guardInvoke(OTHER_DEV, 'local-db:sessions:list', async () => 'still-ok'),
    ).resolves.toBe('still-ok');
  });

  it('clearDevice 后晚到的探测超时不再触发 link recovery', async () => {
    let rejectProbe!: (err: unknown) => void;
    const recoverLink = vi.fn(async () => {});
    const h = harness({ recoverLink });
    await openBreaker(h);
    recoverLink.mockClear();

    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    h.probeInvoke.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectProbe = reject;
        }),
    );
    h.tracker.probeTick();
    h.tracker.clearDevice(DEV);
    rejectProbe(timeoutError());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
    expect(recoverLink).not.toHaveBeenCalled();
  });

  it('clearDevice 作废在途请求的晚到超时:清除后旧超时不得重建计数', async () => {
    const h = harness();
    let rejectSlow!: (err: unknown) => void;
    const slow = h.tracker.guardInvoke(
      DEV,
      'local-db:sessions:list',
      () =>
        new Promise((_res, rej) => {
          rejectSlow = rej;
        }),
    );
    h.tracker.clearDevice(DEV);
    rejectSlow(timeoutError());
    await expect(slow).rejects.toThrow('no invoke-result');
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD - 1; i++) {
      await expect(
        h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () => Promise.reject(timeoutError())),
      ).rejects.toThrow();
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
  });

  it('多 peer 隔离:peer A 静默(熔断 open)期间,peer B 的在途请求、新请求与建链零感知', async () => {
    const DEV_B = 'device-bystander';
    const h = harness();
    let resolveB!: (v: unknown) => void;
    const inflightB = h.tracker.guardInvoke(
      DEV_B,
      'local-db:sessions:list',
      () =>
        new Promise((res) => {
          resolveB = res;
        }),
    );
    await openBreaker(h);
    expect(h.tracker.getUnresponsiveDeviceIds()).toEqual([DEV]);

    resolveB('ok');
    await expect(inflightB).resolves.toBe('ok');
    expect(h.tracker.isUnresponsive(DEV_B)).toBe(false);

    const runB = vi.fn(async () => 'fresh');
    await expect(h.tracker.guardInvoke(DEV_B, 'local-db:sessions:list', runB)).resolves.toBe(
      'fresh',
    );
    const openLinkB = vi.fn(async () => 'accepted');
    await expect(
      h.tracker.guardInvoke(DEV_B, OPEN_LINK_OBSERVATION_CHANNEL, openLinkB),
    ).resolves.toBe('accepted');
    expect(runB).toHaveBeenCalledTimes(1);
    expect(openLinkB).toHaveBeenCalledTimes(1);

    expect(h.onUnresponsiveChanged).toHaveBeenCalledWith(DEV, true, false);
    expect(h.onUnresponsiveChanged).not.toHaveBeenCalledWith(DEV_B, expect.anything(), expect.anything());
  });

  it('clearDevice 清理在途 recovery 后允许再次触发恢复', async () => {
    const recoverLink = vi.fn(() => new Promise<void>(() => {}));
    const h = harness({ recoverLink });
    await expect(
      h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () => Promise.reject(timeoutError())),
    ).rejects.toThrow();
    expect(recoverLink).toHaveBeenCalledTimes(1);
    h.tracker.clearDevice(DEV);
    await expect(
      h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () => Promise.reject(timeoutError())),
    ).rejects.toThrow();
    expect(recoverLink).toHaveBeenCalledTimes(2);
  });

  it('resetAll clears all failed peers without claiming recovery', async () => {
    const h = harness();
    await openBreaker(h);
    h.tracker.resetAll();
    expect(h.tracker.getUnresponsiveDeviceIds()).toEqual([]);
    expect(h.onUnresponsiveChanged).toHaveBeenLastCalledWith(DEV, false, false);
  });

  it.each([
    { label: 'active share owner O', peer: providerShareHostPeer('s1', 'owner-o'), share: { status: 'active', hostDeviceId: 'owner-o' }, activeDirect: false, expected: true },
    { label: 'paused share owner O', peer: providerShareHostPeer('s1', 'owner-o'), share: { status: 'paused', hostDeviceId: 'owner-o' }, activeDirect: true, expected: false },
    { label: 'removed share owner O', peer: providerShareHostPeer('s1', 'owner-o'), share: null, activeDirect: true, expected: false },
    { label: 'delegated executor M without active direct task', peer: providerShareHostPeer('s1', 'exec-m'), share: { status: 'active', hostDeviceId: 'owner-o' }, activeDirect: false, expected: false },
    { label: 'delegated executor M with active direct task', peer: providerShareHostPeer('s1', 'exec-m'), share: { status: 'active', hostDeviceId: 'owner-o' }, activeDirect: true, expected: true },
    { label: 'ordinary peer', peer: 'ordinary-device', share: { status: 'active', hostDeviceId: 'ordinary-device' }, activeDirect: true, expected: false },
  ])('isProviderShareHostProbeEligible gates $label -> $expected', ({ peer, share, activeDirect, expected }) => {
    expect(isProviderShareHostProbeEligible(peer, {
      findActiveShare: () => share,
      hasActiveDirectTarget: () => activeDirect,
    })).toBe(expected);
  });

  it('probeDevice recovers a circuit-open delegated executor on demand while honoring single-flight and backoff', async () => {
    const target = providerShareHostPeer('s1', 'exec-m');
    let activeDirect = false;
    let resolveProbe!: () => void;
    let rejectProbe!: (err: Error) => void;
    const probeInvoke = vi.fn(
      () => new Promise<unknown>((resolve, reject) => {
        resolveProbe = () => resolve({ ok: true });
        rejectProbe = reject;
      }),
    );
    const h = harness({
      probeInvoke,
      isProbeEligible: () => isProviderShareHostProbeEligible(target, {
        findActiveShare: () => ({ status: 'active', hostDeviceId: 'owner-o' }),
        hasActiveDirectTarget: () => activeDirect,
      }),
    });
    await openBreaker(h, target);
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);

    h.tracker.probeTick();
    expect(probeInvoke).not.toHaveBeenCalled();

    activeDirect = true;
    const p1 = h.tracker.probeDevice(target);
    const p2 = h.tracker.probeDevice(target);
    expect(probeInvoke).toHaveBeenCalledTimes(1);
    rejectProbe(timeoutError());
    await Promise.all([p1, p2]);
    expect(h.tracker.isUnresponsive(target)).toBe(true);

    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    await h.tracker.probeDevice(target);
    expect(probeInvoke).toHaveBeenCalledTimes(1);
    await expect(h.tracker.guardInvoke(target, REMOTE_AGENT_CHANNEL, async () => 'ok'))
      .rejects.toMatchObject({ code: 'DEVICE_UNRESPONSIVE' });

    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    const recover = h.tracker.probeDevice(target);
    expect(probeInvoke).toHaveBeenCalledTimes(2);
    resolveProbe();
    await recover;
    expect(h.tracker.isUnresponsive(target)).toBe(false);
    await expect(h.tracker.guardInvoke(target, REMOTE_AGENT_CHANNEL, async () => 'ok'))
      .resolves.toBe('ok');
  });
});

describe('classifyDeviceSendFailure / classifyDeviceSendSuccess', () => {
  it('INVOKE_TIMEOUT 计失败;终态 relay 应答是回包证据;其余不定论', () => {
    expect(classifyDeviceSendFailure(timeoutError())).toBe('timeout');
    expect(
      classifyDeviceSendFailure(new DeviceLinkError('DEVICE_OFFLINE', 'target offline')),
    ).toBe('responded');
    expect(
      classifyDeviceSendFailure(new DeviceLinkError('REMOTE_DISABLED', 'disabled')),
    ).toBe('responded');
    expect(
      classifyDeviceSendFailure(new DeviceLinkError('VERSION_MISMATCH', 'v mismatch')),
    ).toBe('responded');
    expect(
      classifyDeviceSendFailure(new DeviceLinkError('ACCESS_REVOKED', 'revoked')),
    ).toBe('responded');
    expect(
      classifyDeviceSendFailure(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Untrusted transport mode')),
    ).toBe('responded');
    expect(
      classifyDeviceSendFailure(new DeviceLinkError('NOT_CONNECTED', 'lost')),
    ).toBe('inconclusive');
    expect(classifyDeviceSendFailure(new Error('random'))).toBe('inconclusive');
  });

  it('结算所有权:同一错误对象只有第一个 settle 的 guard 记账,后续 guard 不定论', async () => {
    const h = harness();
    const sharedErr = timeoutError();
    const failing = (): Promise<never> => Promise.reject(sharedErr);
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
      await expect(
        h.tracker.guardInvoke(DEV, 'local-db:sessions:list', failing),
      ).rejects.toThrow('no invoke-result');
      h.advance(1_100);
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
    expect(sharedErr.code).toBe('INVOKE_TIMEOUT');
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD - 1; i++) {
      await expect(
        h.tracker.guardInvoke(DEV, 'local-db:sessions:list', () => Promise.reject(timeoutError())),
      ).rejects.toThrow('no invoke-result');
      h.advance(1_100);
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(true);
  });

  it('openLink 观测:成功不定论(link-accept 不作恢复证据),超时照常计失败', async () => {
    expect(classifyDeviceSendSuccess(OPEN_LINK_OBSERVATION_CHANNEL)).toBe('inconclusive');
    const h = harness();
    await openBreaker(h);
    const run = vi.fn(async () => 'accepted');
    await expect(
      h.tracker.guardInvoke(DEV, OPEN_LINK_OBSERVATION_CHANNEL, run),
    ).rejects.toThrow('unresponsive');
    expect(run).not.toHaveBeenCalled();
  });

  it('熔断 open 后探测收到终态 relay 应答 → 关熔断(终态 UI 不被「无响应」遮蔽)', async () => {
    const h = harness();
    await openBreaker(h);
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    h.probeInvoke.mockRejectedValueOnce(new DeviceLinkError('DEVICE_OFFLINE', 'target offline'));
    h.tracker.probeTick();
    await vi.waitFor(() => {
      expect(h.tracker.isUnresponsive(DEV)).toBe(false);
    });
    expect(h.onUnresponsiveChanged).toHaveBeenLastCalledWith(DEV, false, false);
  });

  it('熔断 open 后探测收到 CHANNEL_NOT_ALLOWED → 关熔断,5 分钟内的 5s 节拍不再重发探测', async () => {
    const h = harness();
    await openBreaker(h);
    h.advance(BREAKER_PROBE_BACKOFF_BASE_MS);
    h.probeInvoke.mockRejectedValue(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Untrusted transport mode'));
    for (let elapsed = 0; elapsed < 5 * 60_000; elapsed += 5_000) {
      h.tracker.probeTick();
      await Promise.resolve();
      await Promise.resolve();
      h.advance(5_000);
    }
    expect(h.probeInvoke).toHaveBeenCalledTimes(1);
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
    expect(h.onUnresponsiveChanged).toHaveBeenLastCalledWith(DEV, false, false);
  });

  it('控制帧 / dispatch 特判通道的成功不定论;业务 DB 通道的成功是恢复证据', () => {
    expect(classifyDeviceSendSuccess('device-link:subscribe')).toBe('inconclusive');
    expect(classifyDeviceSendSuccess('device-link:media:fetch')).toBe('inconclusive');
    expect(classifyDeviceSendSuccess('local-db:sessions:list')).toBe('responded');
    expect(classifyDeviceSendSuccess('maker:send')).toBe('responded');
  });

  it('持有探测席位时只有探测通道的回包算恢复', () => {
    expect(classifyDeviceSendSuccess('maker:list-agent-commands', true)).toBe('inconclusive');
    expect(classifyDeviceSendSuccess(DEVICE_RESPONSIVENESS_PROBE_CHANNEL, true)).toBe('responded');
  });

  it('对端持续回传业务数据期间不误开熔断,超耐心上限仍照常熔断且不影响静默对端', async () => {
    let canUpgrade = false;
    const recoverLink = vi.fn(async () => undefined);
    const h = harness({
      recoverLink,
      isPeerDeliveringTraffic: (id, elapsedMs) => id === DEV && elapsedMs > 0,
      canUpgradeLink: (id) => id === DEV && canUpgrade,
    });
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD + 1; i++) {
      await expect(
        h.tracker.guardInvoke(DEV, 'local-db:sessions:list', async () => {
          h.advance(12_000);
          throw timeoutError();
        }),
      ).rejects.toThrow('no invoke-result');
      h.advance(1_100);
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);
    expect(recoverLink).not.toHaveBeenCalled();
    canUpgrade = true;
    await expect(
      h.tracker.guardInvoke(DEV, 'local-db:sessions:list', async () => {
        h.advance(12_000);
        throw timeoutError();
      }),
    ).rejects.toThrow('no invoke-result');
    expect(recoverLink).toHaveBeenCalledWith(DEV);

    await openBreaker(h, OTHER_DEV);
    expect(h.tracker.isUnresponsive(OTHER_DEV)).toBe(true);
    expect(h.tracker.isUnresponsive(DEV)).toBe(false);

    h.advance(PEER_ACTIVE_DELIVERY_PATIENCE_MS);
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
      await expect(
        h.tracker.guardInvoke(DEV, 'local-db:sessions:list', async () => {
          h.advance(1_000);
          throw timeoutError();
        }),
      ).rejects.toThrow('no invoke-result');
      h.advance(1_100);
    }
    expect(h.tracker.isUnresponsive(DEV)).toBe(true);
  });
});
