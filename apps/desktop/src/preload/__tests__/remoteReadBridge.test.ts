/**
 * 测试价值
 * - 生产入口与可观察结果：调用 preload 边界 `createRemoteReadBridge`（`openLink` / `closeLink` / `invoke`），
 *   验证可选只读通道在对端缺注册或远端 allowlist 明确拒绝时的按对端短路、非缺失错误的即时可恢复性，
 *   以及重连/版本升级/能力变更/切号后的重探行为。
 * - Bug／规则依据：PR #12556 与线上诊断 `maker:model-context-limit:get`（80 次）、`model-groups:get`（2 次）
 *   重复触发 `CHANNEL_NOT_ALLOWED`；`docs/dev-rules/remote-and-mobile-adaptation.md`。
 * - 现有覆盖缺口：#12556 原用例仅记忆线性通道的 `NOT_FOUND: no local IPC handler`，未覆盖同通道精确
 *   `channel '<channel>' not allowed remotely` 记忆，也未验证 `maker:model-context-limit:get` 冷启动缺 handler
 *   保持可恢复、以及本机传输策略 `CHANNEL_NOT_ALLOWED` 不被误锁死。
 * - 最小失败输入：旧对端返回 `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'maker:model-context-limit:get' not allowed remotely`
 *   后连续读取；或本机策略返回 `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Transport disabled by current host policy` 后重试。
 * - tier：unit（纯 Node `EventEmitter` 模拟 `ipcRenderer`，无 Electron 进程或真实网络）。
 * - 实测耗时：0.99s（`pnpm --dir apps/desktop exec vitest run src/preload/__tests__/remoteReadBridge.test.ts`）
 *
 * Host 缺失的周期读取（2026-12-05 补充：git-context 只读族与远程任务后台模式）
 * - 生产入口与可观察结果：同一 `invoke` 入口；对 Cindy Host 这类没有对应 handler 的对端，
 *   发往 main 的 `device-link:invoke` 次数，以及断链、升级、切号后的重探。
 * - Bug／规则依据：2026-12-04 Mac Studio 单日 108 组 `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list'
 *   not allowed remotely`（侧栏 PR 徽标 90 秒节拍 + 聚焦 + 行重挂载，每次一个约 1.3 秒的中转往返）。
 * - 现有覆盖缺口：上面的用例只覆盖模型、历史、调度类通道；这些通道此前不在可选只读集合里，每轮都会发出
 *   （后台模式每 15 秒两次，调用方把错误降为空状态，界面无感、请求不停）。
 *   超时、背压、本机传输策略等与通道无关的错误由上面的大表覆盖，这里只补与通道相关的分支。
 * - 最小失败输入：同一 Host 上三个任务刷新三轮，对端每次答 `not allowed remotely`；修复前发出 9 次。
 *
 * 未证实通道首次并发探测单飞闸门与有界缓存/取消隔离（2026-12-08 补充）
 * - 生产入口与可观察结果：同一 preload `createRemoteReadBridge` 边界；观测发往 main 的 `device-link:invoke`
 *   次数、并发跟随者拒绝/成功语义、以及 `closeLink` / 切号 / 撤权 / 257 台对端 LRU 淘汰后的取消与失效语义。
 * - Bug／规则依据：3 台桌面设备在重连后 18–88ms 内并发发出 2–6 条 `local-db:history:query` 撞向不支持该通道的对端，
 *   重复产生 `DEVICE_LINK_CHANNEL_NOT_ALLOWED`；同时守住主进程 `openLinkCloseEpochs` 取消不变量与 256 槽有界缓存边界。
 * - 现有覆盖缺口：原用例全为串行读取，未覆盖并发首次探测单飞、`PEER_LINK_REOPENED + closeLink + >256 peer`
 *   淘汰下的在途等待者防越界取消、257 peer 并发探测淘汰后 miss 共享与即时取消，以及淘汰期间的版本/能力/调度就绪失效。
 * - 最小失败输入：对端重连后并发 6 次 `local-db:history:query`，修复前发出 6 次 IPC，修复后仅 1 次；257 台对端各 2 并发，
 *   修复后仅 257 次 IPC。
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_LINK_INVOKE, DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc';
import { createRemoteReadBridge } from '../remoteReadBridge';

const history = 'local-db:history:query';
const roster = 'maker:remote-resources:list';
const contextLimit = 'maker:model-context-limit:get';
const modelGroups = 'model-groups:get';
const prRefs = 'git-context:pr-refs:list';
const prStatus = 'git-context:pr-status';
const hostMissingPolls = [
  prRefs, prStatus, 'git-context:mr-status', 'git-context:get-for-session',
  'maker:session-background-activity', 'maker:session-background-tasks:list',
];

const missing = (channel: string) => new Error(
  `Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] no local IPC handler for channel '${channel}'`,
);
const disallowedRemotely = (channel: string) => new Error(
  `Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${channel}' not allowed remotely`,
);

function fixture() {
  const events = new EventEmitter();
  const invoke = vi.fn();
  const bridge = createRemoteReadBridge({ invoke, on: events.on.bind(events) });
  const read = (device = 'old', channel = history) => bridge.invoke(device, channel, []);
  const push = (event: string, payload: unknown) => events.emit(event, {}, payload);
  return { bridge, invoke, read, push };
}

describe('remote optional reads at the desktop IPC boundary', () => {
  it('stops only the missing or remotely disallowed channel on the answering peer without caching data', async () => {
    const { read, invoke } = fixture();
    invoke
      .mockRejectedValueOnce(missing(history))
      .mockRejectedValueOnce(disallowedRemotely(contextLimit))
      .mockRejectedValueOnce(disallowedRemotely(modelGroups))
      .mockResolvedValueOnce(['teammate'])
      .mockResolvedValueOnce(['task']);

    await expect(read('old', history)).rejects.toThrow('no local IPC handler');
    await expect(read('old', history)).rejects.toThrow('[NOT_FOUND]');

    await expect(read('old', contextLimit)).rejects.toThrow('not allowed remotely');
    for (let i = 0; i < 80; i++) {
      await expect(read('old', contextLimit)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    }
    await expect(read('old', modelGroups)).rejects.toThrow('not allowed remotely');
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');

    await expect(read('old', roster)).resolves.toEqual(['teammate']);
    await expect(read('new', contextLimit)).resolves.toEqual(['task']);
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it.each([
    '[DEVICE_LINK_TIMEOUT] no result within 30000ms',
    '[REQUEST_TIMEOUT] timed out waiting for the peer',
    '[BACKPRESSURE] peer is busy',
    '[PERMISSION_DENIED] history is private',
    '[PRECONDITION_FAILED] remote model groups require an owner controller',
    '[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Transport disabled by current host policy',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Untrusted transport mode',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Not available for shared providers',
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] An account-owned link is required',
    `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${history}' not allowed`,
    `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${roster}' not allowed remotely`,
    `[UNSUPPORTED_CAPABILITY] Capability ${history} is not supported in host client mode`,
    '[NOT_FOUND] Session does not exist',
    `[NOT_FOUND] no local IPC handler for channel '${roster}'`,
    '[UNSUPPORTED_CAPABILITY] This collection does not support the requested action',
  ])('allows a successful next read after %s', async (message) => {
    const { read, invoke } = fixture();
    const error = new Error(message);
    invoke.mockRejectedValueOnce(error).mockResolvedValueOnce(['task']);
    await expect(read()).rejects.toBe(error);
    await expect(read()).resolves.toEqual(['task']);
  });

  it.each(hostMissingPolls)('asks a peer without %s once per link generation across tasks and refresh rounds', async (channel) => {
    const { bridge, invoke, push } = fixture();
    const sends = () => invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE).length;
    invoke.mockImplementation(async (method: string) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) return { appVersion: '1', allowlistHash: 'h', capabilities: [] };
      throw disallowedRemotely(channel);
    });
    await bridge.openLink('host');
    for (let round = 0; round < 3; round++) {
      for (const task of ['a', 'b', 'c']) {
        await expect(bridge.invoke('host', channel, [task])).rejects.toThrow(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${channel}'`);
      }
    }
    expect(sends()).toBe(1);
    const relinks: Array<[string, unknown]> = [
      [DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'host', online: true, remoteControlEnabled: true, appVersion: '2' }],
      [DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId: 'host' }],
      ['auth:state-change', {}],
    ];
    for (const [event, payload] of relinks) {
      push(event, payload);
      await expect(bridge.invoke('host', channel, ['a'])).rejects.toThrow('not allowed remotely');
      await expect(bridge.invoke('host', channel, ['b'])).rejects.toThrow('not allowed remotely');
    }
    expect(sends()).toBe(4);
  });

  it.each([
    [prRefs, `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${prRefs}' not allowed`],
    [prRefs, `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${prStatus}' not allowed remotely`],
    [prRefs, `[NOT_FOUND] no local IPC handler for channel '${prRefs}'`],
    // Host 按请求形态答复：数组请求被拒后控制端逐条读取，同一对端的 projection 请求仍可读。
    ['local-db:sessions:get-many', "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:sessions:get-many' not allowed remotely"],
  ])('keeps sending %s after %s', async (channel, message) => {
    const { read, invoke } = fixture();
    invoke.mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce(['ok']);
    await expect(read('host', channel)).rejects.toThrow(message);
    await expect(read('host', channel)).resolves.toEqual(['ok']);
  });

  it('rechecks known misses on reconnect and ignores in-flight failures from before it', async () => {
    const { read, invoke, push } = fixture();
    invoke.mockRejectedValueOnce(disallowedRemotely(contextLimit));
    await expect(read('old', contextLimit)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    let rejectOld!: (cause: Error) => void;
    invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    const old = read();
    push(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'old' });
    rejectOld(disallowedRemotely(history));
    await expect(old).rejects.toThrow('not allowed remotely');
    invoke.mockResolvedValue(['now supported']);
    await expect(read()).resolves.toEqual(['now supported']);
    await expect(read('old', contextLimit)).resolves.toEqual(['now supported']);
  });

  it.each([
    'maker:list-plugin-engines',
    contextLimit,
  ])('reads late-registered %s on the same link after splash missing-handler', async (channel) => {
    const { read, invoke } = fixture();
    invoke.mockRejectedValueOnce(missing(channel)).mockResolvedValueOnce(['ready']);
    await expect(read('old', channel)).rejects.toThrow('[NOT_FOUND]');
    await expect(read('old', channel)).resolves.toEqual(['ready']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('lets a late-starting legacy scheduler become readable without reopening unrelated history', async () => {
    const { read, invoke, push } = fixture();
    const schedule = 'maker:schedule:list';
    invoke.mockRejectedValueOnce(missing(history)).mockRejectedValueOnce(missing(schedule)).mockResolvedValueOnce(['run']);
    await expect(read()).rejects.toThrow('[NOT_FOUND]');
    await expect(read('old', schedule)).rejects.toThrow('[NOT_FOUND]');
    push(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId: 'old', channel: 'maker:schedule:event', payload: { type: 'ready' } });
    await expect(read()).rejects.toThrow('[NOT_FOUND]');
    await expect(read('old', schedule)).resolves.toEqual(['run']);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['maker:schedule:list', missing('maker:schedule:list')],
    ['maker:schedule:list-sidebar-index-runs', missing('maker:schedule:list-sidebar-index-runs')],
    [contextLimit, disallowedRemotely(contextLimit)],
    [modelGroups, disallowedRemotely(modelGroups)],
  ])('retries %s on an upgraded peer even when initial presence arrived before the first probe', async (channel, failure) => {
    const { read, invoke, push } = fixture();
    const presence = (appVersion: string) => push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {
      deviceId: 'old', online: true, remoteControlEnabled: true, appVersion,
    });
    presence('1');
    invoke.mockRejectedValueOnce(failure).mockResolvedValueOnce(['run']);
    await expect(read('old', channel)).rejects.toThrow();
    await expect(read('old', channel)).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
    presence('2');
    await expect(read('old', channel)).resolves.toEqual(['run']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('invalidates a miss when the peer first reports its version after the read', async () => {
    const { read, invoke, push } = fixture();
    invoke.mockRejectedValueOnce(disallowedRemotely(modelGroups)).mockResolvedValueOnce(['available']);
    await expect(read('old', modelGroups)).rejects.toThrow('not allowed remotely');
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'old', online: true, appVersion: '2' });
    await expect(read('old', modelGroups)).resolves.toEqual(['available']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('rechecks after changed capabilities, but not an identical handshake or routine presence', async () => {
    const { bridge, invoke, read, push } = fixture();
    let capabilities: string[] = [];
    invoke.mockImplementation(async (method: string) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) return { appVersion: '1', allowlistHash: 'a', capabilities };
      if (!capabilities.length) throw disallowedRemotely(modelGroups);
      return ['available'];
    });
    await bridge.openLink('old');
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'old', online: true, remoteControlEnabled: true, appVersion: '1', busy: true });
    await bridge.openLink('old');
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    expect(invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE)).toHaveLength(1);
    capabilities = ['new'];
    await bridge.openLink('old');
    await expect(read('old', modelGroups)).resolves.toEqual(['available']);
  });

  it('does not let a stale openLink handshake overwrite knownVersions after peer reset or upgrade', async () => {
    const { bridge, invoke, read, push } = fixture();
    let resolveStaleHandshake!: (accepted: { appVersion: string; allowlistHash: string; capabilities: string[] }) => void;
    invoke
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveStaleHandshake = resolve;
          }),
      )
      .mockRejectedValueOnce(disallowedRemotely(modelGroups))
      .mockResolvedValueOnce(['upgraded']);

    const staleOpen = bridge.openLink('old');
    // Peer resets and comes back at v2 before the old v1 openLink settles.
    push(DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId: 'old' });
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {
      deviceId: 'old',
      online: true,
      remoteControlEnabled: true,
      appVersion: '2',
    });
    resolveStaleHandshake({ appVersion: '1', allowlistHash: 'old-hash', capabilities: [] });
    await staleOpen;

    // Subsequent probe at v2 caches miss under version '2' (not clobbered back to '1').
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    // Routine v2 heartbeat keeps the cached miss because knownVersions stayed '2'.
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {
      deviceId: 'old',
      online: true,
      remoteControlEnabled: true,
      appVersion: '2',
    });
    await expect(read('old', modelGroups)).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    expect(invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE)).toHaveLength(1);

    // Real upgrade to v3 clears the miss and succeeds.
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, {
      deviceId: 'old',
      online: true,
      remoteControlEnabled: true,
      appVersion: '3',
    });
    await expect(read('old', modelGroups)).resolves.toEqual(['upgraded']);
  });

  it('single-flights concurrent initial probes for an unconfirmed optional read, sharing miss without caching success payloads', async () => {
    const { bridge, invoke, push } = fixture();
    const invokeCalls = () => invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE);

    // 1) 6 concurrent history reads right after PEER_LINK_REOPENED on an unsupported host -> 1 IPC, all 6 reject with miss.
    push(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'cloud-host' });
    let rejectProbe!: (err: Error) => void;
    invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectProbe = reject; }));
    const burst = Array.from({ length: 6 }, (_, i) => bridge.invoke('cloud-host', history, [{ page: i }]));
    expect(invokeCalls()).toHaveLength(1);
    rejectProbe(disallowedRemotely(history));
    const settledBurst = await Promise.allSettled(burst);
    expect(settledBurst).toHaveLength(6);
    for (const entry of settledBurst) {
      expect(entry.status).toBe('rejected');
      if (entry.status === 'rejected') {
        expect(String(entry.reason)).toContain(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${history}' not allowed remotely`);
      }
    }
    expect(invokeCalls()).toHaveLength(1);

    // 2) Modern peer: leader confirms channel, queued followers run their own IPCs in parallel, and subsequent concurrent reads are not serialized.
    let resolveFirst!: (value: unknown) => void;
    let resolveThird!: (value: unknown) => void;
    let resolveFourth!: (value: unknown) => void;
    invoke.mockImplementation((_method: string, payload: { args: Array<{ id: string }> }) => {
      const id = payload.args[0]?.id;
      if (id === 'first') return new Promise((resolve) => { resolveFirst = resolve; });
      if (id === 'third') return new Promise((resolve) => { resolveThird = resolve; });
      if (id === 'fourth') return new Promise((resolve) => { resolveFourth = resolve; });
      return Promise.resolve({ ok: true, id });
    });

    const p1 = bridge.invoke('modern', history, [{ id: 'first' }]);
    const p2 = bridge.invoke('modern', history, [{ id: 'second' }]);
    // Second call waits until first confirms the unconfirmed channel.
    expect(invokeCalls()).toHaveLength(2);
    resolveFirst({ ok: true, id: 'first' });
    await expect(p1).resolves.toEqual({ ok: true, id: 'first' });
    await expect(p2).resolves.toEqual({ ok: true, id: 'second' });
    expect(invokeCalls()).toHaveLength(3);

    // Once confirmed, concurrent calls fly in parallel without queueing behind each other.
    const p3 = bridge.invoke('modern', history, [{ id: 'third' }]);
    const p4 = bridge.invoke('modern', history, [{ id: 'fourth' }]);
    expect(invokeCalls()).toHaveLength(5);
    resolveFourth({ ok: true, id: 'fourth' });
    resolveThird({ ok: true, id: 'third' });
    await expect(p3).resolves.toEqual({ ok: true, id: 'third' });
    await expect(p4).resolves.toEqual({ ok: true, id: 'fourth' });

    // Non-optional channels are never serialized by the optional-read probe gate.
    let resolveNonOpt1!: (value: unknown) => void;
    let resolveNonOpt2!: (value: unknown) => void;
    invoke
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNonOpt1 = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNonOpt2 = resolve; }));
    const n1 = bridge.invoke('non-opt-peer', 'local-db:sessions:list', []);
    const n2 = bridge.invoke('non-opt-peer', 'local-db:sessions:list', []);
    expect(invokeCalls()).toHaveLength(7);
    resolveNonOpt1(['a']);
    resolveNonOpt2(['b']);
    await expect(Promise.all([n1, n2])).resolves.toEqual([['a'], ['b']]);
  });

  it('does not negative-cache transient leader errors and keeps remaining followers single-flight gated', async () => {
    const { bridge, invoke } = fixture();
    const transient = new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms');
    let rejectFirst!: (err: Error) => void;
    let rejectSecond!: (err: Error) => void;
    invoke
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSecond = reject; }));

    const p1 = bridge.invoke('flaky', history, ['a']);
    const p2 = bridge.invoke('flaky', history, ['b']);
    const p3 = bridge.invoke('flaky', history, ['c']);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Leader 1 hits transient timeout: not cached as miss, follower 2 becomes next single-flight leader while follower 3 stays gated.
    rejectFirst(transient);
    await expect(p1).rejects.toBe(transient);
    expect(invoke).toHaveBeenCalledTimes(2);

    // Leader 2 gets authoritative miss: follower 3 receives miss with 0 extra IPC.
    rejectSecond(disallowedRemotely(history));
    await expect(p2).rejects.toThrow('not allowed remotely');
    await expect(p3).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('cancels queued waiters on closeLink even across PEER_LINK_REOPENED and >256 peer evictions, while allowing post-close reads', async () => {
    const { bridge, invoke, push } = fixture();
    const invokeCallsFor = (deviceId: string) =>
      invoke.mock.calls.filter(
        ([method, payload]) => method === DEVICE_LINK_INVOKE.INVOKE && (payload as { deviceId?: string })?.deviceId === deviceId,
      );

    let resolveLeader!: (value: unknown) => void;
    invoke.mockImplementation((method: string, payload: { deviceId: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) return Promise.resolve({ ok: true });
      if (payload.deviceId === 'target' && payload.args?.[0] === 'leader') {
        return new Promise((resolve) => { resolveLeader = resolve; });
      }
      return Promise.resolve({ ok: true, deviceId: payload.deviceId, args: payload.args });
    });

    // R2 P1 scenario: queued waiter sees PEER_LINK_REOPENED + closeLink + >256 peer cache churn synchronously before microtasks drain.
    const leader = bridge.invoke('target', history, ['leader']);
    const waiter = bridge.invoke('target', history, ['waiter']);
    expect(invokeCallsFor('target')).toHaveLength(1);

    push(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'target' });
    const closeTarget = bridge.closeLink('target');

    // Churn >256 unrelated peers synchronously through both knownVersions and peers caches before waiter microtask runs.
    const churnPromises: Array<Promise<unknown>> = [];
    for (let i = 0; i < 260; i++) {
      const other = `churn-${i}`;
      push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: other, online: true, remoteControlEnabled: true, appVersion: '1' });
      churnPromises.push(bridge.invoke(other, history, [i]));
    }
    await closeTarget;
    await Promise.all(churnPromises);

    await expect(waiter).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeCallsFor('target')).toHaveLength(1);

    // Even after the pre-close leader resolves later, no post-close IPC is ever sent for waiter.
    resolveLeader({ ok: true, stale: true });
    await expect(leader).resolves.toEqual({ ok: true, stale: true });
    expect(invokeCallsFor('target')).toHaveLength(1);

    // Also verify immediate cancellation when leader settles right before closeLink (microtask queued) + >256 churn.
    let resolveLeader2!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveLeader2 = resolve; }));
    const leader2 = bridge.invoke('target-micro', history, ['leader2']);
    const waiter2 = bridge.invoke('target-micro', history, ['waiter2']);
    expect(invokeCallsFor('target-micro')).toHaveLength(1);
    resolveLeader2({ ok: true });
    const closePromise = bridge.closeLink('target-micro');
    for (let i = 0; i < 260; i++) {
      push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: `churn2-${i}`, online: true, remoteControlEnabled: true, appVersion: '1' });
    }
    await closePromise;
    await expect(leader2).resolves.toEqual({ ok: true });
    await expect(waiter2).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeCallsFor('target-micro')).toHaveLength(1);

    // A brand-new call after closeLink is unaffected by the old cancellation.
    await expect(bridge.invoke('target', history, ['fresh-after-close'])).resolves.toEqual({
      ok: true,
      deviceId: 'target',
      args: ['fresh-after-close'],
    });
    expect(invokeCallsFor('target')).toHaveLength(2);
  });

  it('delivers leader miss to all followers and supports immediate closeLink cancellation across 257 concurrent peers', async () => {
    const { bridge, invoke } = fixture();
    const invokeCalls = () => invoke.mock.calls.filter(([method]) => method === DEVICE_LINK_INVOKE.INVOKE);
    const rejectors = new Map<string, (err: Error) => void>();

    invoke.mockImplementation((method: string, payload: { deviceId: string }) => {
      if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) return Promise.resolve({ ok: true });
      return new Promise((_resolve, reject) => {
        rejectors.set(payload.deviceId, reject);
      });
    });

    // R2 P2 scenario 1: 257 peers x 2 concurrent reads = 514 calls, triggering 256-slot cache eviction.
    const leaders: Array<Promise<unknown>> = [];
    const followers: Array<Promise<unknown>> = [];
    for (let i = 0; i < 257; i++) {
      const id = `peer-${i}`;
      leaders.push(bridge.invoke(id, history, ['leader']));
      followers.push(bridge.invoke(id, history, ['follower']));
    }
    expect(invokeCalls()).toHaveLength(257);

    // Evicted peer-0's queued follower is cancelled immediately on closeLink without waiting for peer-0's leader to settle.
    await bridge.closeLink('peer-0');
    await expect(followers[0]).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeCalls()).toHaveLength(257);

    // Settle all 257 leaders (including evicted peer-0 and peer-1..256) with miss.
    for (let i = 0; i < 257; i++) {
      rejectors.get(`peer-${i}`)!(disallowedRemotely(history));
    }
    const leaderResults = await Promise.allSettled(leaders);
    const followerResults = await Promise.allSettled(followers.slice(1));
    expect(leaderResults.every((r) => r.status === 'rejected')).toBe(true);
    expect(followerResults.every((r) => r.status === 'rejected' && String(r.reason).includes('not allowed remotely'))).toBe(true);
    expect(invokeCalls()).toHaveLength(257);

    // R2 P2 scenario 2: pure 257 peers x 2 concurrent misses without closeLink -> all 514 reject with 257 IPCs (never 514).
    invoke.mockClear();
    rejectors.clear();
    const all514: Array<Promise<unknown>> = [];
    for (let i = 0; i < 257; i++) {
      const id = `miss-${i}`;
      all514.push(bridge.invoke(id, history, ['a']));
      all514.push(bridge.invoke(id, history, ['b']));
    }
    expect(invokeCalls()).toHaveLength(257);
    for (let i = 0; i < 257; i++) {
      rejectors.get(`miss-${i}`)!(disallowedRemotely(history));
    }
    const settled514 = await Promise.allSettled(all514);
    expect(settled514).toHaveLength(514);
    for (const r of settled514) {
      expect(r.status).toBe('rejected');
      if (r.status === 'rejected') expect(String(r.reason)).toContain('not allowed remotely');
    }
    expect(invokeCalls()).toHaveLength(257);
  });

  it('invalidates in-flight probes on version upgrade, capability change, and schedule ready even after 256-slot eviction', async () => {
    const { bridge, invoke, push } = fixture();
    const invokeCallsFor = (deviceId: string, channel?: string) =>
      invoke.mock.calls.filter(
        ([method, payload]) =>
          method === DEVICE_LINK_INVOKE.INVOKE &&
          (payload as { deviceId?: string })?.deviceId === deviceId &&
          (channel === undefined || (payload as { channel?: string })?.channel === channel),
      );

    // 1) PRESENCE_CHANGED version upgrade while peer is LRU-evicted and probe is in flight.
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'up', online: true, remoteControlEnabled: true, appVersion: '1' });
    let rejectOldV1!: (err: Error) => void;
    invoke.mockImplementation((method: string, payload: { deviceId: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) {
        return Promise.resolve({ appVersion: '1', allowlistHash: 'h2', capabilities: ['new-cap'] });
      }
      if (payload.deviceId === 'up' && payload.args?.[0] === 'v1') {
        return new Promise((_resolve, reject) => { rejectOldV1 = reject; });
      }
      return Promise.resolve(['ok']);
    });

    const upLeader = bridge.invoke('up', modelGroups, ['v1']);
    const upFollower = bridge.invoke('up', modelGroups, ['v2']);
    for (let i = 0; i < 260; i++) {
      await bridge.invoke(`evict-a-${i}`, history, [i]);
    }
    // Routine same-version heartbeat must NOT invalidate the in-flight probe.
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'up', online: true, remoteControlEnabled: true, appVersion: '1', busy: true });
    expect(invokeCallsFor('up', modelGroups)).toHaveLength(1);

    // Version upgrade invalidates the v1 probe even though 'up' was evicted from the 256-slot cache.
    push(DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'up', online: true, remoteControlEnabled: true, appVersion: '2' });
    await expect(upFollower).resolves.toEqual(['ok']);
    rejectOldV1(disallowedRemotely(modelGroups));
    await expect(upLeader).rejects.toThrow('not allowed remotely');
    // Stale v1 miss must NOT poison v2.
    await expect(bridge.invoke('up', modelGroups, ['after-v2'])).resolves.toEqual(['ok']);

    // 2) openLink capability change invalidates in-flight probe; follower re-probes and succeeds.
    invoke.mockReset();
    let openCapabilities: string[] = [];
    let rejectOldCap!: (err: Error) => void;
    invoke.mockImplementation((method: string, payload: { deviceId: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.OPEN_LINK) {
        return Promise.resolve({ appVersion: '1', allowlistHash: 'h1', capabilities: openCapabilities });
      }
      if (payload.deviceId === 'cap-peer' && payload.args?.[0] === 'before-cap') {
        return new Promise((_resolve, reject) => { rejectOldCap = reject; });
      }
      return Promise.resolve(['cap-ok']);
    });

    await bridge.openLink('cap-peer');
    const capLeader = bridge.invoke('cap-peer', modelGroups, ['before-cap']);
    const capFollower = bridge.invoke('cap-peer', modelGroups, ['after-cap']);
    // Identical handshake does not invalidate in-flight probe.
    await bridge.openLink('cap-peer');
    expect(invokeCallsFor('cap-peer', modelGroups)).toHaveLength(1);
    // Changed capabilities invalidates in-flight probe.
    openCapabilities = ['model-groups-v1'];
    await bridge.openLink('cap-peer');
    await expect(capFollower).resolves.toEqual(['cap-ok']);
    rejectOldCap(disallowedRemotely(modelGroups));
    await expect(capLeader).rejects.toThrow('not allowed remotely');
    await expect(bridge.invoke('cap-peer', modelGroups, ['post-cap'])).resolves.toEqual(['cap-ok']);

    // 3) REMOTE_PUSH(schedule ready) invalidates only schedule probes, leaving unrelated history probe single-flight intact.
    invoke.mockReset();
    let rejectSchedOld!: (err: Error) => void;
    let rejectHistOld!: (err: Error) => void;
    invoke.mockImplementation((_method: string, payload: { deviceId: string; channel: string; args?: unknown[] }) => {
      if (payload.deviceId === 'sched-peer' && payload.channel === 'maker:schedule:list' && payload.args?.[0] === 's1') {
        return new Promise((_resolve, reject) => { rejectSchedOld = reject; });
      }
      if (payload.deviceId === 'sched-peer' && payload.channel === history && payload.args?.[0] === 'h1') {
        return new Promise((_resolve, reject) => { rejectHistOld = reject; });
      }
      return Promise.resolve(['ready-run']);
    });

    const sched1 = bridge.invoke('sched-peer', 'maker:schedule:list', ['s1']);
    const sched2 = bridge.invoke('sched-peer', 'maker:schedule:list', ['s2']);
    const hist1 = bridge.invoke('sched-peer', history, ['h1']);
    const hist2 = bridge.invoke('sched-peer', history, ['h2']);
    for (let i = 0; i < 260; i++) {
      await bridge.invoke(`evict-b-${i}`, modelGroups, [i]);
    }
    push(DEVICE_LINK_PUSH.REMOTE_PUSH, {
      deviceId: 'sched-peer',
      channel: 'maker:schedule:event',
      payload: { type: 'ready' },
    });
    await expect(sched2).resolves.toEqual(['ready-run']);
    rejectSchedOld(missing('maker:schedule:list'));
    await expect(sched1).rejects.toThrow('[NOT_FOUND]');
    // Unrelated history probe was NOT invalidated: follower shares miss with 0 extra IPCs.
    rejectHistOld(disallowedRemotely(history));
    await expect(hist1).rejects.toThrow('not allowed remotely');
    await expect(hist2).rejects.toThrow('[DEVICE_LINK_CHANNEL_NOT_ALLOWED]');
    expect(invokeCallsFor('sched-peer', history)).toHaveLength(1);
  });

  it.each([
    ['auth:state-change', (push: (event: string, payload?: unknown) => void) => push('auth:state-change', {})],
    ['auth:session-expired', (push: (event: string, payload?: unknown) => void) => push('auth:session-expired', {})],
    ['OWNERSHIP_CHANGED', (push: (event: string, payload?: unknown) => void) => push(DEVICE_LINK_PUSH.OWNERSHIP_CHANGED, { standby: true })],
    ['ACCESS_REVOKED', (push: (event: string, payload?: unknown) => void) => push(DEVICE_LINK_PUSH.ACCESS_REVOKED, { deviceId: 'peer-sec' })],
  ])('cancels queued waiters across %s boundary without leaking stale reads into the next session', async (_label, triggerBoundary) => {
    const { bridge, invoke, push } = fixture();
    let resolveLeader!: (value: unknown) => void;
    invoke.mockImplementation((_method: string, payload: { args?: unknown[] }) => {
      if (payload.args?.[0] === 'stale-leader') {
        return new Promise((resolve) => { resolveLeader = resolve; });
      }
      return Promise.resolve({ ok: true, arg: payload.args?.[0] });
    });

    const leader = bridge.invoke('peer-sec', history, ['stale-leader']);
    const queued = bridge.invoke('peer-sec', history, ['stale-queued']);
    expect(invoke).toHaveBeenCalledTimes(1);

    triggerBoundary(push);
    await expect(queued).rejects.toThrow(/\[DEVICE_LINK_(?:NOT_CONNECTED|ACCESS_REVOKED)\]/);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Fresh post-boundary read proceeds normally and is not blocked by old leader.
    await expect(bridge.invoke('peer-sec', history, ['fresh-next-session'])).resolves.toEqual({
      ok: true,
      arg: 'fresh-next-session',
    });
    expect(invoke).toHaveBeenCalledTimes(2);

    resolveLeader({ ok: true, arg: 'stale-leader' });
    await expect(leader).resolves.toEqual({ ok: true, arg: 'stale-leader' });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('refreshes LRU recency on reads and covers all optional read channels under concurrent initial probes', async () => {
    const { bridge, invoke } = fixture();
    const allOptionalChannels = [
      'maker:remote-resources:list',
      'local-db:history:query',
      'maker:schedule:list-sidebar-index-runs',
      'maker:schedule:list',
      'maker:git-safety:get',
      'model-groups:get',
      'maker:model-context-limit:get',
      'git-context:get-for-session',
      'git-context:pr-refs:list',
      'git-context:pr-status',
      'git-context:mr-status',
      'maker:session-background-activity',
      'maker:session-background-tasks:list',
    ];
    for (const channel of allOptionalChannels) {
      let rejectProbe!: (err: Error) => void;
      invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectProbe = reject; }));
      const p1 = bridge.invoke('old-all', channel, [1]);
      const p2 = bridge.invoke('old-all', channel, [2]);
      const p3 = bridge.invoke('old-all', channel, [3]);
      rejectProbe(disallowedRemotely(channel));
      const settled = await Promise.allSettled([p1, p2, p3]);
      expect(settled.every((r) => r.status === 'rejected' && String(r.reason).includes('not allowed remotely'))).toBe(true);
    }
    expect(invoke).toHaveBeenCalledTimes(allOptionalChannels.length);

    // LRU recency: populate 256 peers, touch lru-0 to make it MRU, insert lru-256 -> evicts lru-1, keeps lru-0 cached.
    invoke.mockReset();
    invoke.mockImplementation(async (_method: string, payload: { channel: string }) => {
      throw disallowedRemotely(payload.channel);
    });
    for (let i = 0; i < 256; i++) {
      await expect(bridge.invoke(`lru-${i}`, history, [])).rejects.toThrow('not allowed remotely');
    }
    expect(invoke).toHaveBeenCalledTimes(256);
    // Touch lru-0 (cache hit, 0 IPC, moves lru-0 to MRU).
    await expect(bridge.invoke('lru-0', history, [])).rejects.toThrow('not allowed remotely');
    expect(invoke).toHaveBeenCalledTimes(256);
    // Insert lru-256 -> evicts lru-1 (oldest), keeps lru-0.
    await expect(bridge.invoke('lru-256', history, [])).rejects.toThrow('not allowed remotely');
    expect(invoke).toHaveBeenCalledTimes(257);
    // lru-0 is still cached (0 extra IPC); lru-1 was evicted (1 extra IPC).
    await expect(bridge.invoke('lru-0', history, [])).rejects.toThrow('not allowed remotely');
    expect(invoke).toHaveBeenCalledTimes(257);
    await expect(bridge.invoke('lru-1', history, [])).rejects.toThrow('not allowed remotely');
    expect(invoke).toHaveBeenCalledTimes(258);
  });

  it('cancels queued reads in another window via PEER_LINK_CLOSED while preserving same-window post-close reads across local echo', async () => {
    const windowAEvents = new EventEmitter();
    const windowBEvents = new EventEmitter();
    const epochs = new Map<string, number>();
    const sentEpochs: number[] = [];
    let rejectWindowBLeader!: (err: Error) => void;
    let resolveWindowAPostClose!: (value: unknown) => void;

    const broadcast = (event: string, payload: unknown) => {
      windowAEvents.emit(event, {}, payload);
      windowBEvents.emit(event, {}, payload);
    };

    const makeInvoke = (win: 'A' | 'B') =>
      vi.fn(async (method: string, payload: { deviceId: string; closeToken?: string; args?: unknown[] }) => {
        if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) {
          const next = (epochs.get(payload.deviceId) ?? 0) + 1;
          epochs.set(payload.deviceId, next);
          broadcast(
            DEVICE_LINK_PUSH.PEER_LINK_CLOSED,
            { deviceId: payload.deviceId, closeEpoch: next, closeToken: payload.closeToken },
          );
          rejectWindowBLeader?.(new Error('[DEVICE_LINK_NOT_CONNECTED] link closed while waiting to reconnect'));
          return { ok: true, closeEpoch: next };
        }
        const epoch = epochs.get(payload.deviceId) ?? 0;
        sentEpochs.push(epoch);
        if (win === 'B' && payload.args?.[0] === 'b-leader') {
          return new Promise((_resolve, reject) => { rejectWindowBLeader = reject; });
        }
        if (win === 'A' && payload.args?.[0] === 'a-post-close-1') {
          return new Promise((resolve) => { resolveWindowAPostClose = resolve; });
        }
        return { ok: true, win, epoch, arg: payload.args?.[0] };
      });

    const invokeA = makeInvoke('A');
    const invokeB = makeInvoke('B');
    const bridgeA = createRemoteReadBridge({ invoke: invokeA, on: windowAEvents.on.bind(windowAEvents) });
    const bridgeB = createRemoteReadBridge({ invoke: invokeB, on: windowBEvents.on.bind(windowBEvents) });

    // Window B starts 2 concurrent unconfirmed reads (leader sends at epoch 0, follower queues).
    const bLeader = bridgeB.invoke('peer-x', history, ['b-leader']);
    const bFollower = bridgeB.invoke('peer-x', history, ['b-follower']);
    expect(sentEpochs).toEqual([0]);

    // Window A calls closeLink('peer-x') and immediately starts 2 new post-close reads before awaiting closeLink echo.
    // Simulate async delivery of CLOSE_LINK so A's post-close calls are already queued when the echo arrives.
    const deferredClose = Promise.withResolvers<void>();
    invokeA.mockImplementationOnce(async (_method: string, payload: { deviceId: string; closeToken?: string }) => {
      await deferredClose.promise;
      const next = (epochs.get(payload.deviceId) ?? 0) + 1;
      epochs.set(payload.deviceId, next);
      broadcast(
        DEVICE_LINK_PUSH.PEER_LINK_CLOSED,
        { deviceId: payload.deviceId, closeEpoch: next, closeToken: payload.closeToken },
      );
      rejectWindowBLeader?.(new Error('[DEVICE_LINK_NOT_CONNECTED] link closed while waiting to reconnect'));
      return { ok: true, closeEpoch: next };
    });

    const closeA = bridgeA.closeLink('peer-x');
    const aPost1 = bridgeA.invoke('peer-x', history, ['a-post-close-1']);
    const aPost2 = bridgeA.invoke('peer-x', history, ['a-post-close-2']);
    deferredClose.resolve();
    await closeA;

    // Window B's queued follower MUST be cancelled immediately and never send a post-close IPC.
    await expect(bLeader).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    await expect(bFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeB).toHaveBeenCalledTimes(1);

    // Window A's own post-close reads must NOT be cancelled by the echoed PEER_LINK_CLOSED carrying A's closeToken.
    resolveWindowAPostClose({ ok: true, win: 'A', arg: 'a-post-close-1' });
    await expect(aPost1).resolves.toEqual({ ok: true, win: 'A', arg: 'a-post-close-1' });
    await expect(aPost2).resolves.toEqual({ ok: true, win: 'A', epoch: 1, arg: 'a-post-close-2' });

    // A main/remote-initiated PEER_LINK_CLOSED (no closeToken) cancels queued reads in Window B as well.
    let rejectMainCloseLeader!: (err: Error) => void;
    invokeB.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectMainCloseLeader = reject; }));
    const b2Leader = bridgeB.invoke('peer-y', history, ['leader']);
    const b2Follower = bridgeB.invoke('peer-y', history, ['follower']);
    broadcast(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'peer-y', closeEpoch: 1 });
    await expect(b2Follower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    rejectMainCloseLeader(new Error('[DEVICE_LINK_NOT_CONNECTED] link closed'));
    await expect(b2Leader).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    expect(invokeB).toHaveBeenCalledTimes(2);
  });

  it('ignores an older foreign PEER_LINK_CLOSED arriving before a local closeLink echo and normalizes padded deviceIds', async () => {
    const events = new EventEmitter();
    let resolveNewLeader!: (value: unknown) => void;
    const deferredClose = Promise.withResolvers<void>();
    let capturedCloseToken: string | undefined;

    const invoke = vi.fn(async (method: string, payload: { deviceId: string; closeToken?: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) {
        capturedCloseToken = payload.closeToken;
        await deferredClose.promise;
        // FIFO main->renderer order: Window B's older close notification arrives BEFORE Window A's own echo.
        events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-fifo', closeEpoch: 1, closeToken: 'foreign-b:c:1' });
        events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-fifo', closeEpoch: 2, closeToken: capturedCloseToken });
        return { ok: true, closeEpoch: 2 };
      }
      if (payload.args?.[0] === 'new-leader') {
        return new Promise((resolve) => { resolveNewLeader = resolve; });
      }
      return { ok: true, arg: payload.args?.[0] };
    });

    const bridge = createRemoteReadBridge({ invoke, on: events.on.bind(events) });

    // Window A closes 'peer-fifo' and immediately starts 2 legitimate post-close reads before awaiting echo.
    const closePromise = bridge.closeLink('peer-fifo');
    const newLeader = bridge.invoke('peer-fifo', history, ['new-leader']);
    const newFollower = bridge.invoke('peer-fifo', history, ['new-follower']);
    deferredClose.resolve();
    await closePromise;

    // Neither the older foreign notification nor A's own echo may cancel A's post-close follower.
    resolveNewLeader({ ok: true, arg: 'new-leader' });
    await expect(newLeader).resolves.toEqual({ ok: true, arg: 'new-leader' });
    await expect(newFollower).resolves.toEqual({ ok: true, arg: 'new-follower' });

    // A LATER foreign close (arriving after A's echo) still cancels subsequent queued followers.
    let resolveThirdLeader!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveThirdLeader = resolve; }));
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_RESET, {}, { deviceId: 'peer-fifo' });
    const thirdLeader = bridge.invoke('peer-fifo', history, ['third-leader']);
    const thirdFollower = bridge.invoke('peer-fifo', history, ['third-follower']);
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-fifo', closeEpoch: 3, closeToken: 'foreign-b:c:2' });
    await expect(thirdFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveThirdLeader({ ok: true });
    await expect(thirdLeader).resolves.toEqual({ ok: true });

    // Whitespace-padded deviceId normalization: padded closeLink(' p ') clears canonical 'p' probe,
    // and canonical PEER_LINK_CLOSED({ deviceId: 'q' }) cancels padded invoke(' q ').
    let resolveOldP!: (value: unknown) => void;
    invoke
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldP = resolve; }))
      .mockImplementationOnce(async (_method: string, payload: { closeToken?: string }) => {
        events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'p', closeEpoch: 1, closeToken: payload.closeToken });
        return { ok: true, closeEpoch: 1 };
      })
      .mockResolvedValueOnce({ ok: true, arg: 'fresh-p' });

    const oldP = bridge.invoke('p', history, ['old-p']);
    await bridge.closeLink(' p ');
    await expect(bridge.invoke('p', history, ['fresh-p'])).resolves.toEqual({ ok: true, arg: 'fresh-p' });
    resolveOldP({ ok: true, arg: 'old-p' });
    await expect(oldP).resolves.toEqual({ ok: true, arg: 'old-p' });

    let resolveOldQ!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveOldQ = resolve; }));
    const qLeader = bridge.invoke(' q ', history, ['q-leader']);
    const qFollower = bridge.invoke(' q ', history, ['q-follower']);
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'q', closeEpoch: 1 });
    await expect(qFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveOldQ({ ok: true, arg: 'q-leader' });
    await expect(qLeader).resolves.toEqual({ ok: true, arg: 'q-leader' });
  });

  it('ignores stale foreign and own PEER_LINK_CLOSED arriving after closeLink resolves without swallowing newer closes', async () => {
    const events = new EventEmitter();
    let capturedCloseToken: string | undefined;
    let resolvePostCloseLeader!: (value: unknown) => void;
    let resolveAfterEchoLeader!: (value: unknown) => void;
    let resolveAfterRejectLeader!: (value: unknown) => void;
    let failNextClose = false;

    const invoke = vi.fn(async (method: string, payload: { deviceId: string; closeToken?: string; args?: unknown[] }) => {
      if (method === DEVICE_LINK_INVOKE.CLOSE_LINK) {
        capturedCloseToken = payload.closeToken;
        if (failNextClose) {
          failNextClose = false;
          throw new Error('[PERMISSION_DENIED] closeLink rejected');
        }
        // Simulate Electron separate Mojo pipes: invoke(CLOSE_LINK) resolves BEFORE webContents.send delivers the echo.
        return { ok: true, closeEpoch: 2 };
      }
      if (payload.args?.[0] === 'post-close-leader') {
        return new Promise((resolve) => { resolvePostCloseLeader = resolve; });
      }
      if (payload.args?.[0] === 'after-echo-leader') {
        return new Promise((resolve) => { resolveAfterEchoLeader = resolve; });
      }
      if (payload.args?.[0] === 'after-reject-leader') {
        return new Promise((resolve) => { resolveAfterRejectLeader = resolve; });
      }
      return { ok: true, arg: payload.args?.[0] };
    });

    const bridge = createRemoteReadBridge({ invoke, on: events.on.bind(events) });

    // 1. closeLink resolves before its matching PEER_LINK_CLOSED push arrives.
    await bridge.closeLink('peer-late-echo');
    expect(capturedCloseToken).toBeTruthy();

    // 2. Caller legitimately starts new concurrent reads after closeLink resolved.
    const postLeader = bridge.invoke('peer-late-echo', history, ['post-close-leader']);
    const postFollower = bridge.invoke('peer-late-echo', history, ['post-close-follower']);

    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-late-echo', closeEpoch: 1 });
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-late-echo', closeEpoch: 2, closeToken: capturedCloseToken });
    resolvePostCloseLeader({ ok: true, arg: 'post-close-leader' });
    await expect(postLeader).resolves.toEqual({ ok: true, arg: 'post-close-leader' });
    await expect(postFollower).resolves.toEqual({ ok: true, arg: 'post-close-follower' });

    // 4. Subsequent foreign PEER_LINK_CLOSED (no closeToken) must still cancel queued followers immediately.
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_RESET, {}, { deviceId: 'peer-late-echo' });
    const afterLeader = bridge.invoke('peer-late-echo', history, ['after-echo-leader']);
    const afterFollower = bridge.invoke('peer-late-echo', history, ['after-echo-follower']);
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-late-echo', closeEpoch: 3 });
    await expect(afterFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveAfterEchoLeader({ ok: true, arg: 'after-echo-leader' });
    await expect(afterLeader).resolves.toEqual({ ok: true, arg: 'after-echo-leader' });

    await bridge.closeLink('peer-foreign-while-unmatched');
    let resolveForeignRaceLeader!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveForeignRaceLeader = resolve; }));
    const foreignRaceLeader = bridge.invoke('peer-foreign-while-unmatched', history, ['foreign-race-leader']);
    const foreignRaceFollower = bridge.invoke('peer-foreign-while-unmatched', history, ['foreign-race-follower']);
    events.emit(
      DEVICE_LINK_PUSH.PEER_LINK_CLOSED,
      {},
      { deviceId: 'peer-foreign-while-unmatched', closeEpoch: 3, closeToken: 'other-window:c:1' },
    );
    await expect(foreignRaceFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveForeignRaceLeader({ ok: true, arg: 'foreign-race-leader' });
    await expect(foreignRaceLeader).resolves.toEqual({ ok: true, arg: 'foreign-race-leader' });

    failNextClose = true;
    await expect(bridge.closeLink('peer-late-echo')).rejects.toThrow('[PERMISSION_DENIED]');
    const rejectedCloseToken = capturedCloseToken;
    const afterRejectLeader = bridge.invoke('peer-late-echo', history, ['after-reject-leader']);
    const afterRejectFollower = bridge.invoke('peer-late-echo', history, ['after-reject-follower']);
    events.emit(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, {}, { deviceId: 'peer-late-echo', closeEpoch: 4, closeToken: rejectedCloseToken });
    await expect(afterRejectFollower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
    resolveAfterRejectLeader({ ok: true, arg: 'after-reject-leader' });
    await expect(afterRejectLeader).resolves.toEqual({ ok: true, arg: 'after-reject-leader' });
  });

  it.each(['succeeded', 'rejected'] as const)(
    'applies a newer foreign close already received when the local close %s',
    async (result) => {
      const { bridge, invoke, read, push } = fixture();
      const closeReply = Promise.withResolvers<{ ok: true; closeEpoch: number }>();
      const readReply = Promise.withResolvers<string>();
      invoke.mockReturnValueOnce(closeReply.promise).mockReturnValueOnce(readReply.promise);

      const localClose = bridge.closeLink('old');
      const leader = read();
      const follower = read();
      const cancelled = expect(follower).rejects.toThrow('[DEVICE_LINK_NOT_CONNECTED]');
      push(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'old', closeEpoch: 2 });

      if (result === 'succeeded') {
        closeReply.resolve({ ok: true, closeEpoch: 1 });
        await expect(localClose).resolves.toEqual({ ok: true });
      } else {
        closeReply.reject(new Error('[PERMISSION_DENIED] closeLink rejected'));
        await expect(localClose).rejects.toThrow('[PERMISSION_DENIED]');
      }
      await cancelled;
      readReply.resolve('leader');
      await expect(leader).resolves.toBe('leader');
      expect(invoke).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the higher local close epoch when two close replies settle out of order', async () => {
    const { bridge, invoke, read, push } = fixture();
    const first = Promise.withResolvers<{ ok: true; closeEpoch: number }>();
    const second = Promise.withResolvers<{ ok: true; closeEpoch: number }>();
    const readReply = Promise.withResolvers<string>();
    invoke.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(readReply.promise).mockResolvedValueOnce('follower');

    const firstClose = bridge.closeLink('old');
    const secondClose = bridge.closeLink('old');
    second.resolve({ ok: true, closeEpoch: 3 });
    await secondClose;
    const leader = read();
    const follower = read();
    push(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'old', closeEpoch: 2 });
    first.resolve({ ok: true, closeEpoch: 1 });
    await firstClose;

    readReply.resolve('leader');
    await expect(leader).resolves.toBe('leader');
    await expect(follower).resolves.toBe('follower');
  });
});
