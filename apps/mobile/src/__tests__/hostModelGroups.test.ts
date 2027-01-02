import { ModelSwitchFailure } from '@/session/ModelSwitchFailure';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { SESSION_MODEL_SELECTION_FIELDS } from '@/session/sessionModelSwitchControl';
import * as modelRoute from '@cindy/maker-shared/model-route';
import { connectedProvidersForAgent } from '@cindy/model-providers/registry';

import { __testing as authOwnerTesting, setMobileAuthOwner, getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { createDeviceCatalogRefresh } from '@/device-link/deviceCatalogRefresh';
import { deviceDisplayName } from '@/device-link/deviceName';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { MODEL_SELECTION_RETRY_DELAY_MS, modelSelectionCapabilityReader } from '@/session/modelSelectionCapabilities';
import { createLatestWriteGuard, createPendingWriteTracker, createSessionWriteQueue } from '@/session/swipeRowRegistry';
import { isSamePluginEngineChoice } from '@/session/pluginEngines';
import { remoteSessionStore, SESSION_CONTROL_WRITES, sessionMetaWriteGuard, sessionMetaWriteQueue, sessionPendingWrites } from '@/session/remoteSessionStore';
import { isAgentSwitchSuperseded, isModelSetSuperseded, recoverOptimisticControlPatch } from '@/session/sessionModelSwitchControl';
import type { RemoteSession } from '@/session/types';
import {
  applyHostModelGroupResult,
  bindHostModelGroupSession,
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
  canonicalSafetyModelId,
  markHostModelGroupsStale,
  parseHostModelGroupResult,
  parseHostModelGroupSessionBinding,
  parseHostModelGroupSwitchOffer,
  pendingMergedRouteEffort,
  readHostModelGroups,
  resolveHostModelGroupLocationName,
  watchMissingHostModelGroup,
  resetHostModelGroupsCacheForTests,
  resolveHostModelGroup,
} from '@/session/hostModelGroups';
import {
  mobileSourceRouteForModel,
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
      setMobileAuthOwner('account-b');
      expect(cachedHostModelGroups('desk')).toBeNull();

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

  it('returns the host refusal when staging a route fails', async () => {
    const refusal = Object.assign(new Error('[NOT_FOUND] Task not found'), { code: 'NOT_FOUND' });
    const maker = { bindModelGroupSession: vi.fn(async () => { throw refusal; }) };
    const stage = await stageHostSessionModelGroup(maker, 'task', 'daily');
    expect(stage).toEqual({ staged: false, error: refusal });
    expect(isHostModelGroupTaskMissing(refusal)).toBe(true);
    expect(isHostModelGroupTaskMissing(new Error("[NOT_FOUND] no local IPC handler for channel 'model-groups:bind-session'"))).toBe(false);
    expect(isHostModelGroupTaskMissing(new Error('[HARNESS_SWITCH_NOT_READY] Model selection changed'))).toBe(false);
  });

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
    const text = hostModelGroupUnavailableText(unavailable, 'Fallback', t, (id) => `Device(${id})`, 'en');
    expect(text.startsWith('models.modelGroups.picker.switchUnavailableWhy')).toBe(true);
    expect(text).toContain('Opus · Anthropic');
    expect(text).toContain('models.modelGroups.why.limited');
    expect(text).toContain('Device(studio)');
    expect(text).toContain('models.modelGroups.why.unavailable');
    expect(text).not.toContain('Future');
    expect(text).not.toContain('Kept');
    expect(hostModelGroupUnavailableText(parseHostModelGroupResult({ outcome: 'unavailable', groupName: '', trace: [] }), 'Fallback', t, String, 'en'))
      .toBe('models.modelGroups.picker.switchUnavailable{"name":"Fallback"}');
  });

  it('tells the user when an exhausted source recovers', () => {
    const until = Date.UTC(2026, 11, 26, 17);
    const parsed = parseHostModelGroupResult({
      outcome: 'unavailable', groupName: 'Anthropic', trace: [
        { state: 'skipped', why: 'limited', limitedUntilMs: until, modelName: 'Opus', sourceName: 'Anthropic · first' },
        { state: 'skipped', why: 'limited', limitedUntilMs: null, modelName: 'Opus', sourceName: 'Anthropic · second' },
        { state: 'skipped', why: 'unavailable', limitedUntilMs: until, modelName: 'Opus', sourceName: 'Anthropic · third' },
      ],
    });
    const t = ((key: string, values?: Record<string, unknown>) => (key === 'models.modelGroups.picker.skippedSource'
      ? `${String(values?.source)}: ${String(values?.reason)}`
      : `${key.split('.').at(-1)}${values ? `(${String(values.reset)})` : ''}`)) as unknown as Parameters<typeof hostModelGroupUnavailableText>[2];
    const reset = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(until);
    expect(hostModelGroupUnavailableText(parsed, 'Fallback', t, String, 'en', true).split('\n')).toEqual([
      `Opus · Anthropic · first: limitedUntil(${reset})`,
      'Opus · Anthropic · second: limited',
      'Opus · Anthropic · third: unavailable',
    ]);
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

  it('prebinds a routed model group without committing and skips duplicate bind after creation', async () => {
    const maker = {
      commitModelGroupDecision: vi.fn(async () => undefined),
      bindModelGroupSession: vi.fn(async () => undefined),
      writeModelGroupRouteNote: vi.fn(async () => undefined),
    };
    const parsed = parseHostModelGroupResult({
      ...routed,
      decisionId: 'dec-prebind',
      route: { agentKind: 'acp', providerId: 'acp-plugin:test:engine', model: 'dsh-v1', accountId: 'acct-b' },
    });
    expect(await bindHostModelGroupSession(maker, 's-pre', 'daily', parsed)).toBe(true);
    expect(maker.bindModelGroupSession).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's-pre',
      selection: { type: 'route', id: 'daily' },
      route: { agentKind: 'acp', providerId: 'acp-plugin:test:engine', model: 'dsh-v1', accountId: 'acct-b' },
    });
    expect(maker.commitModelGroupDecision).not.toHaveBeenCalled();
    expect(maker.writeModelGroupRouteNote).not.toHaveBeenCalled();

    await applyHostModelGroupResult(maker, 's-pre', 'daily', parsed, { source: 'model-group' }, { skipBind: true });
    expect(maker.bindModelGroupSession).toHaveBeenCalledTimes(1);
    expect(maker.commitModelGroupDecision).toHaveBeenCalledExactlyOnceWith('dec-prebind');
    expect(maker.writeModelGroupRouteNote).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's-pre',
      note: { source: 'model-group' },
    });
    expect(parseHostModelGroupSessionBinding({
      selection: { type: 'route', id: 'daily' },
      routeName: 'Daily',
      currentAccountId: 'acct-b',
    })?.currentAccountId).toBe('acct-b');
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
    const t = ((key: string, values?: Record<string, unknown>) => (values?.left !== undefined ? `${key}:${values.left}` : key)) as never;
    const reason = (why: string, usedPercent?: number) => buildHostModelGroupRouteNote(routed(why, usedPercent), 'Kept', t, 'en', () => '')?.reason;
    expect(reason('headroom', 26)).toBe('models.modelGroups.why.headroomQuota:74');
    expect(reason('headroom')).toBe('models.modelGroups.why.headroom');
    expect(reason('drainNext')).toBe('models.modelGroups.why.drainNext');
    expect(reason('weighted')).toBe('models.modelGroups.why.weighted');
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

  it('resolves own computers and shared providers across catalogs, plugin engines, cached shares, and device options', () => {
    const t = ((key: string, values?: Record<string, unknown>) =>
      key === 'providerShare.picker.shareName'
        ? `Shared by ${values?.owner}`
        : key === 'models.modelGroups.sourceOnDevice'
          ? `${values?.provider} · ${values?.device}`
          : key) as never;
    const sources = {
      remoteAgentCatalogs: [{ deviceId: 'mac-catalog', name: 'Studio' }],
      remotePluginEngines: [{ deviceId: 'dev-plugin', deviceName: 'Plugin Host' }],
      cachedShares: [{ agentDeviceId: 'share:s1', ownerName: 'Alice' }],
      devices: [
        { deviceId: 'dev-workstation', name: 'Workstation' },
        { deviceId: 'dev-unnamed-1', name: '' },
        { deviceId: 'dev-unnamed-2', name: '另一台电脑' },
      ],
    };
    expect(resolveHostModelGroupLocationName('mac-catalog', sources, t)).toBe('Studio');
    expect(resolveHostModelGroupLocationName('dev-plugin', sources, t)).toBe('Plugin Host');
    expect(resolveHostModelGroupLocationName('share:s1', sources, t)).toBe('Shared by Alice');
    expect(resolveHostModelGroupLocationName('dev-workstation', sources, t)).toBe('Workstation');
    expect(resolveHostModelGroupLocationName('dev-missing', sources, t)).toBe('models.modelGroups.anotherDevice');

    const routedRemote = parseHostModelGroupResult({
      outcome: 'routed',
      groupName: 'Google Gemini',
      route: { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', agentDeviceId: 'share:remote-1' },
      modelName: 'Gemini 4 Neon',
      sourceName: 'Google Gemini',
      why: 'secondaryFallback',
      quota: null,
      trace: [],
    });
    expect(buildHostModelGroupRouteNote(routedRemote, 'Kept', t, 'en', () => 'Google Gemini · Bob')?.modelName)
      .toBe('Gemini 4 Neon · Google Gemini · Bob');
  });

  it('uses the first reliable name for the offered computer across catalogs and plugin engines', () => {
    const t = ((key: string, values?: Record<string, unknown>) =>
      key === 'models.modelGroups.sourceOnDevice' ? `${values?.provider} · ${values?.device}` : key) as never;
    const deviceId = 'desk-b';
    const offer = { modelName: 'GPT', sourceName: 'Work', agentDeviceId: deviceId };
    const devices = [{ deviceId: 'desk-a', name: 'Studio' }, { deviceId, name: 'Studio' }];
    const label = (sources: Parameters<typeof resolveHostModelGroupLocationName>[1]) =>
      formatHostModelGroupSwitchOfferModel(offer, t, id => resolveHostModelGroupLocationName(id, sources, t));
    const remoteAgentCatalogs = [{ deviceId, name: deviceDisplayName(deviceId) }];
    const extraCatalogs = [{ deviceId, name: '另一台电脑 (2)' }];
    const remotePluginEngines = [{ deviceId, deviceName: 'Unknown' }];

    expect(label({ remoteAgentCatalogs, devices })).toBe('GPT · Work · Studio (2)');
    expect(label({ extraCatalogs, devices })).toBe('GPT · Work · Studio (2)');
    expect(label({ remotePluginEngines, devices })).toBe('GPT · Work · Studio (2)');
    expect(label({ remoteAgentCatalogs, extraCatalogs, remotePluginEngines }))
      .toBe('GPT · Work · models.modelGroups.anotherDevice');
    expect(label({
      remoteAgentCatalogs: [{ deviceId, name: deviceId }], extraCatalogs: [{ deviceId, name: 'Office' }], devices,
    })).toBe('GPT · Work · Office');
    expect(label({
      remoteAgentCatalogs, extraCatalogs, remotePluginEngines: [...remotePluginEngines, { deviceId, deviceName: 'Lab' }], devices,
    })).toBe('GPT · Work · Lab');
    expect(label({ remoteAgentCatalogs: [{ deviceId, name: 'Office (2)' }], devices })).toBe('GPT · Work · Office (2)');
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
      expect(merged.providers.map((p) => p.id)).toEqual(['sroute:sr1', 'p1']);
      expect(isMobileSourceRouteProviderId('sroute:sr1')).toBe(true);
      expect(merged.mergedOf('p2', 'claude-opus', 'mac-2')).toEqual({ providerId: 'sroute:sr1', modelId: 'claude-opus' });
      expect(merged.shownAs('p1')).toBeNull();
      expect(merged.shownAs('p1', 'sr1:claude-opus')).toBe('sroute:sr1');
      expect(merged.hit('sroute:sr1', 'claude-opus')?.route.id).toBe('sr1:claude-opus');
      expect(mobileSourceRouteForModel(payload, { agent: 'claude-code', providerId: 'p1', agentDeviceId: null, modelId: 'claude-opus' })).toBe(payload?.expandedRoutes[0]);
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

  it('keeps a matching attached route and rejects a restored route for a different model', () => {
    const providerId = 'acp-plugin:antigravity:agy';
    const payload = parseHostModelGroupsPayload({
      routes: [],
      sourceRoutes: [],
      expandedRoutes: [
        ['src:helium', 'gemini-helium'],
        ['src:neon', 'gemini-4-neon'],
      ].map(([id, model]) => ({
        id,
        name: model,
        parent: { id: 'auto:agy', name: 'Antigravity' },
        candidates: [{ agentKind: 'acp', providerId, model }],
      })),
    });
    const selected = { agent: 'acp' as const, providerId, modelId: 'gemini-4-neon', agentDeviceId: null };

    expect(mobileSourceRouteForModel(payload, selected, 'src:helium')?.id).toBe('src:neon');
    expect(mobileSourceRouteForModel(payload, selected, 'src:neon')?.id).toBe('src:neon');
    expect(mobileSourceRouteForModel(payload, { ...selected, modelId: 'gemini-other' }, 'src:helium')).toBeNull();
    expect(mobileSourceRouteForModel(payload, { ...selected, agentDeviceId: 'share:other' }, 'src:neon')).toBeNull();
  });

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
    expect(listed.mergedOf('own-gpt', 'gpt-6')).toBeNull();
    expect(listed.mergedOf('openai', 'gpt-6', 'share:s1')).toBeNull();
    expect(listed.mergedOf('openai', 'gpt-6')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6' });
    expect(mobileSourceRouteForModel(payload, { agent: 'codex', providerId: 'own-gpt', agentDeviceId: null, modelId: 'gpt-6' })).toBeNull();
    expect(mobileSourceRouteForModel(payload, { agent: 'codex', providerId: 'openai', modelId: 'gpt-6', agentDeviceId: 'share:s1' })).toBeNull();
  });

  it('honors an attached member before implicit routes and rejects stale or disabled sources', () => {
    const candidate = { agentKind: 'pi', providerId: 'p', model: 'm' } as const;
    const parent = { id: 'pool', name: 'Pool' };
    const first = { id: 'src:first', name: 'First', parent, candidates: [candidate] };
    const saved = { ...first, id: 'src:saved' };
    const current = { agent: 'pi', providerId: 'p', modelId: 'm', agentDeviceId: null } as const;
    const payload = { groups: [], sourceRoutes: [], expandedRoutes: [first, saved] };
    expect(mobileSourceRouteForModel(payload, current, saved.id)).toBe(saved);
    expect(mobileSourceRouteForModel(payload, current, 'src:removed')).toBe(first);
    const disabled = { ...saved, candidates: [{ ...candidate, off: true }] };
    expect(mobileSourceRouteForModel({ ...payload, expandedRoutes: [disabled, first] }, current, saved.id)).toBe(first);
    expect(mobileSourceRouteForModel({ ...payload, expandedRoutes: [disabled] }, current, saved.id)).toBeNull();
    expect(mobileSourceRouteForModel(payload, { ...current, providerId: 'other' }, saved.id)).toBeNull();
  });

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
    const byok = { agent: 'codex', providerId: 'byok-1', agentDeviceId: null, modelId: 'byok/gpt-6' } as const;
    expect(mobileSourceRouteForModel(payload, byok, 'src:gpt-6')?.id).toBe('src:gpt-6');
    expect(mobileSourceRouteForModel(payload, { ...byok, agent: 'pi' }, 'src:gpt-6')).toBeNull();
    expect(mobileSourceRouteForModel(payload, { ...byok, agentDeviceId: 'share:s1' }, 'src:gpt-6')).toBeNull();
    expect(listed.shownAs('openai', null, 'share:s1')).toBeNull();
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'openai', 'byok-1']);
    expect(listed.shownModelId('byok-1', 'byok/gpt-6', 'src:gpt-6')).toBe('gpt-6');
    expect(listed.mergedOf('byok-1', 'byok/gpt-6')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6' });
  });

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
    expect(listedWith(false).hit('sroute:auto:anthropic', 'claude-opus')?.candidate.providerId).toBe('anthropic');
  });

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
        { id: 'src:codex-y-off', name: 'Model Y Off', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'codex', providerId: 'openai-off', model: 'model-y' }] },
        { id: 'src:codex-y-live', name: 'Model Y Live', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [{ agentKind: 'codex', providerId: 'openai-b', model: 'model-y' }] },
      ],
    });

    const onlyDisabledAndDisconnected = withMobileSourceRouteProviders([disabledCodexConnected, enabledCodexDisconnected], payload);
    const mergedNoCodex = onlyDisabledAndDisconnected.providers.find((item) => item.id === 'sroute:auto:openai')!;
    expect(mergedNoCodex.connected).toBe(true);
    expect(mergedNoCodex.routing.codex?.disabled).toBe(true);
    expect(connectedProvidersForAgent(onlyDisabledAndDisconnected.providers, 'codex')).toEqual([]);

    const mixed = withMobileSourceRouteProviders([disabledCodexConnected, enabledCodexConnected, enabledCodexDisconnected], payload);
    const mergedMixed = mixed.providers.find((item) => item.id === 'sroute:auto:openai')!;
    expect(mergedMixed.models.codex?.map((m) => m.id)).toEqual(['model-y']);
    expect(mixed.hit('sroute:auto:openai', 'model-x', 'codex')).toBeNull();
    expect(mixed.hit('sroute:auto:openai', 'model-y', 'codex')?.route.id).toBe('src:codex-y-live');
    expect(mixed.hit('sroute:auto:openai', 'model-y', 'codex')?.candidate.providerId).toBe('openai-b');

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

    await maker.getModelGroupSwitchOffer('sess-acc', { excludeCurrentModel: true });
    expect(invoke).toHaveBeenCalledWith('desk', 'model-groups:switch-offer', [{
      sessionId: 'sess-acc',
      excludeCurrentModel: true,
    }]);
  });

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

    expect(mobileSourceRouteForModel(payload, {
      agent: 'acp', providerId: 'acp-plugin:antigravity:agy',
      agentDeviceId: null, modelId: 'gemini-4-neon',
    })).toMatchObject({ id: 'auto:agy:gemini-4-neon' });
    expect(mobileSourceRouteForModel(payload, {
      agent: 'acp', providerId: 'acp-plugin:antigravity:agy',
      agentDeviceId: null, modelId: 'claude-opus',
    })).toBeNull();
    expect(mobileSourceRouteForModel(payload, {
      agent: 'acp', providerId: 'acp-plugin:other:eng',
      agentDeviceId: null, modelId: 'm1',
    })).toBeNull();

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

function existingTaskPicker(scenario: {
  runningKind: string; runningProvider: string; runningDevice: string | null; runningAccount?: string;
  targetKind: string; targetProvider: string; targetDevice?: string; targetAccount?: string;
}) {
  const source = readFileSync(new URL('../../app/sessions/[sessionId].tsx', import.meta.url), 'utf8');
  const start = source.indexOf('  const refreshSessionGroupBinding = useCallback(');
  const callback = source.slice(start, source.indexOf('  const detachSessionModelGroup =', start));
  const compiled = ts.transpileModule(callback + '\nreturn switchSessionByModelGroup;', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const result = { ...routed, supportsDeferredSessionSelection: true, route: {
    agentKind: scenario.targetKind, providerId: scenario.targetProvider, model: 'B',
    ...(scenario.targetDevice ? { agentDeviceId: scenario.targetDevice } : {}),
    ...(scenario.targetAccount ? { accountId: scenario.targetAccount } : {}),
  } };
  const bind = vi.fn(async (request: { deferSelection?: unknown }) => request.deferSelection ? { deferred: true } : {});
  const readBinding = vi.fn(async (): Promise<unknown> => ({ selection: { type: 'route', id: 'r' }, routeName: 'Daily' }));
  const maker = { bindModelGroupSession: bind, getModelGroupSessionBinding: readBinding, commitModelGroupDecision: vi.fn(async () => {}) };
  let currentModel = 'A';
  const selectComposerPluginEngine = vi.fn(async (selection: { modelId: string }) => { currentModel = selection.modelId; return true; });
  const deps = {
    ...modelRoute, useCallback: (fn: unknown) => fn,
    currentSession: {
      agentKind: scenario.runningKind,
      providerId: scenario.runningProvider,
      agentDeviceId: scenario.runningDevice,
      model: 'A',
      ...(scenario.runningAccount
        ? { modelGroupBinding: { selection: { type: 'route', id: 'r' }, routeName: 'Daily', autoSwitch: true, currentAccountId: scenario.runningAccount } }
        : {}),
    },
    pluginEngineTask: scenario.runningKind === 'acp', currentPluginEngineIsRemote: !!scenario.runningDevice && scenario.runningDevice !== 'desk',
    canUseRemoteSessionControls: true, controlBusy: false, sessionHostModelGroups: [], deviceId: 'desk',
    maker, nextAgentDeviceId: null, agentLocationMovable: true, selectComposerPluginEngine,
    selectUnifiedComposerModel: vi.fn(), modelSelectionCapabilityReader, loadComposerAgentCapabilities: vi.fn(), modelPickerAbortRef: { current: null as AbortController | null }, sessionId: 'task', showTransientNotice: vi.fn(), t: (key: string) => key,
    deviceIdRef: { current: 'desk' }, resolveHostModelGroup: async () => result, isPluginEngineEffort: () => false,
    stageHostSessionModelGroup, applyHostModelGroupResult, remoteAgentCatalogs: [], knownDevices: [], remotePluginEngines: { engines: [] },
    resolveHostModelGroupLocationName, getCachedProviderShareCatalogs: () => undefined,
    i18nInstance: { language: 'en', resolvedLanguage: 'en' },
    getMobileAuthOwner, isMobileAuthOwnerCurrent,
    hostModelGroupUnavailableText, isHostModelGroupTaskMissing, humanizeRemoteError: String, ModelSwitchFailure,
    noteSafetyRefusalModelSwitched: vi.fn(),
    parseHostModelGroupSessionBinding,
    sessionMetaWriteGuard: createLatestWriteGuard(), sessionPendingWrites: createPendingWriteTracker(), sessionMetaWriteQueue: createSessionWriteQueue(), SESSION_CONTROL_WRITES,
    SESSION_MODEL_SELECTION_FIELDS,
    remoteSessionStore: {
      noteLocalSessionMutation: vi.fn(), applySessionPatch: vi.fn(),
      getSessionDeviceId: () => 'desk', getSessions: vi.fn<() => unknown[]>(() => []),
    },
    safetySwitchInFlightCountRef: { current: 0 }, modelPickSeqRef: { current: 0 },
    setSafetySwitchSettledSeq: vi.fn(),
  };
  const pick = new Function(...Object.keys(deps), compiled)(...Object.values(deps));
  return { pick, bind, readBinding, result, deps, model: () => currentModel };
}

it.each([
  'cleared', 'saved-default', 'concurrent-change',
  'metadata-before-response', 'metadata-round-trip', 'metadata-same-value', 'list-round-trip', 'patch-round-trip',
] as const)(
  'confirms a same-ACP route switch across the server-resolved effort echo: %s', async scenario => {
    const deviceId = 'desk';
    const sessionId = `acp-effort-echo-${scenario}`;
    const resolvedEffort = scenario === 'cleared' ? '' : 'medium';
    const pushedEffort = scenario === 'concurrent-change' ? 'low' : resolvedEffort;
    const binding = { selection: { type: 'route', id: 'r' }, routeName: 'Daily' };
    const currentSession = {
      id: sessionId,
      agentKind: 'acp',
      providerId: 'acp-plugin:test:engine',
      agentDeviceId: null,
      model: 'A',
      effort: 'high',
      status: 'active',
      title: 'Task',
      updatedAt: '2026-12-26T00:00:00.000Z',
      modelGroupBinding: null,
    } as unknown as RemoteSession;

    const screenSource = readFileSync(new URL('../../app/sessions/[sessionId].tsx', import.meta.url), 'utf8');
    const ast = ts.createSourceFile('screen.tsx', screenSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const extracted = new Map<string, string>();
    const names = ['runControlAction', 'selectComposerPluginEngine', 'refreshSessionGroupBinding', 'switchSessionByModelGroup'];
    function collect(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(ast))) {
        const init = node.initializer;
        const fn = init && ts.isCallExpression(init) && init.expression.getText(ast) === 'useCallback'
          ? init.arguments[0]
          : init;
        if (!fn || !ts.isArrowFunction(fn)) throw new Error(`Expected arrow function for ${node.name.getText(ast)}`);
        extracted.set(node.name.getText(ast), fn.getText(ast));
      }
      ts.forEachChild(node, collect);
    }
    collect(ast);

    const bind = vi.fn(async () => ({}));
    let finishRead!: () => void;
    let makerRead!: ReturnType<typeof vi.fn>;
    const readStarted = new Promise<void>(resolve => {
      makerRead = vi.fn(() => new Promise(done => {
        finishRead = () => done(binding);
        resolve();
      }));
    });
    const snapshotEfforts = scenario.endsWith('-round-trip') ? ['low', 'high']
      : scenario === 'metadata-before-response' ? ['low']
      : scenario === 'metadata-same-value' ? ['high'] : [];
    const setModel = vi.fn(async () => {
      for (const effort of snapshotEfforts) {
        const snapshot = { ...currentSession, model: 'B', effort };
        if (scenario === 'list-round-trip') remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [snapshot]);
        else if (scenario === 'patch-round-trip') remoteSessionStore.applySessionPatch(deviceId, sessionId, { effort });
        else remoteSessionStore.upsertDeviceSession(deviceId, 'Mac', snapshot);
      }
      return { deferred: false, superseded: false, effectiveEffort: resolvedEffort };
    });
    const maker = {
      setModel,
      bindModelGroupSession: bind,
      getModelGroupSessionBinding: vi.fn((...args: unknown[]) => makerRead(...args)),
      commitModelGroupDecision: vi.fn(async () => {}),
    };
    const showTransientNotice = vi.fn();
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [currentSession]);
    const deps: Record<string, unknown> = {
      ...modelRoute,
      useCallback: (fn: unknown) => fn,
      deviceId,
      deviceIdRef: { current: deviceId },
      sessionId,
      currentSession,
      pluginEngineTask: true,
      currentPluginEngineIsRemote: false,
      pluginEngineSwitchEligible: true,
      sessionAgentSwitchSupported: true,
      canUseRemoteSessionControls: true,
      controlBusy: false,
      outboxConnectionDispatchBlocked: false,
      setControlBusy: vi.fn(),
      setError: vi.fn(),
      formatRemoteError: String,
      recoverOptimisticControlPatch,
      requestPostSettleModelSync: vi.fn(),
      isBoundByokRoute: () => false,
      boundByokEngines: [],
      isSamePluginEngineChoice,
      isAgentSwitchSuperseded,
      isModelSetSuperseded,
      noteSafetyRefusalModelSwitched: vi.fn(),
      showTransientNotice,
      t: (key: string) => key,
      i18nInstance: { language: 'en', resolvedLanguage: 'en' },
      sessionHostModelGroups: [],
      maker,
      nextAgentDeviceId: null,
      agentLocationMovable: true,
      selectUnifiedComposerModel: vi.fn(),
      modelSelectionCapabilityReader,
      loadComposerAgentCapabilities: vi.fn(),
      modelPickerAbortRef: { current: null as AbortController | null },
      resolveHostModelGroup: async () => ({
        ...routed,
        supportsDeferredSessionSelection: true,
        route: { agentKind: 'acp', providerId: 'acp-plugin:test:engine', model: 'B' },
      }),
      isPluginEngineEffort: (value: unknown) => typeof value === 'string' && value.length > 0,
      stageHostSessionModelGroup,
      applyHostModelGroupResult,
      remoteAgentCatalogs: [],
      knownDevices: [],
      remotePluginEngines: { engines: [] },
      resolveHostModelGroupLocationName,
      getCachedProviderShareCatalogs: () => undefined,
      hostModelGroupUnavailableText,
      isHostModelGroupTaskMissing,
      humanizeRemoteError: String,
      ModelSwitchFailure,
      parseHostModelGroupSessionBinding,
      getMobileAuthOwner,
      isMobileAuthOwnerCurrent,
      sessionMetaWriteGuard,
      sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
      SESSION_MODEL_SELECTION_FIELDS,
      remoteSessionStore,
      safetySwitchInFlightCountRef: { current: 0 }, modelPickSeqRef: { current: 0 },
      setSafetySwitchSettledSeq: vi.fn(),
    };
    const snippet = names.map(name => `const ${name} = ${extracted.get(name)};`).join('\n') + '\nreturn switchSessionByModelGroup;';
    const compiled = ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const switchRoute = new Function(...Object.keys(deps), compiled)(...Object.values(deps));

    try {
      const switching = switchRoute('r');
      await readStarted;
      expect(setModel).toHaveBeenCalledExactlyOnceWith(sessionId, 'B', undefined, { effort: null, fastMode: false });
      if (!snapshotEfforts.length) {
        remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
          sessionId,
          patch: { model: 'B', effort: pushedEffort },
        });
      }
      finishRead();
      const ok = await switching;
      if (snapshotEfforts.length) {
        expect(remoteSessionStore.getSessions().find(row => row.id === sessionId)?.effort).toBe(snapshotEfforts.at(-1));
      }
      const expectSuccess = scenario !== 'concurrent-change';
      expect(ok).toBe(expectSuccess);
      expect(showTransientNotice.mock.calls.some(([key]) => key === 'models.modelGroups.picker.switched')).toBe(expectSuccess);
      expect(remoteSessionStore.getSessions().find(row => row.id === sessionId)?.modelGroupBinding?.selection.id)
        .toBe(expectSuccess ? 'r' : undefined);
    } finally {
      remoteSessionStore.clear();
    }
  },
);

it('keeps a failed route selection and its per-source reasons inside the picker', async () => {
  const { pick, bind, deps, result, model } = existingTaskPicker({
    runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null,
    targetKind: 'acp', targetProvider: 'acp-plugin:test:engine',
  });
  Object.assign(result, { outcome: 'unavailable', skipped: [{ why: 'unavailable', sourceName: 'Studio' }] });
  const error = await pick('r').catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(ModelSwitchFailure);
  expect(error.message).toBe('models.modelGroups.picker.switchUnavailable');
  expect(error.detail).toBe('models.modelGroups.picker.skippedSource');
  expect(model()).toBe('A');
  expect(bind).not.toHaveBeenCalled();
  expect(deps.showTransientNotice).not.toHaveBeenCalled();
});

it.each(['failed', 'saved', 'changed-device'] as const)('waits for same-ACP binding acknowledgement: %s', async outcome => {
  vi.useFakeTimers();
  try {
    const { pick, bind, deps } = existingTaskPicker({
      runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null,
      targetKind: 'acp', targetProvider: 'acp-plugin:test:engine',
    });
    let finish!: () => void;
    bind.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'failed' ? reject(new Error('write failed')) : resolve({});
    }));
    const settled = vi.fn();
    const selection = pick('r').then(settled);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(bind).toHaveBeenCalledOnce();
    expect(deps.showTransientNotice).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    if (outcome === 'changed-device') deps.deviceIdRef.current = 'other';
    finish();
    await selection;
    expect(settled).toHaveBeenCalledExactlyOnceWith(outcome === 'saved');
    expect(deps.showTransientNotice.mock.calls.some(([message]) => message === 'models.modelGroups.picker.switched'))
      .toBe(outcome === 'saved');
  } finally {
    vi.useRealTimers();
  }
});

it.each(['model', 'effort', 'together', 'binding-first', 'changed-model', 'changed-effort', 'changed-intent', 'new-write', 'changed-binding'] as const)(
  'only confirms a same-ACP binding across matching runtime echoes: %s', async event => {
    const { pick, readBinding, deps } = existingTaskPicker({
      runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null,
      targetKind: 'acp', targetProvider: 'acp-plugin:test:engine',
    });
    const binding = { selection: { type: 'route', id: 'r' }, routeName: 'Daily' };
    const original = { id: 'task', model: 'B', effort: 'high', modelGroupBinding: event === 'binding-first' ? binding : null };
    deps.remoteSessionStore.getSessions.mockReturnValue([original]);
    let finish!: () => void;
    const reading = new Promise<void>(started => {
      readBinding.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve(binding);
        started();
      }));
    });
    const selected = pick('r');
    await reading;
    const patch = event === 'effort' ? { effort: 'high' }
      : event === 'changed-effort' ? { effort: 'low' }
      : event === 'changed-model' ? { model: 'C' }
      : event === 'changed-intent' ? { agentSwitchIntent: { model: 'C' } }
      : event === 'changed-binding' ? { model: 'B', modelGroupBinding: { selection: { type: 'route', id: 'new' } } }
      : event === 'together' ? { model: 'B', effort: 'high', modelGroupBinding: binding }
      : { model: 'B' };
    if (event === 'new-write') deps.sessionMetaWriteGuard.begin('task', ['model']).markSettled();
    deps.sessionMetaWriteGuard.advanceSnapshotFences('task', Object.keys(patch));
    deps.remoteSessionStore.getSessions.mockReturnValue([{ ...original, ...patch }]);
    finish();
    const success = ['model', 'effort', 'together', 'binding-first'].includes(event);
    expect(await selected).toBe(success);
    expect(deps.showTransientNotice.mock.calls.some(([key]) => key === 'models.modelGroups.picker.switched')).toBe(success);
    expect(deps.remoteSessionStore.applySessionPatch).toHaveBeenCalledTimes(success && event !== 'together' ? 1 : 0);
    expect(readBinding).toHaveBeenCalledOnce();
  },
);

it.each(['saved', 'old-route', 'missing', 'read-error', 'wrong-effort', 'changed-device', 'superseded', 'matching-push', 'conflicting-push'] as const)(
  'verifies an empty existing-task bind receipt against the desktop: %s', async outcome => {
    const { pick, bind, readBinding, deps } = existingTaskPicker({
      runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null,
      targetKind: 'acp', targetProvider: 'acp-plugin:test:engine',
    });
    bind.mockResolvedValueOnce({});
    let finish!: () => void;
    const reading = new Promise<void>(started => {
      readBinding.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => {
          if (outcome === 'read-error') return reject(new Error('offline'));
          resolve(outcome === 'missing' ? null : {
            selection: { type: 'route', id: outcome === 'old-route' ? 'previous' : 'r' },
            routeName: 'Daily', taskEffort: true, taskEffortLevel: outcome === 'wrong-effort' ? 'low' : 'high',
          });
        };
        started();
      }));
    });
    const selection = pick('r', { taskEffort: true, effort: 'high' });
    await reading;
    expect(readBinding).toHaveBeenCalledExactlyOnceWith('task');
    expect(deps.showTransientNotice).not.toHaveBeenCalled();
    if (outcome === 'changed-device') deps.deviceIdRef.current = 'other';
    const pushed = outcome === 'matching-push' || outcome === 'conflicting-push';
    if (pushed) {
      deps.remoteSessionStore.getSessions.mockReturnValue([{ id: 'task', modelGroupBinding: {
        selection: { type: 'route', id: outcome === 'matching-push' ? 'r' : 'new' },
        routeName: 'Daily', taskEffort: true, taskEffortLevel: 'high',
      } }]);
    }
    if (pushed || outcome === 'superseded') deps.sessionMetaWriteGuard.advanceSnapshotFences('task', ['modelGroupBinding']);
    finish();
    const success = outcome === 'saved' || outcome === 'matching-push';
    expect(await selection).toBe(success);
    expect(deps.showTransientNotice.mock.calls.some(([key]) => key === 'models.modelGroups.picker.switched')).toBe(success);
    if (pushed || outcome === 'changed-device' || outcome === 'superseded') {
      expect(deps.remoteSessionStore.applySessionPatch).not.toHaveBeenCalled();
    }
  },
);

it.each([
  { name: 'same local ACP', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null, targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, immediate: true },
  { name: 'same ACP same account', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null, runningAccount: 'acct-a', targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, targetAccount: 'acct-a', immediate: true },
  { name: 'same ACP other account', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null, runningAccount: 'acct-a', targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, targetAccount: 'acct-b', immediate: false },
  { name: 'same ACP unknown account', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null, targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, targetAccount: 'acct-b', immediate: false },
  { name: 'same controlled host ACP', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: 'desk', targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, immediate: true },
  { name: 'same remote ACP', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: 'share:peer', targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: 'share:peer', immediate: true },
  { name: 'other ACP provider', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: null, targetKind: 'acp', targetProvider: 'acp-plugin:other:engine', targetDevice: undefined, immediate: false },
  { name: 'other ACP location', runningKind: 'acp', runningProvider: 'acp-plugin:test:engine', runningDevice: 'share:peer', targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, immediate: false },
  { name: 'builtin to ACP', runningKind: 'codex', runningProvider: 'openai', runningDevice: null, targetKind: 'acp', targetProvider: 'acp-plugin:test:engine', targetDevice: undefined, immediate: false },
  { name: 'builtin same source', runningKind: 'codex', runningProvider: 'openai', runningDevice: null, targetKind: 'codex', targetProvider: 'openai', targetDevice: undefined, immediate: false },
])('chooses the existing-task route write boundary: $name', async scenario => {
  const { pick, bind, model, result } = existingTaskPicker(scenario);
  expect(await pick('r')).toBe(true);
  expect(model()).toBe(scenario.immediate ? 'B' : 'A');
  if (scenario.immediate) {
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ selection: { type: 'route', id: 'r' }, route: result.route }));
  } else {
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ selection: { type: 'route', id: 'r' }, deferSelection: {} }));
  }
});

it('switches an existing task on an older computer even when its first capability read is dropped', async () => {
  vi.useFakeTimers();
  try {
    const { pick, bind, deps, result } = existingTaskPicker({
      runningKind: 'codex', runningProvider: 'openai', runningDevice: null,
      targetKind: 'codex', targetProvider: 'openai', targetDevice: 'studio',
    });
    result.supportsDeferredSessionSelection = false;
    deps.loadComposerAgentCapabilities.mockRejectedValueOnce(new Error('NOT_CONNECTED')).mockResolvedValue({ hasFastMode: true });
    deps.selectUnifiedComposerModel.mockImplementation(async (config, source, read) =>
      !!(read ? await read(config.agent, source.deviceId) : await deps.loadComposerAgentCapabilities(config.agent, source.deviceId)));
    const switching = pick('r').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MODEL_SELECTION_RETRY_DELAY_MS);
    expect(await switching).toBe(true);
    expect(deps.loadComposerAgentCapabilities).toHaveBeenCalledTimes(2);
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ route: result.route }));
  } finally {
    vi.useRealTimers();
  }
});

it('stops reading an existing task\'s model capabilities once the picker is closed', async () => {
  const { pick, bind, deps, result } = existingTaskPicker({
    runningKind: 'codex', runningProvider: 'openai', runningDevice: null,
    targetKind: 'codex', targetProvider: 'openai', targetDevice: 'closing-laptop',
  });
  result.supportsDeferredSessionSelection = false;
  const picker = new AbortController();
  deps.modelPickerAbortRef.current = picker;
  let release!: (value: unknown) => void;
  deps.loadComposerAgentCapabilities.mockReturnValue(new Promise(done => { release = done; }));
  deps.selectUnifiedComposerModel.mockImplementation(async (config, source, read) =>
    !!(await read(config.agent, source.deviceId)));
  const switching = pick('r');
  await Promise.resolve();
  picker.abort();
  release({ hasFastMode: true });
  expect(await switching).toBe(false);
  expect(bind).not.toHaveBeenCalled();
});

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

it('uses unnumbered fallback text for Android switch offers without a known computer name', () => {
  const t = ((key: string, values?: Record<string, unknown>) =>
    key === 'models.modelGroups.sourceOnDevice'
      ? `${values?.provider} · ${values?.device}`
      : key === 'devices.cloudCompanion.unknownDevice' ? '未命名电脑' : key) as never;
  const offer = { modelName: 'M2', sourceName: '备用来源', agentDeviceId: 'backup' };
  for (const name of ['未命名电脑 (2)', '另一台电脑 (3)', 'Unnamed computer (2)', 'backup', '  ', undefined]) {
    const sources = {
      requireKnownDeviceName: true,
      extraCatalogs: [{ deviceId: 'backup', name }],
      devices: [{ deviceId: 'primary', name: '另一台电脑' }, { deviceId: 'backup', name: '未命名电脑' }],
    };
    expect(formatHostModelGroupSwitchOfferModel(offer, t, (deviceId) =>
      resolveHostModelGroupLocationName(deviceId, sources, t))).toBe('M2 · 备用来源 · 未命名电脑');
  }
});

it('skips placeholders in source order and keeps numbered real names on Android switch offers', () => {
  const t = ((key: string, values?: Record<string, unknown>) =>
    key === 'providerShare.picker.shareName' ? `Shared by ${values?.owner}` : key) as never;
  const sources = {
    requireKnownDeviceName: true,
    remoteAgentCatalogs: [{ deviceId: 'backup', name: '未命名电脑 (2)' }],
    extraCatalogs: [{ deviceId: 'backup', name: 'Studio (2)' }],
    remotePluginEngines: [{ deviceId: 'backup', deviceName: 'Another computer (2)' }],
    devices: [{ deviceId: 'backup', name: 'Office' }],
  };
  expect(resolveHostModelGroupLocationName('backup', sources, t)).toBe('Studio (2)');
  expect(resolveHostModelGroupLocationName('backup', {
    ...sources,
    remoteAgentCatalogs: [
      ...sources.remoteAgentCatalogs,
      { deviceId: 'other', name: 'Other PC' },
      { deviceId: 'backup', name: 'Lab (2)' },
    ],
  }, t)).toBe('Lab (2)');
  expect(resolveHostModelGroupLocationName('backup', { ...sources, extraCatalogs: [] }, t)).toBe('Office');
  expect(resolveHostModelGroupLocationName('share:s1', {
    requireKnownDeviceName: true,
    remotePluginEngines: [{ deviceId: 'share:s1', deviceName: '未命名电脑 (3)' }],
    cachedShares: [{ agentDeviceId: 'share:s1', ownerName: 'Alice' }],
  }, t)).toBe('Shared by Alice');
});

it('formats mobile switch-offer labels with remote computer or share location names', () => {
  const t = ((key: string, values?: Record<string, unknown>) =>
    key === 'models.modelGroups.sourceOnDevice'
      ? `${values?.provider} · ${values?.device}`
      : key) as never;
  const deviceName = (id: string) => resolveHostModelGroupLocationName(id, {
    remoteAgentCatalogs: [
      { deviceId: 'mac-mini', name: 'Mac mini' },
      { deviceId: 'share:s1', name: '来自 Dash 的分享' },
      { deviceId: 'share:s2', name: '来自 Dash 的分享 (2) · 离线' },
    ],
  }, t);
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
  expect(formatHostModelGroupSwitchOfferModel(
    { modelName: 'Fable 5.2', sourceName: 'Anthropic', agentDeviceId: 'share:s2' },
    t,
    deviceName,
  )).toBe('Fable 5.2 · Anthropic · 来自 Dash 的分享 (2) · 离线');
});

it('preserves custom automatic smart provider names on mobile without scrubbing suffixes', () => {
  const payload = parseHostModelGroupsPayload({
    routes: [],
    sourceRoutes: [{
      id: 'auto:openai',
      name: '主力池 (2)',
      customName: true,
      sources: [{ providerId: 'openai' }],
    }],
    expandedRoutes: [{
      id: 'src:gpt-6',
      name: 'GPT-6',
      parent: { id: 'auto:openai', name: '主力池 (2)' },
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }],
    }],
  });
  expect(payload?.sourceRoutes[0]?.customName).toBe(true);
  const listed = withMobileSourceRouteProviders([
    {
      id: 'openai',
      name: 'OpenAI',
      logoKind: 'openai',
      agents: ['codex'],
      connected: true,
      models: { codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: ['high'] }] },
      routing: { codex: {} },
    } as never,
  ], payload);
  expect(listed.providers.find((item) => item.id === 'sroute:auto:openai')?.name).toBe('主力池 (2)');
});

it('clears staged safety-refusal model state when detaching a mobile Smart Routing route', async () => {
  const source = readFileSync(new URL('../../app/sessions/[sessionId].tsx', import.meta.url), 'utf8');
  const stageStart = source.indexOf('  const switchSessionByModelGroup = async (');
  const detachStart = source.indexOf('  const detachSessionModelGroup = async (');
  const detachEnd = source.indexOf('  const updatePendingRouteDeferredEffort =', detachStart);
  const snippet = [
    source.slice(stageStart, detachStart),
    source.slice(detachStart, detachEnd),
    'return { switchSessionByModelGroup, detachSessionModelGroup };',
  ].join('\n');
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  let stagedState: {
    sessionId: string;
    errorKey: string;
    model: string;
    source?: 'staged-model-group';
    selectionKey?: string;
  } | null = null;
  const noteSafetyRefusalModelSwitched = (
    modelId: string,
    options?: { source?: 'staged-model-group'; selectionKey?: string },
  ) => {
    stagedState = {
      sessionId: 'task',
      errorKey: 'live:err',
      model: modelId,
      ...(options?.source ? { source: options.source } : {}),
      ...(options?.selectionKey ? { selectionKey: options.selectionKey } : {}),
    };
  };
  const clearStagedSafetyRefusalModelSwitch = () => {
    if (stagedState?.source === 'staged-model-group') stagedState = null;
  };
  const maker = {
    bindModelGroupSession: vi.fn(async () => ({ deferred: true })),
    commitModelGroupDecision: vi.fn(async () => {}),
    unbindModelGroupSession: vi.fn(async () => ({ unbound: true })),
  };
  const deps = {
    ...modelRoute,
    useCallback: (fn: unknown) => fn,
    currentSession: { agentKind: 'codex', providerId: 'openai', agentDeviceId: null, model: 'gpt-5.4' },
    pluginEngineTask: false,
    currentPluginEngineIsRemote: false,
    canUseRemoteSessionControls: true,
    controlBusy: false,
    sessionHostModelGroups: [],
    deviceId: 'desk',
    maker,
    nextAgentDeviceId: null,
    agentLocationMovable: true,
    selectComposerPluginEngine: vi.fn(),
    selectUnifiedComposerModel: vi.fn(),
    modelSelectionCapabilityReader, loadComposerAgentCapabilities: vi.fn(), modelPickerAbortRef: { current: null as AbortController | null },
    sessionId: 'task',
    showTransientNotice: vi.fn(),
    t: (key: string) => key,
    i18nInstance: { language: 'en', resolvedLanguage: 'en' },
    deviceIdRef: { current: 'desk' },
    resolveHostModelGroup: async () => ({
      ...routed,
      supportsDeferredSessionSelection: true,
      route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-6' },
    }),
    isPluginEngineEffort: () => false,
    stageHostSessionModelGroup,
    getMobileAuthOwner, isMobileAuthOwnerCurrent,
    applyHostModelGroupResult,
    remoteAgentCatalogs: [],
    knownDevices: [],
    remotePluginEngines: { engines: [] },
    resolveHostModelGroupLocationName,
    getCachedProviderShareCatalogs: () => undefined,
    hostModelGroupUnavailableText,
    isHostModelGroupTaskMissing,
    humanizeRemoteError: String,
    noteSafetyRefusalModelSwitched,
    clearStagedSafetyRefusalModelSwitch,
    refreshSessionGroupBinding: vi.fn(),
    safetySwitchInFlightCountRef: { current: 0 }, modelPickSeqRef: { current: 0 },
    setSafetySwitchSettledSeq: vi.fn(),
    requestPostSettleModelSync: vi.fn(),
    sessionMetaWriteGuard: createLatestWriteGuard(),
    sessionPendingWrites: createPendingWriteTracker(), sessionMetaWriteQueue: createSessionWriteQueue(), SESSION_CONTROL_WRITES,
    remoteSessionStore: {
      applySessionPatch: vi.fn(),
      noteLocalSessionMutation: vi.fn(),
      requestReseed: vi.fn(),
    },
  };
  const { switchSessionByModelGroup, detachSessionModelGroup } = new Function(...Object.keys(deps), compiled)(...Object.values(deps));

  expect(await switchSessionByModelGroup('r')).toBe(true);
  expect(stagedState).toEqual({
    sessionId: 'task',
    errorKey: 'live:err',
    model: 'claude-opus-4-6',
    source: 'staged-model-group',
    selectionKey: 'route:r',
  });

  expect(await detachSessionModelGroup()).toBe(true);
  expect(stagedState).toBeNull();
});

it('retains the reserve reason when earlier skipped sources fill the display limit', () => {
  const parsed = parseHostModelGroupResult({
    outcome: 'unavailable',
    groupName: 'Daily',
    trace: [
      ...Array.from({ length: 32 }, () => ({ state: 'skipped', why: 'off' })),
      { state: 'skipped', why: 'limited', pickWhy: 'belowReserve', reservePercent: 10 },
    ],
  });
  expect(parsed?.outcome).toBe('unavailable');
  if (parsed?.outcome !== 'unavailable') throw new Error('Expected an unavailable route');
  expect(parsed.skipped).toHaveLength(32);
  expect(parsed.skipped?.[31]).toMatchObject({ why: 'belowReserve', reservePercent: 10 });
});

it('decodes pickWhy belowReserve and reservePercent for unavailable routes on mobile', () => {
  const parsed = parseHostModelGroupResult({
    outcome: 'unavailable',
    groupName: 'Daily',
    trace: [
      {
        state: 'skipped',
        why: 'limited',
        pickWhy: 'belowReserve',
        reservePercent: 15,
        model: 'claude-opus-4-6',
        providerId: 'anthropic',
        modelName: 'Opus',
        sourceName: 'Claude',
      },
    ],
  });
  expect(parsed).toEqual({
    groupName: 'Daily',
    outcome: 'unavailable',
    skipped: [
      {
        modelName: 'Opus',
        sourceName: 'Claude',
        why: 'belowReserve',
        reservePercent: 15,
      },
    ],
  });
  const t = ((key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.entries(values).map(([k, v]) => `${k}=${String(v)}`).join(',')})` : key) as never;
  expect(hostModelGroupUnavailableText(parsed, 'Daily', t, (id) => id, 'en')).toContain(
    'models.modelGroups.why.belowReservePercent(percent=15)',
  );
});

it('keeps OpenRouter Auto Router distinct from Cindy auto for safety-refusal model switches', () => {
  expect(canonicalSafetyModelId('openrouter/auto')).toBe('openrouter/auto');
  expect(canonicalSafetyModelId('openrouter/auto:online')).toBe('openrouter/auto');
  expect(canonicalSafetyModelId('openrouter/auto-high')).toBe('openrouter/auto');
  expect(canonicalSafetyModelId('xd/auto')).toBe('xd/auto');
  expect(canonicalSafetyModelId('xd/auto-high')).toBe('xd/auto');
  expect(canonicalSafetyModelId('auto')).toBe('auto');
});
