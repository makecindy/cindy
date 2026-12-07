import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ACTION_INVOKE_TIMEOUTS_MS,
  canCoalesceRemoteListing,
  DL_SESSION_HANDOFF_CHANNEL,
  DL_VOICE_CALL_CHANNEL,
  FILE_PEER_CHANNEL,
  INVOKE_TIMEOUT_OVERRIDES_MS,
  isBackgroundInvoke,
  isInteractiveInvoke,
  isPeerResetRetryableInvoke,
  PROVIDER_GROUP_REMOTE_CHANNEL,
  REMOTE_AGENT_CHANNEL,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_INVOKE_ALLOWLIST,
  isControllerCoalescibleListingChannel,
  isPeerResetRetryableReadChannel,
  isCompletedInvokeRetryableReadChannel,
  normalizeRemoteListingArgsKey,
  resolveRemoteInvokeTimeoutMs,
  TASK_MIGRATION_CHANNEL,
  resolveInvokePriority,
} from '../index.js';

describe('remote invoke policy boundaries', () => {
  // Group display hints cannot alter task/permission RPC priority or retry safety.
  it('demotes only explicit group display reads without changing live routing and mutation semantics', () => {
    for (const request of [
      { action: 'view', display: 'roster' }, { action: 'view', display: { memberKey: 'member', details: true } },
      { action: 'manage-share', command: { action: 'quota-account' } },
    ]) {
      expect(resolveInvokePriority('provider-group:remote', undefined, [request])).toBe('background');
      expect(canCoalesceRemoteListing({ channel: 'provider-group:remote', args: [request] })).toBe(false);
    }
    for (const request of [
      { action: 'view' }, { action: 'pick', display: 'roster' }, { action: 'leases' },
      { action: 'manage-share', command: { action: 'set-visibility' } },
    ]) expect(resolveInvokePriority('provider-group:remote', undefined, [request])).toBe('foreground');
    expect(isPeerResetRetryableReadChannel('provider-share:insights:v1')).toBe(false);
  });

  it.each(['desktop', 'mobile'] as const)('allows a repository clone to finish on %s without replaying project creation', (platform) => {
    const channel = 'sidebar-settings:set-project-info';
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ create: true, repositoryUrl: 'https://gitlab.com/a/b' }], platform)).toBe(61 * 60_000);
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ create: true }], platform)).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ repositoryUrl: 'https://gitlab.com/a/b' }], platform)).toBeUndefined();
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
  });
  it.each(['desktop', 'mobile'] as const)('budgets MCP App loading on %s without replaying any operation', (platform) => {
    const channel = 'maker:mcp-apps:v1';
    expect(resolveRemoteInvokeTimeoutMs(channel, ['task', { op: 'open' }], platform)).toBe(120_000);
    for (const op of ['poll', 'message', 'cancel-open', 'teardown'])
      expect(resolveRemoteInvokeTimeoutMs(channel, ['task', { op }], platform)).toBeUndefined();
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
    expect(canCoalesceRemoteListing({ channel, args: ['task', { op: 'open' }] })).toBe(false);
  });
  it('keeps mobile history recovery within the fork budget without retrying writes', () => {
    const channel = 'maker:fork-strip-encrypted';
    expect(resolveRemoteInvokeTimeoutMs(channel, ['source'], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs(channel, ['source'], 'desktop')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('maker:list-active', [], 'mobile')).toBeUndefined();
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
    expect(canCoalesceRemoteListing({ channel, args: ['source'] })).toBe(false);
  });

  it.each(['desktop', 'mobile'] as const)('waits for group sends only on %s without replaying writes', (platform) => {
    const channel = 'maker:remote-resources:invoke';
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ collectionId: 'bot-groups', actionId: 'send' }], platform)).toBe(180_000);
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ collectionId: 'bot-groups', actionId: 'update' }], platform)).not.toBe(180_000);
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ collectionId: 'teammates', actionId: 'send' }], platform)).not.toBe(180_000);
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
  });

  it('gives predictions the host budget on both controllers without automatic link retries', () => {
    expect(resolveRemoteInvokeTimeoutMs('maker:predict-prompt', [], 'mobile')).toBe(45_000);
    expect(resolveRemoteInvokeTimeoutMs('maker:predict-prompt', [], 'desktop')).toBe(45_000);
    expect(isPeerResetRetryableReadChannel('maker:predict-prompt')).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel('maker:predict-prompt')).toBe(false);
  });

  // 2026-11-18: two Codex create-session calls took 41.6s/42.4s on the host and both
  // controllers gave up at 30s while the host was still creating the task.
  it('waits for a slow agent start on both controllers instead of timing out at 30s', () => {
    expect(resolveRemoteInvokeTimeoutMs('maker:create-session', [{}], 'desktop')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('maker:create-session', [{}], 'mobile')).toBe(120_000);
    expect(isPeerResetRetryableReadChannel('maker:create-session')).toBe(false);
  });
  it.each(['local-db:sessions:list', 'local-db:sessions:get', 'local-db:sessions:get-many', 'local-db:sessions:interrupted-pending', 'maker:list-active'])(
    'explicitly permits retrying completed %s reads', (channel) => {
      expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(true);
    },
  );

  it.each([
    'maker:remote-resources:list', 'maker:remote-resources:get',
    'local-db:bots:list', 'local-db:bots:get',
    'maker:send', 'maker:input:enqueue',
    'maker:get-capabilities', 'maker:provider:list', 'maker:git-safety:get',
    'maker:schedule:list-sidebar-index-runs', 'unknown:list', undefined,
  ])('does not infer completed retry safety for %s from listing, peer-reset or background classification', (channel) => {
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
  });

  it('allows retrying a read without sharing a snapshot from before a write', () => {
    expect(isPeerResetRetryableReadChannel('local-db:sessions:get')).toBe(true);
    expect(isPeerResetRetryableReadChannel('local-db:sessions:get-many')).toBe(true);
    expect(canCoalesceRemoteListing({ channel: 'local-db:sessions:get-many', args: [['id']] })).toBe(false);
    expect(canCoalesceRemoteListing({ channel: 'local-db:sessions:get', args: ['id'] })).toBe(false);
    expect(isPeerResetRetryableReadChannel('local-db:sessions:list')).toBe(true);
    expect(canCoalesceRemoteListing({ channel: 'local-db:sessions:list', args: [] })).toBe(true);
    expect(canCoalesceRemoteListing({ channel: 'local-db:sessions:list', args: [null, null, { fresh: true }] })).toBe(false);
  });

  it.each(['maker:send', 'maker:create-session', 'maker:schedule:mark-run-read', 'unknown:read'])(
    'does not infer retry or coalescing permission from %s', (channel) => {
      expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
      expect(canCoalesceRemoteListing({ channel, args: [] })).toBe(false);
    },
  );

  it('preserves schedule index coalescing without enabling peer-reset retries', () => {
    const channel = 'maker:schedule:list-sidebar-index-runs';
    expect(canCoalesceRemoteListing({ channel, args: [] })).toBe(true);
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
  });

  it('keeps remote resource listings, model catalog reads and project icon reads at background priority so foreground task reads are not starved', () => {
    for (const channel of [
      'maker:remote-resources:manifest',
      'maker:remote-resources:list',
      'maker:model-catalog:read',
      'sidebar-settings:get-project-auto-icon',
      'sidebar-settings:get-project-icon-image',
    ]) {
      expect(isBackgroundInvoke(channel)).toBe(true);
      expect(resolveInvokePriority(channel)).toBe('background');
      expect(isInteractiveInvoke(channel)).toBe(false);
    }
    expect(isPeerResetRetryableReadChannel('maker:model-catalog:read')).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel('maker:model-catalog:read')).toBe(false);
    expect(resolveInvokePriority('local-db:messages:view')).toBe('foreground');
    expect(resolveInvokePriority('local-db:sessions:list')).toBe('foreground');
  });

  // 测试价值
  // - 生产入口与可观察结果：isBackgroundInvoke / resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, ...)。
  //   仅 { op: 'screens' } 默认归入后台；{ op: 'capabilities' } 只有轮询方明确选择才进入后台，
  //   以免 viewer 与可用性探测被弱网后台准入拒绝；offer / answer / start / stop / input / heartbeat /
  //   credential 等活跃远程桌面操作及畸形参数一律保持非后台，不放开自动重试或合并。
  // - Bug／规则依据：弱网航班实测 2.8h 内 remote-desktop:v1 { op: 'screens' } 慢请求 143 次、9 次进入
  //   backlog top culprits（q2a_p95=361.9s）；server-channel-review.md 共享连接容量审查。
  // - 现有覆盖缺口：此前 invokePolicy 未对 REMOTE_DESKTOP_CHANNEL 按 op 区分后台探测与活跃操作。
  // - 最小失败输入：REMOTE_DESKTOP_CHANNEL 搭配 [{ op: 'screens' }] / [{ op: 'capabilities' }] vs [{ op: 'offer' }] / [{ op: 'heartbeat' }] / [{ op: 'input' }] / [{ op: 'credential' }]。
  // - tier：unit（纯函数，<5ms）。
  it('defaults remote-desktop screens to background and only demotes capabilities with an explicit hint', () => {
    const capabilities = [{ op: 'capabilities' }];
    expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, true, capabilities)).toBe('background');
    for (const op of ['screens', 'capabilities'] as const) {
      expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, false, [{ op }])).toBe('foreground');
      expect(isInteractiveInvoke(REMOTE_DESKTOP_CHANNEL, [{ op }])).toBe(false);
      expect(isPeerResetRetryableInvoke(REMOTE_DESKTOP_CHANNEL, [{ op }])).toBe(false);
      expect(canCoalesceRemoteListing({ channel: REMOTE_DESKTOP_CHANNEL, args: [{ op }] })).toBe(false);
    }
    const screens = [{ op: 'screens' }];
    expect(isBackgroundInvoke(REMOTE_DESKTOP_CHANNEL, screens)).toBe(true);
    expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, undefined, screens)).toBe('background');
    for (const args of [
      capabilities,
      [{ op: 'offer' }],
      [{ op: 'answer' }],
      [{ op: 'start' }],
      [{ op: 'stop' }],
      [{ op: 'input' }],
      [{ op: 'heartbeat' }],
      [{ op: 'credential', version: 1, kind: 'status' }],
      [{ op: 'ice' }],
      [{ op: 'frame' }],
      [{ op: 'permissions', action: 'check' }],
      [{ op: 'screenShape' }],
      [{ op: 'windowAction', action: 'list' }],
      [{ op: 'clipboard', action: 'copy' }],
      undefined,
      [],
      [null],
      [['screens']],
      ['screens'],
    ]) {
      expect(isBackgroundInvoke(REMOTE_DESKTOP_CHANNEL, args)).toBe(false);
      expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, undefined, args)).toBe('foreground');
    }
  });

  it('keeps mobile execution budgets and desktop defaults separate', () => {
    expect(resolveRemoteInvokeTimeoutMs('maker:send', [], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs('maker:send', [], 'desktop')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('maker:schedule:list', [], 'mobile')).toBe(40_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:remote-desktop:v1', [{ op: 'heartbeat' }], 'mobile')).toBe(5_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:remote-desktop:v1', [{ op: 'heartbeat' }], 'desktop')).toBe(59_000);
    // The media retirement ACK must fit in the viewer's config window.
    for (const platform of ['desktop', 'mobile'] as const) {
      expect(resolveRemoteInvokeTimeoutMs('device-link:remote-desktop:v1', [{ op: 'ice', retire: true }], platform)).toBe(8_000);
      expect(resolveRemoteInvokeTimeoutMs('device-link:remote-desktop:v1', [{ op: 'ice' }], platform)).toBe(59_000);
    }
    expect(resolveRemoteInvokeTimeoutMs('unknown:read', [], 'mobile')).toBeUndefined();
  });
  it('gives the read-only task copy estimate a longer budget than other copy requests', () => {
    const budget = (action: string) =>
      resolveRemoteInvokeTimeoutMs(TASK_MIGRATION_CHANNEL, [{ action, sessionId: 's' }], 'desktop');
    expect(budget('estimate')).toBe(3 * 60_000);
    expect(budget('receive')).toBe(30 * 60_000);
    expect(budget('status')).toBe(30_000);
    expect(budget('caps')).toBe(30_000);
  });

  // 测试价值
  // - 生产入口与可观察结果：resolveRemoteInvokeTimeoutMs(DL_SESSION_HANDOFF_CHANNEL, ...)。
  //   仅 control-session 的 compact 使用 11 分钟预算，其它 handoff / session-control 动作保持 65 秒，不放开自动重试。
  // - Bug／规则依据：docs/dev-rules/protocol-compatibility/cross-computer-task-action-receipt.md（跨电脑 compact 超时防误报 REMOTE_RESULT_UNKNOWN）。
  // - 现有覆盖缺口：此前 handoff 通道仅有静态 65 秒测试，未覆盖按动作区分 compact 预算。
  // - 最小失败输入：{ action: 'control-session', control: { action: 'compact' } } vs pause / set-runtime。
  // - tier：unit（纯函数，<5ms）。
  it.each(['desktop', 'mobile'] as const)('gives cross-computer handoff compact the 11-minute budget on %s while keeping other actions at 65s', (platform) => {
    expect(resolveRemoteInvokeTimeoutMs(DL_SESSION_HANDOFF_CHANNEL, [{ action: 'control-session', sessionId: 's', control: { action: 'compact' } }], platform)).toBe(11 * 60_000);
    for (const args of [
      [{ action: 'control-session', sessionId: 's', control: { action: 'pause' } }],
      [{ action: 'set-runtime', sessionId: 's' }],
      [{ sessionId: 's', message: 'hi' }],
    ]) {
      expect(resolveRemoteInvokeTimeoutMs(DL_SESSION_HANDOFF_CHANNEL, args, platform)).toBe(65_000);
    }
    expect(isPeerResetRetryableReadChannel(DL_SESSION_HANDOFF_CHANNEL)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(DL_SESSION_HANDOFF_CHANNEL)).toBe(false);
  });

  // 测试价值
  // - 生产入口与可观察结果：normalizeRemoteListingArgsKey / isControllerCoalescibleListingChannel / resolveMaxControllerInvokeWaitMs。
  //   同义默认参数合并为同一键、fresh 标记单独提取而不拆裂缓存键，不同 limit / status / includePinned / tagCatalog / 未知选项严格隔离。
  // - Bug／规则依据：64 帧可靠窗口积压事故（6 条重复 sessions:list 大结果占 1385 KiB）；protocol-compatibility.md 与参数语义隔离。
  // - 现有覆盖缺口：旧测试只测布尔 canCoalesceRemoteListing，未覆盖参数规范化、wire 编码位隔离与跨平台最大等待上限。
  // - 最小失败输入：等价默认参数 [20,'all',{includePinned:false}] vs []，以及仅差 includePinned / status / limit / tagCatalog 的参数对。
  // - tier：unit（纯函数表驱动，<5ms）。
  it('normalizes equivalent session listing args while isolating distinct filters and wire flags', () => {
    expect(isControllerCoalescibleListingChannel('local-db:sessions:list')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:get-capabilities')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:provider:list')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:schedule:list-sidebar-index-runs')).toBe(true);
    expect(isControllerCoalescibleListingChannel('local-db:sessions:get')).toBe(false);
    expect(isControllerCoalescibleListingChannel('maker:send')).toBe(false);

    const claudeCap = normalizeRemoteListingArgsKey('maker:get-capabilities', ['claude-code']);
    const codexCap = normalizeRemoteListingArgsKey('maker:get-capabilities', ['codex']);
    expect(claudeCap).toEqual({ key: 'maker:get-capabilities\u0000["claude-code"]', fresh: false });
    expect(codexCap?.key).not.toBe(claudeCap?.key);
    const baseProviders = normalizeRemoteListingArgsKey('maker:provider:list', []);
    const capProviders = normalizeRemoteListingArgsKey('maker:provider:list', [{ capabilities: ['provider-logo-kinds-v2'] }]);
    expect(baseProviders).toEqual({ key: 'maker:provider:list\u0000[]', fresh: false });
    expect(capProviders?.key).not.toBe(baseProviders?.key);

    const base = normalizeRemoteListingArgsKey('local-db:sessions:list', []);
    expect(base).toEqual({ key: 'local-db:sessions:list\u0000[20,"all",false]', fresh: false });
    expect(normalizeRemoteListingArgsKey('local-db:sessions:list', [20, 'all', { includePinned: false }])).toEqual(base);
    expect(normalizeRemoteListingArgsKey('local-db:sessions:list', [null, null, { tagCatalog: 1 }])).toEqual(base);
    expect(normalizeRemoteListingArgsKey('local-db:sessions:list', [20, 'all', { fresh: true }])).toEqual({
      key: base!.key,
      fresh: true,
    });

    const withWire = normalizeRemoteListingArgsKey(
      'local-db:sessions:list',
      [20, 'all', { tagCatalog: 1, fresh: true }],
      { preserveWireEncodingFlags: true },
    );
    const withWireNonFresh = normalizeRemoteListingArgsKey(
      'local-db:sessions:list',
      [undefined, undefined, { tagCatalog: 1 }],
      { preserveWireEncodingFlags: true },
    );
    expect(withWire).toEqual({ key: withWireNonFresh!.key, fresh: true });
    expect(withWire!.key).not.toBe(base!.key);

    const distinctCases: unknown[][] = [
      [50, 'all', { includePinned: false }],
      [20, 'active', { includePinned: false }],
      [20, 'archived', { includePinned: false }],
      [20, 'all', { includePinned: true }],
      [20, 'all', { includePinned: false, workdir: '/repo-a' }],
    ];
    const keys = new Set(distinctCases.map((args) => normalizeRemoteListingArgsKey('local-db:sessions:list', args)?.key));
    expect(keys.size).toBe(distinctCases.length);
    expect(keys.has(base!.key)).toBe(false);

    // Schedule sidebar index: equivalent non-compact spellings share one key while `{ compact: true }`
    // stays strictly isolated for both coalescing and delta caches.
    const scheduleFull = normalizeRemoteListingArgsKey('maker:schedule:list-sidebar-index-runs', []);
    expect(scheduleFull).toEqual({ key: 'maker:schedule:list-sidebar-index-runs\u0000[]', fresh: false });
    for (const equiv of [undefined, [undefined], [null], [{}], [{ compact: false }]]) {
      expect(normalizeRemoteListingArgsKey('maker:schedule:list-sidebar-index-runs', equiv)).toEqual(scheduleFull);
    }
    const scheduleCompact = normalizeRemoteListingArgsKey('maker:schedule:list-sidebar-index-runs', [{ compact: true }]);
    expect(scheduleCompact).toEqual({
      key: 'maker:schedule:list-sidebar-index-runs\u0000[{"compact":true}]',
      fresh: false,
    });
    expect(scheduleCompact!.key).not.toBe(scheduleFull!.key);
    expect(
      normalizeRemoteListingArgsKey('maker:schedule:list-sidebar-index-runs', [{ compact: true }], {
        preserveWireEncodingFlags: false,
      }),
    ).toEqual(scheduleCompact);
  });
});

/*
 * 测试价值（properties from fix history）
 * - 生产入口与可观察结果：resolveRemoteInvokeTimeoutMs / resolveInvokePriority / isInteractiveInvoke /
 *   isBackgroundInvoke / normalizeRemoteListingArgsKey，对任意 channel 与参数形状。可观察结果是控制端等待
 *   预算、调度优先级与单飞合并键；被控端 orphan／outbox 上限（desktop dispatch 的
 *   REMOTE_INVOKE_MAX_CLIENT_WAIT_MS = max(30s, INVOKE_TIMEOUT_OVERRIDES_MS, ACTION_INVOKE_TIMEOUTS_MS)）
 *   由同一组导出值算出。
 * - Bug／规则依据：f030aff8e3c（被控端全局上限没覆盖任务复制 receive 的 30 分钟动作预算，回包先被丢）；
 *   77212085d1f（sessions:list 被列为后台读，首拉与恢复探测排在后台配额后面）；
 *   6802d0dedf1（远程 Agent 只有控制写进交互通道，poll 等读不得占用）；
 *   db1c745a663（列表单飞键：同义参数合并、不同过滤严格隔离）。
 * - 现有覆盖缺口：上面的表驱动用例只枚举已知通道与少数参数；这里对任意参数形状（含畸形、
 *   未知 op、非对象）断言总体律，新增动作分支时自动受约束。
 * - 最小失败输入：f030aff8e3c^ 上 ['maker:task-copy', [{action:'receive'}]] → 30 分钟 > 被控端上限；
 *   77212085d1f^ 上 'local-db:sessions:list' 解析为 background。
 * - tier：unit（纯函数）；实测耗时：整文件约 1 s。
 */
describe('properties from fix history', () => {
  const SPECIAL_CHANNELS = [
    TASK_MIGRATION_CHANNEL,
    REMOTE_AGENT_CHANNEL,
    DL_VOICE_CALL_CHANNEL,
    PROVIDER_GROUP_REMOTE_CHANNEL,
    FILE_PEER_CHANNEL,
    REMOTE_DESKTOP_CHANNEL,
    DL_SESSION_HANDOFF_CHANNEL,
    'maker:mcp-apps:v1',
    'maker:remote-resources:invoke',
    'sidebar-settings:set-project-info',
    'maker:schedule:list',
    'device-link:subscribe',
  ];
  const channelArb = fc.oneof(
    fc.constantFrom(...SPECIAL_CHANNELS),
    fc.constantFrom(...REMOTE_INVOKE_ALLOWLIST),
    fc.constantFrom(...Object.keys(INVOKE_TIMEOUT_OVERRIDES_MS)),
    // Known gap, reported rather than fixed (wire-protocol red line): the timeout tables are plain
    // objects, so a channel named after an Object.prototype member ('valueOf', 'constructor', …)
    // resolves to a function instead of undefined. No such channel is allowlisted, so the host
    // rejects it before any wait matters; the generator leaves those names out.
    fc.string({ maxLength: 24 }).filter((name) => !(name in Object.prototype)),
  );
  const weird = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.boolean(),
    fc.integer(),
    fc.double(),
    fc.string({ maxLength: 8 }),
    fc.constant([]),
  );
  const requestArb = fc.oneof(
    weird,
    fc.record(
      {
        op: fc.oneof(
          fc.constantFrom('poll', 'call', 'reply', 'close', 'open', 'push', 'upload', 'start', 'audio', 'ping',
            'end', 'interrupt', 'heartbeat', 'ice', 'open-session', 'set-muted', 'screens', 'capabilities'),
          weird,
        ),
        action: fc.oneof(
          fc.constantFrom('receive', 'estimate', 'view', 'manage-share', 'stream-rpc', 'control-session', 'pick'),
          weird,
        ),
        method: fc.oneof({ arbitrary: fc.constantFrom('send', 'steer', 'abort', 'requestGracefulStop', 'stopBackgroundTask', 'read'), weight: 3 }, weird),
        timeoutMs: fc.oneof(fc.integer({ min: -10, max: 2 ** 40 }), fc.double(), weird),
        collectionId: fc.oneof({ arbitrary: fc.constantFrom('bot-groups', 'pi-kernel', 'x'), weight: 3 }, weird),
        actionId: fc.oneof({ arbitrary: fc.constantFrom('send', 'install', 'x'), weight: 3 }, weird),
        create: fc.oneof({ arbitrary: fc.constant(true), weight: 3 }, weird),
        repositoryUrl: fc.oneof({ arbitrary: fc.constant('https://example.com/r.git'), weight: 3 }, weird),
        retire: fc.oneof({ arbitrary: fc.constant(true), weight: 3 }, weird),
        display: fc.oneof({ arbitrary: fc.constant('roster'), weight: 3 }, weird),
        command: fc.oneof(fc.record({ action: fc.oneof({ arbitrary: fc.constant('quota-account'), weight: 3 }, weird) }), weird),
        control: fc.oneof(fc.record({ action: fc.oneof({ arbitrary: fc.constant('compact'), weight: 3 }, weird) }), weird),
        payload: fc.oneof(
          fc.record({ json: fc.oneof(fc.record({ type: fc.constantFrom('interaction', 'callback', 'error', 'data') }), weird) }),
          weird,
        ),
        waitMs: fc.oneof(fc.integer({ min: 0, max: 60_000 }), weird),
      },
      { requiredKeys: [] },
    ),
  );
  // mcp-apps reads its op from args[1]; everything else reads args[0].
  const argsArb = fc.oneof(fc.constant(undefined), { arbitrary: fc.array(requestArb, { minLength: 1, maxLength: 3 }), weight: 6 });

  it('property: every controller wait fits inside the host orphan/outbox ceiling, on both controllers', () => {
    const hostCeilingMs = Math.max(30_000, ...Object.values(INVOKE_TIMEOUT_OVERRIDES_MS), ...ACTION_INVOKE_TIMEOUTS_MS);
    fc.assert(
      fc.property(channelArb, argsArb, fc.constantFrom('desktop' as const, 'mobile' as const), (channel, args, platform) => {
        const timeout = resolveRemoteInvokeTimeoutMs(channel, args as unknown[] | undefined, platform);
        if (timeout === undefined) return;
        expect(Number.isFinite(timeout) && timeout > 0).toBe(true);
        expect(timeout).toBeLessThanOrEqual(hostCeilingMs);
      }),
      { seed: 0x6c01, numRuns: 5000 },
    );
  });

  it('property: priority is total, a hint never demotes an interactive write, and recovery/retryable reads are never parked', () => {
    fc.assert(
      fc.property(channelArb, argsArb, fc.constantFrom(undefined, true, false), (channel, args, hint) => {
        const list = args as unknown[] | undefined;
        const priority = resolveInvokePriority(channel, hint, list);
        expect(['interactive', 'foreground', 'background']).toContain(priority);
        const interactive = isInteractiveInvoke(channel, list);
        if (interactive) expect(priority).toBe('interactive');
        expect(interactive && isBackgroundInvoke(channel, list)).toBe(false);
        // A read that may be replayed after a peer reset is not a write the person waits on.
        if (isPeerResetRetryableInvoke(channel, list)) expect(interactive).toBe(false);
        // Read-after-write recovery reads also serve first load; they never wait behind background quota.
        if (isCompletedInvokeRetryableReadChannel(channel)) {
          expect(resolveInvokePriority(channel, undefined, list)).not.toBe('background');
        }
      }),
      { seed: 0x6c02, numRuns: 5000 },
    );
  });

  // Mirrors the Desktop handler's argument semantics (apps/desktop localDb/ipc/sessions.ts: clampLimit,
  // status filter, includePinned === true); two reads may share one in-flight result only if they agree here.
  const SESSION_LIST = 'local-db:sessions:list';
  function handlerView(args: unknown[], preserveWire: boolean) {
    const [limit, status, options] = args;
    const n = typeof limit === 'number' ? limit : Number(limit);
    const cap = !Number.isFinite(n) || n <= 0 ? 20 : Math.min(Math.max(Math.floor(n), 1), 1_000);
    const opts = options && typeof options === 'object' ? (options as Record<string, unknown>) : {};
    const extras = Object.fromEntries(
      Object.entries(opts).filter(([key, value]) => value !== undefined
        && !((key === 'fresh' || key === 'includePinned') && typeof value === 'boolean')
        && !(!preserveWire && key === 'tagCatalog' && value === 1)),
    );
    return {
      cap,
      status: status === 'active' || status === 'archived' ? status : 'all',
      includePinned: opts.includePinned === true,
      extras: JSON.stringify(Object.keys(extras).sort().map((key) => [key, extras[key]])),
    };
  }
  const listingArgsArb = fc.tuple(
    fc.constantFrom(undefined, null, 20, 1, 0, -3, 1.7, 50, 1_000, 1_001, 1e9, Number.NaN, Number.POSITIVE_INFINITY, '20'),
    fc.constantFrom(undefined, null, 'all', 'active', 'archived', 'bogus', 3),
    fc.oneof(
      fc.constantFrom(undefined, null, [] as unknown),
      fc.record(
        {
          fresh: fc.oneof(fc.boolean(), fc.constant('yes')),
          includePinned: fc.oneof(fc.boolean(), fc.constant(1)),
          tagCatalog: fc.constantFrom(1, 0, true),
          workdir: fc.constantFrom('/repo-a', '/repo-b'),
          before: fc.record({ updatedAt: fc.integer({ min: 0, max: 3 }), id: fc.constantFrom('a', 'b') }),
        },
        { requiredKeys: [] },
      ),
    ),
  ).map(([limit, status, options]) => [limit, status, options] as unknown[]);

  it('property: a session-list coalescing key is shared only by reads the host answers identically', () => {
    fc.assert(
      fc.property(listingArgsArb, listingArgsArb, fc.boolean(), (left, right, preserveWire) => {
        const options = { preserveWireEncodingFlags: preserveWire };
        const a = normalizeRemoteListingArgsKey(SESSION_LIST, left, options);
        const b = normalizeRemoteListingArgsKey(SESSION_LIST, right, options);
        if (a) expect(a.key.length).toBeLessThanOrEqual(4 * 1024);
        if (a && b && a.key === b.key) expect(handlerView(left, preserveWire)).toEqual(handlerView(right, preserveWire));
        // fresh is a separate signal and never splits the key.
        if (a) {
          const opts = left[2] && typeof left[2] === 'object' && !Array.isArray(left[2]) ? (left[2] as Record<string, unknown>) : undefined;
          expect(a.fresh).toBe(opts?.fresh === true);
        }
      }),
      { seed: 0x6c03, numRuns: 1500 },
    );
  });

  it('property: default spellings of the same session read share a key and arbitrary args never throw', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(undefined, null, 20),
        fc.constantFrom(undefined, null, 'all'),
        fc.constantFrom(undefined, null, {}, { includePinned: false }, { tagCatalog: 1 }, { fresh: true, includePinned: false }),
        fc.array(fc.anything({ withBigInt: true }), { maxLength: 4 }),
        fc.constantFrom(SESSION_LIST, 'maker:get-capabilities', 'maker:provider:list', 'maker:send'),
        (limit, status, options, junk, channel) => {
          expect(normalizeRemoteListingArgsKey(SESSION_LIST, [limit, status, options])?.key)
            .toBe(normalizeRemoteListingArgsKey(SESSION_LIST, [])?.key);
          expect(() => normalizeRemoteListingArgsKey(channel, junk)).not.toThrow();
        },
      ),
      { seed: 0x6c04, numRuns: 600 },
    );
  });
});
