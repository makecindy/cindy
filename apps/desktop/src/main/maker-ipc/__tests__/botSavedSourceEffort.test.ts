import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { BotModelRoute } from '../../../shared/botModelChain';
import { modelGroupCandidateKey, type ModelGroupsConfig } from '../../../shared/modelGroups.js';
import { createBotModelChainStore } from '../../maker-host/bot-model-chain-settingsCore.js';
import { modelGroupCandidateRoute } from '../../model-groups/botRoutes.js';
import * as botRoutes from '../../model-groups/botRoutes.js';
import { createModelGroupResolver } from '../../model-groups/resolver.js';
import { botRouteAcceptsTaskEffort, createBotModelRouteReconciler } from '../botModelRouteReconciler';
import { createBotRouteAppliedStore } from '../botRouteAppliedStore.js';
import { createSetSessionEffort, createSetSessionFastMode } from '../sessionRuntimeAxisSettings.js';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting.js';
import { clearOwnerScopedSessionRuntimeSelection, getSessionRuntimeControlSnapshot } from '../sessionRuntimeControl.js';
import { getSessionEffort, setSessionEffort } from '../../maker-host/session-effort-store.js';
import { bindModelGroupSession, markModelGroupSessionTaskEffort, peekModelGroupSessionBinding } from '../../model-groups/sessionBindings.js';

const owner = vi.hoisted(() => ({ dir: '' }));
vi.mock(import('../../ownerContext.js'), async original => ({
  ...await original(),
  activeDataOwnerId: () => 'owner',
  ownerScopedPath: (name: string) => join(owner.dir, name),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => {
    const query = { from: () => query, where: () => query, limit: async () => [{ status: 'active', source: 'bot' }] };
    return { drizzle: { select: () => query } };
  },
}));

const SOURCE = 'src:auto:demo|gpt';
const CUSTOM = 'custom';
const FULL = ['low', 'medium', 'high', 'max'];
const LIMITED = ['low', 'medium', 'high'];

function setup(options: { efforts?: string[]; routeEffort?: string; defaultEffort?: string } = {}) {
  const view = (id: string, efforts: string[]) => ({
    id, name: id, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt', name: 'Demo', mode: 'chat', efforts, defaultEffort: options.defaultEffort ?? 'medium' }] },
  }) as unknown as ProviderView;
  const candidates = ['a', 'b'].map((providerId) => ({ agentKind: 'codex' as const, providerId, model: 'gpt' }));
  const config: ModelGroupsConfig = { routes: [
    { id: SOURCE, name: 'Demo', strategy: 'expiring', candidates,
      ...(options.routeEffort ? { effort: options.routeEffort } : {}),
      parent: { id: 'auto:demo', name: 'Demo provider', model: 'gpt' } },
    { id: CUSTOM, name: 'Custom', strategy: 'order', effort: 'medium', candidates },
  ] };
  const resolver = createModelGroupResolver({
    config: () => config, views: async () => [view('a', options.efforts ?? FULL), view('b', FULL)], agents: () => ['codex'],
    harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'owner', now: () => 1_800_000_000_000,
  });
  const contexts: unknown[] = [];
  const pick = async (id: string, limits: { dryRun: boolean; context?: { effort?: string; taskEffort?: true } }) => {
    contexts.push(limits.context);
    const result = await resolver.resolve({ selection: { type: 'route', id }, dryRun: limits.dryRun,
      ...(limits.context ? { context: limits.context } : {}) });
    return result.outcome === 'routed' ? result.route : null;
  };
  return { pick, contexts, config };
}

const saved = (modelGroup: string, effort = 'max'): BotModelRoute =>
  ({ harness: 'codex', model: 'gpt', providerId: 'a', effort, fastMode: false, modelGroup });

function store(pick: ReturnType<typeof setup>['pick']) {
  const chainStore = createBotModelChainStore({
    legacyUserDataDir: () => '/unused', readProviders: async () => [], availableAgents: () => new Set(),
    modelVisibilityOverride: () => undefined, log: { info: vi.fn(), warn: vi.fn() },
  });
  chainStore.setBotModelGroupPreview(async (groupId, options) => {
    const route = await pick(groupId, botRoutes.botModelGroupPreviewOptions(options));
    return route && modelGroupCandidateRoute(route, groupId, route.effort);
  });
  return chainStore;
}

async function firstTurn(route: BotModelRoute, currentEffort: string | null, pick: ReturnType<typeof setup>['pick']) {
  const apply = vi.fn<Parameters<typeof createBotModelRouteReconciler>[0]['apply']>(async () => undefined);
  const current = { agentKind: 'codex' as const, model: 'gpt', providerId: 'old', effort: currentEffort, fastMode: false };
  await createBotModelRouteReconciler({
    ownerEpoch: () => 'owner', apply,
    read: async () => ({ chain: [route], current, hasRuntimeOverride: false, modelGroupsSignature: 'rules' }),
    pickModelGroup: async (groupId, _saved, options) => {
      const picked = await pick(groupId, options);
      return picked && { commit: () => {}, route: { agentKind: 'codex', model: picked.model, providerId: picked.providerId,
        effort: picked.effort ?? null, fastMode: false } };
    },
  })('session');
  return apply.mock.calls[0]?.[1];
}

describe('saved companion effort on provider source routes', () => {
  it('starts a new conversation on the saved effort without changing the picked source', async () => {
    const source = setup();
    const route = await store(source.pick).readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(SOURCE)] });
    expect(route).toMatchObject({ providerId: 'a', effort: 'max', modelGroup: SOURCE });
    expect(source.contexts).toEqual([{ effort: 'max' }]);
  });

  it('keeps the existing pick and effort when the picked source does not support the saved effort', async () => {
    const source = setup({ efforts: LIMITED });
    expect(await store(source.pick).readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(SOURCE)] }))
      .toMatchObject({ providerId: 'a', effort: '' });
    expect(await firstTurn(saved(SOURCE), 'max', source.pick)).toMatchObject({ providerId: 'a', effort: null });
  });

  it('keeps the effort set on the provider route ahead of the saved one', async () => {
    const source = setup({ routeEffort: 'high' });
    expect(await store(source.pick).readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(SOURCE)] }))
      .toMatchObject({ effort: 'high' });
  });

  it('leaves custom routes and callers that opt out unchanged', async () => {
    const source = setup();
    const chainStore = store(source.pick);
    expect(await chainStore.readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(CUSTOM)] })).toMatchObject({ effort: 'medium' });
    expect(await chainStore.readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(SOURCE)] }, undefined, { ignoreSavedEffort: true }))
      .toMatchObject({ effort: '' });
    expect(await firstTurn(saved(CUSTOM), 'max', source.pick)).toMatchObject({ effort: 'medium' });
    expect(source.contexts).toEqual([undefined, undefined, undefined]);
  });

  it('keeps the saved effort through the first reconciliation of a new conversation', async () => {
    const source = setup();
    expect(await firstTurn(saved(SOURCE), 'max', source.pick)).toMatchObject({ providerId: 'a', effort: 'max' });
    expect(source.contexts).toEqual([{ effort: 'max' }]);
  });

  it.each(['medium', 'low', null])('does not raise a conversation already on %s', async (effort) => {
    const source = setup();
    expect(await firstTurn(saved(SOURCE), effort, source.pick)).toMatchObject({ effort });
    expect(source.contexts).toEqual([effort ? { effort } : undefined]);
  });

  it('keeps the current session effort when the model default is higher than the saved route', async () => {
    const source = setup({ defaultEffort: 'high' });
    expect(await firstTurn(saved(SOURCE), 'medium', source.pick)).toMatchObject({ effort: 'medium' });
    expect(source.contexts).toEqual([{ effort: 'medium' }]);
  });
});

describe('task effort before the first companion send', () => {
  afterEach(() => {
    clearOwnerScopedSessionRuntimeSelection();
    if (owner.dir) rmSync(owner.dir, { recursive: true, force: true });
    owner.dir = '';
  });

  function conversation(bound = false, efforts = FULL, routeEffort: string | null = 'high', chain = [saved(SOURCE, 'high')]) {
    owner.dir = mkdtempSync(join(tmpdir(), 'bot-effort-'));
    const source = setup({ ...(routeEffort ? { routeEffort } : {}), efforts });
    const current = { agentKind: 'codex' as const, model: 'gpt', providerId: 'a', effort: 'high' as string | null, fastMode: false };
    const id = 'canonical';
    if (bound) expect(bindModelGroupSession(id, { type: 'route', id: SOURCE }, modelGroupCandidateKey(current))).toBe(true);
    let pendingChoice = false;
    const apply = vi.fn<Parameters<typeof createBotModelRouteReconciler>[0]['apply']>(async (_id, target) => {
      Object.assign(current, target);
      setSessionEffort(id, target.effort);
    });
    const open = () => createBotModelRouteReconciler({
      ownerEpoch: () => 'owner', applied: createBotRouteAppliedStore(() => owner.dir),
      read: async () => ({
        current: { ...current }, chain,
        modelGroupsSignature: botRoutes.botModelGroupsSignature(chain, source.config),
        acceptsTaskEffort: botRouteAcceptsTaskEffort(chain, pendingChoice ? 'pending' : null),
        hasRuntimeOverride: getSessionRuntimeControlSnapshot(id).effectiveOverride !== null,
      }),
      apply,
      pickModelGroup: async (groupId, _saved, options) => {
        const route = await source.pick(groupId, options);
        return route && { route: { ...current, providerId: route.providerId, effort: route.effort ?? null }, commit: vi.fn() };
      },
    });
    const reconcile = open();
    const persist = vi.fn(async (_id: string, patch: { effort: string }) => { current.effort = patch.effort; });
    const set = createSetSessionEffort({
      maker: { getSession: vi.fn(), closeSession: vi.fn(), closeSessionIfCurrent: vi.fn() },
      agentSwitchPending: new Map() as never,
      assertReviewSettingsUnlocked: vi.fn(), broadcastSessionRuntimeProjection: async () => {},
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      updateScheduledPreference: vi.fn(), stagePendingUserRuntimeAxis: vi.fn(), updateSavedScheduledAxis: vi.fn(),
      resolvePendingRuntimeAxisPatch: async (_id, patch) => patch,
      readSessionRuntimeProfiles: vi.fn(), recoverRemoteRuntimeAxisPersistence: vi.fn(),
      markRemoteSettingPersistedInsideHandler: vi.fn(), persistSessionFields: persist as never,
      getPendingCredentialSwitchHolder: () => null,
      updateRouteEffort: async (_id, effort) => {
        pendingChoice = effort === '';
        return pendingChoice;
      },
      rememberTaskEffort: async (sessionId, effort) => {
        markModelGroupSessionTaskEffort(sessionId, effort);
        await reconcile.rememberTaskEffort(sessionId, effort);
      },
      log: { debug: vi.fn(), warn: vi.fn() } as never,
    });
    return { id, set, reconcile, open, current, apply, persist, source };
  }

  function topic(mode: 'idle' | 'busy' | 'manual' | 'deferred' | 'owner' = 'idle') {
    owner.dir = mkdtempSync(join(tmpdir(), 'bot-fast-'));
    const id = 'fast-topic';
    const current = { agentKind: 'codex' as const, model: 'gpt', providerId: 'a', effort: 'high', fastMode: false };
    const primary: BotModelRoute = { harness: 'codex', model: 'gpt', providerId: 'a', effort: 'high', fastMode: false };
    const recordUserChoice = vi.fn();
    const apply = vi.fn<Parameters<typeof createBotModelRouteReconciler>[0]['apply']>(async (_id, route) => {
      Object.assign(current, route);
    });
    let epoch = 'owner';
    const lock = vi.fn();
    const open = () => createBotModelRouteReconciler({
      ownerEpoch: () => epoch, applied: createBotRouteAppliedStore(() => owner.dir), recordUserChoice, apply,
      withSessionLock: async (key, run) => { lock(key); return run(); },
      read: async () => {
        if (mode === 'owner') {
          epoch = 'other';
          clearOwnerScopedSessionRuntimeSelection();
        }
        if (mode === 'manual') return null;
        return {
          current: { ...current }, chain: [primary], acceptsTaskEffort: true, hasRuntimeOverride: false,
          dmThread: { isIdle: () => mode !== 'busy', groupBound: false },
        };
      },
    });
    const reconcile = open();
    const agentSwitchPending = new Map();
    if (mode === 'deferred') agentSwitchPending.set(id, { model: 'selected', targetAgentKind: 'codex', providerId: 'c' });
    const stagePendingUserRuntimeAxis = vi.fn(async () => ({}));
    const broadcast = vi.fn(async () => ({ ...current }));
    const policy = vi.fn((_id: string, provider: () => string) => ({ isAllowed: () => provider() === current.providerId }));
    const persist = vi.fn(async (_id: string, patch: object) => { Object.assign(current, patch); });
    const ports = {
      maker: { getSession: () => undefined }, agentSwitchPending, stagePendingUserRuntimeAxis,
      assertReviewSettingsUnlocked: vi.fn(), broadcastSessionRuntimeProjection: broadcast,
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      updateScheduledPreference: vi.fn(), updateSavedScheduledAxis: vi.fn(),
      resolvePendingRuntimeAxisPatch: async (_id: string, patch: object) => patch,
      readSessionRuntimeProfiles: async () => ({ baseline: { ...current, agentDeviceId: null }, effective: { ...current } }),
      getPendingCredentialSwitchHolder: () => null,
      createSubscriptionFastPolicy: policy, persistSessionFields: persist,
      reconcileThreadBeforeAxis: reconcile.reconcileThreadBeforeAxis,
      rememberTaskEffort: reconcile.rememberTaskEffort,
      rememberThreadFastMode: reconcile.rememberThreadFastMode, log: { debug: vi.fn() },
    };
    const setFast = createSetSessionFastMode(ports as never);
    const setEffort = createSetSessionEffort(ports as never);
    return { id, current, primary, open, reconcile, setFast, setEffort, apply, recordUserChoice, broadcast, persist, lock, stagePendingUserRuntimeAxis };
  }

  it.each(['effort', 'fast'] as const)('adjusts %s on the new main route before the next send', async axis => {
    const h = topic();
    await h.reconcile(h.id);
    h.lock.mockClear();
    Object.assign(h.primary, { model: 'next', providerId: 'b' });
    if (axis === 'fast') await h.setFast(h.id, true);
    else await h.setEffort(h.id, 'low', true);
    const expected = { model: 'next', providerId: 'b', effort: axis === 'fast' ? 'high' : 'low', fastMode: axis === 'fast' };
    expect(h.lock).not.toHaveBeenCalled();
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.apply.mock.invocationCallOrder[0]).toBeLessThan(h.persist.mock.invocationCallOrder[0]!);
    await expect(h.broadcast.mock.results[0]!.value).resolves.toMatchObject(expected);
    expect(await h.reconcile.preview(h.id)).toMatchObject(expected);
    await h.open()(h.id);
    expect(h.current).toMatchObject(expected);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.recordUserChoice).not.toHaveBeenCalled();
  });

  it.each([false, true])('saves effort for the displayed Claude route without probing it until send (changed again=%s)', async changedAgain => {
    const h = topic();
    Object.assign(h.current, { agentKind: 'claude-code', model: 'opus' });
    Object.assign(h.primary, { harness: 'claude', model: 'opus' });
    await h.reconcile(h.id);
    h.primary.model = 'sonnet';
    await h.setEffort(h.id, 'low', true);
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.current).toMatchObject({ model: 'opus', effort: 'low' });
    const next = { model: 'sonnet', effort: 'low' };
    expect(h.broadcast).toHaveBeenCalledWith(h.id, expect.objectContaining(next));
    expect(await h.reconcile.preview(h.id)).toMatchObject(next);
    if (changedAgain) h.primary.model = 'haiku';
    const expected = changedAgain ? { model: 'haiku', effort: 'high' } : next;
    const restored = h.open();
    expect(await restored.preview(h.id)).toMatchObject(expected);
    expect(h.apply).not.toHaveBeenCalled();
    await restored(h.id);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.current).toMatchObject(expected);
    expect(await h.open().preview(h.id)).toMatchObject(expected);
    expect(h.recordUserChoice).not.toHaveBeenCalled();
  });

  it.each(['busy', 'manual', 'deferred', 'owner'] as const)('protects %s topics during axis changes', async mode => {
    const h = topic(mode);
    h.primary.model = 'next';
    if (mode === 'owner') {
      await expect(h.setFast(h.id, true)).rejects.toThrow('owner changed');
      expect(h.broadcast).not.toHaveBeenCalled();
      expect(h.persist).not.toHaveBeenCalled();
    } else {
      await h.setFast(h.id, true);
      await h.setEffort(h.id, 'low', true);
      if (mode === 'deferred') {
        expect(h.stagePendingUserRuntimeAxis).toHaveBeenCalledTimes(2);
        expect(h.persist).not.toHaveBeenCalled();
      } else expect(h.current).toMatchObject({ model: 'gpt', fastMode: true, effort: 'low' });
    }
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.recordUserChoice).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps topic Fast on its concrete model without pinning the route (already used=%s)', async used => {
    const { id, current, primary, open, reconcile, setFast, apply, recordUserChoice } = topic();
    if (used) await reconcile(id);
    await setFast(id, true);
    expect((await reconcile.preview(id))?.fastMode).toBe(true);
    await open()(id);
    expect(apply).not.toHaveBeenCalled();
    primary.model = 'next';
    primary.providerId = 'b';
    await open()(id);
    expect(current).toMatchObject({ model: 'next', providerId: 'b', fastMode: false });
    current.model = 'temporary';
    current.fastMode = true;
    await open()(id);
    expect(current).toMatchObject({ model: 'next', providerId: 'b', fastMode: false });
    expect(recordUserChoice).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses the committed task effort on preview, send and restart (bound=%s)', async bound => {
    const h = conversation(bound);
    await h.set(h.id, 'low', true);
    expect(peekModelGroupSessionBinding(h.id)?.taskEffortLevel).toBe(bound ? 'low' : undefined);
    expect(getSessionEffort(h.id)).toBe('low');
    const preview = await h.reconcile.preview(h.id);
    const send = h.open();
    await send(h.id);
    await send(h.id);
    await h.open()(h.id);
    expect([preview?.effort, h.current.effort, getSessionEffort(h.id)]).toEqual(['low', 'low', 'low']);
    expect(h.source.contexts).toEqual(Array(2).fill({ effort: 'low', taskEffort: true }));
    expect(h.apply).not.toHaveBeenCalled();
    h.source.config.routes[0]!.effort = 'medium';
    await send(h.id);
    expect(h.current.effort).toBe('medium');
  });

  it('keeps an ordinary current value out of the task preference after a failed save', async () => {
    const h = conversation();
    await h.set(h.id, 'low');
    h.persist.mockRejectedValueOnce(new Error('write failed'));
    await expect(h.set(h.id, 'low', true)).rejects.toThrow('write failed');
    await h.reconcile(h.id);
    expect(h.current.effort).toBe('high');
    expect(h.source.contexts).toStrictEqual([{ effort: 'low' }]);
  });

  it('still switches away from a disabled source and respects the new source capabilities', async () => {
    const h = conversation(false, LIMITED);
    h.current.providerId = 'b';
    h.source.config.routes[0]!.candidates[1]!.off = true;
    await h.set(h.id, 'max', true);
    await h.reconcile(h.id);
    expect(h.source.contexts).toEqual([{ effort: 'max', taskEffort: true }]);
    expect(h.current).toMatchObject({ providerId: 'a', effort: 'high' });
  });

  it('keeps the latest committed level and retries a failed switch without losing it', async () => {
    const h = conversation();
    h.current.providerId = 'b';
    await h.set(h.id, 'medium', true);
    await h.set(h.id, 'low', true);
    h.apply.mockRejectedValueOnce(new Error('switch failed'));
    await expect(h.reconcile(h.id)).rejects.toThrow('switch failed');
    await h.open()(h.id);
    expect(h.current).toMatchObject({ providerId: 'a', effort: 'low' });
  });

  it('does not apply the preference to a newer default or explicit profile save', async () => {
    const h = conversation();
    await h.set(h.id, 'low', true);
    h.source.config.routes[0]!.effort = 'medium';
    expect((await h.open().preview(h.id))?.effort).toBe('medium');
    h.source.config.routes[0]!.effort = 'high';
    await h.reconcile.profileChanged(h.id);
    expect(h.current.effort).toBe('high');
  });

  it('lets a deferred route reset supersede the task effort before sending', async () => {
    const h = conversation(true);
    await h.set(h.id, 'low', true);
    await h.set(h.id, '', true);
    expect((await h.reconcile.preview(h.id))?.effort).toBe('high');
    await h.reconcile(h.id);
    expect(h.current.effort).toBe('high');
  });

  it.each([false, true])('keeps a manually chosen effort on an applied session when its source route gains an explicit effort (bound=%s)', async bound => {
    const h = conversation(bound, FULL, null);
    await h.reconcile(h.id);
    expect(h.apply).not.toHaveBeenCalled();
    await h.set(h.id, 'medium', true);
    expect((await h.reconcile.preview(h.id))?.effort).toBe('medium');
    h.source.config.routes[0]!.effort = 'high';
    expect((await h.reconcile.preview(h.id))?.effort).toBe('medium');
    expect(h.source.contexts.at(-1)).toEqual({ effort: 'medium', taskEffort: true });
    await h.open()(h.id);
    expect(h.current.effort).toBe('medium');
    expect(getSessionEffort(h.id)).toBe('medium');
    h.source.config.routes[0]!.effort = 'low';
    expect((await h.open().preview(h.id))?.effort).toBe('medium');
  });

  it.each([false, true])('still switches away from a disabled source after a manual effort change on an applied session (bound=%s)', async bound => {
    const h = conversation(bound, FULL, null);
    await h.reconcile(h.id);
    expect(h.apply).not.toHaveBeenCalled();
    h.source.config.routes[0]!.candidates[0]!.off = true;
    await h.set(h.id, 'medium', true);
    await h.reconcile(h.id);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.current).toMatchObject({ providerId: 'b', effort: 'medium' });
    expect(getSessionEffort(h.id)).toBe('medium');
  });

  it('keeps a manual effort before the first send on a plain model route', async () => {
    const h = conversation(false, FULL, 'high', [
      { harness: 'codex', model: 'gpt', providerId: 'a', effort: 'high', fastMode: false },
    ]);
    await h.set(h.id, 'low', true);
    expect(getSessionEffort(h.id)).toBe('low');
    expect((await h.open().preview(h.id))?.effort).toBe('low');
    await h.open()(h.id);
    expect(h.current.effort).toBe('low');
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('keeps a manual effort before the first send on a custom model group', async () => {
    const h = conversation(false, FULL, 'high', [saved(CUSTOM, 'max')]);
    await h.set(h.id, 'low', true);
    const preview = await h.reconcile.preview(h.id);
    const send = h.open();
    await send(h.id);
    await send(h.id);
    await h.open()(h.id);
    expect([preview?.effort, h.current.effort, getSessionEffort(h.id)]).toEqual(['low', 'low', 'low']);
    expect(h.source.contexts).toEqual(Array(2).fill({ effort: 'low', taskEffort: true }));
    expect(h.apply).not.toHaveBeenCalled();
  });
});
