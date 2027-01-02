import fs from 'node:fs';
import * as logger from '../../logger.js';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { withSendToSessionLock } from '../sendToSessionLock';
import { createScheduledModelScope } from '../scheduledModelSelection';
import { createBotModelRouteApplier, createBotModelRouteReconciler } from '../botModelRouteReconciler';
import { createBotRouteAppliedStore } from '../botRouteAppliedStore';
import type { BotModelRoute } from '../../../shared/botModelChain';
import { acceptSessionRuntimeMutation, cancelPendingSessionRuntimeMutation, clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot, type SessionRuntimeProfile } from '../sessionRuntimeControl';

function harness() {
  let owner = 'owner-a';
  const state: { chain: BotModelRoute[]; current: SessionRuntimeProfile; hasRuntimeOverride: boolean; followsCindyDefault?: boolean; next?: SessionRuntimeProfile } = {
    chain: [{ harness: 'codex' as const, model: 'luna', providerId: 'xd', effort: 'medium', fastMode: false }],
    current: { agentKind: 'pi' as const, model: 'glm', providerId: 'xd', effort: 'high', fastMode: false },
    hasRuntimeOverride: false,
  };
  const read = vi.fn<Parameters<typeof createBotModelRouteReconciler>[0]['read']>(async () => state);
  const apply = vi.fn<Parameters<typeof createBotModelRouteReconciler>[0]['apply']>(async () => undefined);
  const onSelectionAccepted = vi.fn(async (_id: string) => {});
  const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => owner, read, apply, onSelectionAccepted });
  return { state, read, apply, reconcile, onSelectionAccepted, changeOwner: () => { owner = 'owner-b'; } };
}

describe('permanent Bot model selection', () => {
  it('preserves the conflict and throttles safe route persistence diagnostics', async () => {
    const { read, apply } = harness();
    const conflict = Object.assign(new Error('conflict'), { code: 'MODEL_SELECTION_UNAVAILABLE', reason: 'BOUND_CODEX_SUBSCRIPTION' });
    apply.mockRejectedValue(conflict);
    const warn = vi.fn();
    const spy = vi.spyOn(logger, 'createLogger').mockReturnValue({ ...logger.createLogger('test'), warn });
    try {
      const set = vi.fn().mockRejectedValueOnce(Object.assign(new Error('retired'), { code: 'OWNER_CHANGED' }))
        .mockRejectedValue(Object.assign(new Error('private path'), { code: 'ENOSPC' }));
      const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read, apply,
        applied: { get: async () => undefined, set } });
      for (const id of ['retired', 'first', 'second']) await expect(reconcile(id)).rejects.toBe(conflict);
      expect(set).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls).toEqual([['bot route marker write failed', { code: 'ENOSPC' }]]);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps conflict markers in memory across effort changes until a fresh selection is applied', async () => {
    const { state, apply } = harness();
    const conflict = Object.assign(new Error('conflict'), { code: 'MODEL_SELECTION_UNAVAILABLE', reason: 'BOUND_CODEX_SUBSCRIPTION' });
    apply.mockRejectedValueOnce(conflict);
    const set = vi.fn(async (_id: string, _key: string) => {});
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => 'owner',
      read: async () => ({ ...state, acceptsTaskEffort: true }),
      apply,
      beforeRememberConflict: () => 'memory-only',
      applied: { get: async () => undefined, set },
    });

    await expect(reconcile('session')).rejects.toBe(conflict);
    await reconcile.rememberTaskEffort('session', 'high');
    await reconcile('session');
    await reconcile.acceptTaskChoice('session');
    await reconcile('session');
    expect(set).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);

    state.chain[0]!.model = 'new-model';
    await reconcile('session');
    expect(apply).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledWith('session', expect.stringContaining('new-model'));
  });

  it('persists the conflict barrier before saving the route marker and skips caching when no barrier applies', async () => {
    const { read, apply } = harness();
    const conflict = Object.assign(new Error('conflict'), { code: 'MODEL_SELECTION_UNAVAILABLE', reason: 'BOUND_CODEX_SUBSCRIPTION' });
    apply.mockRejectedValue(conflict);
    const order: string[] = [];
    const set = vi.fn(async (_id: string, _key: string) => { order.push('applied:set'); });
    const beforeRememberConflict = vi.fn<(_id: string) => Promise<'persisted' | 'memory-only' | 'skip'>>()
      .mockImplementationOnce(async () => { order.push('barrier'); return 'persisted'; })
      .mockImplementationOnce(async () => 'memory-only')
      .mockRejectedValueOnce(new Error('sqlite unavailable'))
      .mockImplementationOnce(async () => 'skip');
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => 'owner',
      read,
      apply,
      beforeRememberConflict,
      applied: { get: async () => undefined, set },
    });

    await expect(reconcile.profileChanged('idle-profile-edit')).rejects.toBe(conflict);
    expect(beforeRememberConflict).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();

    await expect(reconcile('persisted')).rejects.toBe(conflict);
    expect(order).toEqual(['barrier', 'applied:set']);
    await reconcile('persisted');
    expect(apply).toHaveBeenCalledTimes(2);

    await expect(reconcile('not-restored')).rejects.toBe(conflict);
    await expect(reconcile('write-failed')).rejects.toBe(conflict);
    await expect(reconcile('no-active-turn')).rejects.toBe(conflict);
    expect(set.mock.calls.map(([id]) => id)).toEqual(['persisted', 'persisted']);
    await reconcile('not-restored');
    await reconcile('write-failed');
    expect(apply).toHaveBeenCalledTimes(5);
    expect(set.mock.calls.map(([id]) => id)).toEqual(['persisted', 'persisted']);

    beforeRememberConflict.mockResolvedValueOnce('persisted');
    await expect(reconcile('idle-profile-edit')).rejects.toBe(conflict);
    beforeRememberConflict.mockResolvedValueOnce('persisted');
    await expect(reconcile('no-active-turn')).rejects.toBe(conflict);
    expect(apply).toHaveBeenCalledTimes(7);

    let releaseBackground!: () => void;
    apply
      .mockImplementationOnce(() => new Promise((_, reject) => { releaseBackground = () => reject(conflict); }))
      .mockRejectedValueOnce(conflict);
    beforeRememberConflict.mockResolvedValueOnce('persisted');
    const background = reconcile.profileChanged('overlap');
    await vi.waitFor(() => expect(releaseBackground).toBeTypeOf('function'));
    const send = reconcile('overlap');
    releaseBackground();
    await expect(background).rejects.toBe(conflict);
    await expect(send).rejects.toBe(conflict);
    expect(beforeRememberConflict).toHaveBeenLastCalledWith('overlap');
    await reconcile('overlap');
    expect(apply).toHaveBeenCalledTimes(9);
  });

  it('reapplies the persisted lane override if saving the companion default fails', async () => {
    const h = harness();
    const override = { ...h.state.chain[0]!, model: 'plugin-override' };
    let current = h.state.current as Parameters<typeof h.apply>[1];
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner',
      read: async (_id, _purpose, options) => ({ ...h.state, current,
        chain: options?.ignorePluginImOverride ? h.state.chain : [override] }),
      apply: async (_id, route) => { current = route; },
    });
    await reconcile('lane');
    expect(current.model).toBe('plugin-override');
    await expect(reconcile.restorePluginImDefault('lane', () => {}, async () => { throw new Error('save failed'); }))
      .rejects.toThrow('save failed');
    expect(current.model).toBe(h.state.chain[0]?.model);
    await reconcile('lane');
    expect(current.model).toBe('plugin-override');
  });

  it('does not stage or commit a configured route on the old home and can apply after takeover', async () => {
    const h = harness();
    const saved = vi.fn();
    let shadowed = false;
    let moveDuringPick = true;
    const route = { agentKind: 'claude-code' as const, model: 'claude', providerId: 'anthropic', effort: null, fastMode: false, agentDeviceId: 'mini' };
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', apply: h.apply,
      read: async () => ({ ...h.state, chain: [{ ...h.state.chain[0]!, modelGroup: 'group' }], isReadOnlyCopy: () => shadowed }),
      pickModelGroup: async () => { if (moveDuringPick) shadowed = true; return { route, commit: saved }; },
    });
    await reconcile('old-chat');
    expect(h.apply).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
    moveDuringPick = false;
    shadowed = false;
    await reconcile('old-chat');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith('old-chat', route, h.state.current, { preserveModelGroupBinding: true });
    expect(saved).toHaveBeenCalledOnce();
  });

  it('asks the model group for a local-only pick on a read-only guest lane and keeps other lanes unchanged', async () => {
    const h = harness();
    const route = { agentKind: 'codex' as const, model: 'luna', providerId: 'xd', effort: null, fastMode: false };
    const pickModelGroup = vi.fn<NonNullable<Parameters<typeof createBotModelRouteReconciler>[0]['pickModelGroup']>>(
      async () => ({ route, commit: () => undefined }));
    const reconcileFor = (localOnly: boolean) => createBotModelRouteReconciler({ ownerEpoch: () => 'owner', apply: h.apply, pickModelGroup,
      read: async () => ({ ...h.state, chain: [{ ...h.state.chain[0]!, modelGroup: 'group' }], ...(localOnly ? { localOnly } : {}) }),
    });
    await reconcileFor(true)('guest-ro-lane');
    expect(pickModelGroup).toHaveBeenLastCalledWith('group', expect.anything(), expect.objectContaining({ localOnly: true }));
    await reconcileFor(false)('owner-lane');
    expect(pickModelGroup.mock.lastCall?.[2]).not.toHaveProperty('localOnly');
  });

  it('refuses to reconcile a read-only project guest lane onto ACP or a remote device without mutating the session', async () => {
    const h = harness();
    let state: {
      chain: BotModelRoute[];
      current: Parameters<typeof h.apply>[1];
      hasRuntimeOverride: boolean;
      localOnly?: boolean;
      readOnlyProjectLane?: boolean;
      scheduledModelBaseline?: string | null;
    } = {
      chain: [{ harness: 'acp', model: 'default', providerId: 'acp-plugin:gemini:gemini', effort: '', fastMode: false }],
      current: { agentKind: 'pi', model: 'glm', providerId: 'xd', effort: 'high', fastMode: false },
      hasRuntimeOverride: false,
      localOnly: true,
      readOnlyProjectLane: true,
    };
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => 'owner',
      read: async () => state,
      apply: h.apply,
      onSelectionAccepted: h.onSelectionAccepted,
    });

    await expect(reconcile('guest-ro-lane')).rejects.toThrow('READ_ONLY_ENGINE_UNSUPPORTED');
    expect(h.apply).not.toHaveBeenCalled();

    state = {
      ...state,
      chain: [{ harness: 'codex', model: 'gpt-5', providerId: 'openai', effort: '', fastMode: false, agentDeviceId: 'device-2' }],
    };
    await expect(reconcile('guest-ro-lane')).rejects.toThrow('READ_ONLY_ENGINE_UNSUPPORTED');
    expect(h.apply).not.toHaveBeenCalled();

    const baseline = JSON.stringify({ ...state.current, scopeId: 'automation' });
    state = { ...state, scheduledModelBaseline: baseline };
    await expect(reconcile.recoverUnavailableBaseline('guest-ro-lane', baseline)).resolves.toBe(false);
    expect(h.apply).not.toHaveBeenCalled();

    state = {
      ...state,
      scheduledModelBaseline: null,
      current: { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:gemini:gemini', effort: null, fastMode: false },
      chain: [{ harness: 'codex', model: 'gpt-5', providerId: 'openai', effort: 'medium', fastMode: false }],
    };
    await reconcile('guest-ro-lane');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith(
      'guest-ro-lane',
      expect.objectContaining({ agentKind: 'codex', model: 'gpt-5', providerId: 'openai' }),
      state.current,
    );

    h.apply.mockClear();
    state = {
      chain: [{ harness: 'acp', model: 'default', providerId: 'acp-plugin:gemini:gemini', effort: '', fastMode: false }],
      current: { agentKind: 'pi', model: 'glm', providerId: 'xd', effort: 'high', fastMode: false },
      hasRuntimeOverride: false,
      localOnly: true,
    };
    await reconcile('plugin-im-lane');
    expect(h.apply).toHaveBeenCalledOnce();
  });

  it('keeps an empty-chain task choice retryable without accepting an old route after cancellation', async () => {
    const h = harness();
    h.state.chain = [];
    h.state.hasRuntimeOverride = true;
    const state = { ...h.state, hasTaskChoice: true };
    const saved = new Map<string, string>();
    const deps = { ownerEpoch: () => 'owner', read: async () => state, apply: h.apply,
      applied: { get: async (id: string) => saved.get(id), set: async (id: string, key: string) => { saved.set(id, key); } } };
    const reconcile = createBotModelRouteReconciler(deps);
    await reconcile('canonical');
    state.next = { ...state.current, model: 'not-yet-applied' };
    await reconcile.acceptTaskChoice('canonical');
    expect(saved.size).toBe(0);
    state.next = undefined;
    state.hasTaskChoice = false;
    await expect(reconcile('canonical')).rejects.toThrow('请先选择已开启的伙伴模型');
    await reconcile.acceptTaskChoice('canonical');
    await createBotModelRouteReconciler(deps)('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    state.chain = [{ harness: 'codex', model: 'recovered-default', providerId: 'xd', effort: '', fastMode: false }];
    await createBotModelRouteReconciler(deps)('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    state.chain = [];
    await expect(reconcile.profileChanged('canonical')).rejects.toThrow('请先选择已开启的伙伴模型');
  });

  it('hands an existing chat from its current model to the model saved in the companion settings', async () => {
    const h = harness();
    const plugin = { harness: 'acp' as const, model: 'chosen', providerId: 'acp-plugin:sample:engine', effort: 'high', fastMode: false };
    h.state.chain = [plugin];
    await h.reconcile.profileChanged('canonical');
    expect(h.apply).toHaveBeenCalledWith('canonical',
      { agentKind: 'acp', providerId: plugin.providerId, model: 'chosen', effort: 'high', fastMode: false }, h.state.current);
  });

  it('waits for a running plugin reply before applying the saved model on the next send', async () => {
    const providerId = 'acp-plugin:sample:engine';
    let model = 'first';
    let idle = false;
    let saved = 'second';
    const setModel = vi.fn(async (_id: string, route: { model: string }) => { model = route.model; });
    const accepted = vi.fn(async () => {});
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => 'owner',
      read: async () => ({
        current: { agentKind: 'acp', model, providerId, effort: null, fastMode: false },
        chain: [{ harness: 'acp', model: saved, providerId, effort: '', fastMode: false }], hasRuntimeOverride: false,
      }),
      apply: createBotModelRouteApplier({ stage: setModel, isIdle: () => idle,
        applyPendingSwitch: async () => {}, hasPendingSwitch: () => false, onApplied: accepted }),
    });
    await expect(reconcile.profileChanged('companion')).rejects.toThrow('Saved companion route is still pending');
    saved = 'latest';
    await expect(reconcile.profileChanged('companion')).rejects.toThrow('Saved companion route is still pending');
    expect(setModel).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    idle = true;
    await reconcile('companion', true);
    expect(model).toBe('latest');
    expect(setModel).toHaveBeenCalledOnce();
    expect(accepted).toHaveBeenCalledOnce();
  });

  it('does not apply or cache an unavailable group snapshot, then picks a recovered source', async () => {
    const h = harness();
    h.state.chain = [{ ...h.state.chain[0]!, modelGroup: 'night' }];
    const applied = { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) };
    const pickModelGroup = vi.fn(async () => ({ route: { ...h.state.current, model: 'live' }, commit: vi.fn() }) as
      { route: SessionRuntimeProfile; commit(): void } | null);
    pickModelGroup.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: h.read, apply: h.apply, pickModelGroup, applied });
    await expect(reconcile.preview('canonical')).rejects.toThrow('智能路由');
    await expect(reconcile('canonical')).rejects.toThrow('智能路由');
    expect(h.apply).not.toHaveBeenCalled();
    expect(applied.set).not.toHaveBeenCalled();
    await reconcile('canonical');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith('canonical', expect.objectContaining({ model: 'live' }), h.state.current, { preserveModelGroupBinding: true });
  });

  it('restores the live source effort when a group stops overriding it, and follows later changes', async () => {
    const h = harness();
    const state = { ...h.state, chain: [{ ...h.state.chain[0]!, modelGroup: 'src:openai' }], modelGroupsSignature: 'same',
      inheritedEffort: 'low' as string | undefined };
    const pick = vi.fn<NonNullable<Parameters<typeof createBotModelRouteReconciler>[0]['pickModelGroup']>>(
      async (_id, route, opts) => ({ route: { ...route, effort: opts.context?.effort ?? null }, commit: vi.fn() }));
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: async () => state, apply: h.apply, pickModelGroup: pick });
    await reconcile('group');
    state.inheritedEffort = undefined;
    await reconcile('group');
    state.chain[0]!.effort = 'high';
    await reconcile('group');
    expect(pick.mock.calls.map(call => call[2].context?.effort)).toEqual(['low', 'medium', 'high']);
  });

  it('applies the group pick and commits it once applied', async () => {
    const h = harness();
    h.state.chain = [{ harness: 'codex', model: 'luna', providerId: 'xd', effort: '', fastMode: false, modelGroup: 'night' }];
    const commit = vi.fn();
    const picked = { agentKind: 'claude-code' as const, model: 'sonnet', providerId: 'sub', effort: 'high', fastMode: false };
    const pickModelGroup = vi.fn(async () => ({ route: picked, commit }));
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: h.read, apply: h.apply, pickModelGroup });
    expect(await reconcile.preview('canonical')).toEqual(expect.objectContaining({ model: 'sonnet' }));
    expect(pickModelGroup).toHaveBeenLastCalledWith('night', expect.anything(), { dryRun: true });
    expect(commit).not.toHaveBeenCalled();
    await reconcile('canonical');
    expect(pickModelGroup).toHaveBeenLastCalledWith('night', expect.anything(), { dryRun: false });
    expect(h.apply).toHaveBeenCalledExactlyOnceWith('canonical',
      expect.objectContaining({ agentKind: 'claude-code', model: 'sonnet', providerId: 'sub' }),
      h.state.current,
      { preserveModelGroupBinding: true });
    expect(commit).toHaveBeenCalledOnce();
    await reconcile('canonical');
    expect(h.apply).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });
  it('re-picks when the rules of a model group it uses change', async () => {
    const h = harness();
    const state = { ...h.state, chain: [{ harness: 'codex' as const, model: 'luna', providerId: 'xd', effort: '', fastMode: false, modelGroup: 'night' }],
      modelGroupsSignature: '[{"strategy":"order"}]' };
    let pickedModel = 'sonnet';
    const pickModelGroup = vi.fn(async () => ({ route: { agentKind: 'claude-code' as const, model: pickedModel, providerId: 'sub', effort: null, fastMode: false }, commit: () => {} }));
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: async () => state, apply: h.apply, pickModelGroup });
    await reconcile('lane');
    state.current = { agentKind: 'claude-code', model: 'sonnet', providerId: 'sub', effort: null, fastMode: false };
    await reconcile('lane');
    expect(h.apply).toHaveBeenCalledOnce();
    pickedModel = 'haiku';
    state.modelGroupsSignature = '[{"strategy":"cheapest"}]';
    await reconcile('lane');
    expect(h.apply).toHaveBeenLastCalledWith('lane', expect.objectContaining({ model: 'haiku' }), state.current, { preserveModelGroupBinding: true });
    expect(h.apply).toHaveBeenCalledTimes(2);
  });
  it('forwards preserveModelGroupBinding through createBotModelRouteApplier only for model-group routes', async () => {
    const h = harness();
    let current: Parameters<typeof h.apply>[1] = h.state.current;
    let scheduledModelBaseline: string | null = null;
    const stage = vi.fn(async (_id: string, route: Parameters<typeof h.apply>[1]) => {
      current = { ...route };
      return route;
    });
    const applier = createBotModelRouteApplier({
      stage,
      isIdle: () => true,
      applyPendingSwitch: async () => {},
      hasPendingSwitch: () => false,
      onApplied: async () => {},
    });
    const baseline = JSON.stringify({
      scopeId: 'sched-1',
      agentKind: 'codex',
      model: 'stale',
      providerId: 'openai',
      effort: null,
      fastMode: false,
    });
    const picked = { agentKind: 'codex' as const, model: 'luna', providerId: 'openai-sub-b', effort: 'medium', fastMode: false };
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => 'owner',
      read: async () => ({ ...h.state, current, scheduledModelBaseline }),
      apply: applier,
      onSelectionAccepted: async () => true,
      pickModelGroup: async () => ({ route: picked, commit: () => {} }),
    });

    await reconcile('static-lane');
    expect(stage).toHaveBeenLastCalledWith('static-lane', expect.objectContaining({ providerId: 'xd' }), expect.anything());

    h.state.chain = [{ harness: 'codex', model: 'luna', providerId: 'openai', effort: 'medium', fastMode: false, modelGroup: 'group-codex' }];
    current = { agentKind: 'codex', model: 'luna', providerId: 'openai', effort: 'medium', fastMode: false };
    await reconcile('group-lane');
    expect(stage).toHaveBeenLastCalledWith('group-lane', picked, expect.anything(), { preserveModelGroupBinding: true });

    current = { agentKind: 'codex', model: 'luna', providerId: 'openai', effort: 'medium', fastMode: false };
    await reconcile.restorePluginImDefault('group-im', () => {}, async () => 'restored');
    expect(stage).toHaveBeenLastCalledWith('group-im', picked, expect.anything(), { preserveModelGroupBinding: true });

    current = { agentKind: 'codex', model: 'luna', providerId: 'openai', effort: 'medium', fastMode: false };
    scheduledModelBaseline = baseline;
    await expect(reconcile.recoverUnavailableBaseline('group-sched', baseline)).resolves.toBe(true);
    expect(stage).toHaveBeenLastCalledWith('group-sched', picked, expect.anything(), {
      preserveScheduledBaseline: true,
      preserveModelGroupBinding: true,
    });
  });
  it('reports an automatic source switch only after applying a changed route', async () => {
    const h = harness();
    const first = h.state.current;
    const second = { ...first, providerId: 'backup' };
    const state = {
      ...h.state,
      chain: [{ ...h.state.chain[0]!, modelGroup: 'openai-route' }],
      modelGroupsSignature: 'both sources on',
    };
    let pickedRoute = first;
    const reportSwitch = vi.fn(async () => {});
    const commit = vi.fn();
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => 'app',
      read: async () => state,
      apply: h.apply,
      pickModelGroup: async () => ({ route: pickedRoute, commit, reportSwitch }),
    });

    await reconcile('canonical');
    expect(reportSwitch).not.toHaveBeenCalled();
    pickedRoute = second;
    state.modelGroupsSignature = 'first source off';
    h.apply.mockRejectedValueOnce(new Error('switch failed'));
    await expect(reconcile('canonical')).rejects.toThrow('switch failed');
    expect(reportSwitch).not.toHaveBeenCalled();

    await reconcile('canonical');
    state.current = second;
    await reconcile('canonical');
    expect(reportSwitch).toHaveBeenCalledExactlyOnceWith('canonical', first);
    expect(reportSwitch.mock.invocationCallOrder[0]).toBeGreaterThan(h.apply.mock.invocationCallOrder[1]);
    expect(commit).toHaveBeenCalledTimes(2);
  });

  it('does not pick again when only the saved model of a group entry is filled in', async () => {
    const h = harness();
    const state = { ...h.state, chain: [{ harness: 'codex', model: 'luna', providerId: 'xd', effort: '', fastMode: false, modelGroup: 'night' }] as BotModelRoute[],
      modelGroupsSignature: '[{"strategy":"rotate"}]' };
    const commit = vi.fn();
    const pickModelGroup = vi.fn(async () => ({ route: { agentKind: 'claude-code' as const, model: 'sonnet', providerId: 'sub', effort: null, fastMode: false }, commit }));
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: async () => state, apply: h.apply, pickModelGroup });
    await reconcile('lane');
    state.current = { agentKind: 'claude-code', model: 'sonnet', providerId: 'sub', effort: null, fastMode: false };
    state.chain = [{ harness: 'claude', model: 'sonnet', providerId: 'sub', effort: 'high', fastMode: false, modelGroup: 'night' }];
    await reconcile('lane');
    expect(h.apply).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });
  it('keeps the selected group member across sends and reopen, but applies an explicit profile save', async () => {
    const h = harness();
    h.state.current = { agentKind: 'codex', model: 'luna', providerId: 'member-account',
      agentDeviceId: 'member-device', effort: 'medium', fastMode: false };
    h.state.chain[0]!.agentDeviceId = 'group-owner';
    const deps = { ownerEpoch: () => 'owner', read: h.read, apply: h.apply,
      readAppliedGroup: async () => ({ providerId: 'xd', groupDeviceId: 'group-owner' }) };
    const reconcile = createBotModelRouteReconciler(deps);
    await reconcile('canonical');
    await reconcile('canonical');
    await createBotModelRouteReconciler(deps)('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    expect(await reconcile.preview('canonical')).toEqual(h.state.current);
    await reconcile.profileChanged('canonical');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith('canonical', expect.objectContaining({
      agentDeviceId: 'group-owner', providerId: 'xd',
    }), h.state.current);
  });
  it('keeps a model picked in the task across sends and restart until the configuration changes', async () => {
    const h = harness();
    const saved = new Map<string, string>();
    const applied = { get: async (id: string) => saved.get(id), set: async (id: string, key: string) => { saved.set(id, key); } };
    const deps = { ownerEpoch: () => 'owner', read: h.read, apply: h.apply, applied };
    await createBotModelRouteReconciler(deps)('lane');
    expect(h.apply).toHaveBeenCalledOnce();
    h.apply.mockClear();
    h.state.current = { agentKind: 'pi', model: 'picked', providerId: 'xd', effort: 'high', fastMode: false };
    const reconcile = createBotModelRouteReconciler(deps);
    await reconcile('lane');
    await createBotModelRouteReconciler(deps)('lane');
    expect(h.apply).not.toHaveBeenCalled();
    h.state.chain = [{ harness: 'codex', model: 'sol', providerId: 'xd', effort: 'medium', fastMode: false }];
    await reconcile('lane');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith('lane', expect.objectContaining({ model: 'sol' }), h.state.current);
  });
  it('keeps a task choice made after an automation ran on the task', async () => {
    const h = harness();
    const state = { ...h.state, scheduledModelBaseline: JSON.stringify({ ...h.state.current, scopeId: 'automation' }) as string | null };
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: async () => state, apply: h.apply });
    await reconcile('lane');
    state.scheduledModelBaseline = null;
    state.current = { agentKind: 'pi', model: 'picked', providerId: 'xd', effort: 'high', fastMode: false };
    await reconcile.acceptTaskChoice('lane');
    await reconcile('lane');
    expect(h.apply).not.toHaveBeenCalled();
  });
  it.each(['model', 'group', 'unbound'] as const)('applies a changed %s instead of preserving an unrelated group member', async change => {
    const h = harness();
    h.state.current = { agentKind: 'codex', model: change === 'model' ? 'old-model' : 'luna',
      providerId: 'member', agentDeviceId: 'device', effort: 'medium', fastMode: false };
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: h.read, apply: h.apply,
      readAppliedGroup: async () => change === 'unbound' ? null : { providerId: change === 'group' ? 'other' : 'xd', groupDeviceId: null } });
    await reconcile('canonical');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith('canonical', expect.objectContaining({ model: 'luna', providerId: 'xd' }), h.state.current);
  });
  it.each([false, true])('preserves an automation route across repeated sends and restart (default=%s)', async (followsCindyDefault) => {
    const h = harness();
    const state = { ...h.state, followsCindyDefault, scheduledModelBaseline: JSON.stringify({ ...h.state.current, scopeId: 'automation' }) as string | null };
    const deps = { ownerEpoch: () => 'owner', read: async () => state, apply: h.apply };
    const reconcile = createBotModelRouteReconciler(deps);
    await reconcile('canonical');
    await reconcile('canonical');
    await createBotModelRouteReconciler(deps)('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    state.scheduledModelBaseline = null;
    await reconcile('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    state.chain = [{ harness: 'codex', model: 'sol', providerId: 'xd', effort: 'medium', fastMode: false }];
    await reconcile('canonical');
    expect(h.apply).toHaveBeenCalledWith('canonical', expect.objectContaining({ model: 'sol' }), state.current);
  });
  it('previews the saved route without restoring or consuming it', async () => {
    const h = harness();
    const baseline = { ...h.state.current, agentKind: 'claude-code' as const, model: 'saved-model' };
    const state = { ...h.state, scheduledModelBaseline: JSON.stringify({ ...baseline, scopeId: 'automation' }) };
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: async () => state, apply: h.apply });
    expect(await reconcile.preview('canonical')).toEqual(baseline);
    const draft = [{ harness: 'codex' as const, model: 'new-choice', providerId: 'xd', effort: 'medium', fastMode: false }];
    expect(await reconcile.preview('canonical', draft)).toMatchObject({ agentKind: 'codex', model: 'new-choice' });
    expect(await reconcile.preview('canonical')).toEqual(baseline);
    await reconcile('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    expect(state.scheduledModelBaseline).toBe(JSON.stringify({ ...baseline, scopeId: 'automation' }));
  });
  it('lands a saved companion choice even when it equals the temporary automation route', async () => {
    const h = harness();
    const state = { ...h.state, scheduledModelBaseline: JSON.stringify({ ...h.state.current, scopeId: 'automation' }) as string | null };
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: async () => state, apply: h.apply, onSelectionAccepted: h.onSelectionAccepted });
    await reconcile('canonical');
    state.chain = [{ harness: 'pi', model: 'glm', providerId: 'xd', effort: 'high', fastMode: false }];
    await reconcile.profileChanged('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.onSelectionAccepted).toHaveBeenCalledExactlyOnceWith('canonical', state.scheduledModelBaseline);
  });
  it('stops a send instead of retaining the old runtime model when no enabled default remains', async () => {
    const h = harness();
    h.state.chain = [];
    await expect(h.reconcile('canonical')).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(h.apply).not.toHaveBeenCalled();
    expect(await h.reconcile.preview('canonical')).toBeNull();
  });
  it('preserves an effective fallback across repeated sends when Cindy default is unchanged', async () => {
    const h = harness();
    const state = { ...h.state, hasRuntimeOverride: true, followsCindyDefault: true };
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: async () => state, apply: h.apply });
    await expect(reconcile.preview('canonical')).resolves.toEqual(state.current);
    await reconcile('canonical');
    await reconcile('canonical');
    await expect(reconcile.preview('canonical')).resolves.toEqual(state.current);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('preserves a pending fallback even when the live model still equals Cindy default', async () => {
    const h = harness();
    const current = { agentKind: 'codex' as const, model: 'luna', providerId: 'xd', effort: 'medium' as const, fastMode: false };
    const state = { ...h.state, current, next: { ...current, model: 'sol' }, hasRuntimeOverride: true, followsCindyDefault: true };
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: async () => state, apply: h.apply });
    await expect(reconcile.preview('canonical')).resolves.toEqual(state.next);
    await reconcile('canonical');
    expect(h.apply).not.toHaveBeenCalled();
  });
  it.each([
    { followsCindyDefault: true, pending: false },
    { followsCindyDefault: true, pending: true },
    { followsCindyDefault: false, pending: false },
    { followsCindyDefault: false, pending: true },
  ])('applies an equal chain after changing its configuration source (default=$followsCindyDefault, pending=$pending)', async ({ followsCindyDefault, pending }) => {
    const h = harness();
    h.state.hasRuntimeOverride = true;
    h.state.followsCindyDefault = !followsCindyDefault;
    if (pending) h.state.next = { ...h.state.current, model: 'pending-fallback' };
    await h.reconcile('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    h.state.followsCindyDefault = followsCindyDefault;
    const expected = expect.objectContaining({ agentKind: 'codex', model: 'luna' });
    await expect(h.reconcile.preview('canonical')).resolves.toEqual(expected);
    await h.reconcile('canonical');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith('canonical', expected, h.state.current);
  });
  it('reads a changed default after acquiring the ordinary send lock without deadlocking a lock holder', async () => {
    const h = harness();
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read: h.read, apply: h.apply, withSessionLock: withSendToSessionLock });
    let release!: () => void;
    let inside!: () => Promise<void>;
    const holder = withSendToSessionLock('queued-model', async () => {
      inside = () => reconcile('queued-model', true);
      await new Promise<void>(resolve => { release = resolve; });
    });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const waiting = reconcile('queued-model');
    h.state.chain[0]!.model = 'updated-default';
    await inside();
    expect(h.apply).toHaveBeenCalledWith('queued-model', expect.objectContaining({ model: 'updated-default' }), h.state.current);
    release();
    await holder;
    await waiting;
    expect(h.apply.mock.calls.every(([, route]) => route.model === 'updated-default')).toBe(true);
  });
  it('reads paused profiles only for previews and does not consume their pending model edits', async () => {
    const h = harness();
    let paused = true;
    const read = vi.fn(async (_id: string, purpose: 'apply' | 'preview') =>
      paused && purpose !== 'preview' ? null : h.state);
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner', read, apply: h.apply });
    await expect(reconcile.preview('canonical')).resolves.toMatchObject({ agentKind: 'codex' });
    const draft: BotModelRoute[] = [{ ...h.state.chain[0]!, harness: 'claude' }];
    await expect(reconcile.preview('canonical', draft)).resolves.toMatchObject({ agentKind: 'claude-code' });
    await reconcile('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    paused = false;
    h.state.chain = draft;
    await reconcile('canonical');
    expect(h.apply).toHaveBeenCalledWith('canonical', expect.objectContaining({ agentKind: 'claude-code' }), h.state.current);
  });
  it('previews the preserved effective or pending fallback without changing the runtime', async () => {
    const h = harness();
    h.state.hasRuntimeOverride = true;
    expect(await h.reconcile.preview('canonical')).toEqual(h.state.current);
    h.state.next = { ...h.state.current, agentKind: 'claude-code', model: 'pending' };
    expect(await h.reconcile.preview('canonical')).toEqual(h.state.next);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('previews the runtime route of a partner without a model chain', async () => {
    const h = harness();
    h.state.chain = [];
    h.state.hasRuntimeOverride = true;
    expect(await h.reconcile.preview('canonical')).toEqual(h.state.current);
    h.state.next = { ...h.state.current, model: 'pending-runtime-model' };
    expect(await h.reconcile.preview('canonical')).toEqual(h.state.next);
    expect(h.apply).not.toHaveBeenCalled();
  });
  describe.each(['paused', 'no-enabled-model'] as const)('after a temporarily %s profile', (unavailable) => {
    it.each([
      { pending: false, changed: false },
      { pending: true, changed: false },
      { pending: false, changed: true },
      { pending: true, changed: true },
    ])('compares the last known default chain (pending=$pending, changed=$changed)', async ({ pending, changed }) => {
      const h = harness();
      h.state.followsCindyDefault = true;
      h.state.hasRuntimeOverride = true;
      if (pending) h.state.next = { ...h.state.current, model: 'pending-fallback' };
      await h.reconcile('canonical');
      const chain = h.state.chain;
      if (unavailable === 'paused') {
        h.read.mockResolvedValueOnce(null);
        await h.reconcile('canonical');
      } else {
        h.state.chain = [];
        await expect(h.reconcile('canonical')).rejects.toThrow('[PRECONDITION_FAILED]');
      }
      expect(h.apply).not.toHaveBeenCalled();
      h.state.chain = changed ? [{ ...chain[0]!, model: 'new-primary', providerId: 'new-source' }] : chain;
      const expected = changed
        ? expect.objectContaining({ agentKind: 'codex', model: 'new-primary', providerId: 'new-source' })
        : h.state.next ?? h.state.current;
      await expect(h.reconcile.preview('canonical')).resolves.toEqual(expected);
      await h.reconcile('canonical');
      if (changed) {
        expect(h.apply).toHaveBeenCalledExactlyOnceWith('canonical', expected, h.state.current);
      } else {
        expect(h.apply).not.toHaveBeenCalled();
      }
    });
  });
  it('previews a draft and then saved chain without consuming the next-send change', async () => {
    const h = harness();
    h.state.hasRuntimeOverride = true;
    await h.reconcile('canonical');
    const draft: BotModelRoute[] = [{ ...h.state.chain[0]!, harness: 'claude', model: 'new-primary' }];
    const expected = expect.objectContaining({ agentKind: 'claude-code', model: 'new-primary' });
    expect(await h.reconcile.preview('canonical', draft)).toEqual(expected);
    expect(h.apply).not.toHaveBeenCalled();
    expect(await h.reconcile.preview('canonical')).toEqual(h.state.current);
    h.state.chain = draft;
    expect(await h.reconcile.preview('canonical', draft)).toEqual(expected);
    expect(h.apply).not.toHaveBeenCalled();
    await h.reconcile('canonical');
    expect(h.apply).toHaveBeenCalledWith('canonical', expected, h.state.current);
    h.state.next = { ...h.state.current, model: 'new-fallback' };
    expect(await h.reconcile.preview('canonical', draft)).toEqual(h.state.next);
  });
  it('ignores a later chain candidate: only the first route counts, so the runtime is left alone', async () => {
    const h = harness();
    h.state.hasRuntimeOverride = true;
    await h.reconcile('canonical');
    const draft: BotModelRoute[] = [...h.state.chain, { ...h.state.chain[0]!, harness: 'pi', model: 'secondary' }];
    expect(await h.reconcile.preview('canonical', draft)).toEqual(h.state.current);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('normalizes draft chains the same way as the persisted profile', async () => {
    const h = harness();
    h.state.hasRuntimeOverride = true;
    await h.reconcile('canonical');
    expect(await h.reconcile.preview('canonical', [...h.state.chain, ...h.state.chain])).toEqual(h.state.current);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('rejects an owner change during a preview', async () => {
    const h = harness();
    h.read.mockImplementationOnce(async () => { h.changeOwner(); return h.state; });
    await expect(h.reconcile.preview('canonical')).rejects.toThrow('owner changed');
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('applies the configured harness before the first send after restart', async () => {
    const h = harness();
    await h.reconcile('canonical');
    expect(h.apply).toHaveBeenCalledWith('canonical', expect.objectContaining({ agentKind: 'codex', model: 'luna' }), h.state.current);
  });
  it.each([false, true])('preserves fallback until the configured chain changes (default=%s)', async (followsCindyDefault) => {
    const h = harness();
    h.state.followsCindyDefault = followsCindyDefault;
    h.state.hasRuntimeOverride = true;
    await h.reconcile('canonical');
    await h.reconcile('canonical');
    expect(h.apply).not.toHaveBeenCalled();
    h.state.chain[0].model = 'new-model';
    await h.reconcile('canonical');
    expect(h.apply).toHaveBeenCalledExactlyOnceWith('canonical',
      expect.objectContaining({ model: 'new-model' }), h.state.current);
  });
  it('does not interfere with ordinary or frozen background tasks', async () => {
    const apply = vi.fn();
    await createBotModelRouteReconciler({ ownerEpoch: () => 'a', read: async () => null, apply })('other');
    expect(apply).not.toHaveBeenCalled();
  });
  it('coalesces simultaneous sends and retries a failed selection', async () => {
    const h = harness();
    h.apply.mockRejectedValueOnce(new Error('unavailable'));
    const result = await Promise.allSettled([h.reconcile('canonical'), h.reconcile('canonical')]);
    expect(result.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(h.apply).toHaveBeenCalledOnce();
    await h.reconcile('canonical');
    expect(h.apply).toHaveBeenCalledTimes(2);
  });
  it('rejects an owner change during the read before changing any runtime', async () => {
    const h = harness();
    h.read.mockImplementationOnce(async () => { h.changeOwner(); return h.state; });
    await expect(h.reconcile('canonical')).rejects.toThrow('owner changed');
    expect(h.apply).not.toHaveBeenCalled();
  });
});

it.each([false, true])('applies an explicit save even while fallback is effective (default=%s)', async (followsCindyDefault) => {
  const h = harness();
  h.state.followsCindyDefault = followsCindyDefault;
  h.state.hasRuntimeOverride = true;
  await h.reconcile.profileChanged('canonical');
  expect(h.apply).toHaveBeenCalledWith('canonical', expect.objectContaining({ model: 'luna', agentKind: 'codex' }), h.state.current);
});
it('finishes at the newest settings selection when another save arrives during switching', async () => {
  const h = harness();
  let finish!: () => void;
  h.apply.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
  const first = h.reconcile.profileChanged('canonical');
  await vi.waitFor(() => expect(h.apply).toHaveBeenCalledOnce());
  h.state.chain = [{ ...h.state.chain[0]!, model: 'newest-model' }];
  h.state.hasRuntimeOverride = true;
  const second = h.reconcile.profileChanged('canonical');
  finish();
  await Promise.all([first, second]);
  expect(h.apply).toHaveBeenCalledTimes(2);
  expect(h.apply).toHaveBeenLastCalledWith('canonical', expect.objectContaining({ model: 'newest-model' }), h.state.current);
  expect(h.onSelectionAccepted).toHaveBeenCalledOnce();
});
it('selecting the current route cancels a different pending route instead of leaving it queued', async () => {
  const h = harness();
  h.state.chain = [{ harness: 'pi', model: 'glm', providerId: 'xd', effort: 'high', fastMode: false }];
  h.state.next = { ...h.state.current, agentKind: 'codex', model: 'obsolete' };
  h.state.hasRuntimeOverride = true;
  await h.reconcile.profileChanged('canonical');
  expect(h.apply).toHaveBeenCalledWith('canonical', h.state.current, h.state.current);
});

it('applies the latest saved selection even when the superseded switch fails', async () => {
  const h = harness();
  let fail!: (error: Error) => void;
  h.apply.mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => { fail = reject; }));
  const first = h.reconcile.profileChanged('canonical');
  await vi.waitFor(() => expect(h.apply).toHaveBeenCalledOnce());
  h.state.chain = [{ ...h.state.chain[0]!, model: 'working-model' }];
  h.state.hasRuntimeOverride = true;
  const second = h.reconcile.profileChanged('canonical');
  fail(new Error('Old provider unavailable'));
  await Promise.all([first, second]);
  expect(h.apply).toHaveBeenCalledTimes(2);
  expect(h.apply).toHaveBeenLastCalledWith('canonical', expect.objectContaining({ model: 'working-model' }), h.state.current);
  expect(h.onSelectionAccepted).toHaveBeenCalledOnce();
});

it('does not retry a superseded failed switch after the account owner changes', async () => {
  const h = harness();
  let fail!: (error: Error) => void;
  h.apply.mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => { fail = reject; }));
  const first = h.reconcile.profileChanged('canonical');
  await vi.waitFor(() => expect(h.apply).toHaveBeenCalledOnce());
  h.state.chain = [{ ...h.state.chain[0]!, model: 'new-model' }];
  const second = h.reconcile.profileChanged('canonical');
  h.changeOwner();
  const results = Promise.allSettled([first, second]);
  fail(new Error('Old provider unavailable'));
  expect((await results).map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect(h.apply).toHaveBeenCalledOnce();
  expect(h.onSelectionAccepted).not.toHaveBeenCalled();
});

it('reconciles shared-to-local and local-to-shared selections of the same model', async () => {
  const h = harness();
  const local = { agentKind: 'codex' as const, model: 'luna', providerId: 'xd', effort: 'medium' as const, fastMode: false };
  h.state.current = local;
  h.state.chain[0]!.agentDeviceId = 'share:one';
  await h.reconcile('canonical');
  expect(h.apply).toHaveBeenLastCalledWith('canonical', { ...local, agentDeviceId: 'share:one' }, local);
  h.state.current = { ...local, agentDeviceId: 'share:one' };
  delete h.state.chain[0]!.agentDeviceId;
  await h.reconcile.profileChanged('canonical');
  expect(h.apply).toHaveBeenLastCalledWith('canonical', local, h.state.current);
});

function automationHarness() {
  const h = harness();
  const original = { ...h.state.current, model: 'runtime-fallback' };
  let baseline: string | null = JSON.stringify({ ...original, scopeId: 'automation' });
  h.apply.mockImplementation(async (_id, route) => {
    if (route.agentKind === 'acp') throw new Error('expected a built-in route in this fixture');
    h.state.current = { ...route, agentKind: route.agentKind, effort: route.effort as SessionRuntimeProfile['effort'] };
  });
  h.onSelectionAccepted.mockImplementation(async () => { baseline = null; });
  const scope = createScheduledModelScope({
    read: async () => ({ profile: h.state.current, baseline }),
    write: async (_id, value) => { baseline = value ? JSON.stringify(value) : null; },
    apply: async (_id, profile) => {
      if (profile.agentKind === 'acp') throw new Error('expected a built-in route in this fixture');
      const { agentKind, model, providerId, effort, fastMode } = profile;
      h.state.current = { agentKind, model, providerId, effort, fastMode };
    },
    isBusy: () => false, createId: () => 'unused',
  });
  return { ...h, original, scope, baseline: () => baseline };
}

it.each(['restart', 'changed-chain', 'pending-route', 'follow-default'] as const)(
  'restores the saved fallback after ordinary IM preparation: %s', async scenario => {
    const h = automationHarness();
    const primary = { agentKind: 'codex' as const, model: 'luna', providerId: 'xd', effort: 'medium' as const, fastMode: false };
    if (scenario === 'changed-chain') {
      h.state.current = primary;
      await h.reconcile('canonical');
      h.state.chain[0].model = 'changed-default';
    }
    h.state.current = { ...primary, model: 'automation-model' };
    if (scenario === 'pending-route') {
      h.state.current = primary;
      h.state.next = { ...primary, model: 'pending-automation' };
    }
    if (scenario === 'follow-default') {
      h.state.hasRuntimeOverride = true;
      h.state.followsCindyDefault = true;
    }
    const baseline = h.baseline();
    await h.reconcile('canonical');
    expect(h.apply).toHaveBeenCalledTimes(scenario === 'follow-default' ? 0 : 1);
    expect(h.onSelectionAccepted).not.toHaveBeenCalled();
    expect(h.baseline()).toBe(baseline);
    await h.scope.restore('canonical', 'automation');
    expect(h.state.current).toEqual(h.original);
    expect(h.baseline()).toBeNull();
  },
);

it.each([true, false])('invalidates the automation baseline after an explicit save (already current: %s)', async alreadyCurrent => {
  const h = automationHarness();
  const permanent = { agentKind: 'codex' as const, model: 'luna', providerId: 'xd', effort: 'medium' as const, fastMode: false };
  h.state.current = alreadyCurrent ? permanent : { ...permanent, model: 'temporary-model' };
  if (alreadyCurrent) {
    await h.reconcile('canonical');
    expect(h.baseline()).not.toBeNull();
  }
  await h.reconcile.profileChanged('canonical');
  await h.scope.restore('canonical', 'automation');
  expect(h.state.current).toEqual(permanent);
  expect(h.baseline()).toBeNull();
  expect(h.onSelectionAccepted).toHaveBeenCalledOnce();
  expect(h.apply).toHaveBeenCalledTimes(alreadyCurrent ? 0 : 1);
});

it('accepts an explicit save after remembering applied task effort without reporting a source switch', async () => {
  const h = automationHarness();
  let applied: string | undefined;
  let scheduledModelBaseline: string | null = null;
  const reportSwitch = vi.fn(async () => {});
  const reconcile = createBotModelRouteReconciler({
    ownerEpoch: () => 'owner',
    read: async () => ({ ...h.state, acceptsTaskEffort: true, scheduledModelBaseline,
      chain: [{ ...h.state.chain[0]!, modelGroup: 'group' }] }),
    apply: h.apply,
    applied: { get: async () => applied, set: async (_, key) => { applied = key; } },
    onSelectionAccepted: h.onSelectionAccepted,
    pickModelGroup: async () => ({
      route: { agentKind: 'codex', model: 'luna', providerId: 'xd', effort: 'medium', fastMode: false },
      commit: vi.fn(), reportSwitch,
    }),
  });
  await reconcile('canonical');
  h.state.current = { ...h.state.current, effort: 'high' };
  await reconcile.rememberTaskEffort('canonical', 'high');
  scheduledModelBaseline = h.baseline();
  h.state.current = { ...h.state.current, model: 'temporary-model' };
  await reconcile.profileChanged('canonical');
  expect(h.onSelectionAccepted).toHaveBeenCalledExactlyOnceWith('canonical', scheduledModelBaseline);
  expect(h.baseline()).toBeNull();
  expect(reportSwitch).not.toHaveBeenCalled();
});

it('retains the baseline and retries an explicit save whose staging failed', async () => {
  const h = automationHarness();
  const baseline = h.baseline();
  h.apply.mockRejectedValueOnce(new Error('provider unavailable'));
  await expect(h.reconcile.profileChanged('canonical')).rejects.toThrow('provider unavailable');
  expect(h.onSelectionAccepted).not.toHaveBeenCalled();
  expect(h.baseline()).toBe(baseline);
  await h.reconcile('canonical');
  expect(h.onSelectionAccepted).toHaveBeenCalledOnce();
  await h.scope.restore('canonical', 'automation');
  expect(h.state.current.model).toBe('luna');
});

it('retries an accepted save whose baseline cleanup failed, even when the route already matches', async () => {
  const h = automationHarness();
  const baseline = h.baseline();
  h.onSelectionAccepted.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(h.reconcile.profileChanged('canonical')).rejects.toThrow('storage unavailable');
  expect(h.baseline()).toBe(baseline);
  await h.reconcile('canonical');
  expect(h.apply).toHaveBeenCalledOnce();
  await h.scope.restore('canonical', 'automation');
  expect(h.state.current.model).toBe('luna');
  expect(h.baseline()).toBeNull();
});

it('keeps the baseline when a newer explicit save fails after an ordinary reconcile was in flight', async () => {
  const h = automationHarness();
  const baseline = h.baseline();
  let finish!: () => void;
  h.apply.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const ordinary = h.reconcile('canonical');
  await vi.waitFor(() => expect(h.apply).toHaveBeenCalledOnce());
  h.state.chain[0].model = 'new-permanent';
  h.apply.mockRejectedValueOnce(new Error('new provider unavailable'));
  const explicit = h.reconcile.profileChanged('canonical');
  const results = Promise.allSettled([ordinary, explicit]);
  finish();
  expect((await results).map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect(h.onSelectionAccepted).not.toHaveBeenCalled();
  expect(h.baseline()).toBe(baseline);
  await h.reconcile('canonical');
  expect(h.onSelectionAccepted).toHaveBeenCalledOnce();
  await h.scope.restore('canonical', 'automation');
  expect(h.state.current.model).toBe('new-permanent');
});

it.each([true, false])('retains a paused save until resume (already current: %s)', async alreadyCurrent => {
  const h = automationHarness();
  let paused = true;
  h.read.mockImplementation(async (_id, purpose) => paused && purpose === 'apply' ? null : h.state);
  h.state.hasRuntimeOverride = true;
  if (alreadyCurrent) {
    h.state.current = { agentKind: 'codex', model: 'luna', providerId: 'xd', effort: 'medium', fastMode: false };
  }
  const baseline = h.baseline();
  await h.reconcile.profileChanged('canonical');
  await h.reconcile('canonical');
  await h.reconcile.preview('canonical');
  expect(h.apply).not.toHaveBeenCalled();
  expect(h.onSelectionAccepted).not.toHaveBeenCalled();
  expect(h.baseline()).toBe(baseline);
  paused = false;
  await h.reconcile('canonical');
  await h.scope.restore('canonical', 'automation');
  expect(h.state.current.model).toBe('luna');
  expect(h.baseline()).toBeNull();
  expect(h.onSelectionAccepted).toHaveBeenCalledOnce();
  expect(h.apply).toHaveBeenCalledTimes(alreadyCurrent ? 0 : 1);
});

it('retries a paused save after its first resumed route fails without losing the baseline', async () => {
  const h = automationHarness();
  h.state.hasRuntimeOverride = true;
  h.read.mockResolvedValueOnce(null);
  const baseline = h.baseline();
  await h.reconcile.profileChanged('canonical');
  h.apply.mockRejectedValueOnce(new Error('provider unavailable'));
  await expect(h.reconcile('canonical')).rejects.toThrow('provider unavailable');
  expect(h.baseline()).toBe(baseline);
  expect(h.onSelectionAccepted).not.toHaveBeenCalled();
  await h.reconcile('canonical');
  await h.scope.restore('canonical', 'automation');
  expect(h.state.current.model).toBe('luna');
  expect(h.baseline()).toBeNull();
});

it('rereads a newer durable save when acceptance loses its database compare-and-set', async () => {
  const h = harness();
  let baseline = JSON.stringify({ ...h.state.current, scopeId: 'automation', pendingBotProfileVersion: 2 });
  const accepted = vi.fn(async (_id: string, expected?: string | null) => {
    if (expected !== baseline) return false;
    baseline = '';
    return true;
  });
  const reconcile = createBotModelRouteReconciler({
    ownerEpoch: () => 'owner', read: async () => ({ ...h.state, scheduledModelBaseline: baseline }),
    onSelectionAccepted: accepted,
    apply: async (_id, route) => {
      if (route.agentKind === 'acp') throw new Error('expected a built-in route in this fixture');
      h.state.current = { ...route, agentKind: route.agentKind, effort: route.effort as SessionRuntimeProfile['effort'] };
      if (route.model === 'luna') {
        h.state.chain = [{ ...h.state.chain[0]!, model: 'newest-model' }];
        baseline = JSON.stringify({ ...h.state.current, scopeId: 'automation', pendingBotProfileVersion: 3 });
      }
    },
  });
  await reconcile('canonical');
  expect(h.state.current.model).toBe('newest-model');
  expect(accepted).toHaveBeenCalledTimes(2);
  expect(baseline).toBe('');
});

it.each(['same-engine', 'cross-engine'] as const)('keeps accepted recovery until a deferred %s choice lands', async kind => {
  const sessionId = `pending-bot-route-${kind}`;
  const current: SessionRuntimeProfile = { agentKind: 'codex', model: 'old', providerId: 'xd', effort: 'medium', fastMode: false };
  let baseline: string | null = JSON.stringify({ ...current, scopeId: 'legacy', pendingBotProfileVersion: 2 });
  const original = baseline;
  let deferred = true;
  let harnessPending = false;
  let effective = current;
  const apply = createBotModelRouteApplier({
    stage: async (_id, route) => {
      if (route.agentKind === 'acp') throw new Error('expected a built-in route in this fixture');
      const profile: SessionRuntimeProfile = { ...route, agentKind: route.agentKind, effort: 'medium' };
      if (kind === 'same-engine') acceptSessionRuntimeMutation({ sessionId, source: 'agent', profile, deferred });
      else harnessPending = deferred;
      if (!deferred) effective = profile;
    },
    isIdle: () => !deferred,
    applyPendingSwitch: async () => {},
    hasPendingSwitch: () => harnessPending,
    onApplied: async () => { baseline = null; },
  });
  const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'owner',
    read: async () => ({ chain: [{ harness: kind === 'same-engine' ? 'codex' : 'pi',
      model: 'saved', providerId: 'xd', effort: 'medium', fastMode: false }],
      current: effective, hasRuntimeOverride: true, scheduledModelBaseline: baseline }),
    apply, onSelectionAccepted: async () => { baseline = null; },
  });
  try {
    await expect(reconcile(sessionId)).rejects.toThrow('Saved companion route is still pending');
    expect(baseline).toBe(original);
    const pending = getSessionRuntimeControlSnapshot(sessionId).pending;
    if (pending) cancelPendingSessionRuntimeMutation(sessionId, pending.generation);
    harnessPending = false;
    expect(effective.model).toBe('old');
    expect(baseline).toBe(original);
    deferred = false;
    await reconcile(sessionId);
    expect(effective.model).toBe('saved');
    expect(baseline).toBeNull();
  } finally {
    clearSessionRuntimeControlState(sessionId);
  }
});

describe('botRouteAppliedStore concurrent replacement safety', () => {
  it('does not overwrite a newer snapshot after a transient Windows rename failure', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-rename-retry-'));
    const target = path.join(directory, 'bot-route-applied.v1.json');
    const peer = path.join(directory, 'peer.json');
    const previousPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const store = createBotRouteAppliedStore(() => directory);
    const originalRename = fsp.rename;
    let attempts = 0;
    const rename = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (to === target && ++attempts === 1) {
        await originalRename(peer, target);
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return originalRename(from, to);
    });
    try {
      Object.defineProperty(process, 'platform', { ...previousPlatform, value: 'win32' });
      fs.writeFileSync(target, JSON.stringify({ sessions: { prior: 'old' } }));
      fs.writeFileSync(peer, JSON.stringify({ sessions: { concurrent: 'new' } }));
      await expect(store.set('requested', 'value')).rejects.toMatchObject({ code: 'EAGAIN' });
      expect(attempts).toBe(1);
      expect(await store.get('concurrent')).toBe('new');
      expect(await store.get('requested')).toBeUndefined();
      expect(fs.readdirSync(directory)).toEqual(['bot-route-applied.v1.json']);
    } finally {
      Object.defineProperty(process, 'platform', previousPlatform);
      rename.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retries a transient Windows sharing violation from the pre-commit stat', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-stat-retry-'));
    const targetFile = path.join(directory, 'bot-route-applied.v1.json');
    const previousPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const store = createBotRouteAppliedStore(() => directory);
    const originalStat = fsp.stat;
    const hasPendingTemp = () => fs.readdirSync(directory).some((name) => name.endsWith('.tmp'));
    let commitStatAttempts = 0;
    const stat = vi.spyOn(fsp, 'stat').mockImplementation((async (
      target: Parameters<typeof fsp.stat>[0],
      options?: Parameters<typeof fsp.stat>[1],
    ) => {
      if (target === targetFile && hasPendingTemp()) {
        commitStatAttempts += 1;
        if (commitStatAttempts === 1) {
          throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
        }
      }
      return (originalStat as (...args: unknown[]) => Promise<unknown>)(target, options);
    }) as typeof fsp.stat);
    try {
      Object.defineProperty(process, 'platform', { ...previousPlatform, value: 'win32' });
      fs.writeFileSync(targetFile, JSON.stringify({ version: 1, sessions: { prior: 'old' } }));
      await store.set('requested', 'value');
      expect(commitStatAttempts).toBe(2);
      expect((JSON.parse(fs.readFileSync(targetFile, 'utf8')) as { sessions: Record<string, string> }).sessions)
        .toEqual({ prior: 'old', requested: 'value' });
      expect(fs.readdirSync(directory)).toEqual(['bot-route-applied.v1.json']);
    } finally {
      Object.defineProperty(process, 'platform', previousPlatform);
      stat.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails with the original stat error when Windows sharing violations outlast the retry budget', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-stat-budget-'));
    const targetFile = path.join(directory, 'bot-route-applied.v1.json');
    const previousPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const store = createBotRouteAppliedStore(() => directory);
    const originalStat = fsp.stat;
    const hasPendingTemp = () => fs.readdirSync(directory).some((name) => name.endsWith('.tmp'));
    let commitStatAttempts = 0;
    const stat = vi.spyOn(fsp, 'stat').mockImplementation((async (
      target: Parameters<typeof fsp.stat>[0],
      options?: Parameters<typeof fsp.stat>[1],
    ) => {
      if (target === targetFile && hasPendingTemp()) {
        commitStatAttempts += 1;
        throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
      }
      return (originalStat as (...args: unknown[]) => Promise<unknown>)(target, options);
    }) as typeof fsp.stat);
    try {
      Object.defineProperty(process, 'platform', { ...previousPlatform, value: 'win32' });
      fs.writeFileSync(targetFile, JSON.stringify({ version: 1, sessions: { prior: 'old' } }));
      await expect(store.set('requested', 'value')).rejects.toMatchObject({ code: 'EBUSY' });
      expect(commitStatAttempts).toBe(5);
      expect((JSON.parse(fs.readFileSync(targetFile, 'utf8')) as { sessions: Record<string, string> }).sessions)
        .toEqual({ prior: 'old' });
      expect(fs.readdirSync(directory)).toEqual(['bot-route-applied.v1.json']);
    } finally {
      Object.defineProperty(process, 'platform', previousPlatform);
      stat.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('discards stale bytes and rereads instead of pinning them to a newer inode when an independent writer replaces the file between read and trailing stat', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-applied-race-'));
    const targetFile = path.join(tmpDir, 'bot-route-applied.v1.json');
    try {
      const chain: BotModelRoute[] = [
        { harness: 'codex', model: 'luna', providerId: 'xd', effort: 'medium', fastMode: false },
      ];
      const taskChoice: SessionRuntimeProfile = {
        agentKind: 'claude-code',
        model: 'sonnet',
        providerId: 'sub',
        effort: 'high',
        fastMode: false,
      };
      const sharedRead = async () => ({
        chain,
        current: taskChoice,
        hasRuntimeOverride: false,
      });

      await createBotRouteAppliedStore(() => tmpDir).set('bot-race', 'stale-older-chain-key');

      const readerStore = createBotRouteAppliedStore(() => tmpDir);
      const readerReconcile = createBotModelRouteReconciler({
        ownerEpoch: () => 'owner',
        read: sharedRead,
        apply: vi.fn(async () => undefined),
        applied: readerStore,
      });

      const writerStore = createBotRouteAppliedStore(() => tmpDir);
      const writerCommit = vi.spyOn(writerStore, 'set');
      const writerReconcile = createBotModelRouteReconciler({
        ownerEpoch: () => 'owner',
        read: sharedRead,
        apply: vi.fn(async () => undefined),
        applied: writerStore,
      });

      let readerOpened = false;
      let interleaved = false;
      let resolveReachedPostReadStat!: () => void;
      const reachedPostReadStat = new Promise<void>((resolve) => {
        resolveReachedPostReadStat = resolve;
      });
      let resolveWriterCommitted!: () => void;
      const writerCommitted = new Promise<void>((resolve) => {
        resolveWriterCommitted = resolve;
      });

      const originalOpen = fsp.open;
      const originalStat = fsp.stat;
      const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
        if (args[0] === targetFile && args[1] === 'r' && !interleaved) {
          readerOpened = true;
        }
        return originalOpen(...args);
      }) as typeof fsp.open);
      const statSpy = vi.spyOn(fsp, 'stat').mockImplementation((async (
        target: Parameters<typeof fsp.stat>[0],
        options?: Parameters<typeof fsp.stat>[1],
      ) => {
        if (target === targetFile && readerOpened && !interleaved) {
          interleaved = true;
          resolveReachedPostReadStat();
          await writerCommitted;
        }
        return (originalStat as (...args: unknown[]) => Promise<unknown>)(target, options);
      }) as typeof fsp.stat);

      try {
        const readerFirstPreview = readerReconcile.preview('bot-race');
        await reachedPostReadStat;

        await writerReconcile.acceptTaskChoice('bot-race');
        expect(writerCommit).toHaveBeenCalledOnce();
        await writerCommit.mock.results[0]?.value;
        resolveWriterCommitted();

        const firstResult = await readerFirstPreview;
        expect(firstResult).toEqual(taskChoice);
      } finally {
        resolveWriterCommitted();
        openSpy.mockRestore();
        statSpy.mockRestore();
      }

      const freshReconcile = createBotModelRouteReconciler({
        ownerEpoch: () => 'owner',
        read: sharedRead,
        apply: vi.fn(async () => undefined),
        applied: createBotRouteAppliedStore(() => tmpDir),
      });
      const expectedFresh = await freshReconcile.preview('bot-race');
      expect(expectedFresh).toEqual(taskChoice);
      expect(await readerReconcile.preview('bot-race')).toEqual(expectedFresh);
      expect(await readerReconcile.preview('bot-race')).toEqual(expectedFresh);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not cache an empty snapshot after a transient read failure', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-applied-err-'));
    const targetFile = path.join(tmpDir, 'bot-route-applied.v1.json');
    try {
      await createBotRouteAppliedStore(() => tmpDir).set('bot-err', 'persisted-key');
      const readerStore = createBotRouteAppliedStore(() => tmpDir);

      const originalOpen = fsp.open;
      let failedOnce = false;
      const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
        if (args[0] === targetFile && args[1] === 'r' && !failedOnce) {
          failedOnce = true;
          throw Object.assign(new Error('transient EACCES'), { code: 'EACCES' });
        }
        return originalOpen(...args);
      }) as typeof fsp.open);

      try {
        expect(await readerStore.get('bot-err')).toBeUndefined();
      } finally {
        openSpy.mockRestore();
      }

      expect(failedOnce).toBe(true);
      expect(await readerStore.get('bot-err')).toBe('persisted-key');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('binds directory and owner epoch at set() entry so queued writes never leak across an account switch', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-applied-owner-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-applied-owner-b-'));
    const fileA = path.join(dirA, 'bot-route-applied.v1.json');
    const fileB = path.join(dirB, 'bot-route-applied.v1.json');
    try {
      await createBotRouteAppliedStore(() => dirA).set('orig-a', 'key-orig-a');
      await createBotRouteAppliedStore(() => dirB).set('orig-b', 'key-orig-b');

      let currentDir = dirA;
      let currentEpoch = 'owner-a-1';
      const store = createBotRouteAppliedStore(() => currentDir, {
        ownerEpoch: () => currentEpoch,
      });

      let resolveFirstRenameDone!: () => void;
      const firstRenameDone = new Promise<void>((resolve) => {
        resolveFirstRenameDone = resolve;
      });
      let resolveReleaseFirst!: () => void;
      const releaseFirst = new Promise<void>((resolve) => {
        resolveReleaseFirst = resolve;
      });

      const originalRename = fsp.rename;
      let pausedFirst = false;
      const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation((async (...args: Parameters<typeof fsp.rename>) => {
        const res = await originalRename(...args);
        if (args[1] === fileA && !pausedFirst) {
          pausedFirst = true;
          resolveFirstRenameDone();
          await releaseFirst;
        }
        return res;
      }) as typeof fsp.rename);

      try {
        const writeA1 = store.set('session-a1', 'key-a1');
        await firstRenameDone;

        const writeA2 = store.set('session-a2', 'key-a2');

        currentDir = dirB;
        currentEpoch = 'owner-b-1';
        resolveReleaseFirst();

        await writeA1;
        await expect(writeA2).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
      } finally {
        renameSpy.mockRestore();
      }

      const rawA = JSON.parse(fs.readFileSync(fileA, 'utf8')) as { sessions: Record<string, string> };
      const rawB = JSON.parse(fs.readFileSync(fileB, 'utf8')) as { sessions: Record<string, string> };
      expect(rawA.sessions).toEqual({ 'orig-a': 'key-orig-a', 'session-a1': 'key-a1' });
      expect(rawB.sessions).toEqual({ 'orig-b': 'key-orig-b' });

      currentDir = dirA;
      currentEpoch = 'owner-a-2';
      let resolvePauseEpoch!: () => void;
      const pauseEpoch = new Promise<void>((resolve) => { resolvePauseEpoch = resolve; });
      let resolveReleaseEpoch!: () => void;
      const releaseEpoch = new Promise<void>((resolve) => { resolveReleaseEpoch = resolve; });
      let pausedSecond = false;
      const renameSpy2 = vi.spyOn(fsp, 'rename').mockImplementation((async (...args: Parameters<typeof fsp.rename>) => {
        const res = await originalRename(...args);
        if (args[1] === fileA && !pausedSecond) {
          pausedSecond = true;
          resolvePauseEpoch();
          await releaseEpoch;
        }
        return res;
      }) as typeof fsp.rename);
      try {
        const firstNewEpoch = store.set('session-a3', 'key-a3');
        await pauseEpoch;
        const staleEpochWrite = store.set('session-a4', 'key-a4');
        currentEpoch = 'owner-a-3';
        resolveReleaseEpoch();
        await firstNewEpoch;
        await expect(staleEpochWrite).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
      } finally {
        renameSpy2.mockRestore();
      }

      const rawAFinal = JSON.parse(fs.readFileSync(fileA, 'utf8')) as { sessions: Record<string, string> };
      expect(rawAFinal.sessions).toEqual({
        'orig-a': 'key-orig-a',
        'session-a1': 'key-a1',
        'session-a3': 'key-a3',
      });
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite existing sessions when pre-write read fails (EACCES) or remains unstable across retries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-applied-preserve-'));
    const targetFile = path.join(tmpDir, 'bot-route-applied.v1.json');
    try {
      const seed = createBotRouteAppliedStore(() => tmpDir);
      await seed.set('s1', 'key-1');
      await seed.set('s2', 'key-2');

      const writer = createBotRouteAppliedStore(() => tmpDir);

      const originalOpen = fsp.open;
      let injectedError = false;
      const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
        if (args[0] === targetFile && args[1] === 'r' && !injectedError) {
          injectedError = true;
          throw Object.assign(new Error('transient EACCES on write-read'), { code: 'EACCES' });
        }
        return originalOpen(...args);
      }) as typeof fsp.open);
      try {
        await expect(writer.set('s3', 'key-3')).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        openSpy.mockRestore();
      }
      expect(injectedError).toBe(true);
      expect((JSON.parse(fs.readFileSync(targetFile, 'utf8')) as { sessions: Record<string, string> }).sessions)
        .toEqual({ s1: 'key-1', s2: 'key-2' });

      await writer.set('s3', 'key-3');
      expect((JSON.parse(fs.readFileSync(targetFile, 'utf8')) as { sessions: Record<string, string> }).sessions)
        .toEqual({ s1: 'key-1', s2: 'key-2', s3: 'key-3' });

      const churnWriter = createBotRouteAppliedStore(() => tmpDir);
      const originalStat = fsp.stat;
      let fakeVersion = 1n;
      const statSpy = vi.spyOn(fsp, 'stat').mockImplementation((async (
        target: Parameters<typeof fsp.stat>[0],
        options?: Parameters<typeof fsp.stat>[1],
      ) => {
        const real = await (originalStat as (...args: unknown[]) => Promise<unknown>)(target, options);
        if (target === targetFile && options && typeof options === 'object' && 'bigint' in options && options.bigint) {
          const bigStat = real as { mtimeNs: bigint };
          fakeVersion += 1n;
          return { ...(real as object), mtimeNs: bigStat.mtimeNs + fakeVersion };
        }
        return real;
      }) as typeof fsp.stat);
      try {
        await expect(churnWriter.set('s4', 'key-4')).rejects.toMatchObject({ code: 'EAGAIN' });
      } finally {
        statSpy.mockRestore();
      }
      expect((JSON.parse(fs.readFileSync(targetFile, 'utf8')) as { sessions: Record<string, string> }).sessions)
        .toEqual({ s1: 'key-1', s2: 'key-2', s3: 'key-3' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects get() with EAGAIN on damaged or unstable snapshots and preserves task choice without reapplying', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-route-applied-damaged-'));
    const targetFile = path.join(tmpDir, 'bot-route-applied.v1.json');
    try {
      fs.writeFileSync(targetFile, '{corrupt-json', 'utf8');
      const store = createBotRouteAppliedStore(() => tmpDir);
      await expect(store.get('bot-damaged')).rejects.toMatchObject({ code: 'EAGAIN' });

      const chain: BotModelRoute[] = [
        { harness: 'codex', model: 'luna', providerId: 'xd', effort: 'medium', fastMode: false },
      ];
      const taskChoice: SessionRuntimeProfile = {
        agentKind: 'claude-code',
        model: 'sonnet',
        providerId: 'sub',
        effort: 'high',
        fastMode: false,
      };
      const apply = vi.fn(async () => undefined);
      const state = { chain, current: taskChoice, hasRuntimeOverride: false, hasTaskChoice: false };
      const reconciler = createBotModelRouteReconciler({
        ownerEpoch: () => 'owner',
        read: async () => state,
        apply,
        applied: store,
      });

      await reconciler('bot-damaged');
      expect(apply).not.toHaveBeenCalled();
      expect(await reconciler.preview('bot-damaged')).toEqual(taskChoice);

      state.chain = [];
      await expect(reconciler('bot-damaged')).rejects.toThrow('请先选择已开启的伙伴模型');
      state.hasTaskChoice = true;
      await expect(reconciler('bot-damaged')).resolves.toBeUndefined();
      expect(apply).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('binds model group session on reconcile even when already on the picked candidate, and on restore/baseline recovery', async () => {
    const picked: SessionRuntimeProfile = {
      agentKind: 'claude-code',
      model: 'claude-opus-5-6',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
    };
    const bind = vi.fn();
    const commit = vi.fn();
    const apply = vi.fn(async () => undefined);
    const state = {
      chain: [{ harness: 'claude', model: 'claude-opus-5-6', providerId: null, effort: 'high', fastMode: false, modelGroup: 'src:merged:opus' }] as BotModelRoute[],
      current: picked,
      hasRuntimeOverride: false,
      scheduledModelBaseline: null as string | null,
    };
    const reconciler = createBotModelRouteReconciler({
      ownerEpoch: () => 'owner',
      read: async () => state,
      apply,
      onSelectionAccepted: async () => true,
      pickModelGroup: async () => ({ route: picked, commit, bind }),
    });

    await reconciler('bot-s1');
    expect(apply).not.toHaveBeenCalled();
    expect(bind).toHaveBeenCalledExactlyOnceWith('bot-s1');
    expect(commit).toHaveBeenCalledOnce();

    bind.mockClear();
    commit.mockClear();
    await reconciler.restorePluginImDefault('bot-s1', () => {}, async () => 'cleared');
    expect(bind).toHaveBeenCalledExactlyOnceWith('bot-s1');
    expect(commit).toHaveBeenCalledOnce();

    bind.mockClear();
    commit.mockClear();
    state.scheduledModelBaseline = JSON.stringify({
      ...picked,
      scopeId: 'automation',
    });
    const recovered = await reconciler.recoverUnavailableBaseline('bot-s1', state.scheduledModelBaseline);
    expect(recovered).toBe(true);
    expect(bind).toHaveBeenCalledExactlyOnceWith('bot-s1');
    expect(commit).toHaveBeenCalledOnce();
  });
});
