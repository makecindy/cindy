import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { stripDraftProjectMentions } from '../lib/draftProjectMentions';
import { deviceLinkProjectKey, projectIdentityKeyForSession } from '../lib/projectGrouping';
import { clearDraft, getDraft, saveDraft } from '@/lib/composerDraftStore';

import type { Effort, ProviderView } from '@cindy/model-providers';
import { chatEligibleSourcesForModel, effectiveSourceIdForModel, getModel, isModelSelectableForNewRoute, reconcileInvocationEffort } from '@cindy/model-providers';
import { isDeviceModelVisible, resolveFastSupported } from '@/lib/providerModels';
import * as taskDraft from '@/state/newMakerDraft';
import * as workdirMemory from '@/state/workdirModelMemory';
import { loadSshCodexProviders, loadSshSessionModelSelection, resolveSshSessionModelSelection, SshModelSelectionError, workdirBuiltinSshModelPreference } from '../sshSessionModelSelection';
import { sshModel, sshNativeCodexProvider, sshProvider } from './sshModelFixtures';
import type { RemoteProjectTarget } from '@/components/new-chat/AddRemoteProjectDialog';
import type { AgentCapabilities } from '@/hooks/useAgentCapabilities';
import { parseDeviceProvidersPayload } from '@/hooks/useDeviceProviders';
import { extractIpcError } from '@/utils/ipcError';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../../shared/agentKindConversion';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import {
  calibrateDraftModel,
  filterHealthyDraftProviders,
  isFallbackOnlyDefaultProvider,
  pickDraftProviderForModel,
  resolveDraftFastProviderId,
  resolveDraftProviderForModel,
  type DraftModelCalibrationResult,
} from '../../../../shared/draftModelCalibration';
import { isProviderShareAgentDeviceId } from '../../../../shared/providerShare';
import {
  resolveDeviceLinkDraftDefaults,
  shouldReseedDeviceLinkDraftDefaults,
  type DeviceLinkDraftSelection,
  type RemoteDraftDefaults,
} from '../deviceLinkDraftDefaults';
import { isSameNewMakerDevice } from '../lib/newMakerRouteState';
import { isCloudDeviceId } from '@cindy/device-link';
import {
  applyPendingRemoteDraftPermission,
  forgetRemoteDraftDefaults,
  getRemoteDraftEngineConfirmation,
  rememberRemoteDraftDefaults,
  rememberRemoteDraftPermission,
  rollbackRemoteDraftPermission,
} from '../remoteDraftDefaultsCache';

const source = ts.createSourceFile(
  'NewMakerDraftRoute.tsx',
  readFileSync(resolve(__dirname, '..', 'NewMakerDraftRoute.tsx'), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const factories = new Map<string, (...args: unknown[]) => unknown>();
function compile<T>(
  id: string,
  find: (node: ts.Node) => ts.Node | undefined,
  bindings: Record<string, unknown>,
  src: ts.SourceFile = source,
  cache: Map<string, (...args: unknown[]) => unknown> = factories,
): T {
  const keys = Object.keys(bindings);
  const signature = JSON.stringify([id, ...keys]);
  let factory = cache.get(signature);
  if (!factory) {
    let expression: ts.Node | undefined;
    const visit = (node: ts.Node) => {
      expression ??= find(node);
      ts.forEachChild(node, visit);
    };
    visit(src);
    if (!expression) throw new Error(`Missing draft callback: ${id}`);
    const code = ts.transpileModule(`const callback = ${expression.getText(src)};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    factory = new Function(...keys, code + ';return callback;') as (...args: unknown[]) => unknown;
    cache.set(signature, factory);
  }
  return factory(...Object.values(bindings)) as T;
}
function callback<T>(name: string, bindings: Record<string, unknown>): T {
  return compile<T>(name, node => ts.isVariableDeclaration(node) && node.name.getText(source) === name
    && node.initializer && ts.isCallExpression(node.initializer)
    ? node.initializer.arguments[0]
    : undefined, { isDraftSourcePinned: taskDraft.isDraftSourcePinned, ...bindings });
}
function selectableProviders(
  providers: ProviderView[],
  overrides?: Record<string, boolean>,
): ProviderView[] {
  return callback<() => ProviderView[]>('targetSelectableProviders', {
    usesDeviceCatalog: true,
    agentCatalogProviders: providers,
    capabilityAgentKind: 'pi',
    deviceModelVisibilityOverrides: overrides,
    isModelSelectableForNewRoute,
    isDeviceModelVisible,
  })();
}

function effect(marker: string, bindings: Record<string, unknown>): () => void {
  return compile<() => void>(marker, node => ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.getText(source).includes(marker)
    ? node.arguments[0]
    : undefined, bindings);
}

const defaultsSource = ts.createSourceFile(
  'useRemoteDraftDefaults.ts',
  readFileSync(resolve(__dirname, '..', 'useRemoteDraftDefaults.ts'), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);
const defaultsFactories = new Map<string, (...args: unknown[]) => unknown>();
function defaultsEffect(marker: string, bindings: Record<string, unknown>): () => void {
  return compile<() => void>(marker, node => ts.isCallExpression(node)
    && node.expression.getText(defaultsSource) === 'useEffect'
    && node.getText(defaultsSource).includes(marker)
    ? node.arguments[0]
    : undefined, bindings, defaultsSource, defaultsFactories);
}

function provider(id: string, efforts: Effort[]): ProviderView {
  return {
    id, name: id, source: 'user', connected: true,
    agents: ['pi'], auth: { method: 'none' },
    routing: { pi: { upstream: 'https://provider.invalid', authStrategy: 'none' } },
    models: { pi: [{
      id: 'shared-model', name: 'Shared model', contextWindow: 200_000,
      efforts, defaultEffort: efforts.at(-1) ?? null, effortsUnknown: false,
    }] },
  };
}

function selection(effort: Effort | null): DeviceLinkDraftSelection {
  return { model: 'shared-model', providerId: 'source', effort, fastMode: false, permissionMode: 'default' };
}

function harness(options: {
  sameDevice?: boolean;
  sourceDeviceId?: string | null;
  initialWorkingDir?: string;
  separateAgent?: boolean;
  previous?: DeviceLinkDraftSelection | null;
  targetEfforts?: Effort[];
} = {}) {
  let current = options.previous ?? null;
  const defaults: RemoteDraftDefaults = { ...selection('medium'), modelChosenByUser: true };
  const capabilities: AgentCapabilities = {
    availableModels: [{
      id: 'shared-model', displayName: 'Shared model', contextWindow: 200_000,
      efforts: [], defaultEffort: null, effortsUnknown: false,
    }],
    hasFastMode: false, effortLevels: [],
    permissionModes: [{ id: 'default', displayName: 'Default' }],
  };
  const targetProviders = [provider('source', options.targetEfforts ?? ['medium', 'high']), provider('other', [])];
  const invoke = vi.fn(async (deviceId: string, channel: string): Promise<unknown> => {
    if (deviceId !== 'target-device') throw new Error('Unexpected device');
    switch (channel) {
      case 'maker:get-capabilities': return capabilities;
      case 'maker:provider:list': return { providers: targetProviders };
      case 'maker:get-new-maker-defaults': return defaults;
      default: throw new Error(`Unexpected channel: ${channel}`);
    }
  });
  const patchDraft = vi.fn();
  const setRemoteDraftState = vi.fn();
  const recordRecentDeviceUsage = vi.fn();
  const dlSeedKeyRef = { current: null as string | null };
  const bindings = {
    draft: { vendor: 'pi', workingDir: options.initialWorkingDir ?? '/remote/project' },
    recordRecentDeviceUsage,
    effectiveDeviceLinkDeviceId: 'sourceDeviceId' in options
      ? options.sourceDeviceId ?? undefined : options.sameDevice ? 'target-device' : 'old-device',
    effectiveRemoteHostId: null,
    effectiveAgentDeviceId: options.separateAgent ? 'agent-device' : undefined,
    dataOwnerId: 'owner-test',
    rememberDeviceTaskWorkspace: vi.fn(),
    projectIdentityKeyForSession,
    selectDraftProject: vi.fn(),
    capabilityAgentKind: 'pi',
    agentCatalogProviders: [provider('source', ['low'])],
    isSameNewMakerDevice, normalizeDbAgentKind, resolveDeviceLinkDraftDefaults,
    parseDeviceProvidersPayload, extractIpcError, patchDraft, setRemoteDraftState,
    getRemoteDraftEngineConfirmation, rememberRemoteDraftDefaults, applyPendingRemoteDraftPermission, wtPreferenceTransactionRef: { current: null },
    window: { electronAPI: { deviceLink: { invoke } } },
    setDlSel: (next: DeviceLinkDraftSelection | null | ((prev: DeviceLinkDraftSelection | null) => DeviceLinkDraftSelection | null)) => {
      current = typeof next === 'function' ? next(current) : next;
    },
    dlSeedKeyRef, dlSeedCapabilitiesRef: { current: null }, dlSeedDefaultsRef: { current: null },
    dlRuntimeTouchedRef: { current: true }, dlExplicitChoiceRef: { current: false },
    skipDefaultsRefetchRef: { current: false },
    wtBranchReadSeqRef: { current: 0 }, wtBranchWriteSeqRef: { current: 0 },
    wtBranchPreferenceSavingRef: { current: false }, wtBranchTargetRef: { current: null },
    wtBranchSyncRef: { current: null }, wtBranchPreferenceErrorRef: { current: false },
    wtPreferenceWriteSeqRef: { current: 0 }, wtPreferenceSavingRef: { current: false },
    stripProjectRelativeMentions: callback<(deviceChanged?: boolean) => void>('stripProjectRelativeMentions', {
      stripDraftProjectMentions, NEW_MAKER_DRAFT_KEY: 'target-roster-regression',
    }),
    evictDeviceCapabilities: vi.fn(), evictDeviceProviders: vi.fn(), evictDeviceGitSafetySettings: vi.fn(),
    prefetchDeviceCapabilities: vi.fn(), prefetchDeviceProviders: vi.fn(), prefetchDeviceGitSafetySettings: vi.fn(),
    setWtBranchPreferenceSaving: vi.fn(), setWtBranchSync: vi.fn(), setWtBranchPreferenceError: vi.fn(),
    setWtBaseRepo: vi.fn(), setWtSourceBranch: vi.fn(), setWtSupportsRecoveryKeyDiscard: vi.fn(),
    setWtConfirmedIneligible: vi.fn(), setWtPreferenceSaving: vi.fn(),
    setWtOneOff: vi.fn(), setWtExistingWorktree: vi.fn(), setWtUseMainOnce: vi.fn(),
    setRemoteDraftPluginEngine: vi.fn(), setRemoteDraftModelGroup: vi.fn(), setRemoteDraftPermission: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
    confirmedEngineRef: { current: null }, setConfirmedEngine: vi.fn(),
    prepareWorkdirModelRestore: () => ({ draftFields: {} }),
  };
  const applyDraftTarget = callback<(request: unknown) => void>('applyDraftTarget', bindings);
  const add = callback<(target: RemoteProjectTarget) => Promise<void>>('handleRemoteProjectAdded', { ...bindings, applyDraftTarget });
  return {
    invoke, patchDraft, setRemoteDraftState, recordRecentDeviceUsage, defaults, dlSeedKeyRef,
    selectDraftProject: bindings.selectDraftProject,
    evictDeviceCapabilities: bindings.evictDeviceCapabilities,
    evictDeviceProviders: bindings.evictDeviceProviders,
    setRemoteDraftPermission: bindings.setRemoteDraftPermission,
    changeDevice: () => callback<(id: string, name: string) => void>('handleDeviceChange', {
      ...bindings, applyDraftTarget,
      sendInFlightRef: { current: false }, directoryRecoveryRef: { current: null },
      effectiveWorkingDir: bindings.draft.workingDir,
      getLastDeviceTaskWorkspace: () => null,
      resolveDeviceSwitchWorkspace: () => ({ workingDir: null, remoteHostId: null, explicitNoProject: true }),
      visibleWorkingDir: (workingDir: string | null) => workingDir,
      getDefaultNewTaskWorkingDir: () => null,
    })('target-device', 'Target'),
    current: () => current,
    add: () => add({ kind: 'device-link', deviceId: 'target-device', deviceName: 'Target', path: '/remote/project' }),
  };
}

describe('remote project draft catalog ownership', () => {
  it('keeps a pending SSH model restore when New task targets the same project again', () => {
    const target = { deviceId: null, remoteHostId: 'studio', workingDir: '/work' };
    const choice = { kind: 'builtin', vendor: 'pi', model: 'remote-model', providerId: 'source-pi', effort: 'high' };
    const pendingWorkdirRestoreRef = { current: null };
    const setPendingWorkdirModelRestore = vi.fn();
    const setRestoredWorkdirModel = vi.fn();
    const selectabilityContext = {
      availableAgentsLoaded: false, availableVendors: new Set(['cc', 'pi']),
      providers: [sshProvider('source-pi', [sshModel('remote-model')], 'pi')],
    };
    const bindings = {
      ...workdirMemory, pendingWorkdirRestoreRef, setPendingWorkdirModelRestore, setRestoredWorkdirModel,
      evaluateWorkdirRestoreSelectability: (selected: workdirMemory.WorkdirModelChoice) =>
        workdirMemory.evaluateWorkdirModelChoiceSelectability(selected, selectabilityContext as unknown as workdirMemory.WorkdirModelSelectabilityContext),
      dirPickBeforeSignatureRef: { current: null }, shownModelSignature: 'cc', setAlternateModel: vi.fn(),
      effectiveAgentDeviceId: null, isDeviceLinkDraft: false,
      getDataOwnerGeneration: () => ({ dataOwnerId: 'owner' }), isDataOwnerGenerationCurrent: () => true,
      getWorkdirModelChoice: () => choice,
      workdirModelSelectabilityContext: selectabilityContext,
    };
    const prepare = callback<(req: typeof target, flags: object) => void>('prepareWorkdirModelRestore', {
      ...bindings, clearPendingLocalWorkdirModelRestore: callback('clearPendingLocalWorkdirModelRestore', bindings),
    });
    prepare(target, { deviceChanged: true, workingDirChanged: true });
    expect(setPendingWorkdirModelRestore).toHaveBeenLastCalledWith(true);
    prepare(target, { deviceChanged: false, workingDirChanged: false });
    expect(setPendingWorkdirModelRestore).toHaveBeenLastCalledWith(true);
    bindings.workdirModelSelectabilityContext.availableAgentsLoaded = true;
    effect('const pending = pendingWorkdirRestoreRef.current', {
      ...bindings, effectiveWorkingDir: target.workingDir, effectiveRemoteHostId: target.remoteHostId,
      buildRestoredWorkdirChoicePlan: (_key: string, host: string, builtin: object) => ({ host, builtin }),
    })();
    expect(setRestoredWorkdirModel).toHaveBeenCalledWith({ host: target.remoteHostId, builtin: choice });
    expect(setPendingWorkdirModelRestore).toHaveBeenLastCalledWith(false);
  });

  function sshProject({
    currentHost = null, stored = 'remote-model', loaded = true, effort, preset, fromDevice = false, loadFailed = false,
    piRoute = 'enabled', restoring, restored = false, retryAvailableAgents, retrySshLocalAgents,
    codex,
  }: {
    currentHost?: string | null; stored?: string | null; loaded?: boolean; effort?: Effort;
    preset?: Effort; fromDevice?: boolean; loadFailed?: boolean;
    piRoute?: 'enabled' | 'disabled' | 'missing';
    restoring?: { host: string; path: string };
    restored?: boolean; retryAvailableAgents?: () => void; retrySshLocalAgents?: () => void;
    codex?: { model: string; logged: string[]; reject?: Error };
  }) {
    const localProviders = [
      sshProvider('source-cc', [sshModel('draft-model')], 'claude-code'),
      sshProvider('source-pi', [sshModel('remote-model')], 'pi'),
    ];
    if (piRoute === 'disabled') localProviders[1].routing.pi!.disabled = true;
    if (piRoute === 'missing') delete localProviders[1].routing.pi;
    const memory = codex
      ? {
          kind: 'builtin' as const, vendor: 'codex' as const, model: codex.model, providerId: 'openai',
          ...(effort ? { effort } : {}), fastMode: true,
        }
      : stored ? { kind: 'builtin', vendor: 'pi', model: stored, providerId: 'source-pi', effort } : null;
    if (codex) {
      vi.stubGlobal('window', { electronAPI: { remoteSsh: {
        listCodexModels: vi.fn(async () => {
          if (codex.reject) throw codex.reject;
          return [sshNativeCodexProvider(codex.logged.map((id) => sshModel(id, { supportsFastMode: true })))];
        }),
      } } });
    }
    const getWorkdirModelChoice = vi.fn(() => memory);
    const setWorkdirModelChoice = vi.fn();
    const createSession = vi.fn(async () => ({ id: 'new-session' }));
    const setSessionRuntime = vi.fn();
    const pendingWorkdirRestoreRef = { current: null };
    if (restoring) {
      const restoreSelectabilityContext = {
        availableAgentsLoaded: false, availableVendors: new Set(['cc']), providers: localProviders,
      };
      const prepare = callback<(req: object, flags: object) => void>('prepareWorkdirModelRestore', {
        ...workdirMemory, getWorkdirModelChoice, pendingWorkdirRestoreRef,
        evaluateWorkdirRestoreSelectability: (selected: workdirMemory.WorkdirModelChoice) =>
          workdirMemory.evaluateWorkdirModelChoiceSelectability(selected, restoreSelectabilityContext as unknown as workdirMemory.WorkdirModelSelectabilityContext),
        getDataOwnerGeneration: () => ({ dataOwnerId: 'owner' }),
        workdirModelSelectabilityContext: restoreSelectabilityContext,
        effectiveAgentDeviceId: null, isDeviceLinkDraft: false,
        clearPendingLocalWorkdirModelRestore: vi.fn(), setPendingWorkdirModelRestore: vi.fn(),
      });
      prepare({ deviceId: null, remoteHostId: restoring.host, workingDir: restoring.path },
        { deviceChanged: true, workingDirChanged: true });
      expect(pendingWorkdirRestoreRef.current).toMatchObject({ remoteHostId: restoring.host, choice: memory });
    }
    const add = callback<(target: RemoteProjectTarget) => Promise<void>>('handleRemoteProjectAdded', {
      pendingWorkdirRestoreRef,
      ...workdirMemory, normalizeDbAgentKind, dbToMakerAgentKind, getWorkdirModelChoice, setWorkdirModelChoice,
      loadSshCodexProviders, loadSshSessionModelSelection, resolveSshSessionModelSelection,
      SshModelSelectionError, workdirBuiltinSshModelPreference,
      resolveBuiltinVendorPermissionMode: taskDraft.resolveBuiltinVendorPermissionMode,
      draft: { vendor: restored ? 'pi' : 'cc', workingDir: '/work' }, draftModelChosenByUser: true,
      activeRestoredWorkdir: restored ? { builtin: memory } : null,
      effectiveRemoteHostId: currentHost, effectiveWorkingDir: '/work', effectiveAgentDeviceId: null,
      workdirModelSelectabilityContext: {
        availableVendors: new Set(['cc', 'pi']), availableAgentsLoaded: loaded, providers: localProviders,
      },
      localProviders, localProvidersLoading: false, localProvidersLoadFailed: loadFailed,
      capabilityAgentKind: restored ? 'pi' : 'claude-code', draftInitialModel: restored ? stored : 'draft-model',
      chatInitialProviderId: restored ? 'source-pi' : 'source-cc',
      draftInitialEffort: restored ? effort : 'low', effectiveFastMode: false, getProviderModelEffort: () => preset,
      getDataOwnerGeneration: () => ({ dataOwnerId: 'owner' }), isDataOwnerGenerationCurrent: () => true,
      isDeviceLinkDraft: fromDevice, usesDeviceCatalog: fromDevice,
      retryAvailableAgents, retrySshLocalAgents,
      sshLocalVendors: new Set(['cc']), sshLocalAgentsLoaded: loaded, getComposerDraft: () => null, NEW_MAKER_DRAFT_KEY: 'new',
      chatInitialPermissionMode: 'acceptEdits', effectivePlanMode: false, effectiveCollab: { enabled: false },
      createSession, rememberCreatedTaskWorkspace: vi.fn(), carryDraftFavoriteAnchorToSession: vi.fn(),
      makerChatStore: { setSessionRuntime }, setAlternateModel: vi.fn(), resetDraftWorkspaceAfterSend: vi.fn(),
      navigate: vi.fn(), log: { error: vi.fn() },
    });
    return {
      add: () => add({ kind: 'ssh', hostId: 'target-host', path: '/work' }),
      createSession, setSessionRuntime, setWorkdirModelChoice,
    };
  }

  it.each([
    { currentHost: null, stored: 'remote-model', expected: 'pi' },
    { currentHost: 'other-host', stored: 'remote-model', expected: 'pi' },
    { currentHost: 'target-host', stored: 'remote-model', expected: 'cc' },
    { currentHost: null, stored: 'retired-model', expected: 'cc' },
    { currentHost: null, stored: null, expected: 'cc' },
  ] as const)('adds an SSH project from $currentHost with $stored without saving automatic defaults', async ({
    currentHost, stored, expected,
  }) => {
    const { add, createSession, setSessionRuntime, setWorkdirModelChoice } = sshProject({ currentHost, stored });
    await add();
    expect(createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      remoteHostId: 'target-host', workingDir: '/work', agentKind: expected,
      model: expected === 'pi' ? 'remote-model' : 'draft-model',
      providerId: expected === 'pi' ? 'source-pi' : 'source-cc',
      permissionMode: expected === 'pi' ? 'ask' : 'acceptEdits',
    }));
    expect(setSessionRuntime).toHaveBeenCalledWith('new-session', expect.objectContaining({
      remoteHostId: 'target-host', agentKind: dbToMakerAgentKind(expected),
    }));
    expect(setWorkdirModelChoice).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'missing'] as const)('keeps the current SSH engine when the saved Pi route is %s', async (piRoute) => {
    const h = sshProject({ piRoute });
    await h.add();
    expect(h.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      remoteHostId: 'target-host', agentKind: 'cc', providerId: 'source-cc', model: 'draft-model',
    }));
    expect(h.setSessionRuntime).toHaveBeenCalledWith('new-session', expect.objectContaining({
      remoteHostId: 'target-host', agentKind: 'claude-code',
    }));
    expect(h.setWorkdirModelChoice).not.toHaveBeenCalled();
  });

  it('keeps direct SSH creation pending while the remembered engine roster loads and retries with Pi', async () => {
    const loading = sshProject({ loaded: false });
    await expect(loading.add()).rejects.toMatchObject({ reason: 'catalog-loading' });
    expect(loading.createSession).not.toHaveBeenCalled();
    expect(loading.setSessionRuntime).not.toHaveBeenCalled();
    expect(loading.setWorkdirModelChoice).not.toHaveBeenCalled();
    const ready = sshProject({});
    await ready.add();
    expect(ready.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'pi', model: 'remote-model',
    }));
  });

  it.each([false, true])('retries only the failed local SSH roster when using a device catalog is %s', async (fromDevice) => {
    const retryAvailableAgents = vi.fn();
    const retrySshLocalAgents = vi.fn();
    const h = sshProject({ loaded: false, fromDevice, retryAvailableAgents, retrySshLocalAgents });
    await expect(h.add()).rejects.toMatchObject({ reason: 'catalog-error' });
    expect(retryAvailableAgents).toHaveBeenCalledTimes(fromDevice ? 0 : 1);
    expect(retrySshLocalAgents).toHaveBeenCalledTimes(fromDevice ? 1 : 0);
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.setSessionRuntime).not.toHaveBeenCalled();
    expect(h.setWorkdirModelChoice).not.toHaveBeenCalled();
  });

  it('keeps a pending SSH-local lookup separate from a failed device lookup', async () => {
    const retryAvailableAgents = vi.fn();
    const h = sshProject({ loaded: false, fromDevice: true, retryAvailableAgents });
    await expect(h.add()).rejects.toMatchObject({ reason: 'catalog-loading' });
    expect(retryAvailableAgents).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('retains provider failure while checking an unresolved SSH engine roster', async () => {
    const h = sshProject({ loaded: false, loadFailed: true });
    await expect(h.add()).rejects.toMatchObject({ reason: 'catalog-error' });
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('waits for the SSH project restore instead of reusing a manual model from the previous project', async () => {
    const target = { currentHost: 'target-host', restoring: { host: 'target-host', path: '/work/' } };
    const loading = sshProject({ ...target, loaded: false });
    await expect(loading.add()).rejects.toMatchObject({ reason: 'catalog-loading' });
    expect(loading.createSession).not.toHaveBeenCalled();
    expect(loading.setSessionRuntime).not.toHaveBeenCalled();
    expect(loading.setWorkdirModelChoice).not.toHaveBeenCalled();
    const ready = sshProject(target);
    await ready.add();
    expect(ready.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      remoteHostId: 'target-host', workingDir: '/work', agentKind: 'pi', model: 'remote-model',
    }));
  });

  it.each([
    { host: 'other-host', path: '/work' },
    { host: 'target-host', path: '/other' },
  ])('ignores a pending restore for a different SSH project at $host:$path', async (restoring) => {
    const h = sshProject({ currentHost: 'target-host', loaded: false, restoring });
    await h.add();
    expect(h.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentKind: 'cc' }));
  });

  it.each([
    { effort: 'high', preset: 'low', expected: 'high' },
    { effort: 'low', preset: 'high', expected: 'low' },
    { effort: undefined, preset: 'low', expected: 'low' },
  ] as const)('keeps the restored SSH project effort $effort on retry over preset $preset', async (choice) => {
    const h = sshProject({ ...choice, currentHost: 'target-host', restored: true });
    await h.add();
    expect(h.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      remoteHostId: 'target-host', workingDir: '/work', agentKind: 'pi', model: 'remote-model',
      providerId: 'source-pi', effort: choice.expected,
    }));
    expect(h.setWorkdirModelChoice).not.toHaveBeenCalled();
  });

  it('can create with the current manual SSH choice while the saved engine roster loads', async () => {
    const h = sshProject({ currentHost: 'target-host', loaded: false });
    await h.add();
    expect(h.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentKind: 'cc' }));
  });

  it('checks the local engine roster for direct SSH creation from Device Link', async () => {
    const h = sshProject({ fromDevice: true });
    await h.add();
    expect(h.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'cc', model: 'draft-model',
    }));
  });

  it.each([
    { effort: 'high', preset: 'low', expected: 'high' },
    { effort: 'low', preset: 'high', expected: 'low' },
    { effort: undefined, preset: 'low', expected: 'low' },
  ] as const)('creates SSH tasks with project effort $effort and model preset $preset', async ({
    effort, preset, expected,
  }) => {
    const h = sshProject({ effort, preset });
    await h.add();
    expect(h.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'pi', model: 'remote-model', effort: expected,
    }));
  });

  it('restores a remembered native Codex model when adding an SSH project', async () => {
    try {
      const h = sshProject({
        codex: { model: 'remembered-codex', logged: ['other-codex', 'remembered-codex'] },
        effort: 'low',
      });
      await h.add();
      expect(h.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        remoteHostId: 'target-host', workingDir: '/work', agentKind: 'codex',
        model: 'remembered-codex', providerId: 'openai', effort: 'low', fastMode: true,
      }));
      expect(h.setSessionRuntime).toHaveBeenCalledWith('new-session', expect.objectContaining({
        remoteHostId: 'target-host', agentKind: 'codex',
      }));
      expect(h.setWorkdirModelChoice).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to the current draft engine when the remembered native Codex model is retired remotely', async () => {
    try {
      const h = sshProject({ codex: { model: 'retired-codex', logged: ['other-codex'] } });
      await h.add();
      expect(h.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        remoteHostId: 'target-host', agentKind: 'cc', model: 'draft-model', providerId: 'source-cc',
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('surfaces a remote Codex catalog failure while restoring a remembered native Codex model', async () => {
    try {
      const h = sshProject({ codex: { model: 'remembered-codex', logged: [], reject: new Error('offline') } });
      await expect(h.add()).rejects.toMatchObject({ reason: 'catalog-error' });
      expect(h.createSession).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { label: 'idle catalog', status: 'idle', providers: [], sshHost: 'studio', expected: 'loading' },
    { label: 'loading catalog', status: 'loading', providers: [], sshHost: 'studio', expected: 'loading' },
    { label: 'failed catalog', status: 'error', providers: [], sshHost: 'studio', expected: 'unavailable' },
    {
      label: 'another host catalog', status: 'ready',
      providers: [sshNativeCodexProvider([sshModel('remote-codex')])], sshHost: 'other', expected: 'loading',
    },
    {
      label: 'available native model', status: 'ready',
      providers: [sshNativeCodexProvider([sshModel('remote-codex')])], sshHost: 'studio', expected: 'selectable',
    },
    {
      label: 'missing native model', status: 'ready',
      providers: [sshNativeCodexProvider([sshModel('other-codex')])], sshHost: 'studio', expected: 'unavailable',
    },
  ] as const)('evaluates a remembered SSH native Codex model against the remote catalog: $label', ({
    status, providers, sshHost, expected,
  }) => {
    const evaluate = callback<(choice: unknown, host: string | null) => string>('evaluateWorkdirRestoreSelectability', {
      isDeviceLinkDraft: false, effectiveAgentDeviceId: undefined,
      sshDraftHostId: sshHost, sshDraftCatalog: { status, providers, refresh: vi.fn() },
      workdirModelSelectabilityContext: {
        providers: [], providersLoaded: true, availableVendors: new Set(['cc', 'codex']), availableAgentsLoaded: true,
        modelGroupsAllowed: false, modelGroupsConfig: { routes: [] }, pluginModelsAllowed: false, pluginModels: [],
        pluginEnginesAllowed: false, pluginEngines: [],
      },
      resolveSshSessionModelSelection,
      evaluateWorkdirModelChoiceSelectability: workdirMemory.evaluateWorkdirModelChoiceSelectability,
    });
    expect(evaluate({
      kind: 'builtin', vendor: 'codex', model: 'remote-codex', providerId: 'openai', effort: 'high', fastMode: false,
    }, 'studio')).toBe(expected);
  });

  it('only evicts the target host direct cache so its routed shared-model catalogs stay warm', async () => {
    const h = harness({ previous: selection('low') });
    await h.add();
    expect(h.evictDeviceCapabilities).toHaveBeenCalledWith('target-device', { directOnly: true });
    expect(h.evictDeviceProviders).toHaveBeenCalledWith('target-device', { directOnly: true });
  });
  it('drops the local agy Worker when the device picker switches to a controlled computer', () => {
    taskDraft.__reloadForTest();
    try {
      taskDraft.patchCollab({
        enabled: true, worker: 'acp',
        workerConfig: { role: 'developer', providerId: 'acp-plugin:agy-plugin:agy', model: 'gemini-3-pro' },
      });
      expect(taskDraft.getDraft().collab.worker).toBe('acp');
      const h = harness({ sourceDeviceId: null });
      h.patchDraft.mockImplementation(taskDraft.patchDraft);
      h.changeDevice();
      expect(h.selectDraftProject).toHaveBeenCalledWith(null, true);
      expect(taskDraft.getDraft().deviceLinkDeviceId).toBe('target-device');
      expect(taskDraft.getDraft().collab).toEqual({ enabled: false, worker: 'codex' });
      expect(h.setRemoteDraftPermission).toHaveBeenCalledWith(null);
    } finally {
      taskDraft.clearDraft();
    }
  });

  it('clears remote draft permission on device change and overlays pending permission onto remoteSnapshot defaults', async () => {
    const token = rememberRemoteDraftPermission('target-device', 'bypassPermissions');
    try {
      const h = harness({ previous: selection('low') });
      await h.add();
      expect(h.setRemoteDraftPermission).toHaveBeenCalledWith(null);
      expect(h.setRemoteDraftState).toHaveBeenCalledWith({
        status: 'ready',
        value: expect.objectContaining({ permissionMode: 'bypassPermissions' }),
      });
    } finally {
      rollbackRemoteDraftPermission('target-device', token);
      forgetRemoteDraftDefaults('target-device');
    }
  });

  it.each([false, true])('seeds the new task device using its source-level efforts (previous separate Agent: %s)', async (separateAgent) => {
    const h = harness({ separateAgent, previous: selection('low') });
    await h.add();
    expect(h.current()).toEqual(selection('medium'));
    expect(h.dlSeedKeyRef.current).toBe('target-device:pi');
    expect(h.patchDraft).toHaveBeenCalledWith(expect.objectContaining({ deviceLinkDeviceId: 'target-device' }));
    expect(h.recordRecentDeviceUsage).toHaveBeenCalledWith('owner-test', 'target-device');
    expect(h.selectDraftProject).toHaveBeenCalledWith(deviceLinkProjectKey('target-device', '/remote/project'), true);
  });

  it.each([false, true])('clears effort when the target source explicitly has no efforts (same device: %s)', async (sameDevice) => {
    const h = harness({ sameDevice, previous: selection('low'), targetEfforts: [] });
    await h.add();
    expect(h.current()).toEqual(selection(null));
  });

  it('recalibrates a preserved empty selection when the same source gains effort levels', async () => {
    const h = harness({ sameDevice: true, previous: selection(null) });
    await h.add();
    expect(h.current()).toEqual(selection('high'));
  });

  it('remembers and restores each device’s selected project when switching devices via handleDeviceChange', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
      clear: () => { storage.clear(); },
    });
    const {
      getLastDeviceTaskWorkspace,
      rememberDeviceTaskWorkspace,
      resolveDeviceSwitchWorkspace,
    } = await import('@/state/lastCreatedTaskWorkspace');

    let state = {
      deviceLinkDeviceId: null as string | null,
      deviceLinkDeviceName: null as string | null,
      workingDir: '/local/cindy' as string | null,
      remoteHostId: null as string | null,
      explicitNoProject: false,
    };
    const applyDraftTarget = vi.fn((req: {
      deviceId: string | null;
      deviceName: string | null;
      workingDir: string | null;
      remoteHostId?: string | null;
      explicitNoProject?: boolean;
    }) => {
      state = {
        deviceLinkDeviceId: req.deviceId,
        deviceLinkDeviceName: req.deviceName,
        workingDir: req.workingDir,
        remoteHostId: req.remoteHostId ?? null,
        explicitNoProject: req.workingDir == null && req.explicitNoProject === true,
      };
    });
    const makeHandlers = () => {
      const env = {
        sendInFlightRef: { current: false },
        directoryRecoveryRef: { current: null },
        pendingImportRef: { current: null },
        dataOwnerId: 'owner-switch',
        recordRecentDeviceUsage: vi.fn(),
        draft: state,
        effectiveDeviceLinkDeviceId: state.deviceLinkDeviceId ?? undefined,
        effectiveRemoteHostId: state.remoteHostId,
        effectiveWorkingDir: state.workingDir,
        getLastDeviceTaskWorkspace,
        rememberDeviceTaskWorkspace,
        resolveDeviceSwitchWorkspace,
        visibleWorkingDir: (workingDir: string | null) => workingDir,
        getDefaultNewTaskWorkingDir: () => null,
        applyDraftTarget,
      };
      return {
        handleDeviceChange: callback<(deviceId: string | null, deviceName: string | null) => void>('handleDeviceChange', env),
        handleWorkingDirChange: callback<(dir: string | null) => void>('handleWorkingDirChange', env),
      };
    };

    makeHandlers().handleDeviceChange('studio-a', 'Studio A');
    expect(state).toMatchObject({ deviceLinkDeviceId: 'studio-a', workingDir: null, explicitNoProject: true });

    makeHandlers().handleWorkingDirChange('/studio/project');
    expect(state).toMatchObject({ deviceLinkDeviceId: 'studio-a', workingDir: '/studio/project', explicitNoProject: false });
    makeHandlers().handleDeviceChange(null, null);
    expect(state).toMatchObject({ deviceLinkDeviceId: null, workingDir: '/local/cindy', explicitNoProject: false });

    makeHandlers().handleDeviceChange('studio-a', 'Studio A');
    expect(state).toMatchObject({ deviceLinkDeviceId: 'studio-a', workingDir: '/studio/project', explicitNoProject: false });

    makeHandlers().handleWorkingDirChange(null);
    makeHandlers().handleDeviceChange(null, null);
    expect(state).toMatchObject({ deviceLinkDeviceId: null, workingDir: '/local/cindy', explicitNoProject: false });
    makeHandlers().handleDeviceChange('studio-a', 'Studio A');
    expect(state).toMatchObject({ deviceLinkDeviceId: 'studio-a', workingDir: null, explicitNoProject: true });

    makeHandlers().handleDeviceChange(null, null);
    expect(state).toMatchObject({ deviceLinkDeviceId: null, workingDir: '/local/cindy', explicitNoProject: false });
    state = { ...state, workingDir: null, explicitNoProject: true };
    makeHandlers().handleDeviceChange('studio-a', 'Studio A');
    makeHandlers().handleDeviceChange(null, null);
    expect(state).toMatchObject({ deviceLinkDeviceId: null, workingDir: null, explicitNoProject: true });
    vi.unstubAllGlobals();
  });

  it('seeds from the fresh catalog when the same device has no prior selection', async () => {
    const h = harness({ sameDevice: true });
    await h.add();
    expect(h.current()).toEqual(selection('medium'));
  });

  it('does not overwrite a separate Agent selection when refreshing the same task device', async () => {
    const previous = selection('low');
    const h = harness({ sameDevice: true, separateAgent: true, previous });
    await h.add();
    expect(h.current()).toBe(previous);
    expect(h.setRemoteDraftState).toHaveBeenCalledWith({ status: 'ready', value: h.defaults });
  });

  it('leaves the current draft intact if the target provider response is malformed', async () => {
    const previous = selection('low');
    const h = harness({ previous });
    h.invoke.mockImplementation(async (_device, channel) => channel === 'maker:provider:list' ? null : {});
    await expect(h.add()).rejects.toThrow('Invalid provider list response');
    expect(h.current()).toBe(previous);
    expect(h.patchDraft).not.toHaveBeenCalled();
    expect(h.setRemoteDraftState).not.toHaveBeenCalled();
  });
});

it.each([
  { deviceChanged: true, sourceDeviceId: null, initialWorkingDir: '/remote/project' },
  { deviceChanged: true, sourceDeviceId: 'other-device', initialWorkingDir: '/remote/project' },
  { deviceChanged: false, sourceDeviceId: 'target-device', initialWorkingDir: '/old-project' },
])('invalidates selected buddy only on device change: $deviceChanged/$sourceDeviceId', async (options) => {
  const key = 'target-roster-regression';
  saveDraft(key, { text: { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text: 'Ask ' },
    { type: 'mentionChip', attrs: { kind: 'bot', path: 'local-buddy', label: 'Local buddy' } },
    { type: 'mentionChip', attrs: { kind: 'session', path: 'cindy://sessions/same-name-task', label: 'Local buddy' } },
    { type: 'mentionChip', attrs: { kind: 'file', path: 'src/main.ts', label: 'main.ts' } },
  ] }] }, attachments: [] });
  try {
    await harness(options).add();
    const content = getDraft(key)?.text?.content?.[0]?.content;
    expect(content?.some(node => node.type === 'mentionChip' && node.attrs?.kind === 'bot')).toBe(!options.deviceChanged);
    expect(content?.some(node => node.type === 'mentionChip' && node.attrs?.kind === 'session')).toBe(true);
    expect(content?.some(node => node.type === 'mentionChip' && node.attrs?.kind === 'file')).toBe(false);
    expect(content?.[0]).toEqual({ type: 'text', text: 'Ask ' });
  } finally { clearDraft(key); }
});

describe('Agent location chosen on a controlled new-task draft', () => {
  function runLocationFallback(catalogHostDeviceId: string | undefined) {
    const clearUnavailableRemoteAgentDevice = vi.fn();
    effect('selected agent computer is no longer selectable', {
      effectiveAgentDeviceId: 'controller-device',
      selectableDevices: [{ deviceId: 'task-device' }],
      selectableDevicesLoaded: true,
      controlledModelRoute: { catalogHostDeviceId },
      isProviderShareAgentDeviceId, clearUnavailableRemoteAgentDevice, localAlternate: null, log: { warn: vi.fn() },
    })();
    return clearUnavailableRemoteAgentDevice;
  }

  it('keeps a location offered by the task computer', () => {
    expect(runLocationFallback('task-device')).not.toHaveBeenCalled();
  });

  it('still drops a location missing from the device list when this computer owns that list', () => {
    expect(runLocationFallback(undefined)).toHaveBeenCalledWith('controller-device');
  });

  it.each([
    { loaded: true, listed: false, clears: true, deviceId: 'alternate-device', catalogHostDeviceId: undefined },
    { loaded: false, listed: false, clears: false, deviceId: 'alternate-device', catalogHostDeviceId: undefined },
    { loaded: true, listed: true, clears: false, deviceId: 'alternate-device', catalogHostDeviceId: undefined },
    { loaded: true, listed: false, clears: false, deviceId: 'alternate-device', catalogHostDeviceId: 'task-device' },
    { loaded: true, listed: false, clears: false, deviceId: 'share:alternate', catalogHostDeviceId: undefined },
  ])('invalidates a temporary Agent only after authoritative device removal: %o', ({ loaded, listed, clears, deviceId, catalogHostDeviceId }) => {
    const setAlternateModel = vi.fn();
    const setDlSel = vi.fn();
    const clearUnavailableRemoteAgentDevice = vi.fn();
    effect('selected agent computer is no longer selectable', {
      effectiveAgentDeviceId: deviceId,
      localAlternate: { agentDevice: { deviceId } },
      selectableDevices: listed ? [{ deviceId, online: false }] : [],
      selectableDevicesLoaded: loaded,
      controlledModelRoute: { catalogHostDeviceId },
      isProviderShareAgentDeviceId, clearUnavailableRemoteAgentDevice, setAlternateModel, setDlSel, forgetRemoteAlternateDraftModel: vi.fn(),
      log: { warn: vi.fn() },
    })();
    if (clears) {
      expect(setAlternateModel).toHaveBeenCalledWith(null);
      expect(setDlSel).toHaveBeenCalledWith(null);
      expect(clearUnavailableRemoteAgentDevice).not.toHaveBeenCalled();
    } else {
      expect(setAlternateModel).not.toHaveBeenCalled();
      expect(setDlSel).not.toHaveBeenCalled();
    }
  });

  it('does not reseed the chosen model when its catalog is read through the task computer', () => {
    const dlSeedKeyRef = { current: null as string | null };
    const dlRuntimeTouchedRef = { current: false };
    const patchDraft = vi.fn();
    const pushActiveDraftPref = vi.fn();
    const select = callback<(selection: unknown) => void>('handleUnifiedDraftSelect', {
      localModelIssue: null, localAlternate: null, setAlternateModel: vi.fn(), usesDeviceCatalog: true, pushActiveDraftPref,
      setDraftFavoriteAnchor: vi.fn(), getDraft: () => ({}), switchVendor: vi.fn(), setDlSel: vi.fn(),
      setRemoteDraftPluginEngine: vi.fn(), setRemoteDraftModelGroup: vi.fn(), setRemoteDraftPermission: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
      clearPendingLocalWorkdirModelRestore: vi.fn(), rememberLocalWorkdirModelChoice: vi.fn(),
      normalizeDbAgentKind, dbToMakerAgentKind, modelCatalogKey, patchDraft,
      effectiveAgentDeviceId: undefined, effectiveRemoteHostId: null, effectiveDeviceLinkDeviceId: 'task-device', isDeviceLinkDraft: true, deviceLinkInitial: null,
      controlledModelRoute: { catalogHostDeviceId: 'task-device' },
      dlRuntimeTouchedRef, dlExplicitChoiceRef: { current: false },
      dlSeedKeyRef, dlSeedCapabilitiesRef: { current: null },
    });
    select({
      vendor: 'codex', providerId: 'source', modelId: 'chosen', effort: 'high', fast: false,
      favoriteUid: null, agentDevice: { deviceId: 'controller-device', name: 'Controller' },
    });
    expect(patchDraft).toHaveBeenCalledWith({ agentDeviceId: 'controller-device', agentDeviceName: 'Controller' });
    expect(pushActiveDraftPref).toHaveBeenCalledWith(
      { effort: 'high', fast: false },
      { explicitModelChoice: true, agent: 'codex', providerId: 'source', modelId: 'chosen', effort: 'high' },
      { agentDevice: { deviceId: 'controller-device', name: 'Controller' } },
    );
    expect(shouldReseedDeviceLinkDraftDefaults({
      currentSeedKey: dlSeedKeyRef.current,
      nextSeedKey: `${modelCatalogKey('controller-device', 'task-device')}:codex`,
      capabilitiesChanged: true,
      controllerTouched: dlRuntimeTouchedRef.current,
      remoteModelChosenByUser: true,
    })).toBe(false);
  });
});

describe('new task model resolves against the catalog it will use', () => {
  function providerWithModel(
    id: string,
    modelId: string,
    options: {
      connected?: boolean;
      suspended?: boolean;
      access?: ProviderView['access'];
      retired?: boolean;
      requiresPayment?: boolean;
    } = {},
  ): ProviderView {
    return {
      id, name: id, source: 'user', connected: options.connected !== false,
      ...(options.suspended ? { suspended: true } : {}),
      ...(options.access ? { access: options.access } : {}),
      agents: ['pi'], auth: { method: 'none' },
      routing: { pi: { upstream: 'https://provider.invalid', authStrategy: 'none' } },
      models: { pi: [{
        id: modelId, name: modelId, contextWindow: 200_000,
        efforts: ['medium'], defaultEffort: 'medium', effortsUnknown: false,
        ...(options.retired ? { status: 'retired' } : {}),
        ...(options.requiresPayment ? { availability: 'requires_payment' as const } : {}),
      }] },
    };
  }

  function calibrate(options: {
    targetProviders: ProviderView[];
    localProviders: ProviderView[];
    draftModel: string;
    chosenByUser?: boolean;
    usesDeviceCatalog?: boolean;
    rememberedModel?: string;
    rememberedProviderId?: string | null;
    rememberedChosenByUser?: boolean;
    modelVisibilityOverrides?: Record<string, boolean>;
  }): DraftModelCalibrationResult {
    const shared = {
      usesDeviceCatalog: options.usesDeviceCatalog !== false,
      capabilityAgentKind: 'pi',
      effectiveAgentDeviceId: options.usesDeviceCatalog === false ? undefined : 'share:abc',
      recallAgentDeviceSelection: () =>
        options.rememberedModel || options.rememberedProviderId
          ? {
              model: options.rememberedModel,
              providerId: options.rememberedProviderId ?? null,
              modelChosenByUser: options.rememberedChosenByUser !== false,
            }
          : null,
      chatPrefs: {
        model: options.draftModel, effort: 'medium', permissionMode: 'auto',
        planMode: false, providerId: null,
      },
      calibrateDraftModel,
      chatEligibleSourcesForModel,
      filterHealthyDraftProviders,
      isFallbackOnlyDefaultProvider,
      pickDraftProviderForModel,
      isModelEnabled: () => true,
      sshCodexDraftHostId: null,
      draftPreferredProviderId: null,
      draftModelChosenByUser: options.chosenByUser === true,
      draftLocalProvidersLoading: false,
      autoCalibrationProviders: options.localProviders,
      deviceProvidersLoading: false,
      agentCatalogProviders: options.targetProviders,
    };
    const targetSelectableProviders = selectableProviders(
      options.targetProviders, options.modelVisibilityOverrides);
    const remote = callback<() => DraftModelCalibrationResult | null>('remoteCatalogCalibration', {
      ...shared, targetSelectableProviders,
    });
    const draft = callback<() => DraftModelCalibrationResult>('draftCalibration', {
      ...shared,
      remoteCatalogCalibration: remote(),
    });
    return draft();
  }

  it('picks a model the target catalog offers instead of the local draft model', () => {
    const result = calibrate({
      targetProviders: [providerWithModel('shared-source', 'shared-model')],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'local-model',
    });
    expect(result.model).toBe('shared-model');
  });

  it('keeps the model the user picked on that computer', () => {
    const result = calibrate({
      targetProviders: [providerWithModel('shared-source', 'shared-model')],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'local-model',
      rememberedModel: 'shared-model',
    });
    expect(result.model).toBe('shared-model');
  });

  it.each([false, true])('keeps remembered xAI on the target only when chosen by the user (%s)', (rememberedChosenByUser) => {
    const result = calibrate({
      targetProviders: [providerWithModel('xai', 'grok-4.6'), providerWithModel('shared-source', 'shared-model')],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'local-model',
      rememberedModel: 'grok-4.6',
      rememberedProviderId: 'xai',
      rememberedChosenByUser,
    });
    expect(result).toEqual(rememberedChosenByUser
      ? { model: 'grok-4.6', providerId: 'xai' }
      : { model: 'shared-model', providerId: 'shared-source' });
  });

  it('yields an automatically seeded source that failed discovery to a healthy source', () => {
    const failed = providerWithModel('auto-source', 'stale-model');
    failed.modelDiscoveryFailure = { kind: 'unauthorized', at: '2026-11-13T00:00:00Z' };
    const result = calibrate({
      targetProviders: [failed, providerWithModel('healthy-source', 'healthy-model')],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'local-model',
      rememberedModel: 'stale-model',
      rememberedProviderId: 'auto-source',
      rememberedChosenByUser: false,
    });
    expect(result.model).toBe('healthy-model');
    expect(result.providerId).toBe('healthy-source');
  });

  it('falls back to the local default when the target catalog offers nothing', () => {
    const result = calibrate({
      targetProviders: [],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'local-model',
    });
    expect(result.model).toBe('local-model');
  });

  it('keeps the local draft model on a local draft even when the user chose it', () => {
    const result = calibrate({
      usesDeviceCatalog: false,
      targetProviders: [],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'local-model',
      chosenByUser: true,
    });
    expect(result.model).toBe('local-model');
  });

  it('skips a target model whose source is not connected', () => {
    const result = calibrate({
      targetProviders: [
        providerWithModel('shared-source', 'shared-model', { connected: false }),
        providerWithModel('other-source', 'other-model'),
      ],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'shared-model',
    });
    expect(result.model).toBe('other-model');
    expect(result.providerId).toBe('other-source');
  });

  it('skips a target model whose source is suspended', () => {
    const result = calibrate({
      targetProviders: [
        providerWithModel('shared-source', 'shared-model', { suspended: true }),
        providerWithModel('other-source', 'other-model'),
      ],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'shared-model',
    });
    expect(result.model).toBe('other-model');
    expect(result.providerId).toBe('other-source');
  });

  it('carries the subscription source with the target model', () => {
    const result = calibrate({
      targetProviders: [
        providerWithModel('xd', 'shared-model'),
        providerWithModel('anthropic', 'shared-model', {
          access: { kind: 'subscription', product: 'Claude' },
        }),
      ],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'shared-model',
    });
    expect(result.model).toBe('shared-model');
    expect(result.providerId).toBe('anthropic');
  });

  it('keeps the source the user picked for that target', () => {
    const result = calibrate({
      targetProviders: [
        providerWithModel('xd', 'shared-model'),
        providerWithModel('anthropic', 'shared-model', {
          access: { kind: 'subscription', product: 'Claude' },
        }),
      ],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'shared-model',
      rememberedModel: 'shared-model',
      rememberedProviderId: 'xd',
    });
    expect(result.model).toBe('shared-model');
    expect(result.providerId).toBe('xd');
  });

  describe('the new task source travels with the model', () => {
    function initialProvider(options: {
      targetProviders: ProviderView[];
      model: string;
      rememberedProviderId?: string | null;
      rememberedChosenByUser?: boolean;
      pinnedProviderId?: string | null;
      calibrated?: DraftModelCalibrationResult | null;
      onCandidates?: (ids: string[]) => void;
    }): string | null {
      return callback<() => string | null>('draftInitialProviderId', {
        usesDeviceCatalog: true,
        agentCatalogProviders: options.targetProviders,
        targetSelectableProviders: selectableProviders(options.targetProviders),
        explicitDraftProviderId: options.pinnedProviderId ?? null,
        draftInitialModel: options.model,
        capabilityAgentKind: 'pi',
        remoteCatalogCalibration: options.calibrated ?? null,
        effectiveAgentDeviceId: 'share:abc',
        recallAgentDeviceSelection: () =>
          options.rememberedProviderId
            ? {
                model: options.model,
                providerId: options.rememberedProviderId,
                modelChosenByUser: options.rememberedChosenByUser !== false,
              }
            : null,
        chatEligibleSourcesForModel,
        filterHealthyDraftProviders,
        pickDraftProviderForModel: (sources: ProviderView[], preferred?: string | null) => {
          options.onCandidates?.(sources.map((provider) => provider.id));
          return pickDraftProviderForModel(sources, preferred);
        },
      })();
    }

    it('prefers the subscription source over the gateway', () => {
      expect(initialProvider({
        targetProviders: [
          providerWithModel('xd', 'shared-model'),
          providerWithModel('anthropic', 'shared-model', {
            access: { kind: 'subscription', product: 'Claude' },
          }),
        ],
        model: 'shared-model',
      })).toBe('anthropic');
    });

    it('carries the calibrated source with its model', () => {
      expect(initialProvider({
        targetProviders: [
          providerWithModel('xd', 'shared-model'),
          providerWithModel('anthropic', 'shared-model', {
            access: { kind: 'subscription', product: 'Claude' },
          }),
        ],
        model: 'shared-model',
        calibrated: { model: 'shared-model', providerId: 'anthropic' },
      })).toBe('anthropic');
    });

    it('keeps the source the user picked for that target', () => {
      expect(initialProvider({
        targetProviders: [
          providerWithModel('xd', 'shared-model'),
          providerWithModel('anthropic', 'shared-model', {
            access: { kind: 'subscription', product: 'Claude' },
          }),
        ],
        model: 'shared-model',
        rememberedProviderId: 'xd',
      })).toBe('xd');
    });

    it('does not prefer an automatically seeded remembered source', () => {
      expect(initialProvider({
        targetProviders: [
          providerWithModel('xd', 'shared-model'),
          providerWithModel('anthropic', 'shared-model', {
            access: { kind: 'subscription', product: 'Claude' },
          }),
        ],
        model: 'shared-model',
        rememberedProviderId: 'xd',
        rememberedChosenByUser: false,
      })).toBe('anthropic');
    });

    it('skips a discovery-failed subscription when no source is pinned', () => {
      const failed = providerWithModel('anthropic', 'shared-model', {
        access: { kind: 'subscription', product: 'Claude' },
      });
      failed.modelDiscoveryFailure = { kind: 'unauthorized', at: '2026-11-12T00:00:00Z' };
      expect(initialProvider({
        targetProviders: [failed, providerWithModel('xd', 'shared-model')],
        model: 'shared-model',
      })).toBe('xd');
    });

    it('keeps the explicitly chosen source in the candidate list', () => {
      const failed = providerWithModel('anthropic', 'shared-model', {
        access: { kind: 'subscription', product: 'Claude' },
      });
      failed.modelDiscoveryFailure = { kind: 'unauthorized', at: '2026-11-12T00:00:00Z' };
      const targetProviders = [failed, providerWithModel('xd', 'shared-model')];
      const pinned: string[] = [];
      initialProvider({
        targetProviders,
        model: 'shared-model',
        pinnedProviderId: 'anthropic',
        onCandidates: (ids) => pinned.push(...ids),
      });
      expect(pinned).toContain('anthropic');
      const unpinned: string[] = [];
      initialProvider({
        targetProviders,
        model: 'shared-model',
        onCandidates: (ids) => unpinned.push(...ids),
      });
      expect(unpinned).not.toContain('anthropic');
    });
  });

describe('the target model must be selectable on that target', () => {
  it('falls back to another target model when the target retired it', () => {
    const result = calibrate({
      targetProviders: [
        providerWithModel('shared-source', 'shared-model', { retired: true }),
        providerWithModel('other-source', 'other-model'),
      ],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'local-model',
      rememberedModel: 'shared-model',
    });
    expect(result.model).toBe('other-model');
  });

  it('falls back to another target model when the target hid it', () => {
    const result = calibrate({
      targetProviders: [
        providerWithModel('shared-source', 'shared-model'),
        providerWithModel('other-source', 'other-model'),
      ],
      localProviders: [providerWithModel('local-source', 'local-model')],
      draftModel: 'local-model',
      rememberedModel: 'shared-model',
      modelVisibilityOverrides: { 'pi:shared-source:shared-model': false },
    });
    expect(result.model).toBe('other-model');
  });
});
});

describe('new task model falls back when the seeded model is empty', () => {
  function initialModel(options: {
    deviceLinkInitial: { model: string; effort: Effort | null } | null;
    targetEfforts?: Effort[];
    localEffort?: Effort | null;
    rememberedEffort?: Effort;
    pinnedProviderId?: string | null;
    providers?: ProviderView[];
  }): { model: string; effort: Effort | null } {
    const agentCatalogProviders = options.providers ?? [
      providerWithEfforts(
        'shared-source',
        ['shared-model', 'seeded-model'],
        options.targetEfforts ?? ['medium'],
      ),
    ];
    const targetSelectableProviders = selectableProviders(agentCatalogProviders);
    const seeded = compile<() => { model: string; effort: Effort | null } | null>(
      'draftSeedSelection',
      (node) =>
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === 'draftSeedSelection' &&
        node.initializer &&
        ts.isCallExpression(node.initializer)
          ? node.initializer.arguments[0]
          : undefined,
      {
        usesDeviceCatalog: true,
        deviceLinkInitial: options.deviceLinkInitial,
        agentCatalogProviders,
        targetSelectableProviders,
        capabilityAgentKind: 'pi',
        chatEligibleSourcesForModel,
        filterHealthyDraftProviders,
        resolveDraftProviderForModel,
        explicitDraftProviderId: options.pinnedProviderId ?? null,
        deviceProvidersLoading: false,
        deviceProvidersUnsupported: false,
      },
    )();
    const effort = compile<() => Effort | null>(
      'draftInitialEffort',
      (node) =>
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === 'draftInitialEffort' &&
        node.initializer &&
        ts.isCallExpression(node.initializer)
          ? node.initializer.arguments[0]
          : undefined,
      {
        draftSeedSelection: seeded,
        usesDeviceCatalog: true,
        draftInitialModel: seeded?.model ?? 'shared-model',
        calibratedDraftModel: 'shared-model',
        localDraftEffort: options.localEffort ?? 'medium',
        agentCatalogProviders,
        targetSelectableProviders,
        capabilityAgentKind: 'pi',
        effectiveAgentDeviceId: 'share:abc',
        deviceDraftDefaults: null,
        chatInitialProviderId: 'shared-source',
        recallAgentDeviceSelection: () =>
          options.rememberedEffort ? { model: 'shared-model', effort: options.rememberedEffort } : null,
        getModel,
        reconcileInvocationEffort,
      },
    )();
    return { model: seeded?.model ?? 'shared-model', effort };
  }

  function providerWithEfforts(id: string, modelIds: string[], efforts: Effort[]): ProviderView {
    return {
      id, name: id, source: 'user', connected: true,
      agents: ['pi'], auth: { method: 'none' },
      routing: { pi: { upstream: 'https://provider.invalid', authStrategy: 'none' } },
      models: { pi: modelIds.map((modelId) => ({
        id: modelId, name: modelId, contextWindow: 200_000,
        efforts, defaultEffort: efforts[0] ?? null, effortsUnknown: false,
      })) },
    };
  }

  it('shows the saved host selection on the first render and waits for unknown defaults', () => {
    const preview = (ready: boolean) => callback<() => DeviceLinkDraftSelection | null>('deviceLinkInitial', {
      usesDeviceCatalog: true, dlSel: null, deviceDraftDefaultsReady: ready, catalogDeviceId: 'target-device',
      capabilities: { availableModels: ['first', 'saved'].map(id => ({
        id, displayName: id, efforts: [], defaultEffort: null,
      })), permissionModes: [], effortLevels: [] },
      capabilityAgentKind: 'codex', agentCatalogProviders: [], resolveDeviceLinkDraftDefaults,
      deviceDraftDefaults: { model: 'saved', modelChosenByUser: true },
    })();
    expect(preview(false)).toBeNull();
    expect(preview(true)?.model).toBe('saved');
  });

  it('uses the seeded model when the catalog offers one', () => {
    expect(initialModel({ deviceLinkInitial: { model: 'seeded-model', effort: 'high' } }))
      .toEqual({ model: 'seeded-model', effort: 'medium' });
  });

  it('drops a seeded model the target catalog cannot route', () => {
    expect(initialModel({ deviceLinkInitial: { model: 'flat-only-model', effort: 'high' } }))
      .toEqual({ model: 'shared-model', effort: 'medium' });
  });

  it('uses the calibrated model when the seeded model is empty', () => {
    expect(initialModel({ deviceLinkInitial: { model: '', effort: null } }))
      .toEqual({ model: 'shared-model', effort: 'medium' });
  });

  it('drops a seeded model only a discovery-failed source still offers', () => {
    const failed = providerWithEfforts('stale-source', ['seeded-model'], ['high']);
    failed.modelDiscoveryFailure = { kind: 'unauthorized', at: '2026-11-12T00:00:00Z' };
    const healthy = providerWithEfforts('healthy-source', ['shared-model'], ['medium']);
    expect(initialModel({
      deviceLinkInitial: { model: 'seeded-model', effort: 'high' },
      providers: [failed, healthy],
    })).toEqual({ model: 'shared-model', effort: 'medium' });
  });

  it('keeps a seeded model when every source failed discovery', () => {
    const failed = providerWithEfforts('stale-source', ['seeded-model'], ['high']);
    failed.modelDiscoveryFailure = { kind: 'unauthorized', at: '2026-11-12T00:00:00Z' };
    expect(initialModel({
      deviceLinkInitial: { model: 'seeded-model', effort: 'high' },
      providers: [failed],
    })).toEqual({ model: 'seeded-model', effort: 'high' });
  });

  it('keeps the seed when the explicitly chosen source failed discovery', () => {
    const failed = providerWithEfforts('stale-source', ['seeded-model'], ['high']);
    failed.modelDiscoveryFailure = { kind: 'unauthorized', at: '2026-11-12T00:00:00Z' };
    const healthy = providerWithEfforts('healthy-source', ['shared-model'], ['medium']);
    expect(initialModel({
      deviceLinkInitial: { model: 'seeded-model', effort: 'high' },
      providers: [failed, healthy],
      pinnedProviderId: 'stale-source',
    })).toEqual({ model: 'seeded-model', effort: 'high' });
  });

  it('keeps the seed when the explicitly chosen source is offline', () => {
    const offline = { ...providerWithEfforts('chosen', ['seeded-model'], ['high']), connected: false };
    const healthy = providerWithEfforts('healthy-source', ['shared-model'], ['medium']);
    expect(initialModel({
      deviceLinkInitial: { model: 'seeded-model', effort: 'high' },
      providers: [offline, healthy],
      pinnedProviderId: 'chosen',
    })).toEqual({ model: 'seeded-model', effort: 'high' });
  });

  it('re-resolves the local effort pref against the target model', () => {
    expect(initialModel({
      deviceLinkInitial: { model: '', effort: null },
      targetEfforts: ['low', 'medium'],
      localEffort: 'high',
    })).toEqual({ model: 'shared-model', effort: 'low' });
  });

  it('keeps the effort the user picked on that device when the target model supports it', () => {
    expect(initialModel({
      deviceLinkInitial: { model: '', effort: null },
      targetEfforts: ['low', 'medium'],
      localEffort: 'high',
      rememberedEffort: 'medium',
    })).toEqual({ model: 'shared-model', effort: 'medium' });
  });
});

describe('agent-device draft permission', () => {
  it('uses the capability-aligned device-link selection before the raw remote permission', () => {
    const value = compile<string>(
      'chatInitialPermissionMode',
      (node) => ts.isVariableDeclaration(node) && node.name.getText(source) === 'chatInitialPermissionMode'
        ? node.initializer
        : undefined,
      {
        isDeviceLinkDraft: true,
        draft: { vendor: 'codex' },
        remoteDraftPermissionForDevice: null,
        remoteFixedPermission: null,
        effectiveAgentDeviceId: 'agent-1',
        remoteDraftState: { value: { permissionMode: 'ask' } },
        deviceLinkInitial: { permissionMode: 'bypassPermissions' },
        chatPrefs: { permissionMode: 'ask' },
        capabilities: {
          permissionModes: [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }],
        },
        resolveBuiltinVendorPermissionMode: taskDraft.resolveBuiltinVendorPermissionMode,
      },
    );
    expect(value).toBe('bypassPermissions');
  });
});

describe('the source follows the final model', () => {
  function sourceProvider(id: string, modelId: string): ProviderView {
    return {
      id, name: id, source: 'user', connected: true,
      agents: ['pi'], auth: { method: 'none' },
      routing: { pi: { upstream: 'https://provider.invalid', authStrategy: 'none' } },
      models: { pi: [{
        id: modelId, name: modelId, contextWindow: 200_000,
        efforts: ['medium'], defaultEffort: 'medium', effortsUnknown: false,
      }] },
    };
  }

  it('keeps the seeded source only when it offers the final model', () => {
    const providers = [sourceProvider('good', 'shared-model'), sourceProvider('stale', 'other-model')];
    const pick = callback<() => string | null>('chatInitialProviderId', {
      usesDeviceCatalog: true,
      localProviderIdForDraft: null,
      deviceLinkInitial: { providerId: 'stale' },
      explicitDraftProviderId: 'stale',
      draftInitialModel: 'shared-model',
      agentCatalogProviders: providers,
      targetSelectableProviders: selectableProviders(providers),
      capabilityAgentKind: 'pi',
      draftInitialProviderId: 'good',
      resolveDraftProviderForModel,
      effectiveSourceIdForModel,
    });
    expect(pick()).toBe('good');
  });

  it('keeps an explicitly chosen source the catalog cannot vouch against', () => {
    const pickFromEmptyCatalog = callback<() => string | null>('chatInitialProviderId', {
      usesDeviceCatalog: true,
      localProviderIdForDraft: null,
      deviceLinkInitial: { providerId: 'chosen' },
      explicitDraftProviderId: 'chosen',
      draftInitialModel: 'shared-model',
      agentCatalogProviders: [],
      targetSelectableProviders: selectableProviders([]),
      capabilityAgentKind: 'pi',
      draftInitialProviderId: 'other',
      resolveDraftProviderForModel,
      effectiveSourceIdForModel,
    });
    expect(pickFromEmptyCatalog()).toBe('chosen');

    const offline = { ...sourceProvider('chosen', 'shared-model'), connected: false };
    const pickFromOfflineCatalog = callback<() => string | null>('chatInitialProviderId', {
      usesDeviceCatalog: true,
      localProviderIdForDraft: null,
      deviceLinkInitial: { providerId: 'chosen' },
      explicitDraftProviderId: 'chosen',
      draftInitialModel: 'shared-model',
      agentCatalogProviders: [offline, sourceProvider('other', 'shared-model')],
      targetSelectableProviders: selectableProviders([offline, sourceProvider('other', 'shared-model')]),
      capabilityAgentKind: 'pi',
      draftInitialProviderId: 'other',
      resolveDraftProviderForModel,
      effectiveSourceIdForModel,
    });
    expect(pickFromOfflineCatalog()).toBe('chosen');
  });

  it('yields an automatically seeded source to a healthy source', () => {
    const auto = { ...sourceProvider('auto', 'shared-model'), connected: false };
    const healthy = sourceProvider('good', 'shared-model');
    const pick = callback<() => string | null>('chatInitialProviderId', {
      usesDeviceCatalog: true,
      localProviderIdForDraft: null,
      deviceLinkInitial: { providerId: 'auto' },
      explicitDraftProviderId: null,
      draftInitialModel: 'shared-model',
      agentCatalogProviders: [auto, healthy],
      targetSelectableProviders: selectableProviders([auto, healthy]),
      capabilityAgentKind: 'pi',
      draftInitialProviderId: 'good',
      resolveDraftProviderForModel,
      effectiveSourceIdForModel,
    });
    expect(pick()).toBe('good');
  });

  it('derives Fast from the final model and source', () => {
    const providers = [sourceProvider('good', 'shared-model'), sourceProvider('stale', 'other-model')];
    const resolveFastSupportedSpy = vi.fn(() => true);
    const supportsFast = callback<() => boolean>('supportsFastMode', {
      usesDeviceCatalog: true,
      dlSel: { providerId: 'stale', model: 'other-model' },
      agentCatalogProviders: providers,
      targetSelectableProviders: selectableProviders(providers),
      draftInitialModel: 'shared-model',
      draftInitialProviderId: 'good',
      draftInitialFastMode: false,
      effectiveSourceId: null,
      calibratedDraftModel: 'shared-model',
      catalogDeviceId: 'device-1',
      deviceProviders: providers,
      draftLocalProviders: [],
      capabilities: null,
      capabilityAgentKind: 'pi',
      resolveDraftFastProviderId,
      resolveFastSupported: resolveFastSupportedSpy,
    });
    expect(supportsFast()).toBe(true);
    expect(resolveFastSupportedSpy).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'good', modelId: 'shared-model' }),
    );
  });

  it('clears an ultrafast preset the final source cannot run', () => {
    const codexFast = {
      id: 'good', name: 'good', source: 'user', connected: true,
      agents: ['codex'], auth: { method: 'none' },
      routing: { codex: { upstream: 'https://provider.invalid', authStrategy: 'none' } },
      models: { codex: [{
        id: 'shared-model', name: 'Shared model', contextWindow: 200_000,
        efforts: ['high'], defaultEffort: 'high', effortsUnknown: false,
        supportsFastMode: true,
      }] },
    } as ProviderView;
    const capabilities = {
      hasFastMode: true,
      availableModels: [{
        id: 'shared-model', displayName: 'Shared model', contextWindow: 200_000,
        efforts: ['high'], defaultEffort: 'high', supportsFastMode: true,
      }],
      effortLevels: [{ id: 'high', displayName: 'High' }],
      permissionModes: [{ id: 'default', displayName: 'Default' }],
    };
    const compileSupports = (fastMode: boolean | 'ultrafast') =>
      callback<() => boolean>('supportsFastMode', {
        usesDeviceCatalog: true,
        dlSel: { providerId: 'good', model: 'shared-model' },
        agentCatalogProviders: [codexFast],
        targetSelectableProviders: [codexFast],
        draftInitialModel: 'shared-model',
        draftInitialProviderId: 'good',
        draftInitialFastMode: fastMode,
        effectiveSourceId: null,
        calibratedDraftModel: 'shared-model',
        catalogDeviceId: 'device-1',
        deviceProviders: [codexFast],
        draftLocalProviders: [],
        capabilities,
        capabilityAgentKind: 'codex',
        resolveDraftFastProviderId,
        resolveFastSupported,
      })();
    expect(compileSupports('ultrafast')).toBe(false);
    expect(compileSupports(false)).toBe(true);
  });
});

describe('the explicit source is the user\'s own choice', () => {
  function explicitPin(bindings: {
    touched?: boolean;
    dlSel?: { providerId: string | null } | null;
    snapshot?: RemoteDraftDefaults | null;
  }): string | null {
    return callback<() => string | null>('explicitDraftProviderId', {
      dlExplicitChoiceRef: { current: bindings.touched ?? false },
      dlSel: bindings.dlSel ?? null,
      deviceDraftDefaults: bindings.snapshot ?? null,
    })();
  }

  it('keeps the live selection the user just made', () => {
    expect(explicitPin({
      touched: true,
      dlSel: { providerId: 'just-chosen' },
      snapshot: { model: 'shared-model', providerId: 'snapshot', modelChosenByUser: true },
    })).toBe('just-chosen');
  });

  it('does not pin an automatically seeded provider', () => {
    expect(explicitPin({
      snapshot: { model: 'shared-model', providerId: 'auto', modelChosenByUser: false },
    })).toBeNull();
  });

  it('pins the provider the remote says the user chose', () => {
    expect(explicitPin({
      snapshot: { model: 'shared-model', providerId: 'chosen', modelChosenByUser: true },
    })).toBe('chosen');
  });

  it('keeps an old host\'s snapshot provider', () => {
    expect(explicitPin({
      snapshot: { model: 'shared-model', providerId: 'legacy' },
    })).toBe('legacy');
  });
});

describe('the agent-device memory records the choice marker honestly', () => {
  function rememberFlag(explicitChoice: boolean): boolean | undefined {
    const spy = vi.fn();
    effect('rememberAgentDeviceSelection(', {
      isAgentDeviceDraft: true,
      effectiveAgentDeviceId: 'dev-1',
      capabilityAgentKind: 'pi',
      dlSel: { model: 'shared-model', providerId: 'seeded', effort: null, fastMode: false },
      dlExplicitChoiceRef: { current: explicitChoice },
      rememberAgentDeviceSelection: spy,
    })();
    expect(spy).toHaveBeenCalledTimes(1);
    return spy.mock.calls[0]?.[3];
  }

  it('marks an untouched automatic seed as not user-chosen', () => {
    expect(rememberFlag(false)).toBe(false);
  });

  it('marks a selection the user just made as user-chosen', () => {
    expect(rememberFlag(true)).toBe(true);
  });
});

describe('the Fast value follows the final model', () => {
  function fastOf(bindings: {
    deviceLinkInitial: { model: string; fastMode: boolean | 'ultrafast' } | null;
    draftInitialModel: string;
    deviceDraftDefaults?: RemoteDraftDefaults | null;
    chatInitialProviderId?: string | null;
  }): boolean | 'ultrafast' {
    return compile<() => boolean | 'ultrafast'>(
      'draftInitialFastMode',
      (node) =>
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === 'draftInitialFastMode' &&
        node.initializer &&
        ts.isCallExpression(node.initializer)
          ? node.initializer.arguments[0]
          : undefined,
      {
        usesDeviceCatalog: true,
        deviceLinkInitial: bindings.deviceLinkInitial,
        draftInitialModel: bindings.draftInitialModel,
        effectiveAgentDeviceId: null,
        capabilityAgentKind: 'pi',
        deviceDraftDefaults: bindings.deviceDraftDefaults ?? null,
        chatInitialProviderId: bindings.chatInitialProviderId ?? null,
        recallAgentDeviceSelection: () => null,
      },
    )();
  }

  it('re-resolves Fast when the calibration replaced the seed model', () => {
    expect(fastOf({
      deviceLinkInitial: { model: 'seeded-model', fastMode: true },
      draftInitialModel: 'shared-model',
      deviceDraftDefaults: { model: 'seeded-model', fastMode: true },
    })).toBe(false);
  });

  it('takes the Fast the controlled device remembers for the final model', () => {
    expect(fastOf({
      deviceLinkInitial: { model: 'seeded-model', fastMode: false },
      draftInitialModel: 'shared-model',
      deviceDraftDefaults: {
        model: 'seeded-model',
        fastMode: false,
        providerModelMemory: {
          'pi:*': { effortByModel: {}, fastByModel: { 'shared-model': true } },
        },
      },
    })).toBe(true);
  });

  it('keeps the Fast the user toggled on the displayed model', () => {
    expect(fastOf({
      deviceLinkInitial: { model: 'shared-model', fastMode: true },
      draftInitialModel: 'shared-model',
      deviceDraftDefaults: { model: 'shared-model', fastMode: false },
    })).toBe(true);
  });
});

describe('the effort follows the final provider and model', () => {
  function effortOf(bindings: {
    agentCatalogProviders: ProviderView[];
    chatInitialProviderId: string | null;
    calibratedDraftModel?: string;
    draftSeedSelection?: { model: string; effort: Effort | null } | null;
    localDraftEffort?: Effort | null;
    recallAgentDeviceSelection?: () => unknown;
    deviceDraftDefaults?: unknown;
    effectiveAgentDeviceId?: string | null;
  }): Effort | null {
    const calibratedDraftModel = bindings.calibratedDraftModel ?? 'shared-model';
    const draftSeedSelection = bindings.draftSeedSelection === undefined
      ? null
      : bindings.draftSeedSelection;
    return callback<() => Effort | null>('draftInitialEffort', {
      draftSeedSelection,
      usesDeviceCatalog: true,
      calibratedDraftModel,
      draftInitialModel: draftSeedSelection?.model ?? calibratedDraftModel,
      localDraftEffort: bindings.localDraftEffort ?? 'medium',
      agentCatalogProviders: bindings.agentCatalogProviders,
      targetSelectableProviders: selectableProviders(bindings.agentCatalogProviders),
      capabilityAgentKind: 'pi',
      effectiveAgentDeviceId: bindings.effectiveAgentDeviceId === undefined ? 'share:abc' : bindings.effectiveAgentDeviceId,
      deviceDraftDefaults: bindings.deviceDraftDefaults ?? null,
      chatInitialProviderId: bindings.chatInitialProviderId,
      recallAgentDeviceSelection: bindings.recallAgentDeviceSelection ?? (() => null),
      getModel,
      reconcileInvocationEffort,
    })();
  }

  it('resolves the effort from the selected provider, not the first catalog copy', () => {
    const providers = [provider('first', []), provider('chosen', ['low', 'high'])];
    expect(effortOf({
      agentCatalogProviders: providers,
      chatInitialProviderId: 'chosen',
      localDraftEffort: 'low',
    })).toBe('low');
  });

  it('does not carry the effort of another model into the fallback model', () => {
    const providers = [provider('chosen', ['low', 'high'])];
    const effort = effortOf({
      agentCatalogProviders: providers,
      chatInitialProviderId: 'chosen',
      recallAgentDeviceSelection: () => ({
        model: 'other-model',
        effort: 'low',
        providerModelMemory: { 'pi:chosen': { effortByModel: { 'shared-model': 'high' } } },
      }),
    });
    expect(effort).toBe('high');
  });

  it('resolves the fallback effort from the controlled-device snapshot for an ordinary draft', () => {
    const providers = [provider('chosen', ['low', 'high'])];
    const effort = effortOf({
      agentCatalogProviders: providers,
      chatInitialProviderId: 'chosen',
      effectiveAgentDeviceId: null,
      deviceDraftDefaults: {
        model: 'other-model',
        effort: 'low',
        providerModelMemory: { 'pi:chosen': { effortByModel: { 'shared-model': 'high' } } },
      },
      localDraftEffort: 'low',
    });
    expect(effort).toBe('high');
  });

  it('reconciles the seeded effort against the final source effort table', () => {
    const providers = [provider('seed-source', ['high']), provider('final-source', ['low', 'medium'])];
    const effort = effortOf({
      agentCatalogProviders: providers,
      chatInitialProviderId: 'final-source',
      draftSeedSelection: { model: 'shared-model', effort: 'high' },
      localDraftEffort: 'low',
    });
    expect(effort).toBe('medium');
  });

  it('keeps a seeded effort the final source supports', () => {
    const providers = [provider('seed-source', ['high']), provider('final-source', ['low', 'high'])];
    const effort = effortOf({
      agentCatalogProviders: providers,
      chatInitialProviderId: 'final-source',
      draftSeedSelection: { model: 'shared-model', effort: 'high' },
      localDraftEffort: 'low',
    });
    expect(effort).toBe('high');
  });

  it('keeps an explicit no-effort seed on an unknown effort table', () => {
    const legacy = provider('chosen', []);
    const entry = legacy.models.pi?.[0];
    if (entry) delete entry.effortsUnknown;
    const effort = effortOf({
      agentCatalogProviders: [legacy],
      chatInitialProviderId: 'chosen',
      draftSeedSelection: { model: 'shared-model', effort: null },
      localDraftEffort: 'high',
    });
    expect(effort).toBeNull();
  });

  it('reads the controlled-device global preset slot before the source copy', () => {
    const providers = [provider('chosen', ['low', 'high'])];
    const effort = effortOf({
      agentCatalogProviders: providers,
      chatInitialProviderId: 'chosen',
      effectiveAgentDeviceId: null,
      deviceDraftDefaults: {
        model: 'other-model',
        effort: 'low',
        providerModelMemory: { 'pi:*': { effortByModel: { 'shared-model': 'high' } } },
      },
      localDraftEffort: 'low',
    });
    expect(effort).toBe('high');
  });
});

describe('the remote draft holder follows the displayed model', () => {
  const staleHolder: DeviceLinkDraftSelection = {
    model: 'shared-model', providerId: 'source', effort: 'high', fastMode: false,
  };
  function pushBindings() {
    const invoke = vi.fn<
      (deviceId: string, channel: string, payload: unknown[]) => Promise<undefined>
    >(async () => undefined);
    return {
      isDeviceLinkDraft: true,
      effectiveDeviceLinkDeviceId: 'target-device',
      effectiveAgentDeviceId: undefined,
      capabilityAgentKind: 'pi',
      draftInitialModel: 'other-model',
      dlSel: staleHolder,
      deviceLinkInitial: staleHolder,
      remoteDraftRevisionRef: { current: 0 },
      forgetRemoteDraftDefaults: vi.fn(),
      isCloudDeviceId,
      window: { electronAPI: { deviceLink: { invoke } } },
      invoke,
    };
  }
  function pushPref(bindings: ReturnType<typeof pushBindings>) {
    return callback<
      (
        patch: { effort?: Effort; fast?: boolean | 'ultrafast' },
        target?: { agent: string; providerId: string | null; modelId: string; markModelChoice?: boolean },
      ) => void
    >('pushActiveDraftPref', bindings);
  }

  it.each([
    { returningToTaskComputer: false, resetToRecommended: undefined, explicit: true },
    { returningToTaskComputer: true, resetToRecommended: undefined, explicit: true },
    { returningToTaskComputer: false, resetToRecommended: true, explicit: false },
  ])('sends the picker intent for the chosen model: %o', ({ returningToTaskComputer, resetToRecommended, explicit }) => {
    const bindings = {
      ...pushBindings(),
      effectiveAgentDeviceId: returningToTaskComputer ? 'other-computer' : undefined,
    };
    const select = callback<(selection: unknown) => void>('handleUnifiedDraftSelect', {
      ...bindings, effectiveRemoteHostId: null, localModelIssue: null, localAlternate: null, setAlternateModel: vi.fn(),
      setDraftFavoriteAnchor: vi.fn(), getDraft: () => ({}), switchVendor: vi.fn(),
      setRemoteDraftPluginEngine: vi.fn(), setRemoteDraftModelGroup: vi.fn(), setRemoteDraftPermission: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
      clearPendingLocalWorkdirModelRestore: vi.fn(), rememberLocalWorkdirModelChoice: vi.fn(),
      normalizeDbAgentKind, dbToMakerAgentKind, setDlSel: vi.fn(), patchDraft: vi.fn(),
      catalogDeviceId: 'target-device', usesDeviceCatalog: true,
      dlRuntimeTouchedRef: { current: false }, dlExplicitChoiceRef: { current: false },
      dlSeedKeyRef: { current: null }, dlSeedCapabilitiesRef: { current: null },
      pushActiveDraftPref: callback('pushActiveDraftPref', bindings),
    });
    select({
      vendor: 'codex', providerId: 'new-source', modelId: 'new-model',
      fast: false, favoriteUid: null, agentDevice: null, resetToRecommended,
    });
    expect(bindings.invoke).toHaveBeenCalledWith('target-device', 'maker:apply-new-maker-draft-pref', [{
      agent: 'codex', providerId: 'new-source', modelId: 'new-model', active: true, fast: false,
      markModelChoice: explicit, ...(explicit ? { selectDraftAgent: true, modelGroup: null } : {}),
    }]);
  });

  const cloudDevice = 'cloud-device-0123456789abcdef01234567';
  it.each([
    { deviceId: 'target-device', writes: 0 },
    { deviceId: cloudDevice, writes: 1 },
  ])('writes a model change through to the remote memory only on a managed cloud instance: $deviceId', ({ deviceId, writes }) => {
    const pushActiveDraftPref = vi.fn();
    const handleModelDidChange = compile<(modelId: string) => void>('handleModelDidChange:write-through',
      node => ts.isVariableDeclaration(node) && node.name.getText(source) === 'handleModelDidChange'
        && node.initializer && ts.isCallExpression(node.initializer)
        ? node.initializer.arguments[0]
        : undefined, {
        sshCodexDraftHostId: null, patchSshDraftSelection: vi.fn(), usesDeviceCatalog: true,
        dlRuntimeTouchedRef: { current: false }, dlExplicitChoiceRef: { current: false },
        capabilities: {
          availableModels: [{ id: 'shared-model', displayName: 'Shared model', contextWindow: 200_000,
            efforts: [], defaultEffort: null, effortsUnknown: false }],
          hasFastMode: false, effortLevels: [], permissionModes: [],
        } satisfies AgentCapabilities,
        deviceDraftDefaults: null, capabilityAgentKind: 'pi', agentCatalogProviders: [],
        isDeviceLinkDraft: true, catalogDeviceId: deviceId, effectiveDeviceLinkDeviceId: deviceId,
        resolveDeviceLinkDraftDefaults, setDlSel: vi.fn(), pushActiveDraftPref,
        dlSel: staleHolder, deviceLinkInitial: staleHolder, isCloudDeviceId,
        markDefaultTupleCustomized: vi.fn(), patchActiveTuplePrefs: vi.fn(),
        setRemoteDraftPluginEngine: vi.fn(), setRemoteDraftModelGroup: vi.fn(), setRemoteDraftPermission: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
      clearPendingLocalWorkdirModelRestore: vi.fn(), rememberLocalWorkdirModelChoice: vi.fn(), localAlternate: null,
      });
    handleModelDidChange('shared-model');
    expect(pushActiveDraftPref).toHaveBeenCalledTimes(writes);
  });

  it('writes the displayed model to the controlled draft, not the stale seed model', () => {
    const bindings = pushBindings();
    pushPref(bindings)({ effort: 'low' });
    expect(bindings.invoke).toHaveBeenCalledWith(
      'target-device',
      'maker:apply-new-maker-draft-pref',
      [expect.objectContaining({ modelId: 'other-model', effort: 'low', markModelChoice: false })],
    );
  });

  it('does not push the stale model\'s effort onto the displayed model', () => {
    const bindings = pushBindings();
    pushPref(bindings)({ fast: true });
    const payload = (bindings.invoke.mock.calls[0][2] as Record<string, unknown>[])[0];
    expect(payload.modelId).toBe('other-model');
    expect(payload).not.toHaveProperty('effort');
  });

  it('synchronizes the holder to the calibrated tuple', () => {
    const setDlSel = vi.fn();
    effect('dlSel.model === draftInitialModel && dlSel.providerId === chatInitialProviderId', {
      usesDeviceCatalog: true,
      dlSel: staleHolder,
      draftInitialModel: 'other-model',
      chatInitialProviderId: 'other',
      draftInitialEffort: 'medium',
      draftInitialFastMode: false,
      setDlSel,
    })();
    expect(setDlSel).toHaveBeenCalledWith({
      ...staleHolder,
      model: 'other-model',
      providerId: 'other',
      effort: 'medium',
      fastMode: false,
    });
  });

  it('leaves the holder alone while the seed model is still the displayed one', () => {
    const setDlSel = vi.fn();
    effect('dlSel.model === draftInitialModel && dlSel.providerId === chatInitialProviderId', {
      usesDeviceCatalog: true,
      dlSel: staleHolder,
      draftInitialModel: 'shared-model',
      chatInitialProviderId: 'source',
      draftInitialEffort: 'high',
      draftInitialFastMode: false,
      setDlSel,
    })();
    expect(setDlSel).not.toHaveBeenCalled();
  });

  it('synchronizes the holder when only the seed provider lost the model', () => {
    const setDlSel = vi.fn();
    effect('dlSel.model === draftInitialModel && dlSel.providerId === chatInitialProviderId', {
      usesDeviceCatalog: true,
      dlSel: staleHolder,
      draftInitialModel: 'shared-model',
      chatInitialProviderId: 'other',
      draftInitialEffort: 'high',
      draftInitialFastMode: false,
      setDlSel,
    })();
    expect(setDlSel).toHaveBeenCalledWith({
      ...staleHolder,
      model: 'shared-model',
      providerId: 'other',
      effort: 'high',
      fastMode: false,
    });
  });
});

describe('the seeded source is pinned only by an explicit model or source choice', () => {
  function harness() {
    const dlRuntimeTouchedRef = { current: false };
    const dlExplicitChoiceRef = { current: false };
    const dlSel: { model: string; providerId: string | null; effort: Effort; fastMode: boolean } = {
      model: 'shared-model', providerId: 'seeded-source', effort: 'medium', fastMode: false,
    };
    const setDlSel = vi.fn((update: unknown) => {
      const next = typeof update === 'function'
        ? (update as (prev: typeof dlSel) => typeof dlSel)(dlSel)
        : update;
      if (next) Object.assign(dlSel, next);
    });
    const common = {
      localAlternate: null,
      dlRuntimeTouchedRef,
      dlExplicitChoiceRef,
      setDlSel,
      sshCodexDraftHostId: null,
      patchSshDraftSelection: vi.fn(),
      usesDeviceCatalog: true,
      capabilities: null,
      deviceDraftDefaults: null,
      capabilityAgentKind: 'pi',
      agentCatalogProviders: [],
      markDefaultTupleCustomized: vi.fn(),
      patchActiveTuplePrefs: vi.fn(),
      patchActivePrefs: vi.fn(),
      pushActiveDraftPref: vi.fn(),
      activePluginEngine: null,
      dlPluginEngine: null,
      isDeviceLinkDraft: false,
      effectiveDeviceLinkDeviceId: undefined,
      setRemoteDraftPluginEngine: vi.fn(), setRemoteDraftModelGroup: vi.fn(), setRemoteDraftPermission: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
      clearPendingLocalWorkdirModelRestore: vi.fn(), rememberLocalWorkdirModelChoice: vi.fn(),
    };
    const explicitProviderId = () => callback<() => string | null>('explicitDraftProviderId', {
      dlExplicitChoiceRef,
      dlSel,
      deviceDraftDefaults: { providerId: 'seeded-source', modelChosenByUser: false },
    })();
    return { dlRuntimeTouchedRef, dlExplicitChoiceRef, dlSel, common, explicitProviderId };
  }

  it('does not pin the seeded source after a permission-only edit', () => {
    const h = harness();
    const setRemoteDraftPermission = vi.fn();
    callback<(mode: string) => void>('handlePermissionModeDidChange', {
      ...h.common,
      isDeviceLinkDraft: true,
      effectiveDeviceLinkDeviceId: 'dev-1',
      setRemoteDraftPermission,
    })('auto');
    expect(setRemoteDraftPermission).toHaveBeenCalledWith({ deviceId: 'dev-1', permissionMode: 'auto' });
    expect(h.dlRuntimeTouchedRef.current).toBe(true);
    expect(h.dlExplicitChoiceRef.current).toBe(false);
    expect(h.explicitProviderId()).toBeNull();
  });

  it('does not pin the seeded source after an effort-only edit', () => {
    const h = harness();
    callback<(effort: Effort) => void>('handleEffortDidChange', h.common)('low');
    expect(h.dlRuntimeTouchedRef.current).toBe(true);
    expect(h.dlExplicitChoiceRef.current).toBe(false);
    expect(h.explicitProviderId()).toBeNull();
  });

  it('does not pin the seeded source after a Fast-only edit', () => {
    const h = harness();
    callback<(enabled: boolean) => void>('handleFastModeChange', h.common)(true);
    expect(h.dlRuntimeTouchedRef.current).toBe(true);
    expect(h.dlExplicitChoiceRef.current).toBe(false);
    expect(h.explicitProviderId()).toBeNull();
  });

  it('pins the source once the user picks a model explicitly', () => {
    const h = harness();
    callback<(modelId: string) => void>('handleModelDidChange', h.common)('other-model');
    expect(h.dlExplicitChoiceRef.current).toBe(true);
    expect(h.explicitProviderId()).toBe('seeded-source');
  });

  it.each([
    ['handleModelDidChange', 'other-model', { model: 'other-model' }],
    ['handleEffortDidChange', 'low', { effort: 'low' }],
    ['handleProviderDidChange', 'picked-source', { providerId: 'picked-source' }],
  ])('keeps the alternate draft current after %s', (name, value, patch) => {
    const h = harness();
    callback<(value: unknown) => void>(name as string, {
      ...h.common, localAlternate: { agentDevice: { deviceId: 'remote' } },
    })(value);
    expect(h.common.patchActiveTuplePrefs).toHaveBeenCalledWith(patch);
  });

  it('keeps the alternate draft speed current after a remote Fast edit', () => {
    const h = harness();
    const localAlternate = { fast: false, agentDevice: { deviceId: 'remote' } };
    const setAlternateModel = vi.fn();
    callback<(value: boolean) => void>('handleFastModeChange', {
      ...h.common, localAlternate, setAlternateModel,
    })(true);
    expect(setAlternateModel).toHaveBeenCalledWith({ ...localAlternate, fast: true });
  });

  it('pins the source once the user picks a source explicitly', () => {
    const h = harness();
    callback<(providerId: string | null) => void>('handleProviderDidChange', h.common)('picked-source');
    expect(h.dlExplicitChoiceRef.current).toBe(true);
    expect(h.dlSel.providerId).toBe('picked-source');
    expect(h.explicitProviderId()).toBe('picked-source');
  });
});

describe('the seed keeps a restored explicit choice', () => {
  function runSeed(options: {
    deviceDraftDefaults: RemoteDraftDefaults | null;
  }) {
    const dlExplicitChoiceRef = { current: false };
    const dlRuntimeTouchedRef = { current: true };
    const setDlSel = vi.fn();
    const capabilities: AgentCapabilities = {
      availableModels: [{
        id: 'shared-model', displayName: 'Shared model', contextWindow: 200_000,
        efforts: ['medium', 'high'], defaultEffort: 'high', effortsUnknown: false,
      }],
      hasFastMode: false,
      effortLevels: [
        { id: 'medium', displayName: 'Medium' },
        { id: 'high', displayName: 'High' },
      ],
      permissionModes: [{ id: 'default', displayName: 'Default' }],
    };
    defaultsEffect('shouldReseedDeviceLinkDraftDefaults(', {
      usesDeviceCatalog: true,
      catalogDeviceId: 'dev-1',
      capabilityAgentKind: 'pi',
      capabilities,
      capabilitiesLoading: false,
      deviceProvidersLoading: false,
      deviceProvidersUnsupported: false,
      deviceDraftDefaultsReady: true,
      deviceDraftDefaults: options.deviceDraftDefaults,
      isAgentDeviceDraft: true,
      agentCatalogProviders: [provider('source', ['medium', 'high'])],
      shouldReseedDeviceLinkDraftDefaults,
      resolveDeviceLinkDraftDefaults,
      dlSeedKeyRef: { current: null as string | null },
      dlSeedCapabilitiesRef: { current: null as unknown },
      dlSeedDefaultsRef: { current: null as unknown },
      dlSeedProvidersRef: { current: null as unknown },
      deviceProvidersError: null,
      controlledLeadAgentPending: false,
      isCloudDeviceId,
      dlRuntimeTouchedRef,
      dlExplicitChoiceRef,
      setDlSel,
    })();
    return { dlExplicitChoiceRef, dlRuntimeTouchedRef, setDlSel };
  }

  it('keeps the restored explicit choice when switching back to a target', () => {
    const restored = runSeed({
      deviceDraftDefaults: {
        model: 'shared-model', providerId: 'source', effort: 'medium',
        fastMode: false, modelChosenByUser: true,
      },
    });
    expect(restored.dlExplicitChoiceRef.current).toBe(true);
    expect(restored.dlRuntimeTouchedRef.current).toBe(false);
    expect(restored.setDlSel).toHaveBeenCalled();
  });

  it('still records a genuine automatic seed as not user-chosen', () => {
    const seeded = runSeed({
      deviceDraftDefaults: {
        model: 'shared-model', providerId: 'source', effort: 'medium',
        fastMode: false, modelChosenByUser: false,
      },
    });
    expect(seeded.dlExplicitChoiceRef.current).toBe(false);
    expect(seeded.setDlSel).toHaveBeenCalled();
  });

  it('the restored marker survives the seed → remember round-trip', () => {
    const { dlExplicitChoiceRef } = runSeed({
      deviceDraftDefaults: {
        model: 'shared-model', providerId: 'source', effort: 'medium',
        fastMode: false, modelChosenByUser: true,
      },
    });
    const spy = vi.fn();
    effect('rememberAgentDeviceSelection(', {
      isAgentDeviceDraft: true,
      effectiveAgentDeviceId: 'dev-1',
      capabilityAgentKind: 'pi',
      dlSel: { model: 'shared-model', providerId: 'source', effort: 'medium', fastMode: false },
      dlExplicitChoiceRef,
      rememberAgentDeviceSelection: spy,
    })();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[3]).toBe(true);
  });
});

it('applies a replacement for an unavailable saved model only to the current local draft', () => {
  const setAlternateModel = vi.fn();
  const switchVendor = vi.fn();
  const patchVendorPrefs = vi.fn();
  const select = callback<(selection: unknown) => void>('handleUnifiedDraftSelect', {
    localModelIssue: 'engine', localAlternate: null, usesDeviceCatalog: false, isDeviceLinkDraft: false,
    effectiveRemoteHostId: null, setAlternateModel, dataOwnerGeneration: 12, location: { key: 'draft-page' },
    switchVendor, patchVendorPrefs, clearPendingLocalWorkdirModelRestore: vi.fn(), rememberLocalWorkdirModelChoice: vi.fn(),
  });
  select({
    vendor: 'pi', providerId: 'xd', modelId: 'auto', effort: 'high', fast: false, favoriteUid: null,
  });
  expect(setAlternateModel).toHaveBeenCalledWith({
    ownerGeneration: 12, pageKey: 'draft-page', agentDevice: null, vendor: 'pi', prefs: { providerId: 'xd', model: 'auto', effort: 'high' },
    fast: false, favoriteUid: null,
  });
  expect(switchVendor).not.toHaveBeenCalled();
  expect(patchVendorPrefs).not.toHaveBeenCalled();
});

it.each([
  { savedModelIssue: 'model', favoriteUid: null },
  { savedModelIssue: 'source', favoriteUid: 'favorite-1' },
  { savedModelIssue: null, favoriteUid: null },
])('preserves the scope of a Recent pick before selecting another model: %o', ({ savedModelIssue, favoriteUid }) => {
  const setAlternateModel = vi.fn();
  const patchVendorPrefs = vi.fn();
  const rememberLocalWorkdirModelChoice = vi.fn();
  const bindings = {
    effectiveAgentDeviceId: null, effectiveRemoteHostId: null, usesDeviceCatalog: false, isDeviceLinkDraft: false,
    dataOwnerGeneration: 12, location: { key: 'draft-page' }, setAlternateModel, patchVendorPrefs,
    rememberLocalWorkdirModelChoice, clearPendingLocalWorkdirModelRestore: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
    setDraftFavoriteAnchor: vi.fn(), normalizeDbAgentKind, setRemoteDraftPluginEngine: vi.fn(), patchDraft: vi.fn(),
    getDraft: () => ({}), switchVendor: vi.fn(), markDefaultTupleCustomized: vi.fn(), buildBuiltinWorkdirModelChoice: vi.fn(),
  };
  const select = (localAlternate: unknown, localModelIssue: string | null) =>
    callback<(selection: unknown) => void>('handleUnifiedDraftSelect', { ...bindings, localAlternate, localModelIssue });
  const recent = { vendor: 'pi', modelId: 'recent-model', providerId: 'recent-source', effort: 'medium', favoriteUid: null, fast: false };
  select(null, savedModelIssue)({ ...recent, fromRecent: true });
  const alternate = setAlternateModel.mock.lastCall?.[0];
  expect(alternate?.prefs.effort).toBe('medium');
  const next = { ...recent, modelId: 'next-model', providerId: 'next-source', effort: 'high', favoriteUid };
  select(alternate, null)(next);
  if (savedModelIssue) {
    expect(setAlternateModel).toHaveBeenLastCalledWith(expect.objectContaining({
      prefs: { model: next.modelId, providerId: next.providerId, effort: next.effort }, favoriteUid,
    }));
    expect(patchVendorPrefs).not.toHaveBeenCalled();
    expect(rememberLocalWorkdirModelChoice).not.toHaveBeenCalled();
  } else {
    expect(setAlternateModel).toHaveBeenLastCalledWith(null);
    expect(patchVendorPrefs).toHaveBeenLastCalledWith('pi', { model: next.modelId, providerId: next.providerId, effort: next.effort });
    expect(rememberLocalWorkdirModelChoice).toHaveBeenCalledOnce();
  }
});

it('remembers an explicit remote replacement and applies the latest same-device selection', () => {
  const setAlternateModel = vi.fn();
  const switchVendor = vi.fn();
  const patchDraft = vi.fn();
  const setDlSel = vi.fn();
  const dlExplicitChoiceRef = { current: false };
  const dlSeedKeyRef = { current: null };
  const select = callback<(selection: unknown) => void>('handleUnifiedDraftSelect', {
    localModelIssue: null, localAlternate: { agentDevice: { deviceId: 'other-computer' } }, usesDeviceCatalog: true,
    effectiveRemoteHostId: null, setAlternateModel, dataOwnerGeneration: 12, location: { key: 'draft-page' },
    switchVendor, patchDraft, normalizeDbAgentKind, dbToMakerAgentKind,
    forgetRemoteAlternateDraftModel: vi.fn(),
    getDraft: () => ({}), setRemoteDraftPluginEngine: vi.fn(), setDraftFavoriteAnchor: vi.fn(), effectiveAgentDeviceId: undefined,
    clearPendingLocalWorkdirModelRestore: vi.fn(), rememberLocalWorkdirModelChoice: vi.fn(),
    setDlSel, dlExplicitChoiceRef, dlSeedKeyRef, dlRuntimeTouchedRef: { current: false },
    dlSeedCapabilitiesRef: { current: null }, isDeviceLinkDraft: false,
    modelCatalogKey, controlledModelRoute: { catalogHostDeviceId: undefined },
  });
  const agentDevice = { deviceId: 'other-computer', name: 'Other computer' };
  select({ vendor: 'pi', providerId: 'xd', modelId: 'auto', effort: 'high',
    fast: false, favoriteUid: null, agentDevice });
  expect(patchDraft).toHaveBeenCalledWith({
    agentDeviceId: agentDevice.deviceId, agentDeviceName: agentDevice.name,
    remoteModelChoice: { deviceId: agentDevice.deviceId, deviceName: agentDevice.name, vendor: 'pi', model: 'auto', providerId: 'xd', effort: 'high', fastMode: false, sourcePinned: true },
  });
  select({ vendor: 'pi', providerId: 'xd', modelId: 'other-model', effort: 'medium',
    fast: true, favoriteUid: null, agentDevice });
  expect(setDlSel).toHaveBeenLastCalledWith({
    model: 'other-model', providerId: 'xd', effort: 'medium', fastMode: true,
  });
  expect(dlExplicitChoiceRef.current).toBe(true);
  expect(dlSeedKeyRef.current).toBe('other-computer:pi');
  select({ vendor: 'codex', providerId: 'openai', modelId: 'remote-codex', effort: 'high',
    fast: false, favoriteUid: null, agentDevice });
  expect(dlSeedKeyRef.current).toBe('other-computer:codex');
  expect(setDlSel).toHaveBeenLastCalledWith({
    model: 'remote-codex', providerId: 'openai', effort: 'high', fastMode: false,
  });
  select({ vendor: 'codex', providerId: 'openai', modelId: 'local-model', effort: 'high',
    fast: false, favoriteUid: null, agentDevice: null });
  expect(setDlSel).toHaveBeenLastCalledWith(null);
  expect(dlSeedKeyRef.current).toBeNull();
  expect(dlExplicitChoiceRef.current).toBe(false);
  expect(switchVendor).toHaveBeenLastCalledWith('codex', { userSelected: true });
});

it('clears a same-account remote ACP default via production cleanup effect on unpair while keeping offline and share selections', async () => {
  const storeMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (storeMap.has(k) ? storeMap.get(k)! : null),
    setItem: (k: string, v: string) => { storeMap.set(k, v); },
    removeItem: (k: string) => { storeMap.delete(k); },
  };
  vi.stubGlobal('window', { localStorage: storage });
  vi.stubGlobal('localStorage', storage);
  try {
    const ownerGen = await import('@/contexts/dataOwnerGeneration');
    const draftStore = await import('@/state/newMakerDraft');
    const providerMemory = await import('@/state/providerModelMemory');
    const deviceMemory = await import('@/state/agentDeviceModelMemory');
    const mirror = await import('@/state/appDefaultModelMirror');
    const cache = await import('../../../../main/maker-host/newMakerDefaultsCache');
    const { toSelectableDevices } = await import('@/hooks/useControllableDevices');

    ownerGen.setDataOwnerGeneration('acp-cleanup-owner', 1);
    draftStore.setNewMakerDraftOwner('acp-cleanup-owner');
    providerMemory.setProviderModelMemoryOwner('acp-cleanup-owner');
    deviceMemory.setAgentDeviceModelMemoryOwner('acp-cleanup-owner');
    draftStore.patchVendorPrefs('codex', { model: 'luna', providerId: 'openai', effort: 'high' });
    draftStore.switchVendor('codex');

    const localCodex = {
      harness: 'codex' as const,
      providerId: 'openai',
      model: 'luna',
      effort: 'high',
      fastMode: false,
    };
    const remoteAcp = {
      harness: 'acp' as const,
      providerId: 'acp-plugin:gemini:cli',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'peer-b',
    };
    const ownerStamp = { dataOwnerId: 'acp-cleanup-owner', ownerGeneration: 1 };
    const ownerScope = 'owner:acp-cleanup-owner';

    expect(draftStore.applyAppDefaultModelSelection({
      requestId: 'req-acp-1',
      expectedRoute: localCodex,
      route: remoteAcp,
      ownerStamp,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    expect(draftStore.getDraft().agentDeviceId).toBeNull();
    expect(draftStore.getDraft().pluginEngine).toMatchObject({
      providerId: 'acp-plugin:gemini:cli',
      deviceId: 'peer-b',
      modelId: 'gemini-3-pro',
    });

    const runAcpCleanup = (selectableDevices: Array<{ deviceId: string }>, loaded = true) => {
      effect('selected plugin engine computer is no longer selectable', {
        draft: draftStore.getDraft(),
        selectableDevices,
        selectableDevicesLoaded: loaded,
        controlledModelRoute: { catalogHostDeviceId: undefined },
        isProviderShareAgentDeviceId,
        clearUnavailableRemotePluginEngine: draftStore.clearUnavailableRemotePluginEngine,
        log: { warn: vi.fn() },
      })();
    };

    const offlinePeerList = toSelectableDevices([{
      deviceId: 'peer-b',
      name: 'Peer B',
      platform: 'darwin',
      app: 'cindy',
      appVersion: '1.0.0',
      lastSeenAt: '2026-12-01T00:00:00Z',
      busy: false,
      isSelf: false,
      online: false,
      controlEnabled: true,
      remoteControlEnabled: false,
    }]);
    runAcpCleanup(offlinePeerList);
    expect(draftStore.readAppDefaultModelRoute(draftStore.getDraft())).toEqual(remoteAcp);

    const shareAcp = { ...remoteAcp, agentDeviceId: 'share:s1' };
    expect(draftStore.applyAppDefaultModelSelection({
      requestId: 'req-acp-share',
      expectedRoute: remoteAcp,
      route: shareAcp,
      ownerStamp,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    runAcpCleanup([]);
    expect(draftStore.readAppDefaultModelRoute(draftStore.getDraft())).toEqual(shareAcp);

    expect(draftStore.applyAppDefaultModelSelection({
      requestId: 'req-acp-2',
      expectedRoute: shareAcp,
      route: remoteAcp,
      ownerStamp,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    const revokedList = toSelectableDevices([{
      deviceId: 'peer-b',
      name: 'Peer B',
      platform: 'darwin',
      app: 'cindy',
      appVersion: '1.0.0',
      lastSeenAt: '2026-12-01T00:00:00Z',
      busy: false,
      isSelf: false,
      online: true,
      controlEnabled: true,
      remoteControlEnabled: false,
    }]);
    runAcpCleanup(revokedList);

    expect(draftStore.getDraft().pluginEngine).toBeNull();
    expect(draftStore.getDraft().vendor).toBe('codex');
    expect(draftStore.readAppDefaultModelRoute(draftStore.getDraft())).toEqual(localCodex);

    const mirrored = mirror.buildNewMakerDraftMirrorPayload({ ownerStamp });
    expect(mirrored).not.toBeNull();
    cache.syncNewMakerDraftCache(mirrored!.payload, ownerStamp, ownerScope, false);
    expect(cache.getSelectedAppDefaultRoute(ownerScope)).toEqual(localCodex);
    expect(cache.getSelectedNewMakerRoute(ownerScope)).toEqual(localCodex);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('preserves a newer remote ACP selection saved in another window when a stale window runs its cleanup effect', async () => {
  const storeMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (storeMap.has(k) ? storeMap.get(k)! : null),
    setItem: (k: string, v: string) => { storeMap.set(k, v); },
    removeItem: (k: string) => { storeMap.delete(k); },
  };
  vi.stubGlobal('window', { localStorage: storage });
  vi.stubGlobal('localStorage', storage);
  try {
    const ownerId = 'acp-two-window-owner';
    const ownerStamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
    const localCodex = {
      harness: 'codex' as const,
      providerId: 'openai',
      model: 'luna',
      effort: 'high',
      fastMode: false,
    };
    const remoteAcpOnB = {
      harness: 'acp' as const,
      providerId: 'acp-plugin:gemini:cli',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'peer-b',
    };
    const remoteAcpOnC = {
      harness: 'acp' as const,
      providerId: 'acp-plugin:gemini:cli',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'peer-c',
    };

    // reset-modules: two independent renderer windows own separate newMakerDraft module instances sharing localStorage.
    vi.resetModules();
    const ownerGenA = await import('@/contexts/dataOwnerGeneration');
    const windowA = await import('@/state/newMakerDraft');
    ownerGenA.setDataOwnerGeneration(ownerId, 1);
    windowA.setNewMakerDraftOwner(ownerId);
    windowA.patchVendorPrefs('codex', { model: 'luna', providerId: 'openai', effort: 'high' });
    windowA.switchVendor('codex');
    expect(windowA.applyAppDefaultModelSelection({
      requestId: 'req-win-a-b',
      expectedRoute: localCodex,
      route: remoteAcpOnB,
      ownerStamp,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    const staleDraftInWindowA = windowA.getDraft();
    expect(staleDraftInWindowA.pluginEngine?.deviceId).toBe('peer-b');

    // reset-modules: isolate Window C's in-memory newMakerDraft store from Window A.
    vi.resetModules();
    const ownerGenC = await import('@/contexts/dataOwnerGeneration');
    const windowC = await import('@/state/newMakerDraft');
    ownerGenC.setDataOwnerGeneration(ownerId, 1);
    windowC.setNewMakerDraftOwner(ownerId);
    expect(windowC.applyAppDefaultModelSelection({
      requestId: 'req-win-c-c',
      expectedRoute: remoteAcpOnB,
      route: remoteAcpOnC,
      ownerStamp,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    expect(windowC.readAppDefaultModelRoute(windowC.getDraft())).toEqual(remoteAcpOnC);

    effect('selected plugin engine computer is no longer selectable', {
      draft: staleDraftInWindowA,
      selectableDevices: [{ deviceId: 'peer-c' }],
      selectableDevicesLoaded: true,
      controlledModelRoute: { catalogHostDeviceId: undefined },
      isProviderShareAgentDeviceId,
      clearUnavailableRemotePluginEngine: windowA.clearUnavailableRemotePluginEngine,
      log: { warn: vi.fn() },
    })();

    expect(windowA.getDraft().pluginEngine?.deviceId).toBe('peer-c');
    expect(windowA.readAppDefaultModelRoute(windowA.getDraft())).toEqual(remoteAcpOnC);
    const persisted = JSON.parse(storeMap.get(`${windowA.__STORAGE_KEY}:${encodeURIComponent(ownerId)}`) ?? '{}');
    expect(persisted.pluginEngine?.deviceId).toBe('peer-c');

    // reset-modules: verify persisted storage truth on reload after Window A's stale effect ran.
    vi.resetModules();
    const fresh = await import('@/state/newMakerDraft');
    fresh.setNewMakerDraftOwner(ownerId);
    expect(fresh.readAppDefaultModelRoute(fresh.getDraft())).toEqual(remoteAcpOnC);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('preserves a newer remote built-in selection saved in another window when a stale window runs its removal effect', async () => {
  const storeMap = new Map<string, string>();
  const fakeWindow = {
    localStorage: {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storeMap.set(k, v); },
      removeItem: (k: string) => { storeMap.delete(k); },
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('window', fakeWindow);
  try {
    const ownerId = 'owner-stale-remote-builtin';
    const ownerStamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
    const remoteBuiltinOnA = {
      harness: 'claude' as const,
      providerId: 'openai',
      model: 'claude-sonnet-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'computer-a',
    };
    const remoteBuiltinOnB = {
      harness: 'claude' as const,
      providerId: 'openai',
      model: 'claude-sonnet-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'computer-b',
    };

    // reset-modules: simulate Window 1 with an isolated in-memory newMakerDraft store holding computer A.
    vi.resetModules();
    const ownerGen1 = await import('@/contexts/dataOwnerGeneration');
    const window1 = await import('@/state/newMakerDraft');
    ownerGen1.setDataOwnerGeneration(ownerId, 1);
    window1.setNewMakerDraftOwner(ownerId);
    expect(window1.applyAppDefaultModelSelection({
      requestId: 'req-win1-a',
      expectedRoute: window1.readAppDefaultModelRoute(window1.getDraft()),
      route: remoteBuiltinOnA,
      deviceName: 'Computer A',
      ownerStamp,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    const staleAgentDeviceInWindow1 = window1.getDraft().agentDeviceId;
    expect(staleAgentDeviceInWindow1).toBe('computer-a');

    // reset-modules: isolate Window 2's in-memory newMakerDraft store from Window 1.
    vi.resetModules();
    const ownerGen2 = await import('@/contexts/dataOwnerGeneration');
    const window2 = await import('@/state/newMakerDraft');
    ownerGen2.setDataOwnerGeneration(ownerId, 1);
    window2.setNewMakerDraftOwner(ownerId);
    expect(window2.applyAppDefaultModelSelection({
      requestId: 'req-win2-b',
      expectedRoute: remoteBuiltinOnA,
      route: remoteBuiltinOnB,
      deviceName: 'Computer B',
      ownerStamp,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    expect(window2.readAppDefaultModelRoute(window2.getDraft())).toEqual(remoteBuiltinOnB);

    effect('selected agent computer is no longer selectable', {
      effectiveAgentDeviceId: staleAgentDeviceInWindow1,
      selectableDevices: [{ deviceId: 'computer-b' }],
      selectableDevicesLoaded: true,
      controlledModelRoute: { catalogHostDeviceId: undefined },
      isProviderShareAgentDeviceId,
      localAlternate: null,
      clearUnavailableRemoteAgentDevice: window1.clearUnavailableRemoteAgentDevice,
      log: { warn: vi.fn() },
    })();

    expect(window1.getDraft().agentDeviceId).toBe('computer-b');
    expect(window1.getDraft().remoteModelChoice?.deviceId).toBe('computer-b');
    expect(window1.readAppDefaultModelRoute(window1.getDraft())).toEqual(remoteBuiltinOnB);
    const persisted = JSON.parse(storeMap.get(`${window1.__STORAGE_KEY}:${encodeURIComponent(ownerId)}`) ?? '{}');
    expect(persisted.remoteModelChoice?.deviceId).toBe('computer-b');

    // reset-modules: verify persisted storage truth on reload after Window 1's stale effect ran.
    vi.resetModules();
    const fresh = await import('@/state/newMakerDraft');
    fresh.setNewMakerDraftOwner(ownerId);
    expect(fresh.readAppDefaultModelRoute(fresh.getDraft())).toEqual(remoteBuiltinOnB);
  } finally {
    vi.unstubAllGlobals();
  }
});
