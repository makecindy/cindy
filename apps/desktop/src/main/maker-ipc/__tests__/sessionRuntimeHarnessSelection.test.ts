import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
import { describe, expect, it, vi } from 'vitest';
import { testModelChoiceStore } from './helpers/modelChoiceStore';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler';
import {
  pendingHarnessRuntimeMutation,
  setSessionRuntimeHarness,
  userStagedSelectionProjection,
  workerModelGroupRouteAxes,
  type HarnessRuntimeSelectionDeps,
} from '../sessionRuntimeHarnessSelection';
import { createKeepSessionTaskChoice, createSessionControlRuntimeWriter } from '../sessionControlRuntimeWriter';
import {
  acceptSessionRuntimeMutation,
  clearAllSessionRuntimeControlStates,
  getSessionRuntimeControlSnapshot,
  type SessionRuntimeProfile,
} from '../sessionRuntimeControl';
import { projectAcpRuntimeProfiles } from '../localSessionRuntimeReader';
import { readAcpSessionRuntimeProfiles } from '../sessionRuntimeSelectionLanding';
import * as sessionDispatchSnapshot from '../../localDb/sessionDispatchSnapshot';

function setup(running = false) {
  let generation = 4;
  let owner = 'owner-1';
  const pending = createPendingAgentSwitchRegistry();
  const effective: SessionRuntimeProfile = {
    agentKind: 'claude-code',
    model: 'claude-fable-5',
    providerId: 'old-provider',
    effort: 'high',
    fastMode: false,
  };
  const close = vi.fn();
  const persist = vi.fn();
  const switchDeps = {
    getSessionRow: vi.fn(async () => ({
      id: 's1',
      agentKind: 'cc',
      model: effective.model,
      providerId: 'old-provider',
      status: 'active',
      remoteHostId: null,
      orcaRole: null,
      sdkSessionId: 'native-1',
    })),
    getLiveSession: () => ({ isTurnRunning: () => running }),
    pendingSwitches: pending,
    onPendingSwitchChanged: () => {
      generation++;
    },
    closeSession: close,
    applyAgentSwitchToDb: persist,
    supersedePendingCredentialSwitch: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn() },
  } as unknown as MakerSessionAgentSwitchHandlerDeps;
  const deps: HarnessRuntimeSelectionDeps = {
    withSessionLock: async (_id, run) => run(),
    ownerEpoch: () => owner,
    generation: () => generation,
    pendingRevision: (id) => pending.revision!(id),
    read: vi.fn(async () => effective),
    resolve: vi.fn(async (profile) => ({ ...profile, providerId: profile.providerId ?? 'openai' })),
    stage: (id, profile, assertCurrent, beforeMutation, source = 'agent') =>
      performSessionAgentSwitch(switchDeps, {
        sessionId: id,
        targetAgentKind: profile.agentKind,
        model: profile.model,
        providerId: profile.providerId,
        effort: profile.effort,
        fastMode: profile.fastMode,
        ...(profile.agentDeviceId !== undefined ? { agentDeviceId: profile.agentDeviceId } : {}),
        runtimeSource: source === 'agent' ? 'agent' : undefined,
        assertSelectionCurrent: assertCurrent,
        beforeMutation,
      }),
    pending: (id) => pending.get(id),
  };
  return {
    deps,
    pending,
    switchDeps,
    close,
    persist,
    effective,
    bump: () => generation++,
    logout: () => {
      owner = 'owner-2';
    },
  };
}

const request = {
  targetSessionId: 's1',
  expectedGeneration: 4,
  patch: { harness: 'codex' as const, model: 'gpt-6-astra' },
};

describe('runtime harness selection', () => {
  it.each(['other-computer', 'share:provider', null])('preserves location %s through staging and pending projection', async agentDeviceId => {
    const h = setup(true);
    if (agentDeviceId === null) {
      h.effective.agentDeviceId = 'original-computer';
      const row = await h.switchDeps.getSessionRow('s1');
      h.switchDeps.getSessionRow = vi.fn(async () => ({ ...row!, agentDeviceId: 'original-computer' }));
    }
    Object.assign(h.switchDeps, { assertAgentDeviceRouteUsable: vi.fn(async () => {}) });
    const result = await setSessionRuntimeHarness(h.deps, {
      ...request, patch: { ...request.patch, agentDeviceId },
    });
    expect(result).toMatchObject({ ok: true, status: 'deferred',
      pendingMutation: { profile: { agentDeviceId, agentKind: 'codex' } } });
    expect(h.close).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });
  it('keeps a configured default effort instead of inheriting the previous harness effort', async () => {
    const h = setup();
    const result = await setSessionRuntimeHarness(h.deps, {
      ...request, patch: { ...request.patch, effort: null },
    });
    expect(result).toMatchObject({
      ok: true,
      pendingMutation: { profile: { effort: null } },
    });
    expect(h.deps.resolve).toHaveBeenCalledWith(expect.objectContaining({ effort: null }), {
      effort: true, fast: false,
    });
  });

  it('blocks sending on the old harness when the accepted target becomes unavailable', async () => {
    const h = setup();
    await setSessionRuntimeHarness(h.deps, request);
    const intent = h.pending.get('s1');
    h.switchDeps.assertModelRouteUsable = async () => {
      throw new Error('provider disabled');
    };
    await expect(applyPendingAgentSwitchIfIdle(h.switchDeps, 's1')).rejects.toThrow(
      'provider disabled',
    );
    expect(h.pending.get('s1')).toBe(intent);
    expect(h.close).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'stages until send, without interrupting or persisting (running=%s)',
    async (running) => {
      const h = setup(running);
      const result = await setSessionRuntimeHarness(h.deps, request);
      expect(result).toMatchObject({
        ok: true,
        status: 'deferred',
        effectiveBoundary: 'next_send',
        generation: 5,
        effectiveProfile: h.effective,
        pendingMutation: {
          generation: 5,
          source: 'agent',
          profile: { agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' },
        },
      });
      expect(h.close).not.toHaveBeenCalled();
      expect(h.persist).not.toHaveBeenCalled();
      expect(pendingHarnessRuntimeMutation(h.pending.get('s1'), 5)).toEqual(
        result.ok && result.pendingMutation,
      );
    },
  );

  it.each(['stale', 'during-resolution', 'during-row-read', 'logout', 'intent-revision'])(
    'rejects concurrent mutation: %s',
    async (when) => {
      const h = setup();
      if (when === 'stale') h.bump();
      if (when === 'during-resolution')
        h.deps.resolve = async (p) => {
          h.bump();
          return p;
        };
      if (when === 'logout')
        h.deps.resolve = async (p) => {
          h.logout();
          return p;
        };
      if (when === 'intent-revision')
        h.deps.resolve = async (p) => {
          h.pending.clear('s1');
          return p;
        };
      if (when === 'during-row-read') {
        const read = h.switchDeps.getSessionRow;
        h.switchDeps.getSessionRow = async (id) => {
          const row = await read(id);
          h.bump();
          return row;
        };
      }
      expect(await setSessionRuntimeHarness(h.deps, request)).toMatchObject({
        ok: false,
        errorCode: 'CONFLICT',
      });
      expect(h.pending.get('s1')).toBeUndefined();
      expect(h.switchDeps.supersedePendingCredentialSwitch).not.toHaveBeenCalled();
    },
  );

  it('revises a staged selection when harness is omitted, keeping its other fields', async () => {
    const h = setup();
    await setSessionRuntimeHarness(h.deps, {
      ...request, patch: { ...request.patch, providerId: 'gateway', effort: 'low' },
    });

    expect(await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1', expectedGeneration: 5, patch: { fastMode: true },
    })).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      pendingMutation: {
        profile: { agentKind: 'codex', model: 'gpt-6-astra', providerId: 'gateway', effort: 'low', fastMode: true },
      },
    });
    expect(h.close).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it.each([
    { targetAgentKind: 'pi', targetAgentDeviceId: null },
    { targetAgentKind: 'claude-code', targetAgentDeviceId: 'other-computer' },
  ] as const)('keeps model-group admission on the resolved live axes with $targetAgentKind on $targetAgentDeviceId pending', async (staged) => {
    const h = setup();
    await h.pending.set('s1', { ...staged, model: 'staged', providerId: 'staged-provider' });
    h.switchDeps.selectSameAgentModel = async (id, intent) => {
      await h.pending.set(id, intent);
      h.bump();
      return { deferred: true };
    };
    const target = { agentKind: h.effective.agentKind, agentDeviceId: null };
    expect(workerModelGroupRouteAxes(target, h.effective, false)).toEqual({});
    const result = await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1', expectedGeneration: 4,
      patch: {
        ...workerModelGroupRouteAxes(target, h.effective, Boolean(h.pending.get('s1'))),
        model: h.effective.model, providerId: 'group-provider',
      },
    });
    expect(h.deps.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ ...target, providerId: 'group-provider' }),
      { effort: false, fast: false },
    );
    expect(result).toMatchObject({ ok: true, pendingMutation: { profile: {
      agentKind: target.agentKind, providerId: 'group-provider',
    } } });
    expect(h.pending.get('s1')).not.toMatchObject(staged);
  });

  it('keeps a user-staged choice manual after an Agent revises its axes and sends', async () => {
    const h = setup();
    h.pending.set('s1', {
      targetAgentKind: 'claude-code', model: h.effective.model,
      providerId: 'old-provider', sameAgentSelection: true,
    });
    h.switchDeps.selectSameAgentModel = vi.fn(async (id, intent, applyNow) => {
      if (!applyNow) h.pending.set(id, { ...intent, sameAgentSelection: true });
      return { deferred: !applyNow };
    });
    h.switchDeps.onUserRouteSelectionLanded = vi.fn(async () => {});

    expect(await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1', expectedGeneration: 4, patch: { fastMode: true },
    })).toMatchObject({
      ok: true,
      pendingMutation: { source: 'user', profile: { fastMode: true } },
    });
    await applyPendingAgentSwitchIfIdle(h.switchDeps, 's1');
    expect(h.switchDeps.onUserRouteSelectionLanded).toHaveBeenCalledWith('s1');
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it.each([
    [{ targetAgentKind: 'codex' as const, model: 'gpt-6-astra', providerId: 'openai', sameAgentSelection: true }, 'user'],
    [{ targetAgentKind: 'codex' as const, model: 'gpt-6-astra', providerId: 'openai', runtimeSource: 'agent' as const }, null],
    [{ targetAgentKind: 'codex' as const, model: 'gpt-6-astra', providerId: 'openai', configStaged: true }, null],
  ])('projects only picker choices as user-staged: %j', (intent, source) => {
    expect(userStagedSelectionProjection(intent, 7, null)?.source ?? null).toBe(source);
    if (source) {
      expect(userStagedSelectionProjection(intent, 7, null)).toEqual({
        generation: 7, source: 'user',
        profile: { agentDeviceId: null, agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai', effort: null, fastMode: false },
      });
    }
  });

  it('asks to re-read when the staged selection a revision targets is gone', async () => {
    const h = setup();
    expect(await setSessionRuntimeHarness(h.deps, {
      ...request, patch: { model: 'gpt-6-astra' },
    })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it.each([
    { orcaRole: 'lead', running: false },
    { orcaRole: 'lead', running: true },
    { orcaRole: 'worker', running: false },
    { orcaRole: 'worker', running: true },
  ])('stages an Orca harness choice until the next send: %j', async ({ orcaRole, running }) => {
    const h = setup(running);
    h.pending.set('s1', { targetAgentKind: 'pi', model: 'old-choice', providerId: null });
    const read = h.switchDeps.getSessionRow;
    h.switchDeps.getSessionRow = async (id) => ({ ...(await read(id))!, orcaRole });

    expect(await setSessionRuntimeHarness(h.deps, request)).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      generation: 5,
      effectiveProfile: h.effective,
      pendingMutation: {
        source: 'agent',
        profile: { agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' },
      },
    });
    expect(h.pending.get('s1')).toMatchObject({
      targetAgentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai',
    });
    expect(h.close).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it.each([
    { remoteHostId: 'ssh-host' },
    { remoteHostId: 'ssh-host', orcaRole: 'lead' },
    { remoteHostId: 'ssh-host', orcaRole: 'worker' },
    { source: 'review' },
    { status: 'deleted' },
  ])('preserves existing intent when target is ineligible: %j', async (overrides) => {
    const h = setup();
    const previous = { targetAgentKind: 'pi' as const, model: 'old-choice', providerId: null };
    h.pending.set('s1', previous);
    const read = h.switchDeps.getSessionRow;
    h.switchDeps.getSessionRow = async (id) => ({ ...(await read(id))!, ...overrides });
    expect(await setSessionRuntimeHarness(h.deps, request)).toMatchObject({
      ok: false,
      errorCode: overrides.status === 'deleted' ? 'NOT_FOUND' : 'ROUTE_UNAVAILABLE',
    });
    expect(h.pending.get('s1')).toBe(previous);
    expect(h.close).not.toHaveBeenCalled();
  });

  it('stages a harness change on an archived task until its next message', async () => {
    const h = setup();
    const read = h.switchDeps.getSessionRow;
    h.switchDeps.getSessionRow = async (id) => ({ ...(await read(id))!, status: 'archived' });
    expect(await setSessionRuntimeHarness(h.deps, request)).toMatchObject({
      ok: true, status: 'deferred', effectiveBoundary: 'next_send', effectiveProfile: h.effective,
      pendingMutation: { source: 'agent', profile: { agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' } },
    });
    expect(h.pending.get('s1')).toMatchObject({ targetAgentKind: 'codex', model: 'gpt-6-astra', runtimeSource: 'agent' });
    expect(h.close).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('preserves selections after target route validation fails', async () => {
    const h = setup();
    h.deps.resolve = async () => {
      throw Object.assign(new Error('unavailable target'), { code: 'INVALID_PARAMS' });
    };
    expect(await setSessionRuntimeHarness(h.deps, request)).toMatchObject({
      ok: false,
      errorCode: 'ROUTE_UNAVAILABLE',
    });
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it('passes the CAS guard through same-harness model validation', async () => {
    const h = setup();
    h.switchDeps.selectSameAgentModel = async (_id, intent, applyNow, assertCurrent) => {
      expect(intent.runtimeSource).toBe('agent');
      expect(applyNow).toBe(false);
      h.bump();
      assertCurrent?.();
      throw new Error('stale choice must not be staged');
    };
    expect(
      await setSessionRuntimeHarness(h.deps, {
        ...request,
        patch: { harness: 'claude-code', model: 'claude-fable-5' },
      }),
    ).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  });

  it('requires model and generation and does not expose picker intents as Agent overrides', async () => {
    const h = setup();
    expect(
      await setSessionRuntimeHarness(h.deps, { ...request, patch: { harness: 'codex' } }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(
      await setSessionRuntimeHarness(h.deps, { ...request, expectedGeneration: undefined }),
    ).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(
      pendingHarnessRuntimeMutation(
        { targetAgentKind: 'codex', model: 'gpt-6-astra', providerId: null },
        4,
      ),
    ).toBeNull();
  });

  it('supports location-only provider_device_id switches without harness or model and drops old device providerId', async () => {
    const h = setup();
    Object.assign(h.switchDeps, { assertAgentDeviceRouteUsable: vi.fn(async () => {}) });

    const moved = await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1',
      expectedGeneration: 4,
      patch: { agentDeviceId: 'mac-studio' },
    });
    expect(moved).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      pendingMutation: {
        source: 'agent',
        profile: {
          agentDeviceId: 'mac-studio',
          agentKind: 'claude-code',
          model: 'claude-fable-5',
          providerId: 'openai',
        },
      },
    });
    expect(h.deps.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        agentDeviceId: 'mac-studio',
        agentKind: 'claude-code',
        model: 'claude-fable-5',
        providerId: null,
      }),
      { effort: false, fast: false },
    );

    const movedAgain = await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1',
      expectedGeneration: 5,
      patch: { agentDeviceId: 'share:team-1', providerId: 'gateway' },
    });
    expect(movedAgain).toMatchObject({
      ok: true,
      pendingMutation: {
        profile: {
          agentDeviceId: 'share:team-1',
          agentKind: 'claude-code',
          model: 'claude-fable-5',
          providerId: 'gateway',
        },
      },
    });
  });

  it.each([
    'REMOTE_AGENT_DEVICE_UNREACHABLE',
    'REMOTE_AGENT_MODEL_UNAVAILABLE',
    'REMOTE_AGENT_SHARE_PAUSED',
    'REMOTE_AGENT_SHARE_REMOVED',
    'PRECONDITION_FAILED',
    'MODEL_SELECTION_UNAVAILABLE',
  ])('maps %s to ROUTE_UNAVAILABLE instead of throwing INTERNAL', async (code) => {
    const h = setup();
    h.deps.resolve = async () => {
      throw Object.assign(new Error(`failed with ${code}`), { code });
    };
    expect(await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1',
      expectedGeneration: 4,
      patch: { agentDeviceId: 'mac-studio' },
    })).toMatchObject({
      ok: false,
      errorCode: 'ROUTE_UNAVAILABLE',
      message: `failed with ${code}`,
    });
  });

  it('normalizes selfDeviceId to local and notifies onExplicitRouteSelected only on accepted route changes', async () => {
    clearAllSessionRuntimeControlStates();
    const store = testModelChoiceStore(() => 'owner');
    const oldRoute = await store.write('writer-s1', { kind: 'route', selection: { type: 'route', id: 'old' }, options: {} });
    const originalWrite = store.write;
    const writeChoice = vi.spyOn(store, 'write');
    const pending = createPendingAgentSwitchRegistry(store);
    const onExplicitRouteSelected = vi.fn();
    const updateScheduledPreference = vi.fn(async () => true);
    const acceptTaskChoice = vi.fn(async () => {});
    const keepSessionTaskChoice = createKeepSessionTaskChoice({
      reconcileBotModelRoute: { acceptTaskChoice }, updateScheduledPreference, onExplicitRouteSelected,
    });
    const effective: SessionRuntimeProfile = {
      agentDeviceId: 'mac-studio',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      providerId: 'remote-prov',
      effort: 'high',
      fastMode: false,
    };
    const switchDeps = {
      getSessionRow: vi.fn(async () => ({
        id: 'writer-s1',
        agentKind: 'codex',
        agentDeviceId: 'mac-studio',
        model: effective.model,
        providerId: 'remote-prov',
        status: 'active',
        remoteHostId: null,
        orcaRole: null,
        sdkSessionId: 'native-1',
      })),
      getLiveSession: () => ({ isTurnRunning: () => false }),
      pendingSwitches: pending,
      onPendingSwitchChanged: vi.fn(),
      closeSession: vi.fn(),
      applyAgentSwitchToDb: vi.fn(),
      supersedePendingCredentialSwitch: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const providerView = {
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      connected: true,
      agents: ['codex'],
      auth: { method: 'none' },
      routing: { codex: { wireProtocol: 'openai-responses' } },
      models: {
        codex: [{ id: 'gpt-6-astra', name: 'GPT-6', contextWindow: 128_000, efforts: ['low', 'high'], defaultEffort: 'high', supportsFastMode: true }],
      },
    };
    const writer = createSessionControlRuntimeWriter({
      agentSwitchPending: pending,
      agentSwitchDeps: switchDeps,
      assertModelRouteUsable: vi.fn(async () => undefined),
      getDesktopProviderService: () => ({ listProviders: vi.fn(async () => [providerView] as never) }),
      keepSessionTaskChoice,
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: effective,
        effective,
        control: { generation: 0, effectiveOverride: null, pending: null, fallbackHop: 0, visitedRoutes: [], coolingRoutes: [], lastRouteChange: null },
        pendingMutation: null,
      })),
      readUsableAgentDeviceProviders: vi.fn(async () => [providerView] as never),
      shouldApplyExclusiveProviderRerouteLive: () => false,
      applySessionRuntimeSelection: vi.fn(async () => ({ deferred: false, superseded: false, generation: 1 })),
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      isSelfDeviceId: (id) => id === 'self-mac',
    });

    expect(await writer({
      targetSessionId: 'writer-s1',
      expectedGeneration: 99,
      patch: { agentDeviceId: 'self-mac' },
    })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(onExplicitRouteSelected).not.toHaveBeenCalled();
    expect(updateScheduledPreference).not.toHaveBeenCalled();

    expect(await writer({
      targetSessionId: 'writer-s1',
      expectedGeneration: 0,
      patch: { effort: 'low' },
    })).toMatchObject({ ok: true, status: 'applied' });
    expect(onExplicitRouteSelected).not.toHaveBeenCalled();

    expect((await store.read('writer-s1'))?.raw).toBe(oldRoute);
    const readChoice = store.read;
    let writeAllowed = true;
    vi.spyOn(store, 'read').mockImplementationOnce(async id => {
      const choice = await readChoice(id);
      writeAllowed = false;
      return choice;
    });
    const denied = new Error('write no longer admitted');
    await expect(writer({
      targetSessionId: 'writer-s1', expectedGeneration: 0, patch: { agentDeviceId: 'self-mac' },
      beforeMutation: async () => { if (!writeAllowed) throw denied; },
    })).rejects.toBe(denied);
    expect((await store.read('writer-s1'))?.raw).toBe(oldRoute);
    expect(pending.get('writer-s1')).toBeUndefined();
    writeChoice.mockImplementationOnce(async (id, choice, expected) => {
      await originalWrite(id, { kind: 'route', selection: { type: 'route', id: 'newer' }, options: {} }, expected);
      return originalWrite(id, choice, expected);
    });
    await expect(writer({
      targetSessionId: 'writer-s1', expectedGeneration: 0, patch: { agentDeviceId: 'self-mac' },
    })).rejects.toThrow('choice changed');
    expect(pending.get('writer-s1')).toBeUndefined();
    expect((await store.read('writer-s1'))?.choice).toMatchObject({ selection: { id: 'newer' } });
    const movedLocal = await writer({
      targetSessionId: 'writer-s1',
      expectedGeneration: 0,
      patch: { agentDeviceId: 'self-mac' },
    });
    expect(movedLocal).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      pendingMutation: { profile: { agentDeviceId: null, agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' } },
    });
    const pendingLocal = pending.get('writer-s1');
    expect(await writer({
      targetSessionId: 'writer-s1',
      expectedGeneration: movedLocal.ok ? movedLocal.generation : 0,
      patch: { providerId: 'unregistered-fixture-provider' },
    })).toMatchObject({ ok: false, errorCode: 'ROUTE_UNAVAILABLE' });
    expect(pending.get('writer-s1')).toBe(pendingLocal);
    expect(onExplicitRouteSelected).toHaveBeenCalledTimes(1);
    expect((await store.read('writer-s1'))?.choice).toMatchObject({
      kind: 'manual', intent: { runtimeSource: 'agent', targetAgentDeviceId: null, model: 'gpt-6-astra', providerId: 'openai' },
    });
    expect(onExplicitRouteSelected).toHaveBeenCalledWith('writer-s1');
    expect(updateScheduledPreference).toHaveBeenLastCalledWith('writer-s1', null);
    expect(acceptTaskChoice).toHaveBeenLastCalledWith('writer-s1');

    const applySelection = vi.fn(async () => ({ deferred: false, superseded: false, generation: 2 }));
    const writerForPreserve = createSessionControlRuntimeWriter({
      agentSwitchPending: pending,
      agentSwitchDeps: switchDeps,
      assertModelRouteUsable: vi.fn(async () => undefined),
      getDesktopProviderService: () => ({ listProviders: vi.fn(async () => [providerView] as never) }),
      keepSessionTaskChoice,
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: effective,
        effective,
        control: { generation: 1, effectiveOverride: null, pending: null, fallbackHop: 0, visitedRoutes: [], coolingRoutes: [], lastRouteChange: null },
        pendingMutation: null,
      })),
      readUsableAgentDeviceProviders: vi.fn(async () => [providerView] as never),
      shouldApplyExclusiveProviderRerouteLive: () => false,
      applySessionRuntimeSelection: applySelection,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      isSelfDeviceId: (id) => id === 'self-mac',
    });
    expect(await writerForPreserve({
      targetSessionId: 'writer-s1',
      expectedGeneration: 0,
      patch: { effort: 'low' },
    })).toMatchObject({ ok: true, status: 'deferred' });
    expect(pending.get('writer-s1')?.preserveModelGroupBinding).toBeUndefined();
    expect(pending.get('writer-s1')).toMatchObject({ effort: 'low', model: 'gpt-6-astra' });

    const staged = pending.get('writer-s1')!;
    await pending.set('writer-s1', { ...staged, runtimeSource: undefined, preserveModelGroupBinding: undefined });
    expect(await writerForPreserve({
      targetSessionId: 'writer-s1', expectedGeneration: 0, patch: { fastMode: true },
    })).toMatchObject({ ok: true, status: 'deferred' });
    expect(pending.get('writer-s1')).toMatchObject({ fastMode: true });
    expect(pending.get('writer-s1')?.preserveModelGroupBinding).toBeUndefined();

    pending.markModelGroupPick('writer-s1', 'picked-candidate');
    expect(await writerForPreserve({
      targetSessionId: 'writer-s1', expectedGeneration: 0, patch: { effort: 'high' },
    })).toMatchObject({ ok: true, status: 'deferred' });
    expect(pending.get('writer-s1')).toMatchObject({
      preserveModelGroupBinding: true, modelGroupPickedKey: 'picked-candidate',
    });

    await pending.clear('writer-s1');
    expect(await writerForPreserve({
      targetSessionId: 'writer-s1',
      patch: { effort: 'low' },
    })).toMatchObject({ ok: true, status: 'applied' });
    expect(applySelection).toHaveBeenLastCalledWith(
      'writer-s1',
      'gpt-6-astra',
      'remote-prov',
      expect.anything(),
      expect.objectContaining({ preserveModelGroupBinding: true, routeExplicit: false }),
    );
    expect(await writerForPreserve({
      targetSessionId: 'writer-s1',
      preserveModelGroupBinding: true,
      patch: { model: 'gpt-6-astra', providerId: 'openai' },
    })).toMatchObject({ ok: true, status: 'applied' });
    expect(applySelection).toHaveBeenLastCalledWith(
      'writer-s1',
      'gpt-6-astra',
      'openai',
      expect.anything(),
      expect.objectContaining({ preserveModelGroupBinding: true, routeExplicit: true }),
    );
    clearAllSessionRuntimeControlStates();
  });

  it('supports switching ACP tasks across built-in harnesses, devices, and same-engine models while keeping builtinSourceOnly blocked', async () => {
    clearAllSessionRuntimeControlStates();
    const pending = createPendingAgentSwitchRegistry();
    const acpEffective = {
      agentKind: 'acp' as const,
      agentDeviceId: 'offline-mini',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      effort: 'xhigh' as const,
      fastMode: false,
    };
    const admitPluginEngineTarget = vi.fn((target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'ask',
      engineName: 'Antigravity',
    }));
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'ask',
      engineName: 'Antigravity',
    }));
    const switchDeps = {
      getSessionRow: vi.fn(async () => ({
        id: 'acp-s1',
        source: 'desktop',
        agentKind: 'acp',
        agentDeviceId: 'offline-mini',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        status: 'active',
        remoteHostId: null,
        orcaRole: null,
        sdkSessionId: 'native-acp-1',
      })),
      getLiveSession: () => ({ isTurnRunning: () => false }),
      admitPluginEngineTarget,
      admitRemotePluginEngineTarget,
      pendingSwitches: pending,
      onPendingSwitchChanged: vi.fn(),
      closeSession: vi.fn(),
      applyAgentSwitchToDb: vi.fn(),
      supersedePendingCredentialSwitch: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const providerView = {
      id: 'openai',
      name: 'OpenAI',
      type: 'openai',
      source: 'builtin',
      connected: true,
      agents: ['codex'],
      auth: { method: 'none' },
      routing: { codex: { wireProtocol: 'openai-responses' } },
      models: {
        codex: [{ id: 'gpt-6-astra', name: 'GPT-6', contextWindow: 128_000, efforts: ['low', 'high'], defaultEffort: 'high', supportsFastMode: true }],
      },
    };
    const applySessionRuntimeSelection = vi.fn(async (_sid: string, model: string) => ({
      deferred: false,
      superseded: false,
      generation: 1,
      effectiveModelId: model,
    }));
    const writer = createSessionControlRuntimeWriter({
      agentSwitchPending: pending,
      agentSwitchDeps: switchDeps,
      assertModelRouteUsable: vi.fn(async () => undefined),
      getDesktopProviderService: () => ({ listProviders: vi.fn(async () => [providerView] as never) }),
      keepSessionTaskChoice: createKeepSessionTaskChoice({
        reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => undefined) },
        updateScheduledPreference: vi.fn(async () => true),
      }),
      readSessionRuntimeProfiles: vi.fn(async () => null),
      readAcpSessionRuntimeProfiles: vi.fn(async () => ({ effective: acpEffective })),
      readUsableAgentDeviceProviders: vi.fn(async () => [providerView] as never),
      shouldApplyExclusiveProviderRerouteLive: () => false,
      applySessionRuntimeSelection,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      isSelfDeviceId: (id) => id === 'self-mac',
    });

    expect(await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      patch: { fastMode: true },
    })).toMatchObject({ ok: true });
    expect(applySessionRuntimeSelection.mock.lastCall as unknown[]).toEqual(expect.arrayContaining([
      expect.objectContaining({ fastMode: true }),
    ]));

    expect(await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      patch: { model: 'gemini-4-carbon', effort: 'high' },
    })).toMatchObject({
      ok: true,
      status: 'applied',
      generation: 1,
    });
    expect(applySessionRuntimeSelection).toHaveBeenCalledWith(
      'acp-s1',
      'gemini-4-carbon',
      'acp-plugin:_root__cindy-antigravity-acp:agy',
      { effort: 'high', fastMode: false },
      expect.objectContaining({ source: 'agent', expectedGeneration: 0 }),
    );

    const relocated = await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      patch: { agentDeviceId: 'self-mac' },
    });
    expect(relocated).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      effectiveProfile: acpEffective,
      pendingMutation: {
        profile: {
          agentDeviceId: null,
          agentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          effort: 'xhigh',
          fastMode: false,
        },
      },
    });
    expect(admitPluginEngineTarget).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
    }));

    const revisedAcp = await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      patch: { model: 'gemini-4-hydrogen', effort: 'medium' },
    });
    expect(revisedAcp).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      pendingMutation: {
        profile: {
          agentDeviceId: null,
          agentKind: 'acp',
          model: 'gemini-4-hydrogen',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          effort: 'medium',
          fastMode: false,
        },
      },
    });

    const stagedSameAcp = await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      patch: {
        harness: 'acp',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        agentDeviceId: 'offline-mini',
        model: 'gemini-4-carbon',
      },
    });
    expect(stagedSameAcp).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      effectiveProfile: acpEffective,
      pendingMutation: {
        profile: {
          agentKind: 'acp',
          agentDeviceId: 'offline-mini',
          model: 'gemini-4-carbon',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          fastMode: false,
        },
      },
    });
    expect(pending.get('acp-s1')).toMatchObject({
      sameAgentSelection: true,
      targetAgentKind: 'acp',
      model: 'gemini-4-carbon',
    });
    await pending.clear('acp-s1');
    expect(admitRemotePluginEngineTarget).toHaveBeenCalledWith('offline-mini', expect.objectContaining({
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-carbon',
    }));

    const hostRoutedAcp = await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      patch: {
        harness: 'acp',
        providerId: 'acp-plugin:_root__grok-acp:grok@byok-example',
        agentDeviceId: 'self-mac',
        model: 'grok-4',
      },
    });
    expect(hostRoutedAcp).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      pendingMutation: {
        profile: {
          agentKind: 'acp',
          agentDeviceId: null,
          providerId: 'acp-plugin:_root__grok-acp:grok@byok-example',
          model: 'grok-4',
          fastMode: false,
        },
      },
    });
    await pending.clear('acp-s1');

    expect(await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      builtinSourceOnly: true,
      patch: { harness: 'codex', model: 'gpt-6-astra', agentDeviceId: null },
    })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      builtinSourceOnly: true,
      patch: { harness: 'acp', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', model: 'default' },
    })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(pending.get('acp-s1')).toBeUndefined();

    const switched = await writer({
      targetSessionId: 'acp-s1',
      expectedGeneration: 0,
      patch: { harness: 'codex', model: 'gpt-6-astra', agentDeviceId: null },
    });
    expect(switched).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      effectiveProfile: acpEffective,
      pendingMutation: {
        profile: {
          agentDeviceId: null,
          agentKind: 'codex',
          model: 'gpt-6-astra',
          providerId: 'openai',
          effort: 'high',
          fastMode: false,
        },
      },
    });
    clearAllSessionRuntimeControlStates();
  });

  it('switches a built-in task onto a remote ACP plugin engine via harness="acp"', async () => {
    clearAllSessionRuntimeControlStates();
    const pending = createPendingAgentSwitchRegistry();
    const builtinEffective = {
      agentKind: 'codex' as const,
      agentDeviceId: null,
      model: 'gpt-6-astra',
      providerId: 'openai',
      effort: 'high' as const,
      fastMode: true,
    };
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' && target.effort ? target.effort : 'high',
      permissionMode: 'ask',
      engineName: 'Antigravity',
    }));
    const switchDeps = {
      getSessionRow: vi.fn(async () => ({
        id: 'codex-s1',
        source: 'desktop',
        agentKind: 'codex',
        agentDeviceId: null,
        model: 'gpt-6-astra',
        providerId: 'openai',
        status: 'active',
        remoteHostId: null,
        orcaRole: null,
        sdkSessionId: 'native-codex-1',
      })),
      getLiveSession: () => ({ isTurnRunning: () => false }),
      admitRemotePluginEngineTarget,
      pendingSwitches: pending,
      onPendingSwitchChanged: vi.fn(),
      closeSession: vi.fn(),
      applyAgentSwitchToDb: vi.fn(),
      supersedePendingCredentialSwitch: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const writer = createSessionControlRuntimeWriter({
      agentSwitchPending: pending,
      agentSwitchDeps: switchDeps,
      assertModelRouteUsable: vi.fn(async () => undefined),
      getDesktopProviderService: () => ({ listProviders: vi.fn(async () => [] as never) }),
      keepSessionTaskChoice: createKeepSessionTaskChoice({
        reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => undefined) },
        updateScheduledPreference: vi.fn(async () => true),
      }),
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: builtinEffective,
        effective: builtinEffective,
        control: getSessionRuntimeControlSnapshot('codex-s1'),
        pendingMutation: null,
      })),
      readUsableAgentDeviceProviders: vi.fn(async () => [] as never),
      shouldApplyExclusiveProviderRerouteLive: () => false,
      applySessionRuntimeSelection: vi.fn(async () => ({ deferred: false, superseded: false, generation: 1 })),
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
    });

    const switched = await writer({
      targetSessionId: 'codex-s1',
      expectedGeneration: 0,
      patch: {
        harness: 'acp',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        agentDeviceId: 'studio-mac',
        model: 'gemini-4-neon',
      },
    });
    expect(switched).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      effectiveProfile: builtinEffective,
      pendingMutation: {
        profile: {
          agentKind: 'acp',
          agentDeviceId: 'studio-mac',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          effort: 'high',
          fastMode: false,
        },
      },
    });
    expect(admitRemotePluginEngineTarget).toHaveBeenCalledWith('studio-mac', expect.objectContaining({
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
    }));
    clearAllSessionRuntimeControlStates();
  });

  it('preserves host-routed ACP provider IDs from the real profile reader during device-only switches', async () => {
    clearAllSessionRuntimeControlStates();
    const pending = createPendingAgentSwitchRegistry();
    const byokProviderId = 'acp-plugin:sample:engine@byok-example';
    const sessionRow = {
      id: 'acp-byok-s1',
      source: 'desktop',
      agentKind: 'acp',
      agentDeviceId: 'offline-mini',
      model: 'grok-4',
      providerId: byokProviderId,
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      remoteHostId: null,
      orcaRole: null,
      sdkSessionId: 'native-acp-byok-1',
    };
    const rowSpy = vi.spyOn(sessionDispatchSnapshot, 'getSessionRowSnapshotStrict')
      .mockImplementation(async (id) => (id === 'acp-byok-s1' ? sessionRow as never : null));
    const admitPluginEngineTarget = vi.fn((target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'ask',
      engineName: 'Sample BYOK',
    }));
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'ask',
      engineName: 'Sample BYOK',
    }));
    const switchDeps = {
      getSessionRow: vi.fn(async (id: string) => (id === 'acp-byok-s1' ? sessionRow : null)),
      getLiveSession: () => ({ isTurnRunning: () => false }),
      admitPluginEngineTarget,
      admitRemotePluginEngineTarget,
      pendingSwitches: pending,
      onPendingSwitchChanged: vi.fn(),
      closeSession: vi.fn(),
      applyAgentSwitchToDb: vi.fn(),
      supersedePendingCredentialSwitch: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const writer = createSessionControlRuntimeWriter({
      agentSwitchPending: pending,
      agentSwitchDeps: switchDeps,
      assertModelRouteUsable: vi.fn(async () => undefined),
      getDesktopProviderService: () => ({ listProviders: vi.fn(async () => [] as never) }),
      keepSessionTaskChoice: createKeepSessionTaskChoice({
        reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => undefined) },
        updateScheduledPreference: vi.fn(async () => true),
      }),
      readSessionRuntimeProfiles: vi.fn(async () => null),
      readAcpSessionRuntimeProfiles: (id) => readAcpSessionRuntimeProfiles(id, () => undefined, pending.get(id)),
      readUsableAgentDeviceProviders: vi.fn(async () => [] as never),
      shouldApplyExclusiveProviderRerouteLive: () => false,
      applySessionRuntimeSelection: vi.fn(async () => ({ deferred: false, superseded: false, generation: 1 })),
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      isSelfDeviceId: (id) => id === 'self-mac',
    });

    try {
      const movedRemote = await writer({
        targetSessionId: 'acp-byok-s1',
        expectedGeneration: 0,
        patch: { agentDeviceId: 'studio-mac' },
      });
      expect(movedRemote).toMatchObject({
        ok: true,
        status: 'deferred',
        effectiveBoundary: 'next_send',
        effectiveProfile: {
          agentKind: 'acp',
          agentDeviceId: 'offline-mini',
          providerId: byokProviderId,
          model: 'grok-4',
          effort: 'high',
          fastMode: false,
        },
        pendingMutation: {
          source: 'agent',
          profile: {
            agentKind: 'acp',
            agentDeviceId: 'studio-mac',
            providerId: byokProviderId,
            model: 'grok-4',
            effort: 'high',
            fastMode: false,
          },
        },
      });
      expect(admitRemotePluginEngineTarget).toHaveBeenCalledWith('studio-mac', expect.objectContaining({
        providerId: byokProviderId,
        model: 'grok-4',
        effort: 'high',
        carriedFastMode: false,
      }));

      const movedLocal = await writer({
        targetSessionId: 'acp-byok-s1',
        expectedGeneration: 0,
        patch: { agentDeviceId: 'self-mac' },
      });
      expect(movedLocal).toMatchObject({
        ok: true,
        status: 'deferred',
        effectiveBoundary: 'next_send',
        pendingMutation: {
          source: 'agent',
          profile: {
            agentKind: 'acp',
            agentDeviceId: null,
            providerId: byokProviderId,
            model: 'grok-4',
            effort: 'high',
            fastMode: false,
          },
        },
      });
      expect(admitPluginEngineTarget).toHaveBeenCalledWith(expect.objectContaining({
        providerId: byokProviderId,
        model: 'grok-4',
        effort: 'high',
        carriedFastMode: false,
      }));

      for (const malformed of [
        'invalid private value',
        'acp-plugin:sample:engine@',
        'acp-plugin:sample:engine~abcd1234@byok-example',
      ]) {
        expect(projectAcpRuntimeProfiles({ model: 'grok-4', providerId: malformed }).effective.providerId).toBeNull();
      }
    } finally {
      rowSpy.mockRestore();
      clearAllSessionRuntimeControlStates();
    }
  });

  it('projects user-staged switches ahead of deferred control updates when reading ACP runtime profiles', async () => {
    clearAllSessionRuntimeControlStates();
    const sessionRow = {
      id: 'acp-user-staged-s1',
      source: 'desktop',
      agentKind: 'acp',
      agentDeviceId: null,
      model: 'acp-model-1',
      providerId: 'acp-plugin:sample:engine',
      effort: 'low',
      permissionMode: 'ask',
      status: 'active',
      remoteHostId: null,
      orcaRole: null,
      sdkSessionId: 'native-acp-user-staged-1',
    };
    const rowSpy = vi.spyOn(sessionDispatchSnapshot, 'getSessionRowSnapshotStrict')
      .mockImplementation(async (id) => (id === 'acp-user-staged-s1' ? sessionRow as never : null));
    const userIntent = {
      targetAgentKind: 'claude-code' as const,
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      targetAgentDeviceId: null,
    };

    try {
      const stagedOnly = await readAcpSessionRuntimeProfiles('acp-user-staged-s1', () => undefined, userIntent);
      expect(stagedOnly?.pendingMutation).toEqual({
        generation: 0,
        source: 'user',
        profile: {
          agentKind: 'claude-code',
          agentDeviceId: null,
          model: 'claude-sonnet-4-6',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: false,
        },
      });

      const generation = acceptSessionRuntimeMutation({
        sessionId: 'acp-user-staged-s1',
        source: 'agent',
        deferred: true,
        profile: {
          agentKind: 'acp',
          agentDeviceId: null,
          providerId: 'acp-plugin:sample:engine',
          model: 'acp-model-2',
          effort: 'medium',
          fastMode: false,
        },
      });
      const stagedOverDeferred = await readAcpSessionRuntimeProfiles('acp-user-staged-s1', () => undefined, userIntent);
      expect(stagedOverDeferred?.pendingMutation).toEqual({
        generation,
        source: 'user',
        profile: {
          agentKind: 'claude-code',
          agentDeviceId: null,
          model: 'claude-sonnet-4-6',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: false,
        },
      });
    } finally {
      rowSpy.mockRestore();
      clearAllSessionRuntimeControlStates();
    }
  });

  it('rejects explicit ACP effort when plugin admission substitutes a different effort', async () => {
    clearAllSessionRuntimeControlStates();
    const pending = createPendingAgentSwitchRegistry();
    const builtinEffective = {
      agentKind: 'codex' as const,
      agentDeviceId: null,
      model: 'gpt-6-astra',
      providerId: 'openai',
      effort: 'high' as const,
      fastMode: false,
    };
    const admitPluginEngineTarget = vi.fn((target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: target.effort === 'xhigh' ? 'high' : (target.effort === 'low' ? '' : 'high'),
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'ask',
      engineName: 'Antigravity',
    }));
    const switchDeps = {
      getSessionRow: vi.fn(async () => ({
        id: 'acp-effort-s1',
        source: 'desktop',
        agentKind: 'codex',
        agentDeviceId: null,
        model: 'gpt-6-astra',
        providerId: 'openai',
        status: 'active',
        remoteHostId: null,
        orcaRole: null,
        sdkSessionId: 'native-codex-effort-1',
      })),
      getLiveSession: () => ({ isTurnRunning: () => false }),
      admitPluginEngineTarget,
      pendingSwitches: pending,
      onPendingSwitchChanged: vi.fn(),
      closeSession: vi.fn(),
      applyAgentSwitchToDb: vi.fn(),
      supersedePendingCredentialSwitch: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const writer = createSessionControlRuntimeWriter({
      agentSwitchPending: pending,
      agentSwitchDeps: switchDeps,
      assertModelRouteUsable: vi.fn(async () => undefined),
      getDesktopProviderService: () => ({ listProviders: vi.fn(async () => [] as never) }),
      keepSessionTaskChoice: createKeepSessionTaskChoice({
        reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => undefined) },
        updateScheduledPreference: vi.fn(async () => true),
      }),
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: builtinEffective,
        effective: builtinEffective,
        control: getSessionRuntimeControlSnapshot('acp-effort-s1'),
        pendingMutation: null,
      })),
      readUsableAgentDeviceProviders: vi.fn(async () => [] as never),
      shouldApplyExclusiveProviderRerouteLive: () => false,
      applySessionRuntimeSelection: vi.fn(async () => ({ deferred: false, superseded: false, generation: 1 })),
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
    });

    for (const effort of ['xhigh', 'low'] as const) {
      expect(await writer({
        targetSessionId: 'acp-effort-s1',
        expectedGeneration: 0,
        patch: {
          harness: 'acp',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          model: 'gemini-4-neon',
          effort,
        },
      })).toMatchObject({
        ok: false,
        errorCode: 'ROUTE_UNAVAILABLE',
        message: expect.stringContaining('target model runtime axes unavailable: effort-unavailable'),
      });
      expect(pending.get('acp-effort-s1')).toBeUndefined();
    }

    expect(await writer({
      targetSessionId: 'acp-effort-s1',
      expectedGeneration: 0,
      patch: {
        harness: 'acp',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        model: 'gemini-4-neon',
        effort: null,
      },
    })).toMatchObject({
      ok: true,
      status: 'deferred',
      pendingMutation: { profile: { agentKind: 'acp', effort: 'high' } },
    });
    clearAllSessionRuntimeControlStates();
  });

  it('carries omitted effort and fastMode across built-in harness switches while resetting across ACP boundaries', async () => {
    const h = setup();
    h.effective.effort = 'high';
    h.effective.fastMode = true;
    h.switchDeps.admitPluginEngineTarget = vi.fn((target) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'ask',
      engineName: 'Sample',
    }));

    const toCodex = await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1',
      expectedGeneration: 4,
      patch: { harness: 'codex', model: 'gpt-6-astra' },
    });
    expect(toCodex).toMatchObject({
      ok: true,
      pendingMutation: { profile: { agentKind: 'codex', effort: 'high', fastMode: true } },
    });
    expect(h.deps.resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentKind: 'codex', effort: 'high', fastMode: true }),
      { effort: false, fast: false },
    );

    const toPi = await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1',
      expectedGeneration: 5,
      patch: { harness: 'pi', model: 'pi-model' },
    });
    expect(toPi).toMatchObject({
      ok: true,
      pendingMutation: { profile: { agentKind: 'pi', effort: 'high', fastMode: true } },
    });
    expect(h.deps.resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentKind: 'pi', effort: 'high', fastMode: true }),
      { effort: false, fast: false },
    );

    const toAcp = await setSessionRuntimeHarness(h.deps, {
      targetSessionId: 's1',
      expectedGeneration: 6,
      patch: { harness: 'acp', providerId: 'acp-plugin:sample:engine', model: 'acp-model' },
    });
    expect(toAcp).toMatchObject({
      ok: true,
      pendingMutation: { profile: { agentKind: 'acp', effort: null, fastMode: false } },
    });
    expect(h.deps.resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentKind: 'acp', effort: null, fastMode: false }),
      { effort: false, fast: false },
    );

    const fromAcp = setup();
    fromAcp.deps.read = vi.fn(async () => ({
      agentKind: 'acp' as const,
      model: 'acp-model',
      providerId: 'acp-plugin:sample:engine',
      effort: 'high' as const,
      fastMode: true,
    }));
    const backToCodex = await setSessionRuntimeHarness(fromAcp.deps, {
      targetSessionId: 's1',
      expectedGeneration: 4,
      patch: { harness: 'codex', model: 'gpt-6-astra' },
    });
    expect(backToCodex).toMatchObject({
      ok: true,
      pendingMutation: { profile: { agentKind: 'codex', effort: null, fastMode: false } },
    });
    expect(fromAcp.deps.resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentKind: 'codex', effort: null, fastMode: false }),
      { effort: false, fast: false },
    );
  });
});
