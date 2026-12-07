/**
 * 手机在被控电脑上用那台的模型组(Desktop docs/product-rules/model-groups.md §6.3)。
 *
 * 测试价值
 * - 生产入口与可观察结果：transport 的 listModelGroups / resolveModelGroup(经 device-link invoke)、
 *   parseHostModelGroupResult、applyHostModelGroupRoute + buildRemoteCreateSessionOptions 发出的创建参数、
 *   applyHostModelGroupResult 请那台做的记录与说明。
 * - 规则依据：model-groups.md §6.3(由那台电脑选、选出的模型只用于这次新建、那台是旧版本时不显示)；
 *   协议记录 docs/dev-rules/protocol-compatibility/model-groups-remote-pickers.md。
 * - 现有覆盖缺口：手机此前只在伙伴设置里认识模型组，新任务与进行中任务没有这条路径。
 * - 最小失败输入：旧电脑回 CHANNEL_NOT_ALLOWED 时报错而不是不显示，或之后升级了也一直不再问；
 *   换账号后仍显示上一账号的模式，或旧账号读取的迟到结果写进新账号；那台送来坏结果被当成选中；
 *   选出的来源没写进创建参数，或沿用了草稿的 Fast / 另一台电脑的位置；沿用原模型时仍去记绑定。
 * - 2026-11-21 新增的选法：那台电脑把真实选法放在 pick、旧版认识的放在 strategy；这里读 pick。认不出的选法
 *   只是不写标签，模式照样列出(此前整条丢掉，旧手机上就选不到这个模式)。
 * - tier：unit(纯函数与注入 invoke 的 transport，无原生依赖)。
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as modelRoute from '@cindy/maker-shared/model-route';
import { connectedProvidersForAgent } from '@cindy/model-providers/registry';

import { __testing as authOwnerTesting, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createDeviceCatalogRefresh } from '@/device-link/deviceCatalogRefresh';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  applyHostModelGroupResult,
  stageHostSessionModelGroup,
  applyHostModelGroupRoute,
  buildDraftModelGroupQuickEffort,
  buildModelGroupTaskQuickEffort,
  buildHostModelGroupRouteNote,
  hostModelGroupRowEffort,
  modelGroupTaskEffortOverride,
  formatHostModelGroupSwitchOfferModel,
  hostModelGroupUnavailableText,
  isHostModelGroupTaskMissing,
  cachedHostModelGroups,
  cachedHostModelGroupsPayload,
  hostModelGroupHint,
  markHostModelGroupsStale,
  parseHostModelGroupResult,
  parseHostModelGroupSessionBinding,
  parseHostModelGroupSwitchOffer,
  pendingMergedRouteEffort,
  readHostModelGroups,
  watchMissingHostModelGroup,
  resetHostModelGroupsCacheForTests,
  resolveHostModelGroup,
} from '@/session/hostModelGroups';
import {
  implicitMobileSourceRouteSelection,
  isMobileSourceRouteProviderId,
  parseHostModelGroupsPayload,
  resolveMobileSourceRouteStoredIdentity,
  withMobileSourceRoutePluginEngines,
  withMobileSourceRouteProviders,
} from '@/session/sourceRouteProviders';
import { parseCompanionModelGroups } from '@/session/companionProfileData';
import { buildRemoteCreateSessionOptions, type NewSessionDraft } from '@/session/newSession';

const draft: NewSessionDraft = {
  agentKind: 'claude-code', workspaceKind: 'project', workingDir: '/repo', model: 'claude-fable-5',
  providerId: 'xd', effort: 'high', permissionMode: 'default', fastMode: true, firstMessage: 'hi',
  agentDeviceId: 'mac-mini',
};

const routed = {
  outcome: 'routed', groupName: 'Daily', decisionId: 'd1', modelName: 'GPT', sourceName: 'Work',
  route: { agentKind: 'codex', providerId: 'openai-work', model: 'gpt-6', effort: 'medium' },
  why: 'expiring', quota: { usedPercent: 40, resetAtMs: 1_000 }, trace: [{ state: 'picked', limitedUntilMs: null }],
};

describe('the host computer\'s model groups over device-link', () => {
  it('treats an older computer without the channel as having no model groups', async () => {
    const invoke = vi.fn(async () => {
      throw Object.assign(new Error("channel 'model-groups:get' not allowed remotely"), { code: 'CHANNEL_NOT_ALLOWED' });
    }) as unknown as RemoteInvoke;
    await expect(createMobileMakerTransport({ deviceId: 'old-desk', invoke }).listModelGroups()).resolves.toBeNull();
  });

  // Cloud status gap 7 / unit: a local policy refusal must not become an
  // unsupported section. Exercise the same read as the model picker.
  it('does not treat a transport refusal as a missing model groups capability', async () => {
    const error = Object.assign(new Error('Encrypted transport is required'), { code: 'CHANNEL_NOT_ALLOWED' });
    const invoke = vi.fn().mockRejectedValue(error) as unknown as RemoteInvoke;
    await expect(createMobileMakerTransport({ deviceId: 'desk', invoke }).listModelGroups()).rejects.toBe(error);
  });

  it('asks an older computer again after a while, so an upgrade shows its modes without reopening the app', async () => {
    vi.useFakeTimers();
    resetHostModelGroupsCacheForTests();
    setMobileAuthOwner('account-a');
    try {
      const listModelGroups = vi.fn().mockResolvedValueOnce(null)
        .mockResolvedValue({ routes: [{ id: 'daily', name: 'Daily', strategy: 'order', candidates: [] }] });
      await readHostModelGroups('desk', { listModelGroups });
      await readHostModelGroups('desk', { listModelGroups });
      expect(listModelGroups).toHaveBeenCalledTimes(1);
      expect(cachedHostModelGroups('desk')).toBeNull();
      vi.advanceTimersByTime(5 * 60_000);
      await readHostModelGroups('desk', { listModelGroups });
      expect(cachedHostModelGroups('desk')?.map((group) => group.id)).toEqual(['daily']);
    } finally {
      vi.useRealTimers();
      resetHostModelGroupsCacheForTests();
      authOwnerTesting.reset();
    }
  });

  it.each([true, false])('continues to watch for a valid catalog after failed refreshes (route present: %s)', async (present) => {
    setMobileAuthOwner('account-a');
    const listModelGroups = vi.fn()
      .mockResolvedValueOnce({ routes: [] })
      .mockRejectedValueOnce(new Error('disconnected'))
      .mockResolvedValueOnce({ unexpected: true })
      .mockResolvedValue({ routes: present ? [{ id: 'new-route', name: 'New Route' }] : [] });
    const maker = { listModelGroups };
    const deviceId = 'desk';
    const read = () => readHostModelGroups(deviceId, maker);
    const onMissing = vi.fn();
    try {
      expect(await read()).toBe(true);
      const stop = watchMissingHostModelGroup(deviceId, maker, 'new-route', () => true, onMissing);
      expect(await read()).toBe(false);
      expect(await read()).toBe(false);
      expect(listModelGroups).toHaveBeenCalledTimes(3);
      expect(onMissing).not.toHaveBeenCalled();
      markHostModelGroupsStale(deviceId);
      expect(await read()).toBe(true);
      expect(onMissing).toHaveBeenCalledTimes(present ? 0 : 1);
      stop();
      markHostModelGroupsStale(deviceId);
      await read();
      expect(onMissing).toHaveBeenCalledTimes(present ? 0 : 1);
      expect(listModelGroups).toHaveBeenCalledTimes(5);
    } finally {
      resetHostModelGroupsCacheForTests();
      authOwnerTesting.reset();
    }
  });

  // P0-3 / unit: unlike an account switch, a push retires only one host's in-flight answer.
  // The first post-push callers must share one replacement; an idle host is not queried.
  it('discards a pre-push read and shares a single follow-up without touching another host', async () => {
    setMobileAuthOwner('account-a');
    resetHostModelGroupsCacheForTests();
    const result = (id: string) => ({ routes: [{ id, name: id }] });
    let settleOld!: (value: unknown) => void;
    let settleNew!: (value: unknown) => void;
    const listModelGroups = vi.fn().mockResolvedValueOnce(result('shown'))
      .mockImplementationOnce(() => new Promise(resolve => { settleOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { settleNew = resolve; }));
    try {
      await readHostModelGroups('other', { listModelGroups: async () => result('other') });
      await readHostModelGroups('desk', { listModelGroups });
      markHostModelGroupsStale('desk');
      const old = readHostModelGroups('desk', { listModelGroups });
      markHostModelGroupsStale('desk');
      const next = readHostModelGroups('desk', { listModelGroups });
      markHostModelGroupsStale('desk');
      const another = readHostModelGroups('desk', { listModelGroups });
      expect(listModelGroups).toHaveBeenCalledTimes(2);
      settleOld(result('obsolete'));
      expect(await old).toBe(false);
      expect(cachedHostModelGroups('desk')?.[0].id).toBe('shown');
      settleNew(result('new'));
      await Promise.all([next, another]);
      expect(cachedHostModelGroups('desk')?.[0].id).toBe('new');
      markHostModelGroupsStale('desk');
      expect(cachedHostModelGroups('desk')?.[0].id).toBe('new');
      expect(cachedHostModelGroups('other')?.[0].id).toBe('other');
      expect(listModelGroups).toHaveBeenCalledTimes(3);
    } finally {
      resetHostModelGroupsCacheForTests();
      authOwnerTesting.reset();
    }
  });

  // P0-3 / unit: a transient failure is not a successful TTL read. Two concurrent
  // picker reads must share the failure, then a new read can recover without a second push.
  it('retains the displayed groups on a failed refresh and allows an immediate single-flight retry', async () => {
    setMobileAuthOwner('account-a');
    resetHostModelGroupsCacheForTests();
    const listModelGroups = vi.fn().mockResolvedValueOnce({ routes: [{ id: 'shown', name: 'Shown' }] })
      .mockRejectedValueOnce(new Error('disconnected'))
      .mockResolvedValueOnce({ routes: [{ id: 'next', name: 'Next' }] });
    const read = () => readHostModelGroups('desk', { listModelGroups });
    try {
      await read();
      const shown = cachedHostModelGroupsPayload('desk');
      markHostModelGroupsStale('desk');
      expect(await Promise.all([read(), read()])).toEqual([false, false]);
      expect(cachedHostModelGroupsPayload('desk')).toBe(shown);
      expect(await Promise.all([read(), read()])).toEqual([true, true]);
      expect(cachedHostModelGroups('desk')?.[0].id).toBe('next');
      expect(await read()).toBe(false);
      expect(listModelGroups).toHaveBeenCalledTimes(3);
    } finally {
      resetHostModelGroupsCacheForTests();
      authOwnerTesting.reset();
    }
  });

  // P0-3 / unit: an idle picker can have a snapshot without scheduled catalog work.
  // Forgetting that peer must retire both an in-flight read and a caller waiting behind it.
  it('cannot restore a forgotten host from an in-flight read or a queued reread', async () => {
    setMobileAuthOwner('account-a');
    resetHostModelGroupsCacheForTests();
    const refresh = createDeviceCatalogRefresh({ readProviders: vi.fn(), readCapabilities: vi.fn(), connectionEpoch: () => 1 });
    const result = { routes: [{ id: 'shown', name: 'Shown' }] };
    let finish!: (value: unknown) => void;
    const listModelGroups = vi.fn().mockResolvedValueOnce(result)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(result);
    const read = () => readHostModelGroups('desk', { listModelGroups });
    try {
      await read();
      refresh.notify('desk', 'groups');
      const old = read();
      refresh.notify('desk', 'groups');
      const queued = read();
      refresh.cancel('desk');
      expect(cachedHostModelGroups('desk')).toBeNull();
      finish(result);
      expect(await Promise.all([old, queued])).toEqual([false, false]);
      expect(cachedHostModelGroups('desk')).toBeNull();
      expect(listModelGroups).toHaveBeenCalledTimes(2);
    } finally {
      refresh.dispose();
      resetHostModelGroupsCacheForTests();
      authOwnerTesting.reset();
    }
  });

  it('keeps each account\'s modes apart and drops a late answer from the previous account', async () => {
    resetHostModelGroupsCacheForTests();
    const daily = { routes: [{ id: 'daily', name: 'Daily', strategy: 'order', candidates: [] }] };
    try {
      setMobileAuthOwner('account-a');
      await readHostModelGroups('desk', { listModelGroups: vi.fn().mockResolvedValue(daily) });
      expect(cachedHostModelGroups('desk')?.map((group) => group.id)).toEqual(['daily']);
      // Switching accounts hides A's answer at once.
      setMobileAuthOwner('account-b');
      expect(cachedHostModelGroups('desk')).toBeNull();

      // A read started under B finishes after switching back to A: B's answer is not shown to A.
      let finishLate!: (value: unknown) => void;
      const late = readHostModelGroups('desk', { listModelGroups: () => new Promise((resolve) => { finishLate = resolve; }) });
      setMobileAuthOwner('account-a');
      const listA = vi.fn().mockResolvedValue({ routes: [] });
      await readHostModelGroups('desk', { listModelGroups: listA });
      finishLate(daily);
      await late;
      expect(listA).toHaveBeenCalledTimes(1);
      expect(cachedHostModelGroups('desk')).toEqual([]);
    } finally {
      resetHostModelGroupsCacheForTests();
      authOwnerTesting.reset();
    }
  });

  it('asks the host to pick and builds the new task from its pick, without Fast or the old location', async () => {
    const invoke = vi.fn(async () => routed) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: 'desk', invoke });
    const result = parseHostModelGroupResult(await maker.resolveModelGroup({ selection: { type: 'route', id: 'daily' }, context: { hasImages: true } }));
    expect(invoke).toHaveBeenCalledWith('desk', 'model-groups:resolve', [{ selection: { type: 'route', id: 'daily' }, context: { hasImages: true } }]);
    const opts = buildRemoteCreateSessionOptions(applyHostModelGroupRoute(draft, result));
    expect(opts).toMatchObject({ agentKind: 'codex', providerId: 'openai-work', model: 'gpt-6', effort: 'medium', fastMode: false });
    expect(opts).not.toHaveProperty('agentDeviceId');
  });

  // 2026-12-01 回归：模型组/合并路由选到远程插件引擎(acp + agentDeviceId)时，
  // applyHostModelGroupRoute 必须同步把 agentDeviceId 写进 pluginEngine，否则 buildRemoteCreateSessionOptions 会丢掉远程设备。
  it('preserves agentDeviceId when a host model group routes to a remote plugin engine', () => {
    const acpRemote = parseHostModelGroupResult({
      outcome: 'routed',
      groupName: 'Smart',
      decisionId: 'd-acp',
      modelName: 'Gemini 3 Pro',
      sourceName: 'Antigravity',
      route: {
        agentKind: 'acp',
        providerId: 'acp-plugin:_ns__local__antigravity:antigravity',
        model: 'gemini-3-pro',
        effort: 'high',
        agentDeviceId: 'mac-studio',
      },
      why: 'order',
      trace: [],
    });
    const opts = buildRemoteCreateSessionOptions(applyHostModelGroupRoute(draft, acpRemote));
    expect(opts).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__antigravity:antigravity',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'mac-studio',
    });
  });

  it.each([
    { name: 'unknown outcome', raw: { outcome: 'picked' } },
    { name: 'routed without a usable route', raw: { ...routed, route: { agentKind: 'acp', providerId: 'x', model: 'y' } } },
    { name: 'not an object', raw: 'routed' },
  ])('rejects a malformed host answer: $name', ({ raw }) => {
    expect(parseHostModelGroupResult(raw)).toBeNull();
  });

  it('keeps the draft when the host has no usable source, and only commits the decision', () => {
    const unavailable = parseHostModelGroupResult({ outcome: 'unavailable', groupName: 'Daily', decisionId: 'd2', trace: [] });
    expect(applyHostModelGroupRoute(draft, unavailable)).toBe(draft);
    const maker = {
      commitModelGroupDecision: vi.fn(async () => undefined),
      bindModelGroupSession: vi.fn(async () => undefined),
      writeModelGroupRouteNote: vi.fn(async () => undefined),
    };
    applyHostModelGroupResult(maker, 's1', 'daily', unavailable, { pluginName: 'Daily', outcome: 'kept' });
    expect(maker.commitModelGroupDecision).toHaveBeenCalledWith('d2');
    expect(maker.bindModelGroupSession).not.toHaveBeenCalled();
    expect(maker.writeModelGroupRouteNote).toHaveBeenCalledWith({ sessionId: 's1', note: { pluginName: 'Daily', outcome: 'kept' } });
  });

  it.each([
    { supported: [], deferred: 'high', displayEffort: 'high', checkedEffort: null },
    { supported: ['medium'], deferred: 'high', displayEffort: 'high', checkedEffort: null },
    { supported: ['low', 'medium'], deferred: 'high', displayEffort: 'high', checkedEffort: null },
    { supported: ['medium', 'high'], deferred: 'high', displayEffort: 'high', checkedEffort: 'high' },
    { supported: ['low', 'medium'], deferred: undefined, displayEffort: 'medium', checkedEffort: 'medium' },
  ])('keeps the staged effort visible without expanding the supported options: %j', ({ supported, deferred, displayEffort, checkedEffort }) => {
    expect(pendingMergedRouteEffort(supported, 'medium', deferred)).toEqual({ displayEffort, checkedEffort });
  });

  // unit: an existing task's picker saves a route for the next send; the preview's
  // device and model never appear in this write. New tasks still bind concrete sources.
  it('sends the existing-task bind request and requires the host acknowledgment', async () => {
    const maker = { bindModelGroupSession: vi.fn(async () => ({ deferred: true })) };
    await expect(stageHostSessionModelGroup(maker, 'task', 'daily', {
      effort: 'high', taskEffort: true, fastMode: false, location: { agentDeviceId: null },
    })).resolves.toEqual({ staged: true });
    expect(maker.bindModelGroupSession).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'task', selection: { type: 'route', id: 'daily' },
      deferSelection: { effort: 'high', taskEffort: true, fastMode: false, location: { agentDeviceId: null } },
    });
  });

  // unit (#15910): a refused stage keeps the host's reason so the app can say what stopped it,
  // and a task the host no longer has is told apart from an older host lacking the channel.
  it('returns the host refusal when staging a route fails', async () => {
    const refusal = Object.assign(new Error('[NOT_FOUND] Task not found'), { code: 'NOT_FOUND' });
    const maker = { bindModelGroupSession: vi.fn(async () => { throw refusal; }) };
    const stage = await stageHostSessionModelGroup(maker, 'task', 'daily');
    expect(stage).toEqual({ staged: false, error: refusal });
    expect(isHostModelGroupTaskMissing(refusal)).toBe(true);
    expect(isHostModelGroupTaskMissing(new Error("[NOT_FOUND] no local IPC handler for channel 'model-groups:bind-session'"))).toBe(false);
    expect(isHostModelGroupTaskMissing(new Error('[HARNESS_SWITCH_NOT_READY] Model selection changed'))).toBe(false);
  });

  // unit (#15910): with no usable source the notice says why each source was skipped.
  it('explains why each source of an unavailable route was skipped', () => {
    const unavailable = parseHostModelGroupResult({
      outcome: 'unavailable', groupName: 'Expert', trace: [
        { state: 'skipped', why: 'limited', modelName: 'Opus', sourceName: 'Anthropic', model: 'opus', providerId: 'anthropic' },
        { state: 'skipped', why: 'unavailable', modelName: 'GPT', sourceName: 'OpenAI', agentDeviceId: 'studio' },
        { state: 'skipped', why: 'somethingNew', modelName: 'Future', sourceName: 'Lab' },
        { state: 'standby', why: 'standby', modelName: 'Kept', sourceName: 'Lab' },
      ],
    });
    const t = ((key: string, values?: Record<string, unknown>) =>
      (values ? `${key}${JSON.stringify(values)}` : key)) as unknown as Parameters<typeof hostModelGroupUnavailableText>[2];
    const text = hostModelGroupUnavailableText(unavailable, 'Fallback', t, (id) => `Device(${id})`);
    expect(text.startsWith('models.modelGroups.picker.switchUnavailableWhy')).toBe(true);
    expect(text).toContain('Opus · Anthropic');
    expect(text).toContain('models.modelGroups.why.limited');
    expect(text).toContain('Device(studio)');
    expect(text).toContain('models.modelGroups.why.unavailable');
    expect(text).not.toContain('Future');
    expect(text).not.toContain('Kept');
    expect(hostModelGroupUnavailableText(parseHostModelGroupResult({ outcome: 'unavailable', groupName: '', trace: [] }), 'Fallback', t, String))
      .toBe('models.modelGroups.picker.switchUnavailable{"name":"Fallback"}');
  });

  it('records which source the task uses when the host picked one', () => {
    const maker = {
      commitModelGroupDecision: vi.fn(async () => undefined),
      bindModelGroupSession: vi.fn(async () => undefined),
      writeModelGroupRouteNote: vi.fn(async () => undefined),
    };
    applyHostModelGroupResult(maker, 's1', 'daily', parseHostModelGroupResult(routed), null);
    expect(maker.bindModelGroupSession).toHaveBeenCalledWith({
      sessionId: 's1', selection: { type: 'route', id: 'daily' },
      route: { agentKind: 'codex', providerId: 'openai-work', model: 'gpt-6' },
    });
    expect(maker.writeModelGroupRouteNote).not.toHaveBeenCalled();
  });

  it('propagates matching transient errors when throwOnError is supplied and swallows deterministic errors', async () => {
    const transient = Object.assign(new Error('queue busy'), { retryable: true });
    const maker = {
      commitModelGroupDecision: vi.fn(async () => undefined),
      bindModelGroupSession: vi.fn(async () => { throw transient; }),
      writeModelGroupRouteNote: vi.fn(async () => undefined),
    };
    await expect(
      applyHostModelGroupResult(maker, 's1', 'daily', parseHostModelGroupResult(routed), null, {
        throwOnError: (err) => (err as { retryable?: boolean })?.retryable === true,
      }),
    ).rejects.toThrow('queue busy');

    maker.bindModelGroupSession.mockRejectedValueOnce(new Error('CHANNEL_NOT_ALLOWED'));
    await expect(
      applyHostModelGroupResult(maker, 's1', 'daily', parseHostModelGroupResult(routed), null, {
        throwOnError: (err) => (err as { retryable?: boolean })?.retryable === true,
      }),
    ).resolves.toBeUndefined();
  });
});

describe('host model group strategies', () => {
  it('reads the real strategy and keeps modes whose strategy this app does not know', () => {
    const groups = parseCompanionModelGroups({ routes: [
      { id: 'w', name: 'Weighted', strategy: 'rotate', pick: 'weighted', effort: 'high', candidates: [] },
      { id: 'n', name: 'Newer', strategy: 'someday', effort: '   ', candidates: [
        { agentKind: 'codex', providerId: 'a', model: 'gpt', effort: 'max', off: true },
        { agentKind: 'codex', providerId: 'b', model: 'gpt', effort: ' low ' },
      ] },
      { id: 'o', name: 'Old host', strategy: 'order', candidates: [] },
    ] });
    expect(groups?.map((group) => [group.id, group.strategy, group.effort])).toEqual([
      ['w', 'weighted', 'high'],
      ['n', undefined, 'low'],
      ['o', 'order', undefined],
    ]);
    const t = ((key: string) => key) as Parameters<typeof hostModelGroupHint>[1];
    expect(hostModelGroupHint(groups![1]!, t)).toContain('models.options.effortLevels.low');
  });

  // 2026-12-04 回归（含旧主机混合配置）：
  // 1) 新主机下启用来源各有不同 effort 时标记 mixedEffort: true、不误报单一 effort，保留 routeEffort 与 candidateEfforts 供已落地匹配；
  // 2) 旧主机省略 route.effort 且启用来源未统一时同样标记 mixedEffort: true，不静默归为首个来源或 medium。
  it('detects mixed per-source efforts and preserves candidate overrides without flattening legacy routes', () => {
    const groups = parseCompanionModelGroups({
      routes: [
        {
          id: 'mixed',
          name: 'Expert',
          strategy: 'expiring',
          effort: 'high',
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'opus', effort: 'max', merged: { id: 'auto:anthropic', model: 'opus' } },
            { agentKind: 'codex', providerId: 'openai', model: 'gpt' },
          ],
        },
        {
          id: 'legacy-mixed',
          name: 'Legacy',
          strategy: 'order',
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'opus', effort: 'high' },
            { agentKind: 'codex', providerId: 'openai', model: 'gpt', effort: 'low' },
          ],
        },
        {
          id: 'uniform-override',
          name: 'Uniform',
          strategy: 'order',
          effort: 'medium',
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'opus', effort: 'xhigh' },
            { agentKind: 'codex', providerId: 'openai', model: 'gpt', effort: 'xhigh' },
          ],
        },
      ],
    });
    expect(groups?.[0]).toMatchObject({
      id: 'mixed',
      mixedEffort: true,
      routeEffort: 'high',
      candidateEfforts: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', effort: 'max', mergedId: 'auto:anthropic', mergedModel: 'opus' },
      ],
    });
    expect(groups?.[0]?.effort).toBeUndefined();
    expect(groups?.[1]).toMatchObject({
      id: 'legacy-mixed',
      mixedEffort: true,
    });
    expect(groups?.[1]?.effort).toBeUndefined();
    expect(groups?.[2]).toMatchObject({
      id: 'uniform-override',
      effort: 'xhigh',
      routeEffort: 'medium',
    });
    expect(groups?.[2]?.mixedEffort).toBeUndefined();
    // 新建任务显示路由默认，即使来源各自不同或全部覆写成另一个档。旧主机无路由默认时沿用迁移规则。
    const t = ((key: string) => key) as Parameters<typeof hostModelGroupHint>[1];
    const setEffort = vi.fn();
    for (const [index, expected] of ['high', 'medium', 'medium'].entries()) {
      const group = groups![index]!;
      const draft = buildDraftModelGroupQuickEffort(group, null, t, setEffort);
      expect(draft.effort).toBe('');
      expect(draft.recommendedEffort).toBe(expected);
      expect(draft.effortLabel).toBe(`models.options.effortLevels.${expected}`);
      expect(hostModelGroupHint(group, t)).toContain(draft.effortLabel);
    }
    expect(setEffort).not.toHaveBeenCalled();
    const draft = buildDraftModelGroupQuickEffort(groups![0]!, null, t, setEffort);
    expect(draft.customOption?.label).toBe('models.modelGroups.picker.followRoute');
    draft.onChange('high');
    expect(setEffort).toHaveBeenLastCalledWith('high');
    const override = buildDraftModelGroupQuickEffort(groups![0]!, 'max', t, setEffort);
    expect(override.effortLabel).toBe('models.options.effortLevels.max');
    override.onChange('low');
    expect(setEffort).toHaveBeenLastCalledWith('low');
    override.customOption!.onSelect();
    expect(setEffort).toHaveBeenLastCalledWith(undefined);
  });

  // 2026-12-06 用户要求：自定义路由行尾也有强度胶囊，能显示、能设置，不写「自定义」。没选中的行挑一档 = 选中这条路由
  // 并给这个任务定这一档；与电脑 #15763 同一口径，没有来源单独设档时挑回路由默认档就是跟随路由(不记覆盖)。
  it('picks a route with a task effort from an unselected row and never labels the effort as custom', async () => {
    const groups = parseCompanionModelGroups({
      routes: [
        { id: 'plain', name: 'Plain', strategy: 'order', effort: 'medium', candidates: [{ agentKind: 'cc', providerId: 'a', model: 'opus' }] },
        {
          id: 'mixed',
          name: 'Mixed',
          strategy: 'order',
          effort: 'high',
          candidates: [
            { agentKind: 'cc', providerId: 'a', model: 'opus', effort: 'max' },
            { agentKind: 'codex', providerId: 'b', model: 'gpt' },
          ],
        },
      ],
    })!;
    const pick = vi.fn((_id: string, _override: string | undefined) => true);
    const rowEffort = hostModelGroupRowEffort(groups, 'models.modelGroups.picker.taskEffortHint', pick);
    expect(rowEffort.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(rowEffort.hint).toBe('models.modelGroups.picker.taskEffortHint');
    expect(await rowEffort.onPick('plain', 'medium')).toBe(true);
    expect(pick).toHaveBeenLastCalledWith('plain', undefined);
    await rowEffort.onPick('plain', 'xhigh');
    expect(pick).toHaveBeenLastCalledWith('plain', 'xhigh');
    // 有来源单独设档：选路由默认档 = 统一用这一档，要记下；「跟随路由」不记。
    await rowEffort.onPick('mixed', 'high');
    expect(pick).toHaveBeenLastCalledWith('mixed', 'high');
    await rowEffort.onPick('mixed', null);
    expect(pick).toHaveBeenLastCalledWith('mixed', undefined);
    expect(modelGroupTaskEffortOverride(groups[0]!, 'medium')).toBeUndefined();
    expect(modelGroupTaskEffortOverride(groups[1]!, 'high')).toBe('high');
    pick.mockClear();
    expect(await rowEffort.onPick('gone', 'low')).toBe(false);
    expect(await rowEffort.onPick('plain', 'turbo')).toBe(false);
    expect(pick).not.toHaveBeenCalled();
    // 进行中任务待切换时用的同一份：写具体档位，提示写「仅当前任务」。
    const t = ((key: string) => key) as Parameters<typeof hostModelGroupHint>[1];
    const pending = buildModelGroupTaskQuickEffort(groups[1]!, null, t, vi.fn(), 'models.modelGroups.picker.taskEffortHint');
    expect(pending.effortLabel).toBe('models.options.effortLevels.high');
    expect(pending.customOption?.label).toBe('models.modelGroups.picker.followRoute');
    expect(pending.hint).toBe('models.modelGroups.picker.taskEffortHint');
  });

  it('explains the new strategies in the route note', () => {
    const routed = (why: string, usedPercent?: number) => parseHostModelGroupResult({
      outcome: 'routed', groupName: 'G', route: { agentKind: 'codex', providerId: 'a', model: 'gpt' },
      modelName: 'GPT', sourceName: 'A', why, quota: usedPercent === undefined ? null : { usedPercent, resetAtMs: null }, trace: [],
    });
    // 翻译函数原样回 key 与参数，看说明里写的是哪一句。
    const t = ((key: string, values?: Record<string, unknown>) => (values?.left !== undefined ? `${key}:${values.left}` : key)) as never;
    const reason = (why: string, usedPercent?: number) => buildHostModelGroupRouteNote(routed(why, usedPercent), 'Kept', t, 'en', () => '')?.reason;
    expect(reason('headroom', 26)).toBe('models.modelGroups.why.headroomQuota:74');
    expect(reason('headroom')).toBe('models.modelGroups.why.headroom');
    expect(reason('drainNext')).toBe('models.modelGroups.why.drainNext');
    expect(reason('weighted')).toBe('models.modelGroups.why.weighted');
    // Newer hosts send an older stand-in in `why` and the real reason in `pickWhy`.
    const fromNewHost = parseHostModelGroupResult({
      outcome: 'routed', groupName: 'G', route: { agentKind: 'codex', providerId: 'a', model: 'gpt' },
      modelName: 'GPT', sourceName: 'A', why: 'order', pickWhy: 'drainNext', quota: null, trace: [],
    });
    expect(buildHostModelGroupRouteNote(fromNewHost, 'Kept', t, 'en', () => '')?.reason).toBe('models.modelGroups.why.drainNext');
    const usageHabitFromHost = parseHostModelGroupResult({
      outcome: 'routed', groupName: 'G', route: { agentKind: 'codex', providerId: 'a', model: 'gpt' },
      modelName: 'GPT', sourceName: 'A', why: 'expiring', pickWhy: 'usageHabit', quota: { usedPercent: 30, resetAtMs: null }, trace: [],
    });
    expect(buildHostModelGroupRouteNote(usageHabitFromHost, 'Kept', t, 'en', () => '')?.reason).toBe('models.modelGroups.why.usageHabitQuota:70');
    expect(reason('usageHabit')).toBe('models.modelGroups.why.usageHabit');
    expect(reason('autoBalance')).toBe('models.modelGroups.why.autoBalance');
    expect(reason('lessBusy')).toBe('models.modelGroups.why.lessBusy');
    expect(reason('secondaryFallback')).toBe('models.modelGroups.why.secondaryFallback');
    expect(reason('paygFallback')).toBe('models.modelGroups.why.paygFallback');
    expect(reason('tierFallback')).toBe('models.modelGroups.why.tierFallback');
  });

  it('preserves route fastMode, parses sourceRoutes + expandedRoutes, and parses binding / switchOffer', async () => {
    const fastRouted = parseHostModelGroupResult({
      ...routed,
      route: { ...routed.route, fastMode: 'ultrafast' },
    });
    expect(fastRouted?.outcome === 'routed' ? fastRouted.route.fastMode : null).toBe('ultrafast');
    expect(applyHostModelGroupRoute(draft, fastRouted).fastMode).toBe('ultrafast');

    resetHostModelGroupsCacheForTests();
    setMobileAuthOwner('account-sr');
    try {
      const invoke = vi.fn(async () => ({
        routes: [{ id: 'daily', name: 'Daily', strategy: 'order', candidates: [] }],
        sourceRoutes: [{ id: 'sr1', name: 'Claude Pool', sources: [{ providerId: 'p1' }, { providerId: 'p2', agentDeviceId: 'mac-2' }] }],
        expandedRoutes: [{
          id: 'sr1:claude-opus', name: 'Claude Opus', parent: { id: 'sr1', name: 'Claude Pool' },
          candidates: [
            { agentKind: 'cc', providerId: 'p1', model: 'claude-opus' },
            { agentKind: 'cc', providerId: 'p2', model: 'claude-opus', agentDeviceId: 'mac-2' },
          ],
        }],
      })) as unknown as RemoteInvoke;
      const maker = createMobileMakerTransport({ deviceId: 'desk', invoke });
      await readHostModelGroups('desk', maker);
      expect(invoke).toHaveBeenCalledWith('desk', 'model-groups:get', [{ includeSourceRoutes: true }]);
      const payload = cachedHostModelGroupsPayload('desk');
      expect(payload?.sourceRoutes).toHaveLength(1);
      expect(payload?.expandedRoutes).toHaveLength(1);
      const localProviders = [
        { id: 'p1', name: 'P1', agents: ['claude-code'], connected: true, models: { 'claude-code': [{ id: 'claude-opus', name: 'Opus', efforts: ['high'] }] }, routing: {} },
      ] as any;
      const remoteMap = new Map([
        ['mac-2', [{ id: 'p2', name: 'P2', agents: ['claude-code'], connected: true, models: { 'claude-code': [{ id: 'claude-opus', name: 'Opus', efforts: ['high'] }] }, routing: {} }] as any],
      ]);
      const merged = withMobileSourceRouteProviders(localProviders, payload, remoteMap);
      // 2026-11-30 用户裁决：合并后的条目排在前面(选择器把它收进「智能路由」那一块)，成员照常各列一项。
      expect(merged.providers.map((p) => p.id)).toEqual(['sroute:sr1', 'p1']);
      expect(isMobileSourceRouteProviderId('sroute:sr1')).toBe(true);
      expect(merged.mergedOf('p2', 'claude-opus', 'mac-2')).toEqual({ providerId: 'sroute:sr1', modelId: 'claude-opus' });
      // 只记着一个成员的选择留在成员自己那一项；选着那条路由才显示成合并后的条目。
      expect(merged.shownAs('p1')).toBeNull();
      expect(merged.shownAs('p1', 'sr1:claude-opus')).toBe('sroute:sr1');
      expect(merged.hit('sroute:sr1', 'claude-opus')?.route.id).toBe('sr1:claude-opus');
      expect(implicitMobileSourceRouteSelection(payload, { providerId: 'p1', model: 'claude-opus' })).toEqual({ type: 'route', id: 'sr1:claude-opus' });
    } finally {
      resetHostModelGroupsCacheForTests();
      authOwnerTesting.reset();
    }

    expect(parseHostModelGroupSessionBinding({
      selection: { type: 'route', id: 'sr1:claude-opus' },
      routeName: 'Claude Pool',
      parentId: 'sr1',
      parentName: 'Claude Pool',
      isSourceRoute: true,
      autoSwitch: true,
      taskEffort: true,
      taskEffortLevel: 'xhigh',
      pendingSwitch: true,
      deferredEffort: 'max',
      deferredFastMode: 'ultrafast',
    })).toMatchObject({
      routeName: 'Claude Pool',
      isSourceRoute: true,
      autoSwitch: true,
      taskEffort: true,
      taskEffortLevel: 'xhigh',
      pendingSwitch: true,
      deferredEffort: 'max',
      deferredFastMode: 'ultrafast',
    });

    expect(parseHostModelGroupSwitchOffer({
      selection: { type: 'route', id: 'daily' },
      groupName: 'Daily',
      agentKind: 'codex',
      providerId: 'openai-2',
      model: 'gpt-6',
      agentDeviceId: 'share:s1',
      fastMode: true,
      modelName: 'GPT 6',
      sourceName: 'Shared',
      crossEngine: false,
      crossLocation: true,
    })).toMatchObject({ providerId: 'openai-2', agentDeviceId: 'share:s1', fastMode: true, crossLocation: true });
  });

  it('sends object payload for model-groups:switch-offer and top-level sshHostId for model-groups:resolve', async () => {
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'model-groups:resolve') {
        return {
          outcome: 'routed',
          groupName: 'Daily',
          route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5' },
          modelName: 'GPT-5.5',
          sourceName: 'Codex',
          why: 'order',
          trace: [],
        };
      }
      return null;
    }) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: 'desk', invoke });

    await maker.getModelGroupSwitchOffer('sess-1');
    expect(invoke).toHaveBeenCalledWith('desk', 'model-groups:switch-offer', [{ sessionId: 'sess-1' }]);

    await resolveHostModelGroup(maker, 'daily', undefined, { agentDeviceId: null, sshHostId: 'ssh-host-1' });
    expect(invoke).toHaveBeenCalledWith('desk', 'model-groups:resolve', [{
      selection: { type: 'route', id: 'daily' },
      location: { agentDeviceId: null },
      sshHostId: 'ssh-host-1',
    }]);
  });

  // 2026-11-27 回归：被控电脑在供应商路由里取消某个来源(source.off=true)后，
  // 手机端选择器同样应将其恢复为独立供应商且不再映射回合并路由。
  it('leaves turned-off source route members listed independently on mobile', () => {
    const provider = (id: string) => ({
      id, name: id, source: 'builtin', agents: ['codex'], auth: { method: 'api-key' }, connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: [] }] },
    }) as unknown as import('@cindy/model-providers').ProviderView;
    const payload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        sources: [{ providerId: 'openai' }, { providerId: 'own-gpt', off: true }, { providerId: 'openai', agentDeviceId: 'share:s1', off: true }],
      }],
      expandedRoutes: [{
        id: 'src:gpt-6',
        name: 'GPT-6',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6' },
          { agentKind: 'codex', providerId: 'own-gpt', model: 'gpt-6', off: true },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', agentDeviceId: 'share:s1', off: true },
        ],
      }],
    });
    const remote = new Map([['share:s1', [provider('openai')]]]);
    const listed = withMobileSourceRouteProviders([provider('openai'), provider('own-gpt')], payload, remote);
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'openai', 'own-gpt']);
    // 取消参与的成员不算这条合并的供应商的成员：存下的选择不会被找回到合并后的那一行。
    expect(listed.mergedOf('own-gpt', 'gpt-6')).toBeNull();
    expect(listed.mergedOf('openai', 'gpt-6', 'share:s1')).toBeNull();
    expect(listed.mergedOf('openai', 'gpt-6')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6' });
    expect(implicitMobileSourceRouteSelection(payload, { providerId: 'own-gpt', model: 'gpt-6' })).toBeNull();
    expect(implicitMobileSourceRouteSelection(payload, { providerId: 'openai', model: 'gpt-6', agentDeviceId: 'share:s1' })).toBeNull();
  });

  // 2026-11-27 回归：手机端未绑定托管(keepMember: true)的进行中任务保留当前成员单列，
  // 且跨前缀 wire id 的成员在托管中映射回合并条目的代表 modelId。
  it('keeps detached current member visible and maps cross-prefix member wire id on mobile', () => {
    const provider = (id: string, modelId: string) => ({
      id, name: id, source: 'builtin', agents: ['codex'], auth: { method: 'api-key' }, connected: true, routing: { codex: {} },
      models: { codex: [{ id: modelId, name: 'GPT-6', efforts: [] }] },
    }) as unknown as import('@cindy/model-providers').ProviderView;
    const payload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }, { providerId: 'openai', agentDeviceId: 'share:s1' }],
      }],
      expandedRoutes: [{
        id: 'src:gpt-6',
        name: 'GPT-6',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6' },
          { agentKind: 'codex', providerId: 'byok-1', model: 'byok/gpt-6' },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', agentDeviceId: 'share:s1' },
        ],
      }],
    });
    const remote = new Map([['share:s1', [provider('openai', 'gpt-6')]]]);
    const listed = withMobileSourceRouteProviders(
      [provider('openai', 'gpt-6'), provider('byok-1', 'byok/gpt-6')],
      payload,
      remote,
    );
    // 没有托管、运行在分享上的任务留在成员自己那一项。
    expect(listed.shownAs('openai', null, 'share:s1')).toBeNull();
    // 成员照常各列一项；托管中落在带前缀的成员上时，合并条目里对应的是代表模型。
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'openai', 'byok-1']);
    expect(listed.shownModelId('byok-1', 'byok/gpt-6', 'src:gpt-6')).toBe('gpt-6');
    expect(listed.mergedOf('byok-1', 'byok/gpt-6')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6' });
  });

  // 测试价值
  // - 生产入口与可观察结果：parseHostModelGroupsPayload 与 withMobileSourceRouteProviders 拼出的合并条目名字里的来源数。
  // - Bug／规则依据：2026-11-29 用户裁决，别家插件引擎里同名的模型自动算作这一家合并路由的一个来源(model-groups.md §3.5)；
  //   2026-11-30 自审发现手机只数并进来的成员，同一条路由电脑上写 2 个来源、手机上写 1 个。
  // - 现有覆盖缺口：手机端没有带 sameModelsOnly 来源的用例。
  // - 最小失败输入：一个 Anthropic 连接 + 一个只并同名模型的插件引擎来源(开着 / 关掉)。
  // - tier：unit（纯函数，Node 环境）。
  it('counts a plugin engine that only lends its same-named models as a source, without merging it', () => {
    const anthropic = {
      id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'api-key' },
      connected: true, routing: { 'claude-code': {} },
      models: { 'claude-code': [{ id: 'claude-opus', name: 'Opus', efforts: [] }] },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const listedWith = (off: boolean) => withMobileSourceRouteProviders([anthropic], parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [{ id: 'auto:anthropic', name: 'Anthropic', sources: [
        { providerId: 'anthropic' },
        { providerId: 'acp-plugin:antigravity:agy', sameModelsOnly: true, ...(off ? { off: true } : {}) },
      ] }],
      expandedRoutes: [{
        id: 'src:opus', name: 'Opus', parent: { id: 'auto:anthropic', name: 'Anthropic' },
        candidates: [
          { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'claude-opus' },
        ],
      }],
    }), undefined, (name, members) => `${name} · ${members}`);
    expect(listedWith(false).providers.map((item) => item.name)).toEqual(['Anthropic · 2', 'Anthropic']);
    expect(listedWith(true).providers.map((item) => item.name)).toEqual(['Anthropic · 1', 'Anthropic']);
    // 选中的仍是这一家自己的成员；引擎那一项手机不列。
    expect(listedWith(false).hit('sroute:auto:anthropic', 'claude-opus')?.candidate.providerId).toBe('anthropic');
  });

  // 与桌面相同：路由只剩被隐藏的模型时，合并后的条目仍在(空的)，成员照常各列一项(2026-11-30 起成员不再被收起)。
  // 真实入口为 withMobileSourceRouteProviders；此前没有零可见模型用例。最小输入：一个来源、一条 hidden child。Tier: unit。
  it('keeps the merged entry, now empty, when all expanded models are hidden', () => {
    const own = {
      id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'api-key' },
      connected: true, routing: { codex: {} }, models: { codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: [] }] },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const payload = parseHostModelGroupsPayload({
      routes: [], sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai' }] }],
      expandedRoutes: [{ id: 'src:hidden', name: 'Hidden', parent: { id: 'auto:openai', name: 'OpenAI' }, hidden: true,
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }] }],
    });
    const listed = withMobileSourceRouteProviders([own], payload);
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'openai']);
    expect(listed.hit('sroute:auto:openai', 'gpt-6')).toBeNull();
  });

  // 测试价值
  // - 生产入口与可观察结果：parseHostModelGroupsPayload 与 withMobileSourceRouteProviders / isModelVisible。
  // - Bug／规则依据：2026-11-28 对齐桌面端 MODEL_GROUP_EXPANDED_LIMIT(512) 避免截断，并防止首成员 hidden/suspended
  //   污染合并供应商及按真实成员判定模型可见性。
  // - 现有覆盖缺口：此前用例未测试超过 128 条展开路由、首成员隐藏/停用及成员级可见性覆盖。
  // - 最小失败输入：150 条 expandedRoutes 被旧上限 128 截断；首成员 hidden=true/suspended=true 导致合并条目继承隐藏态。
  // - tier：unit（纯函数，Node 环境）。
  it('retains up to 512 expanded routes, ignores hidden/suspended first member, and evaluates member visibility on mobile', () => {
    const manyExpanded = Array.from({ length: 150 }, (_, index) => ({
      id: `src:m-${index}`,
      name: `Model ${index}`,
      parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: `m-${index}` }],
    }));
    const bigPayload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai' }] }],
      expandedRoutes: manyExpanded,
    });
    expect(bigPayload?.expandedRoutes).toHaveLength(150);

    const hiddenFirst = {
      id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'api-key' },
      connected: true, hidden: true, suspended: true, subscriptionAccountPool: 'openai',
      routing: { codex: {} },
      models: { codex: [{ id: 'gpt-6', name: 'GPT-6', defaultEnabled: false, efforts: [] }] },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const healthySecond = {
      id: 'byok-1', name: 'BYOK', source: 'builtin', agents: ['codex'], auth: { method: 'api-key' },
      connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'byok/gpt-6', name: 'GPT-6', defaultEnabled: false, efforts: [] }] },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const payload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] }],
      expandedRoutes: [{
        id: 'src:gpt-6',
        name: 'GPT-6',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6' },
          { agentKind: 'codex', providerId: 'byok-1', model: 'byok/gpt-6' },
        ],
      }],
    });
    const listed = withMobileSourceRouteProviders([hiddenFirst, healthySecond], payload);
    const merged = listed.providers.find((item) => item.id === 'sroute:auto:openai')!;
    expect(merged.hidden).toBeUndefined();
    expect(merged.suspended).toBeUndefined();
    expect(merged.subscriptionAccountPool).toBeUndefined();
    expect(merged.connected).toBe(true);
    expect(listed.hit('sroute:auto:openai', 'byok/gpt-6')?.candidate.providerId).toBe('byok-1');
    expect(listed.usageMember('sroute:auto:openai')?.provider.id).toBe('byok-1');
    expect(
      listed.isModelVisible('sroute:auto:openai', 'byok/gpt-6', 'codex', (member) => member.providerId === 'byok-1'),
    ).toBe(true);
    expect(
      listed.isModelVisible('sroute:auto:openai', 'byok/gpt-6', 'codex', () => false),
    ).toBe(false);
  });

  // 2026-12-02 用户反馈（PR #14390）：连接旧主机时，自动合成路由名若仍带单账号邮箱，手机端也剥离后再拼来源数，手工路由保持原名。Tier: unit。
  it('strips single-account email from auto source route names while preserving manual names', () => {
    const xai = {
      id: 'xai', name: 'xAI · dashhuang@gmail.com', source: 'builtin', agents: ['pi'], auth: { method: 'oauth' },
      connected: true, logoKind: 'xai', routing: { pi: {} },
      models: { pi: [{ id: 'grok-4.7', name: 'Grok 4.7', defaultEnabled: true, efforts: [] }] },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const payload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [
        { id: 'auto:xai', name: 'xAI · dashhuang@gmail.com', sources: [{ providerId: 'xai' }, { providerId: 'xai', agentDeviceId: 'mac-2' }] },
        { id: 'manual:team', name: '团队 xAI', sources: [{ providerId: 'xai' }] },
      ],
      expandedRoutes: [
        { id: 'src:auto', name: 'Grok 4.7', parent: { id: 'auto:xai', name: 'xAI · dashhuang@gmail.com' }, candidates: [{ agentKind: 'pi', providerId: 'xai', model: 'grok-4.7' }] },
        { id: 'src:manual', name: 'Grok 4.7', parent: { id: 'manual:team', name: '团队 xAI' }, candidates: [{ agentKind: 'pi', providerId: 'xai', model: 'grok-4.7' }] },
      ],
    });
    const remote = new Map([['mac-2', [{ ...xai, name: 'xAI' }]]]);
    const listed = withMobileSourceRouteProviders([xai], payload, remote, (name, count) => `${name} · 智能路由（${count} 个来源）`);
    expect(listed.providers.find((item) => item.id === 'sroute:auto:xai')?.name).toBe('xAI · 智能路由（2 个来源）');
    expect(listed.providers.find((item) => item.id === 'sroute:manual:team')?.name).toBe('团队 xAI · 智能路由（1 个来源）');
  });

  it('keeps enabled routing when another member disables it, scopes hits by agent, and deduplicates model ids', () => {
    const enabledMember = {
      id: 'openai-a', name: 'OpenAI A', source: 'builtin', agents: ['codex', 'claude-code', 'pi'], auth: { method: 'api-key' },
      connected: true,
      routing: { codex: { upstream: 'https://a.example', authStrategy: 'bearer' }, 'claude-code': { upstream: 'https://a.example', authStrategy: 'bearer' }, pi: { upstream: 'https://a.example', authStrategy: 'bearer' } },
      models: {
        codex: [{ id: 'gpt-6', name: 'GPT-6', defaultEnabled: true, efforts: [] }],
        'claude-code': [{ id: 'shared-id', name: 'Shared CC', defaultEnabled: true, efforts: [] }],
        pi: [{ id: 'shared-id', name: 'Shared Pi', defaultEnabled: true, efforts: [] }],
      },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const disabledMember = {
      id: 'openai-b', name: 'OpenAI B', source: 'builtin', agents: ['codex'], auth: { method: 'api-key' },
      connected: true,
      routing: { codex: { upstream: 'https://b.example', authStrategy: 'bearer', disabled: true } },
      models: {
        codex: [{ id: 'gpt-6', name: 'GPT-6', defaultEnabled: true, efforts: [] }],
      },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const payload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [
        { id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai-a' }, { providerId: 'openai-b' }] },
      ],
      expandedRoutes: [
        { id: 'src:codex-1', name: 'GPT-6', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6' }] },
        { id: 'src:codex-dup', name: 'GPT-6 Dup', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6' }] },
        { id: 'src:cc-shared', name: 'Shared CC', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'cc', providerId: 'openai-a', model: 'shared-id' }] },
        { id: 'src:pi-shared', name: 'Shared Pi', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'pi', providerId: 'openai-a', model: 'shared-id' }] },
      ],
    });
    const listed = withMobileSourceRouteProviders([enabledMember, disabledMember], payload);
    const merged = listed.providers.find((item) => item.id === 'sroute:auto:openai')!;
    expect(merged.routing.codex?.disabled).toBeUndefined();
    expect(merged.models.codex?.map((m) => m.id)).toEqual(['gpt-6']);
    expect(listed.hit('sroute:auto:openai', 'shared-id', 'claude-code')?.route.id).toBe('src:cc-shared');
    expect(listed.hit('sroute:auto:openai', 'shared-id', 'pi')?.route.id).toBe('src:pi-shared');
    expect(
      listed.isModelVisible('sroute:auto:openai', 'shared-id', 'claude-code', (member) => member.agent === 'claude-code'),
    ).toBe(true);
    expect(
      listed.isModelVisible('sroute:auto:openai', 'shared-id', 'pi', (member) => member.agent === 'pi'),
    ).toBe(true);

    // Plugin engine merged route deduplicates repeated model ids as well.
    const acpEngine = {
      key: 'antigravity:a',
      providerId: 'acp-plugin:antigravity:a',
      name: 'Antigravity A',
      availability: { state: 'available' as const },
      models: [{ id: 'gem-1', displayName: 'Gem 1', efforts: [] }],
      permissionModes: [],
      defaultPermissionMode: 'ask',
    };
    const acpPayload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [
        { id: 'auto:ag', name: 'Antigravity', sources: [{ providerId: 'acp-plugin:antigravity:a' }] },
      ],
      expandedRoutes: [
        { id: 'src:ag-1', name: 'Gem 1', parent: { id: 'auto:ag', name: 'Antigravity' }, candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:antigravity:a', model: 'gem-1' }] },
        { id: 'src:ag-2', name: 'Gem 1 Dup', parent: { id: 'auto:ag', name: 'Antigravity' }, candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:antigravity:a', model: 'gem-1' }] },
      ],
    });
    const acpListed = withMobileSourceRoutePluginEngines([acpEngine], acpPayload);
    const mergedAcp = acpListed.engines.find((item) => item.providerId === 'sroute:auto:ag')!;
    expect(mergedAcp.models.map((m) => m.id)).toEqual(['gem-1']);
    expect(acpListed.hit('sroute:auto:ag', 'gem-1')?.route.id).toBe('src:ag-1');
  });

  it('gates routed models on member runtime eligibility and prefers usable representatives when deduplicating', () => {
    const disabledCodexConnected = {
      id: 'openai-a', name: 'OpenAI A', source: 'builtin', agents: ['codex', 'claude-code'], auth: { method: 'api-key' },
      connected: true,
      routing: {
        codex: { upstream: 'https://a.example', authStrategy: 'bearer', disabled: true },
        'claude-code': { upstream: 'https://a.example', authStrategy: 'bearer' },
      },
      models: {
        codex: [{ id: 'model-x', name: 'Model X', defaultEnabled: true, efforts: [] }],
        'claude-code': [{ id: 'claude-1', name: 'Claude 1', defaultEnabled: true, efforts: [] }],
      },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const enabledCodexConnected = {
      id: 'openai-b', name: 'OpenAI B', source: 'builtin', agents: ['codex'], auth: { method: 'api-key' },
      connected: true,
      routing: { codex: { upstream: 'https://b.example', authStrategy: 'bearer' } },
      models: {
        codex: [{ id: 'model-y', name: 'Model Y', defaultEnabled: true, efforts: [] }],
      },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const enabledCodexDisconnected = {
      id: 'openai-off', name: 'OpenAI Off', source: 'builtin', agents: ['codex'], auth: { method: 'api-key' },
      connected: false,
      routing: { codex: { upstream: 'https://off.example', authStrategy: 'bearer' } },
      models: {
        codex: [{ id: 'model-y', name: 'Model Y Off', defaultEnabled: true, efforts: [] }],
      },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const payload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [
        { id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai-a' }, { providerId: 'openai-b' }, { providerId: 'openai-off' }] },
      ],
      expandedRoutes: [
        { id: 'src:cc-1', name: 'Claude 1', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'cc', providerId: 'openai-a', model: 'claude-1' }] },
        { id: 'src:codex-x', name: 'Model X', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'codex', providerId: 'openai-a', model: 'model-x' }] },
        // Duplicate expanded children for model-y: unavailable child appears FIRST, usable child SECOND.
        { id: 'src:codex-y-off', name: 'Model Y Off', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'codex', providerId: 'openai-off', model: 'model-y' }] },
        { id: 'src:codex-y-live', name: 'Model Y Live', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'codex', providerId: 'openai-b', model: 'model-y' }] },
      ],
    });

    // 1) All connected members disable codex (even with disconnected enabled member): codex stays disabled & excluded.
    const onlyDisabledAndDisconnected = withMobileSourceRouteProviders([disabledCodexConnected, enabledCodexDisconnected], payload);
    const mergedNoCodex = onlyDisabledAndDisconnected.providers.find((item) => item.id === 'sroute:auto:openai')!;
    expect(mergedNoCodex.connected).toBe(true);
    expect(mergedNoCodex.routing.codex?.disabled).toBe(true);
    expect(connectedProvidersForAgent(onlyDisabledAndDisconnected.providers, 'codex')).toEqual([]);

    // 2) Mixed members: member B enables codex (model-y) while member A disables codex (model-x).
    //    model-x MUST NOT be exposed under codex; deduplicated model-y MUST dispatch to usable child src:codex-y-live.
    const mixed = withMobileSourceRouteProviders([disabledCodexConnected, enabledCodexConnected, enabledCodexDisconnected], payload);
    const mergedMixed = mixed.providers.find((item) => item.id === 'sroute:auto:openai')!;
    expect(mergedMixed.models.codex?.map((m) => m.id)).toEqual(['model-y']);
    expect(mixed.hit('sroute:auto:openai', 'model-x', 'codex')).toBeNull();
    expect(mixed.hit('sroute:auto:openai', 'model-y', 'codex')?.route.id).toBe('src:codex-y-live');
    expect(mixed.hit('sroute:auto:openai', 'model-y', 'codex')?.candidate.providerId).toBe('openai-b');

    // 3) Symmetric check for plugin engines: duplicate children with unavailable first and usable second prefer the usable hit.
    const acpOff = {
      key: 'ag:off', providerId: 'acp-plugin:ag:off', name: 'AG Off',
      availability: { state: 'unavailable' as const },
      models: [{ id: 'gem-1', displayName: 'Gem 1 Off', efforts: [] }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const acpLive = {
      key: 'ag:live', providerId: 'acp-plugin:ag:live', name: 'AG Live',
      availability: { state: 'available' as const },
      models: [{ id: 'gem-1', displayName: 'Gem 1 Live', efforts: [] }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const acpDupPayload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [
        { id: 'auto:ag', name: 'Antigravity', sources: [{ providerId: 'acp-plugin:ag:off' }, { providerId: 'acp-plugin:ag:live' }] },
      ],
      expandedRoutes: [
        { id: 'src:ag-off', name: 'Gem 1 Off', parent: { id: 'auto:ag', name: 'Antigravity' }, candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:ag:off', model: 'gem-1' }] },
        { id: 'src:ag-live', name: 'Gem 1 Live', parent: { id: 'auto:ag', name: 'Antigravity' }, candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:ag:live', model: 'gem-1' }] },
      ],
    });
    const acpDedup = withMobileSourceRoutePluginEngines([acpOff, acpLive], acpDupPayload);
    const mergedAcpDedup = acpDedup.engines.find((item) => item.providerId === 'sroute:auto:ag')!;
    expect(mergedAcpDedup.models.map((m) => m.id)).toEqual(['gem-1']);
    expect(acpDedup.hit('sroute:auto:ag', 'gem-1')?.route.id).toBe('src:ag-live');
    expect(acpDedup.hit('sroute:auto:ag', 'gem-1')?.candidate.providerId).toBe('acp-plugin:ag:live');
  });

  // 协议兼容（handlersCore.ts accountId / providerGroupExhausted）：多账号本地选路/切换提议透传 accountId，
  // 跨机路由剥离 accountId；供应商组撞上限时 switch-offer 附带 providerGroupExhausted: true。tier: unit。
  it('forwards local accountId on bind and providerGroupExhausted on switch-offer', async () => {
    const parsed = parseHostModelGroupResult({
      outcome: 'routed',
      groupName: 'Daily',
      decisionId: 'dec-acc',
      route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', accountId: 'acct-2' },
      modelName: 'GPT-6',
      sourceName: 'OpenAI #2',
      why: 'headroom',
    });
    expect(parsed?.outcome === 'routed' && parsed.route.accountId).toBe('acct-2');

    // 跨机路由不携带本机 accountId（与宿主 handlersCore 校验一致）。
    const remoteParsed = parseHostModelGroupResult({
      outcome: 'routed',
      groupName: 'Daily',
      route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', agentDeviceId: 'mac-2', accountId: 'acct-2' },
      modelName: 'GPT-6',
      sourceName: 'Mac 2',
      why: 'order',
    });
    expect(remoteParsed?.outcome === 'routed' && remoteParsed.route.accountId).toBeUndefined();

    const offer = parseHostModelGroupSwitchOffer({
      selection: { type: 'route', id: 'daily' },
      groupName: 'Daily',
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6',
      accountId: 'acct-3',
      modelName: 'GPT-6',
      sourceName: 'OpenAI #3',
      crossEngine: false,
    });
    expect(offer?.accountId).toBe('acct-3');

    const invoke = vi.fn(async () => null) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: 'desk', invoke });
    await applyHostModelGroupResult(maker, 'sess-acc', 'daily', parsed, null);
    expect(invoke).toHaveBeenCalledWith('desk', 'model-groups:bind-session', [{
      sessionId: 'sess-acc',
      selection: { type: 'route', id: 'daily' },
      route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', accountId: 'acct-2' },
    }]);

    await maker.getModelGroupSwitchOffer('sess-acc', { providerGroupExhausted: true });
    expect(invoke).toHaveBeenCalledWith('desk', 'model-groups:switch-offer', [{
      sessionId: 'sess-acc',
      providerGroupExhausted: true,
    }]);
  });

  // 合并插件引擎（ACP）供应商路由 + 隐式挂接边界（sameModelsOnly / hidden parent）+ sroute: 身份还原。tier: unit。
  it('merges plugin engine source routes, honors sameModelsOnly/hidden parents, and resolves stored sroute identity', () => {
    const localAgy = {
      key: 'antigravity:agy',
      providerId: 'acp-plugin:antigravity:agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high' as const] }],
      permissionModes: [],
      defaultPermissionMode: 'ask',
    };
    const sharedAgy = { ...localAgy, deviceId: 'share:s1', deviceName: 'Alice' };
    const payload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [
        {
          id: 'auto:agy',
          name: 'Antigravity',
          sources: [
            { providerId: 'acp-plugin:antigravity:agy' },
            { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:s1' },
          ],
        },
        {
          id: 'auto:claude',
          name: 'Claude',
          sources: [
            { providerId: 'anthropic' },
            { providerId: 'acp-plugin:antigravity:agy', sameModelsOnly: true },
          ],
        },
        {
          id: 'auto:hidden',
          name: 'Hidden',
          hidden: true,
          sources: [{ providerId: 'acp-plugin:other:eng' }],
        },
      ],
      expandedRoutes: [
        {
          id: 'auto:agy:gemini-4-neon',
          name: 'Gemini 4 Neon',
          parent: { id: 'auto:agy', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:s1' },
          ],
        },
        {
          id: 'auto:claude:opus',
          name: 'Claude Opus',
          parent: { id: 'auto:claude', name: 'Claude' },
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus' },
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'claude-opus' },
          ],
        },
        {
          id: 'auto:hidden:m1',
          name: 'M1',
          parent: { id: 'auto:hidden', name: 'Hidden' },
          candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:other:eng', model: 'm1' }],
        },
      ],
    });

    const merged = withMobileSourceRoutePluginEngines(
      [localAgy, sharedAgy],
      payload,
      (name, count) => `${name} (${count})`,
    );
    // 虚拟合并条目排在前面，真实成员照常保留；混有内置供应商的 auto:claude 不重复拼出插件合并条目。
    expect(merged.engines.map((item) => [item.providerId, item.deviceId ?? null])).toEqual([
      ['sroute:auto:agy', null],
      ['acp-plugin:antigravity:agy', null],
      ['acp-plugin:antigravity:agy', 'share:s1'],
    ]);
    expect(merged.engines[0].name).toBe('Antigravity (2)');
    expect(merged.hit('sroute:auto:agy', 'gemini-4-neon')?.route.id).toBe('auto:agy:gemini-4-neon');
    expect(merged.shownAs('acp-plugin:antigravity:agy', 'auto:agy:gemini-4-neon')).toBe('sroute:auto:agy');
    expect(merged.mergedOf('acp-plugin:antigravity:agy', 'gemini-4-neon', 'share:s1')).toEqual({
      providerId: 'sroute:auto:agy',
      modelId: 'gemini-4-neon',
    });

    // 隐式路由支持 ACP 合并成员，但排除 sameModelsOnly 独立来源与隐藏的父路由。
    expect(implicitMobileSourceRouteSelection(payload, {
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
    })).toEqual({ type: 'route', id: 'auto:agy:gemini-4-neon' });
    expect(implicitMobileSourceRouteSelection(payload, {
      providerId: 'acp-plugin:antigravity:agy',
      model: 'claude-opus',
    })).toBeNull();
    expect(implicitMobileSourceRouteSelection(payload, {
      providerId: 'acp-plugin:other:eng',
      model: 'm1',
    })).toBeNull();

    // 虚拟 sroute: 身份还原为真实成员，不泄漏 sroute:。
    const anthropic = {
      id: 'anthropic', name: 'Anthropic', agents: ['claude-code'], connected: true, routing: {},
      models: { 'claude-code': [{ id: 'claude-opus', name: 'Claude Opus', efforts: [] }] },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const mergedBuiltIn = withMobileSourceRouteProviders([anthropic], payload);
    expect(resolveMobileSourceRouteStoredIdentity(mergedBuiltIn, 'sroute:auto:claude', 'claude-opus')).toEqual({
      providerId: 'anthropic',
      modelId: 'claude-opus',
      agentDeviceId: null,
    });

    // Synthetic sroute: entries must strip member subscriptionPool alongside subscriptionAccountPool.
    const createdSub = {
      id: 'openai-sub-a1b2c3d4', name: 'OpenAI · two', source: 'builtin', agents: ['codex'], connected: true,
      auth: { method: 'oauth' }, subscriptionPool: 'openai', subscriptionAccountPool: 'openai', routing: {},
      models: { codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: [] }] },
    } as unknown as import('@cindy/model-providers').ProviderView;
    const subPayload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: [{ providerId: createdSub.id }] }],
      expandedRoutes: [{
        id: 'auto:openai:gpt-6', name: 'GPT-6', strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [{ agentKind: 'codex', providerId: createdSub.id, model: 'gpt-6' }],
      }],
    });
    const mergedSub = withMobileSourceRouteProviders([createdSub], subPayload);
    const virtualSub = mergedSub.providers.find((item) => item.id === 'sroute:auto:openai');
    expect(virtualSub).toBeDefined();
    expect(virtualSub?.subscriptionPool).toBeUndefined();
    expect(virtualSub?.subscriptionAccountPool).toBeUndefined();
  });
});

// #14225, unit: existing-task picker must use the legacy concrete-model
// write + binding for the same ACP engine/location; every other new-host
// choice still stages a route. The transport tests above only cover the two
// requests separately, not the branch selecting between them.
it.each([
  { name: 'same local ACP', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null, targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, immediate: true },
  { name: 'same controlled host ACP', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: 'desk', targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, immediate: true },
  { name: 'same remote ACP', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: 'share:peer', targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: 'share:peer', immediate: true },
  { name: 'other ACP provider', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null, targetKind: 'acp', targetProvider: 'acp-plugin:other:engine', targetDevice: undefined, immediate: false },
  { name: 'other ACP location', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: 'share:peer', targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, immediate: false },
  { name: 'builtin to ACP', runningKind: 'codex', runningProvider: 'openai', runningDevice: null, targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, immediate: false },
  { name: 'builtin same source', runningKind: 'codex', runningProvider: 'openai', runningDevice: null, targetKind: 'codex', targetProvider: 'openai', targetDevice: undefined, immediate: false },
])('chooses the existing-task route write boundary: $name', async scenario => {
  const source = readFileSync(new URL('../../app/sessions/[sessionId].tsx', import.meta.url), 'utf8');
  const start = source.indexOf('  const switchSessionByModelGroup = useCallback(');
  const callback = source.slice(start, source.indexOf('  const detachSessionModelGroup =', start));
  const compiled = ts.transpileModule(callback + '\nreturn switchSessionByModelGroup;', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const result = { ...routed, supportsDeferredSessionSelection: true, route: {
    agentKind: scenario.targetKind, providerId: scenario.targetProvider, model: 'B',
    ...(scenario.targetDevice ? { agentDeviceId: scenario.targetDevice } : {}),
  } };
  const bind = vi.fn(async (request: { deferSelection?: unknown }) => request.deferSelection ? { deferred: true } : {});
  const maker = { bindModelGroupSession: bind, commitModelGroupDecision: vi.fn(async () => {}) };
  let currentModel = 'A';
  const selectComposerPluginEngine = vi.fn(async (selection: { modelId: string }) => { currentModel = selection.modelId; return true; });
  const deps = {
    ...modelRoute, useCallback: (fn: unknown) => fn,
    currentSession: { agentKind: scenario.runningKind, providerId: scenario.runningProvider, agentDeviceId: scenario.runningDevice, model: 'A' },
    pluginEngineTask: scenario.runningKind === 'acp', currentPluginEngineIsRemote: !!scenario.runningDevice && scenario.runningDevice !== 'desk',
    canUseRemoteSessionControls: true, controlBusy: false, sessionHostModelGroups: [], deviceId: 'desk',
    maker, nextAgentDeviceId: null, agentLocationMovable: true, selectComposerPluginEngine,
    selectUnifiedComposerModel: vi.fn(), sessionId: 'task', showTransientNotice: vi.fn(), t: (key: string) => key,
    deviceIdRef: { current: 'desk' }, resolveHostModelGroup: async () => result, isPluginEngineEffort: () => false,
    stageHostSessionModelGroup, applyHostModelGroupResult, remoteAgentCatalogs: [],
    hostModelGroupUnavailableText, isHostModelGroupTaskMissing, humanizeRemoteError: String,
  };
  const pick = new Function(...Object.keys(deps), compiled)(...Object.values(deps));
  expect(await pick('r')).toBe(true);
  expect(currentModel).toBe(scenario.immediate ? 'B' : 'A');
  if (scenario.immediate) {
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ selection: { type: 'route', id: 'r' }, route: result.route }));
  } else {
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ selection: { type: 'route', id: 'r' }, deferSelection: {} }));
  }
});

// 2026-12-02 回归：手机端透传自定义路由 note（去控制字符、上限 300 字），并在副标题中展示单行说明。
it('sanitizes custom route note on mobile and includes flattened note in hostModelGroupHint', () => {
  const groups = parseCompanionModelGroups({
    routes: [
      { id: 'expert', name: '专家', note: '  复杂架构\x00设计\n疑难排障  ', strategy: 'expiring', candidates: [{ id: '1' }, { id: '2' }] },
      { id: 'long', name: '长备注', note: 'x'.repeat(400), strategy: 'order', candidates: [] },
    ],
  }) ?? [];
  expect(groups[0]?.note).toBe('复杂架构设计\n疑难排障');
  expect(groups[1]?.note?.length).toBe(300);
  const hint = hostModelGroupHint(groups[0]!, ((key: string) => key) as unknown as Parameters<typeof hostModelGroupHint>[1]);
  expect(hint).toContain('复杂架构设计 疑难排障');
});

// 2026-12-03 回归：
// - 生产入口与结果：formatHostModelGroupSwitchOfferModel 格式化移动端「换到 X 继续」按钮里的模型与来源，
//   跨电脑或分享来源带出位置名，本机来源保持原样。
// - 回归依据：Mobile 会话页此前直接拼接 `${offer.modelName} · ${offer.sourceName}` 忽略 agentDeviceId。
// - 最小输入：本机、另一台电脑、分享三条 switchOffer；tier: unit。
it('formats mobile switch-offer labels with remote computer or share location names', () => {
  const t = ((key: string, values?: Record<string, unknown>) =>
    key === 'models.modelGroups.sourceOnDevice'
      ? `${values?.provider} · ${values?.device}`
      : key) as never;
  const deviceName = (id: string) => (id === 'share:s1' ? '来自 Dash 的分享' : 'Mac mini');
  expect(formatHostModelGroupSwitchOfferModel(
    { modelName: 'Fable 5.2', sourceName: 'Anthropic · sub2@huang.co' },
    t,
    deviceName,
  )).toBe('Fable 5.2 · Anthropic · sub2@huang.co');
  expect(formatHostModelGroupSwitchOfferModel(
    { modelName: 'Fable 5.2', sourceName: 'Anthropic', agentDeviceId: 'mac-mini' },
    t,
    deviceName,
  )).toBe('Fable 5.2 · Anthropic · Mac mini');
  expect(formatHostModelGroupSwitchOfferModel(
    { modelName: 'Fable 5.2', sourceName: 'Anthropic', agentDeviceId: 'share:s1' },
    t,
    deviceName,
  )).toBe('Fable 5.2 · Anthropic · 来自 Dash 的分享');
});
