// @vitest-environment jsdom
import { act, createElement, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers/registry';
import {
  __testing as authTesting,
  getMobileAuthOwner,
  setMobileAuthOwner,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import * as phoneMemory from '@/session/draftModelMemory';
import { rememberModelChoice } from '@/session/mergedModelMemory';
import {
  DEFAULT_NEW_SESSION_DRAFT,
  pickAgentDefaultRuntime,
  resolveNewSessionAutoDefault,
  type NewSessionAgentKind,
  type NewSessionDraft,
  type NewSessionRuntime,
  type NewSessionStoredPreferences,
} from '@/session/newSession';
import type { NewSessionHostDefaults } from '@/session/newSessionHostDefaultsCache';
import {
  createDraftModelMemoryReader,
  restoreNewSessionEffortPreference,
  restoreNewSessionFastPreference,
} from '@/session/newSessionRuntimeReconciliation';
import { buildMobileModelSections, flattenProviderSections } from '@/session/providerModelSections';
import * as remoteMemory from '@/session/remoteAgentModelMemory';
import {
  __resetForTest as resetSessionModelMemory,
  makeSessionModelMemory,
} from '@/session/sessionModelMemory';
import { mobileUnifiedEntries, resolveMobileModelConfig } from '@/session/unifiedMobileModels';
import { useNewSessionDefaultSelection } from '@/session/useNewSessionDefaultSelection';
import type { HostExpandedRoute, HostModelGroupsPayload } from '@/session/coldStartProjectionTypes';

const disk = vi.hoisted(() => new Map<string, string>());
const getItemSpy = vi.hoisted(() => vi.fn(async (key: string) => disk.get(key) ?? null));
const setItemSpy = vi.hoisted(() => vi.fn(async (key: string, value: string) => { disk.set(key, value); }));
const removeItemSpy = vi.hoisted(() => vi.fn(async (key: string) => { disk.delete(key); }));
const confirmFullAccessChange = vi.hoisted(() => vi.fn(async () => true));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: getItemSpy,
    setItem: setItemSpy,
    removeItem: removeItemSpy,
  },
}));
vi.mock('@/session/fullAccessConfirmation', () => ({ confirmFullAccessChange }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: () => {} }));

let root: Root;
let container: HTMLDivElement;

function makeProvider(
  id: string,
  efforts: string[] = ['low', 'medium', 'high', 'max'],
  defaultEffort: string | null = 'medium',
): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    connected: true,
    auth: { method: 'oauth' },
    agents: ['claude-code', 'codex'],
    routing: {
      'claude-code': { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' },
      codex: { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' },
    },
    models: {
      'claude-code': [
        {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          contextWindow: 200_000,
          efforts,
          defaultEffort,
          supportsFastMode: true,
        },
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          contextWindow: 200_000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsFastMode: false,
        },
      ],
      codex: [
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          contextWindow: 200_000,
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'medium',
          supportsFastMode: true,
        },
      ],
    },
  } as unknown as ProviderView;
}

function NewSessionEffortProbe({
  hostDraftDefaults,
  providers,
  selectedDeviceId = 'mac-1',
  agentKind = 'claude-code',
  newSessionPreferences = null,
  hostModelGroupsPayload = null,
  activeDraftSourceRoute = null,
  effectiveModelGroupId = null,
  sourcePinned = false,
  autoHydrate = true,
  onReady,
}: {
  hostDraftDefaults: NewSessionHostDefaults | null;
  providers: ProviderView[];
  selectedDeviceId?: string;
  agentKind?: NewSessionAgentKind;
  newSessionPreferences?: NewSessionStoredPreferences | null;
  hostModelGroupsPayload?: HostModelGroupsPayload | null;
  activeDraftSourceRoute?: HostExpandedRoute | null;
  effectiveModelGroupId?: string | null;
  sourcePinned?: boolean;
  autoHydrate?: boolean;
  onReady?: (controls: { setManualEffort: (effort: string) => void; getDraft: () => NewSessionDraft }) => void;
}) {
  const outboxOwner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner, getMobileAuthOwner);
  const draftMemoryVersion = phoneMemory.useDraftModelMemoryVersion();
  const remoteMemoryVersion = remoteMemory.useRemoteAgentModelMemoryVersion();
  const [draft, setDraft] = useState<NewSessionDraft>({ ...DEFAULT_NEW_SESSION_DRAFT, agentKind });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const userTouchedRuntimeRef = useRef(false);
  const autoDefaultDeviceRef = useRef<string | null>(null);
  const appliedPermissionMemoryRef = useRef(false);
  const runtimeActionSeqRef = useRef(0);
  const selectedDeviceRef = useRef(selectedDeviceId);
  selectedDeviceRef.current = selectedDeviceId;

  const draftMemory = useMemo(() => phoneMemory.draftModelMemoryFor(selectedDeviceId), [selectedDeviceId]);
  const effectiveDraftMemory = useMemo(
    () => createDraftModelMemoryReader({
      draftMemory,
      activeDraftSourceRoute,
      effectiveModelGroupId,
      sourcePinned,
      hostModelGroupsPayload,
      remoteMemoryFor: remoteMemory.remoteAgentModelMemoryFor,
    }),
    [draftMemory, activeDraftSourceRoute, effectiveModelGroupId, sourcePinned, hostModelGroupsPayload],
  );

  useEffect(() => {
    if (!autoHydrate) return;
    void phoneMemory.hydrateDraftModelMemory();
    void remoteMemory.hydrateRemoteAgentModelMemory();
  }, [autoHydrate, outboxOwner.accountKey]);

  const modelSections = useMemo(
    () => buildMobileModelSections({
      providers,
      agentKind: draft.agentKind,
      selectedModelId: draft.model,
      selectedProviderId: draft.providerId,
    }),
    [providers, draft.agentKind, draft.model, draft.providerId],
  );
  const modelRows = useMemo(() => flattenProviderSections(modelSections.sections), [modelSections.sections]);
  const deviceProviders = useMemo(
    () => ({
      providers,
      ready: true,
      loading: false,
      error: null,
      unsupported: false,
      modelVisibilityOverrides: {},
    }),
    [providers],
  );
  const deviceProvidersRef = useRef(deviceProviders);
  deviceProvidersRef.current = deviceProviders;
  const catalogReadyRef = useRef(true);

  useNewSessionDefaultSelection({
    newSessionPreferences,
    newSessionPreferencesLoaded: true,
    userTouchedRuntimeRef,
    preferredDefaultDevice: { deviceId: selectedDeviceId },
    selectedDeviceId,
    hostDraftDefaults,
    hostDefaultsSettled:
      !!hostDraftDefaults &&
      hostDraftDefaults.deviceId === selectedDeviceId &&
      draft.agentKind in hostDraftDefaults.byAgent,
    hostRuntimeFor: (kind) =>
      hostDraftDefaults?.deviceId === selectedDeviceId ? (hostDraftDefaults.byAgent[kind] ?? null) : null,
    deviceProviders,
    deviceProvidersRef,
    catalogReadyRef,
    flatModelsForUnsupportedHost: () => undefined,
    targetAgentHasFast: () => true,
    draftMemory: effectiveDraftMemory,
    autoDefaultDeviceRef,
    setDraft,
    settleRuntime: () => {},
    appliedPermissionMemoryRef,
    draft,
    runtimeActionSeqRef,
    selectedDeviceRef,
    capabilities: null,
    modelRows,
    modelSections,
  });

  useEffect(() => {
    restoreNewSessionEffortPreference({
      selectedDeviceId,
      userTouchedRuntime: userTouchedRuntimeRef.current,
      disabled: Boolean(effectiveModelGroupId),
      draft,
      activeSourceId: modelSections.activeSourceId,
      catalogReady: true,
      modelRows,
      draftMemory: effectiveDraftMemory,
      setDraft,
    });
    restoreNewSessionFastPreference({
      selectedDeviceId,
      draft,
      activeSourceId: modelSections.activeSourceId,
      capabilitiesKnown: true,
      catalogReady: true,
      modelRows,
      hasFast: () => true,
      draftMemory: effectiveDraftMemory,
      setDraft,
    });
  }, [
    draft,
    draftMemoryVersion,
    remoteMemoryVersion,
    effectiveDraftMemory,
    effectiveModelGroupId,
    modelRows,
    modelSections.activeSourceId,
    selectedDeviceId,
  ]);

  useEffect(() => {
    onReady?.({
      setManualEffort: (effort: string) => {
        userTouchedRuntimeRef.current = true;
        setDraft((current) => ({ ...current, effort }));
      },
      getDraft: () => draftRef.current,
    });
  }, [onReady]);

  return createElement('span', {
    'data-agent': draft.agentKind,
    'data-model': draft.model,
    'data-provider': draft.providerId ?? '',
    'data-effort': draft.effort,
    'data-fast': String(draft.fastMode),
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  disk.clear();
  getItemSpy.mockReset().mockImplementation(async (key: string) => disk.get(key) ?? null);
  setItemSpy.mockReset().mockImplementation(async (key: string, value: string) => { disk.set(key, value); });
  removeItemSpy.mockReset().mockImplementation(async (key: string) => { disk.delete(key); });
  confirmFullAccessChange.mockReset().mockResolvedValue(true);
  authTesting.reset();
  phoneMemory.__resetForTest();
  remoteMemory.__resetForTest();
  resetSessionModelMemory();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  authTesting.reset();
});

describe('new session effort restoration after existing-task edits and cold restart', () => {
  const staleClaudeHostRuntime: NewSessionRuntime = {
    agentKind: 'claude-code',
    model: 'claude-opus-4-6',
    providerId: 'anthropic',
    effort: 'medium',
  };

  it('restores effort saved in an existing Claude Code task even when desktop defaults return stale effort and hydration finishes after first frame', async () => {
    setMobileAuthOwner('user-1', 'global');
    const send = vi.fn();
    const taskMemory = makeSessionModelMemory('mac-1', send);
    taskMemory.setEffort('claude-code', 'anthropic', 'claude-opus-4-6', 'max');
    await phoneMemory.__flushForTest();

    phoneMemory.__resetForTest();
    let releaseRead!: (value: string | null) => void;
    const storageKey = phoneMemory.__storageKeyFor(getMobileAuthOwner().accountKey);
    getItemSpy.mockImplementationOnce(
      () => new Promise<string | null>((resolveRead) => {
        releaseRead = resolveRead;
      }),
    );

    const provider = makeProvider('anthropic');
    await act(async () => {
      root.render(createElement(NewSessionEffortProbe, {
        providers: [provider],
        hostDraftDefaults: { deviceId: 'mac-1', byAgent: { 'claude-code': staleClaudeHostRuntime } },
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-effort')).toBe('medium');

    await act(async () => {
      releaseRead(disk.get(storageKey) ?? null);
      await phoneMemory.__flushForTest();
    });
    expect(container.querySelector('span')?.getAttribute('data-effort')).toBe('max');

    const entries = mobileUnifiedEntries([provider], ['claude-code'], undefined, false);
    const opusEntry = entries.find((item) => item.modelId === 'claude-opus-4-6')!;
    const picked = resolveMobileModelConfig(opusEntry, {
      live: {
        providerId: 'anthropic',
        modelId: 'claude-opus-4-6',
        agent: 'claude-code',
        effort: container.querySelector('span')?.getAttribute('data-effort') ?? '',
        fast: false,
      },
      memory: phoneMemory.draftModelMemoryFor('mac-1'),
      fastCapable: () => true,
    });
    expect(picked.effort).toBe('max');
  });

  it('re-hydrates and restores remembered effort when auth owner becomes ready after mount', async () => {
    setMobileAuthOwner('user-late', 'global');
    const taskMemory = makeSessionModelMemory('mac-1', vi.fn());
    taskMemory.setEffort('claude-code', 'anthropic', 'claude-opus-4-6', 'high');
    await phoneMemory.__flushForTest();

    authTesting.reset();
    phoneMemory.__resetForTest();
    const provider = makeProvider('anthropic');

    await act(async () => {
      root.render(createElement(NewSessionEffortProbe, {
        providers: [provider],
        hostDraftDefaults: { deviceId: 'mac-1', byAgent: { 'claude-code': staleClaudeHostRuntime } },
      }));
      await phoneMemory.__flushForTest();
    });
    expect(container.querySelector('span')?.getAttribute('data-effort')).toBe('medium');

    await act(async () => {
      setMobileAuthOwner('user-late', 'global');
      await phoneMemory.__flushForTest();
    });
    expect(container.querySelector('span')?.getAttribute('data-effort')).toBe('high');
  });

  it('does not overwrite an effort the user manually changed on the new-session screen when hydration resolves later', async () => {
    setMobileAuthOwner('user-1', 'global');
    makeSessionModelMemory('mac-1', vi.fn()).setEffort('claude-code', 'anthropic', 'claude-opus-4-6', 'max');
    await phoneMemory.__flushForTest();

    phoneMemory.__resetForTest();
    let releaseRead!: (value: string | null) => void;
    const storageKey = phoneMemory.__storageKeyFor(getMobileAuthOwner().accountKey);
    getItemSpy.mockImplementationOnce(
      () => new Promise<string | null>((resolveRead) => {
        releaseRead = resolveRead;
      }),
    );

    let controls!: { setManualEffort: (effort: string) => void; getDraft: () => NewSessionDraft };
    await act(async () => {
      root.render(createElement(NewSessionEffortProbe, {
        providers: [makeProvider('anthropic')],
        hostDraftDefaults: { deviceId: 'mac-1', byAgent: { 'claude-code': staleClaudeHostRuntime } },
        onReady: (value) => { controls = value; },
      }));
    });
    await act(async () => {
      controls.setManualEffort('low');
    });
    expect(container.querySelector('span')?.getAttribute('data-effort')).toBe('low');

    await act(async () => {
      releaseRead(disk.get(storageKey) ?? null);
      await phoneMemory.__flushForTest();
    });
    expect(container.querySelector('span')?.getAttribute('data-effort')).toBe('low');
  });

  it('restores the latest remembered effort across merged source-route member accounts on restart', async () => {
    setMobileAuthOwner('user-1', 'global');
    const route: HostExpandedRoute = {
      id: 'auto:anthropic:claude-opus-4-6',
      name: 'Anthropic Smart',
      parent: { id: 'auto:anthropic', name: 'Anthropic Smart' },
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic-a', model: 'claude-opus-4-6' },
        { agentKind: 'cc', providerId: 'anthropic-b', model: 'claude-opus-4-6' },
      ],
    };
    const payload: HostModelGroupsPayload = {
      groups: [],
      sourceRoutes: [],
      expandedRoutes: [route],
    } as unknown as HostModelGroupsPayload;

    phoneMemory.draftModelMemoryFor('mac-1').setEffort('claude-code', 'anthropic-a', 'claude-opus-4-6', 'low');
    rememberModelChoice(
      { agent: 'claude-code', providerId: 'anthropic-b', modelId: 'claude-opus-4-6', agentDeviceId: null },
      route,
      () => phoneMemory.draftModelMemoryFor('mac-1'),
      { effort: 'max' },
    );
    await phoneMemory.__flushForTest();

    phoneMemory.__resetForTest();
    await phoneMemory.hydrateDraftModelMemory();

    await act(async () => {
      root.render(createElement(NewSessionEffortProbe, {
        providers: [makeProvider('anthropic-a'), makeProvider('anthropic-b')],
        hostDraftDefaults: {
          deviceId: 'mac-1',
          byAgent: {
            'claude-code': {
              agentKind: 'claude-code',
              model: 'claude-opus-4-6',
              providerId: 'anthropic-a',
              effort: 'medium',
            },
          },
        },
        hostModelGroupsPayload: payload,
        activeDraftSourceRoute: route,
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-effort')).toBe('max');
  });

  it('restores remembered effort in stored-agent restore and reconciles unsupported effort tiers', async () => {
    setMobileAuthOwner('user-1', 'global');
    makeSessionModelMemory('mac-1', vi.fn()).setEffort('claude-code', 'anthropic', 'claude-opus-4-6', 'max');
    await phoneMemory.__flushForTest();

    const limitedProvider = makeProvider('anthropic', ['low', 'medium', 'high'], 'medium');
    const prefs: NewSessionStoredPreferences = {
      agentKind: 'claude-code',
      device: null,
      workspaceKind: null,
      permissionModeByAgent: {},
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
    };

    await act(async () => {
      root.render(createElement(NewSessionEffortProbe, {
        agentKind: 'codex',
        providers: [limitedProvider],
        newSessionPreferences: prefs,
        hostDraftDefaults: { deviceId: 'mac-1', byAgent: { 'claude-code': staleClaudeHostRuntime } },
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-agent')).toBe('claude-code');
    expect(container.querySelector('span')?.getAttribute('data-effort')).toBe('medium');

    const rows = flattenProviderSections(
      buildMobileModelSections({ providers: [makeProvider('anthropic')], agentKind: 'claude-code' }).sections,
    );
    expect(
      pickAgentDefaultRuntime({
        agentKind: 'claude-code',
        hostRuntime: staleClaudeHostRuntime,
        modelRows: rows,
        providers: [makeProvider('anthropic')],
        currentEffort: 'medium',
        catalogReady: true,
        readRememberedEffort: () => 'max',
      }).effort,
    ).toBe('max');

    expect(
      resolveNewSessionAutoDefault({
        userTouched: false,
        appliedDeviceId: null,
        selectedDeviceId: 'mac-1',
        hostDefaultsSettled: true,
        hostRuntime: null,
        modelRows: rows,
        providers: [makeProvider('anthropic')],
        rowsAgentKind: 'claude-code',
        catalogReady: true,
        currentEffort: '',
        readRememberedEffort: (_agent, pid, model) =>
          pid === 'anthropic' && model === 'claude-opus-4-6' ? 'high' : undefined,
      })?.patch.effort,
    ).toBe('high');
  });

  it('does not overwrite draft effort when a custom route controls the new-session draft', async () => {
    setMobileAuthOwner('user-1', 'global');
    makeSessionModelMemory('mac-1', vi.fn()).setEffort('claude-code', 'anthropic', 'claude-opus-4-6', 'max');
    await phoneMemory.__flushForTest();

    let draft: NewSessionDraft = {
      ...DEFAULT_NEW_SESSION_DRAFT,
      agentKind: 'claude-code',
      model: 'claude-opus-4-6',
      providerId: 'anthropic',
      effort: 'low',
    };
    const rows = flattenProviderSections(
      buildMobileModelSections({ providers: [makeProvider('anthropic')], agentKind: 'claude-code' }).sections,
    );
    restoreNewSessionEffortPreference({
      selectedDeviceId: 'mac-1',
      userTouchedRuntime: false,
      disabled: true,
      draft,
      activeSourceId: 'anthropic',
      catalogReady: true,
      modelRows: rows,
      draftMemory: phoneMemory.draftModelMemoryFor('mac-1'),
      setDraft: (update) => {
        draft = typeof update === 'function' ? update(draft) : update;
      },
    });
    expect(draft.effort).toBe('low');
  });
});
