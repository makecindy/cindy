// @vitest-environment jsdom
import { nextHostModelGroupSyncKey, useNewSessionHostDefaults } from '@/session/useNewSessionHostDefaults';
import { useNewSessionDefaultSelection } from '@/session/useNewSessionDefaultSelection';
import { DEFAULT_NEW_SESSION_DRAFT, isNewSessionRuntimePending, type NewSessionAgentKind, type NewSessionStoredPreferences } from '@/session/newSession';
import type { MobileNewMakerDefaults } from '@/device-link/mobileMakerTransport';
import type { ProviderView } from '@cindy/model-providers';
import { flattenProviderSections, buildMobileModelSections } from '@/session/providerModelSections';
import { act, createElement, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { applyNewSessionHostModelGroupPush, getNewSessionHostDefaults } from '@/session/newSessionHostDefaultsCache';

vi.mock('@/session/fullAccessConfirmation', () => ({ confirmFullAccessChange: vi.fn(async () => true) }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));
function usePageDefaults(bindings: Parameters<typeof useNewSessionHostDefaults>[0] & {
  preferences: NewSessionStoredPreferences | null;
  providers?: ProviderView[];
}) {
  const [draft, setDraft] = useState(bindings.draft);
  const [settledDeviceId, setSettledDeviceId] = useState<string | null>(null);
  const userTouchedRuntimeRef = useRef(false);
  const defaults = useNewSessionHostDefaults({ ...bindings, draft });
  const selectedDeviceRef = useRef(bindings.selectedDeviceId);
  selectedDeviceRef.current = bindings.selectedDeviceId;
  const deviceProviders = useRef({ providers: bindings.providers ?? [], ready: !!bindings.providers, loading: !bindings.providers, unsupported: false, error: null }).current;
  const modelSections = buildMobileModelSections({ providers: deviceProviders.providers, agentKind: draft.agentKind });
  useNewSessionDefaultSelection({
    ...defaults, draft, setDraft, userTouchedRuntimeRef,
    selectedDeviceId: bindings.selectedDeviceId, selectedDeviceRef,
    newSessionPreferencesLoaded: true, newSessionPreferences: bindings.preferences,
    preferredDefaultDevice: { deviceId: bindings.selectedDeviceId },
    autoDefaultDeviceRef: useRef(null),
    appliedPermissionMemoryRef: useRef(true),
    runtimeActionSeqRef: useRef(0), deviceProviders, deviceProvidersRef: useRef(deviceProviders),
    catalogReadyRef: useRef(deviceProviders.ready), capabilities: null, modelRows: flattenProviderSections(modelSections.sections),
    modelSections,
    prePlanPermissionModeRef: useRef(null), carryPermissionToPluginEngine: () => {},
    flatModelsForUnsupportedHost: () => undefined, targetAgentHasFast: () => false,
    draftMemory: {
      getFast: () => false, getEffort: () => undefined, setFast: () => {}, setEffort: () => {},
      clearFast: () => {}, clearEffort: () => {},
    },
    settleRuntime: (_source, deviceId) => setSettledDeviceId(deviceId),
  });
  return {
    settled: defaults.hostDefaultsSettled, runtime: defaults.hostRuntimeFor('codex'),
    liveModelGroup: defaults.hostLiveModelGroup,
    writeModelGroup: defaults.writeHostModelGroupChoice,
    runtimeFor: defaults.hostRuntimeFor, draft, wait: defaults.waitHostDraftDefaults,
    pending: isNewSessionRuntimePending({
      settled: settledDeviceId === bindings.selectedDeviceId,
      selectedDeviceId: bindings.selectedDeviceId, userTouched: userTouchedRuntimeRef.current,
      remoteAgentPicked: false, catalogReady: deviceProviders.ready, catalogFailed: false, modelRowCount: flattenProviderSections(modelSections.sections).length,
    }),
    choose: (mark: boolean) => {
      userTouchedRuntimeRef.current = true;
      setDraft(bindings.draft);
      defaults.requestHostChoiceWrite(mark);
    },
  };
}
type State = ReturnType<typeof usePageDefaults>;
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
beforeEach(() => { setMobileAuthOwner('defaults-test'); });
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  setMobileAuthOwner(null);
  vi.useRealTimers();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function mount(deviceId = 'desktop', agentKind: NewSessionAgentKind = 'codex', failedAgent?: string, storedAgent: NewSessionAgentKind | null = null, pendingAgents: NewSessionAgentKind[] = [], providers?: ProviderView[]) {
  if (root) act(() => root!.unmount());
  const read = deferred<MobileNewMakerDefaults>();
  const pendingReads = new Map(pendingAgents.map((agent) => [agent, deferred<MobileNewMakerDefaults>()]));
  const bindings = {
    providers, selectedDeviceId: deviceId, deviceLinkStatus: 'online', selectedDeviceRef: { current: deviceId },
    outboxOwner: getMobileAuthOwner(), remoteAgentChoice: null,
    draft: { ...DEFAULT_NEW_SESSION_DRAFT, agentKind, model: 'chosen', providerId: 'provider', effort: 'high', fastMode: false },
    maker: { getNewMakerDefaults: vi.fn((agent?: string) => agent === failedAgent ? Promise.reject(new Error('read failed')) : pendingReads.get(agent as NewSessionAgentKind)?.promise ?? read.promise), applyNewMakerDraftPref: vi.fn(async (_pref?: unknown) => {}) },
    openLink: vi.fn(async () => {}),
    preferences: storedAgent ? { agentKind: storedAgent, permissionModeByAgent: {}, device: null, workspaceKind: null, workingDirByDevice: {}, workspaceKindByDevice: {}, remoteAgentByDevice: {} } : null,
  };
  let state!: State;
  function Harness() { state = usePageDefaults(bindings); return null; }
  root = createRoot(document.createElement('div'));
  const render = () => act(() => root!.render(createElement(Harness)));
  render();
  return { read, pendingReads, bindings, render, get state() { return state; } };
}
const defaults = (model: string) => ({ worktreeEnabled: false, model, providerId: 'provider', effort: 'high' });

it.each(['codex', 'pi', 'claude-code'] as const)('settles and caches %s without waiting for unrelated engines', async (agent) => {
  const others = (['codex', 'pi', 'claude-code'] as const).filter((kind) => kind !== agent);
  const first = mount('desktop', agent, undefined, agent, others);
  let waited = false;
  await act(async () => { void first.state.wait('desktop', agent).then(() => { waited = true; }); });
  expect(first.state.pending).toBe(true);
  await act(async () => first.read.resolve(defaults('ready')));
  expect(first.state.pending).toBe(false);
  expect(first.state.draft.model).toBe('ready');
  expect(waited).toBe(true);
  expect(getNewSessionHostDefaults('desktop')?.byAgent[agent]?.model).toBe('ready');
  const reopened = mount('desktop', agent, undefined, agent);
  await act(async () => {});
  expect(reopened.state.pending).toBe(false);
  expect(reopened.state.draft.model).toBe('ready');
  await act(async () => {
    for (const pending of first.pendingReads.values()) pending.resolve(defaults('late'));
  });
  for (const other of others) expect(getNewSessionHostDefaults('desktop')?.byAgent[other]).toBeUndefined();
});

it.each(['codex', 'pi', 'claude-code'] as const)('keeps a first-visit manual %s choice even when all reads are pending', async (agent) => {
  const first = mount('desktop', agent);
  act(() => first.state.choose(true));
  expect(getNewSessionHostDefaults('desktop')?.byAgent[agent]?.model).toBe('chosen');
  const reopened = mount('desktop', agent, undefined, agent);
  await act(async () => {});
  expect(reopened.state.pending).toBe(false);
  expect(reopened.state.draft.model).toBe('chosen');
  await act(async () => first.read.resolve(defaults('late')));
  expect(getNewSessionHostDefaults('desktop')?.byAgent[agent]?.model).toBe('chosen');
});

it('restores the remembered engine before applying fresh background defaults', async () => {
  const first = mount();
  await act(async () => first.read.resolve(defaults('cached')));
  const page = mount('desktop', 'codex', undefined, 'pi');
  await act(async () => {});
  expect(page.state.draft.agentKind).toBe('pi');
  expect(page.state.draft.model).toBe('cached');
  await act(async () => page.read.resolve(defaults('fresh')));
  expect(page.state.draft.agentKind).toBe('pi');
  expect(page.state.draft.model).toBe('fresh');
});

it('reopens with cached defaults immediately and refreshes the next visit in the background', async () => {
  const first = mount();
  expect(first.state.settled).toBe(false);
  await act(async () => first.read.resolve(defaults('first')));
  expect(first.state.runtime?.model).toBe('first');

  const second = mount();
  expect(second.state.settled).toBe(true);
  expect(second.state.runtime?.model).toBe('first');
  let waited = false;
  await act(async () => { void second.state.wait('desktop', 'codex').then(() => { waited = true; }); });
  expect(waited).toBe(true);
  await act(async () => second.read.resolve(defaults('updated-on-desktop')));
  expect(second.state.draft.model).toBe('updated-on-desktop');
  expect(mount().state.runtime?.model).toBe('updated-on-desktop');
  await act(async () => {});
});

it.each(['codex', 'pi', 'claude-code'] as const)('preserves a manual %s choice while refreshing the other engines', async (agent) => {
  const first = mount();
  await act(async () => first.read.resolve(defaults('first')));
  const second = mount('desktop', agent);
  act(() => second.state.choose(true));
  await act(async () => second.read.resolve(defaults('old-response')));
  expect(second.state.runtimeFor(agent)?.model).toBe('chosen');
  expect(second.state.draft.model).toBe('chosen');
  for (const other of ['codex', 'pi', 'claude-code'] as const) {
    if (other === agent) continue;
    expect(second.state.runtimeFor(other)?.model).toBe('old-response');
    expect(getNewSessionHostDefaults('desktop')?.byAgent[other]?.model).toBe('old-response');
  }
  expect(mount('desktop', agent).state.runtimeFor(agent)?.model).toBe('chosen');
  await act(async () => {});
});

it('caches successful engines independently and waits for an uncached engine on reopen', async () => {
  const first = mount('desktop', 'codex', 'pi');
  await act(async () => first.read.resolve(defaults('first')));
  expect(getNewSessionHostDefaults('desktop')?.byAgent.codex?.model).toBe('first');
  expect(getNewSessionHostDefaults('desktop')?.byAgent.pi).toBeUndefined();
  expect(mount().state.settled).toBe(true);
  const pi = mount('desktop', 'pi');
  expect(pi.state.settled).toBe(false);
  await act(async () => pi.read.resolve(defaults('pi-choice')));
  expect(pi.state.settled).toBe(true);
});

it('preserves cached defaults on refresh failure, but does not cache a failed first read', async () => {
  const first = mount();
  await act(async () => first.read.resolve(defaults('first')));
  const second = mount();
  await act(async () => second.read.reject(new Error('read failed')));
  expect(second.state.runtime?.model).toBe('first');
  expect(mount().state.runtime?.model).toBe('first');

  const other = mount('other-desktop');
  expect(other.state.settled).toBe(false);
  expect(other.state.runtime).toBeNull();
  await act(async () => other.read.reject(new Error('read failed')));
  expect(other.state.settled).toBe(true);
  expect(mount('other-desktop').state.settled).toBe(false);
});

it('drops cached and in-flight defaults when the account changes', async () => {
  const first = mount();
  await act(async () => first.read.resolve(defaults('first')));
  const pending = mount();
  act(() => pending.state.choose(true));
  act(() => setMobileAuthOwner('different-account'));
  const newAccount = deferred<MobileNewMakerDefaults>();
  pending.bindings.outboxOwner = getMobileAuthOwner();
  pending.bindings.maker.getNewMakerDefaults.mockImplementation(() => newAccount.promise);
  pending.render();
  expect(pending.state.settled).toBe(false);
  expect(pending.state.runtime).toBeNull();
  await act(async () => pending.read.resolve(defaults('old-account')));
  expect(getNewSessionHostDefaults('desktop')).toBeNull();
  await act(async () => newAccount.resolve(defaults('new-account')));
  expect(mount().state.runtime?.model).toBe('new-account');
  await act(async () => {});
});

it('caches a confirmed empty default but retries an unready host without discarding old defaults', async () => {
  vi.useFakeTimers();
  const first = mount();
  await act(async () => first.read.resolve({ worktreeEnabled: false }));
  const second = mount();
  expect(second.state.settled).toBe(true);
  expect(second.state.runtime).toBeNull();
  await act(async () => second.read.resolve({}));
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(second.bindings.maker.getNewMakerDefaults).toHaveBeenCalledTimes(9);
  expect(mount().state.settled).toBe(true);
  await act(async () => {});
});

it('does not substitute Grok while restoring a saved engine from an xAI-only startup catalog', async () => {
  const xai: ProviderView = {
    id: 'xai', name: 'xAI', source: 'builtin', agents: ['codex'], connected: true,
    auth: { method: 'oauth', native: 'xai' },
    access: { kind: 'subscription', product: 'xai' },
    routing: { codex: { upstream: 'https://example.test', authStrategy: 'api-key-header' } },
    models: { codex: [{ id: 'grok-4.7', name: 'Grok', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
  };
  const page = mount('startup', 'claude-code', undefined, 'codex', [], [xai]);
  await act(async () => {});
  expect(page.state.pending).toBe(true);
  expect(page.state.draft).toMatchObject({ agentKind: 'codex', model: '', providerId: null });
  await act(async () => page.read.resolve({ ...defaults('gpt-5.4'), providerId: 'openai' }));
  expect(page.state.pending).toBe(false);
  expect(page.state.draft).toMatchObject({ model: 'gpt-5.4', providerId: 'openai' });
  expect(page.bindings.maker.applyNewMakerDraftPref).not.toHaveBeenCalled();
});

it.each([null, 'pi'] as const)('旧号池没有模型行时按完整目录跟随 Auto（保存的引擎：%s）', async (storedAgent) => {
  const auto = 'auto/group-1';
  const provider = (id: string, source: ProviderView['source'], modelIds: string[]): ProviderView => ({
    id, name: id, source, agents: ['pi'], connected: true,
    auth: { method: source === 'user' ? 'apiKey' : 'managed' },
    access: { kind: source === 'user' ? 'api' : 'managed' },
    routing: { pi: { upstream: 'https://example.test', authStrategy: 'api-key-header' } },
    models: { pi: modelIds.map(id => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null })) },
  });
  const providers = [provider('custom', 'user', [auto]), provider('pool-old', 'organization', []), provider('pool-new', 'organization', [auto])];
  const page = mount('auto-desktop', 'pi', undefined, storedAgent, [], providers);
  await act(async () => page.read.resolve({ worktreeEnabled: false, model: auto, providerId: 'pool-old', effort: '' }));
  expect(page.state.draft.model).toBe(auto);
  expect(page.state.draft.providerId).toBe('pool-new');
});

it('syncs selectedModelGroup from live host reads, preserves old-host undefined, and fences stale reads after writes', async () => {
  const page = mount('route-desktop', 'codex');
  await act(async () => page.read.resolve({
    worktreeEnabled: false,
    model: 'gpt-5.4',
    providerId: 'openai',
    effort: 'high',
    selectedModelGroup: { type: 'route', id: 'route-fast' },
  }));
  expect(page.state.liveModelGroup).toEqual({
    deviceId: 'route-desktop',
    selection: { type: 'route', id: 'route-fast' },
  });

  act(() => page.state.choose(false));
  expect(page.bindings.maker.applyNewMakerDraftPref).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ modelGroup: null }),
  );

  act(() => page.state.choose(true));
  expect(page.bindings.maker.applyNewMakerDraftPref).toHaveBeenLastCalledWith(
    expect.objectContaining({ active: true, markModelChoice: true, modelGroup: null }),
  );
  expect(page.state.liveModelGroup).toEqual({ deviceId: 'route-desktop', selection: null, locallyApplied: true });

  const legacy = mount('legacy-desktop', 'codex');
  await act(async () => legacy.read.resolve({ worktreeEnabled: false, model: 'gpt-5.4', providerId: 'openai' }));
  expect(legacy.state.liveModelGroup).toBeNull();

  const racing = mount('racing-desktop', 'codex');
  act(() => racing.state.writeModelGroup('route-custom'));
  expect(racing.bindings.maker.applyNewMakerDraftPref).toHaveBeenLastCalledWith({
    active: true,
    modelGroup: { type: 'route', id: 'route-custom' },
  });
  await act(async () => racing.read.resolve({
    worktreeEnabled: false,
    model: 'gpt-5.4',
    providerId: 'openai',
    selectedModelGroup: null,
  }));
  expect(racing.state.liveModelGroup).toEqual({
    deviceId: 'racing-desktop',
    selection: { type: 'route', id: 'route-custom' },
    locallyApplied: true,
  });
  expect(getNewSessionHostDefaults('racing-desktop')?.selectedModelGroup).toEqual({
    type: 'route',
    id: 'route-custom',
  });
});

it('applies pushes from the selected host and does not let a late initial read restore an old route', async () => {
  const page = mount('pushing-host', 'codex');
  const selection = { type: 'route', id: 'route-current' };
  act(() => applyNewSessionHostModelGroupPush('another-host', { codex: { selectedModelGroup: selection } }));
  act(() => applyNewSessionHostModelGroupPush('pushing-host', { codex: { worktreeEnabled: false } }));
  expect(page.state.liveModelGroup).toBeNull();
  act(() => applyNewSessionHostModelGroupPush('pushing-host', { pi: { selectedModelGroup: selection } }));
  expect(page.state.liveModelGroup).toEqual({ deviceId: 'pushing-host', selection, pushed: true });
  act(() => applyNewSessionHostModelGroupPush('pushing-host', { claudeCode: { selectedModelGroup: null } }));
  await act(async () => page.read.resolve({
    worktreeEnabled: false,
    model: 'gpt-5.4',
    selectedModelGroup: { type: 'route', id: 'route-stale' },
  }));
  expect(page.state.liveModelGroup).toEqual({ deviceId: 'pushing-host', selection: null, pushed: true });
  expect(getNewSessionHostDefaults('pushing-host')?.selectedModelGroup).toBeNull();
});

it.each([{ type: 'route', id: 'route-current' } as const, null])(
  'applies a live route push (%j) even when the same initial default was ignored after an edit',
  async (selection) => {
    const deviceId = 'edited-draft-host';
    const page = mount(deviceId, 'codex');
    act(() => page.state.choose(false));
    await act(async () => page.read.resolve({ ...defaults('host-model'), selectedModelGroup: selection }));
    const initial = page.state.liveModelGroup;
    expect(initial).toEqual({ deviceId, selection });
    const ignoredKey = nextHostModelGroupSyncKey(null, deviceId, initial!, true);
    expect(ignoredKey).toBeNull();

    act(() => applyNewSessionHostModelGroupPush(deviceId, { codex: { selectedModelGroup: selection } }));
    const pushed = page.state.liveModelGroup;
    expect(pushed).toEqual({ deviceId, selection, pushed: true });
    const appliedKey = nextHostModelGroupSyncKey(ignoredKey, deviceId, pushed!, true);
    expect(appliedKey).toEqual(expect.any(String));
    expect(nextHostModelGroupSyncKey(appliedKey, deviceId, pushed!, true)).toBe(appliedKey);
    expect(nextHostModelGroupSyncKey(appliedKey, deviceId, initial!, true)).toBe(appliedKey);
    const localSelection = selection ? null : { type: 'route' as const, id: 'local-route' };
    act(() => page.state.writeModelGroup(localSelection?.id ?? null));
    const localUpdate = page.state.liveModelGroup;
    expect(localUpdate).toEqual({ deviceId, selection: localSelection, locallyApplied: true });
    const localKey = nextHostModelGroupSyncKey(appliedKey, deviceId, localUpdate!, true);
    expect(localKey).not.toBe(appliedKey);
    act(() => applyNewSessionHostModelGroupPush(deviceId, { codex: { selectedModelGroup: localSelection } }));
    expect(nextHostModelGroupSyncKey(localKey, deviceId, page.state.liveModelGroup!, true)).toBe(localKey);
    expect(nextHostModelGroupSyncKey(localKey, deviceId, pushed!, true)).toBe(appliedKey);
  },
);

it('preserves expanded source routes from host defaults and does not overwrite them with null when attaching after a concrete pick', async () => {
  const deviceId = 'expanded-route-host';
  const page = mount(deviceId, 'claude-code');
  const expanded = { type: 'route' as const, id: 'src:merged:opus' };
  await act(async () => page.read.resolve({ ...defaults('claude-opus-5-6'), selectedModelGroup: expanded }));
  expect(page.state.liveModelGroup).toEqual({ deviceId, selection: expanded });
  expect(getNewSessionHostDefaults(deviceId)?.selectedModelGroup).toEqual(expanded);

  page.bindings.maker.applyNewMakerDraftPref.mockClear();
  act(() => {
    page.state.choose(true);
    page.state.writeModelGroup('src:merged:opus');
  });
  await act(async () => {
    await Promise.resolve();
  });

  const concreteCall = page.bindings.maker.applyNewMakerDraftPref.mock.calls.find(
    ([pref]) => (pref as { agent?: string }).agent === 'claude-code',
  );
  expect(concreteCall).toBeDefined();
  expect(concreteCall?.[0]).not.toHaveProperty('modelGroup');
  expect(page.bindings.maker.applyNewMakerDraftPref.mock.calls.at(-1)?.[0]).toEqual({
    active: true,
    modelGroup: expanded,
  });
  expect(getNewSessionHostDefaults(deviceId)?.selectedModelGroup).toEqual(expanded);
});

it('drops a stale follow-up expanded model-group write when a newer selection supersedes it before the concrete write resolves', async () => {
  const deviceId = 'expanded-route-race-host';
  const page = mount(deviceId, 'claude-code');
  const expandedA = { type: 'route' as const, id: 'src:merged:opus' };
  const routeB = { type: 'route' as const, id: 'route-b' };
  await act(async () => page.read.resolve({ ...defaults('claude-opus-5-6'), selectedModelGroup: expandedA }));

  const slowConcrete = deferred<void>();
  page.bindings.maker.applyNewMakerDraftPref.mockReset();
  page.bindings.maker.applyNewMakerDraftPref.mockImplementation((pref?: unknown) => {
    if (pref && typeof pref === 'object' && 'agent' in pref) return slowConcrete.promise;
    return Promise.resolve();
  });

  act(() => {
    page.state.choose(true);
    page.state.writeModelGroup(expandedA.id);
  });
  act(() => {
    page.state.writeModelGroup(routeB.id);
  });
  await act(async () => {
    slowConcrete.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(page.bindings.maker.applyNewMakerDraftPref.mock.calls.at(-1)?.[0]).toEqual({
    active: true,
    modelGroup: routeB,
  });
  expect(
    page.bindings.maker.applyNewMakerDraftPref.mock.calls.filter(
      ([pref]) => (pref as { modelGroup?: { id?: string } })?.modelGroup?.id === expandedA.id,
    ),
  ).toHaveLength(1);
});
