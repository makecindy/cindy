import { transferableAbortController } from 'node:util';
import { createMemoryRouter, MemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { readLocalWorkerCreationSelection } from '../../../state/workerCreationPrefs';
import { dataOwnerStorageKey } from '../../../../main/dataOwnerPath';
import { admitDispatchedPluginEngineTarget } from '../../../../main/maker-ipc/pluginEngineSessionAdmission';
// @vitest-environment jsdom
import { reconcileTeamRoleSources, rememberTeamRoleEdit, teamRoleDraftDefaults } from '../workerTeamRoleSettings';
import { WorkerProjectField, shareWorkerProjectContext, useWorkerProjectSelection } from '../WorkerProjectField';
import { installRepositoryTrustPrompt } from '@/lib/repositoryTrust';
import { trustRepository } from '@/lib/__tests__/repositoryTrustFixture';
import { getNewTaskTeamMembersToRecheck, hasWorkerPermissionSnapshot } from '../newTaskTeamDraft';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES, type WorkerProjectContext } from '../../../../shared/orca-worker-project';
import { resolveDefaultOrcaWorkerPermissionMode, type OrcaWorkerPermissionMode } from '../../../../shared/orca-worker-permission-mode';

import { sessionsStore } from '@/lib/sessionsStore';
import type { Session } from '@/lib/ccAgent.types';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { clearDraft, clearDraftAndNotify, discardDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { resolveRemoteFirstTeamDevice } from '../collabEntryPolicy';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { toast } from '@/lib/toast';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import type { WorktreeMeta } from '@/lib/worktree.types';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { beginLocalCapabilitiesRefresh, commitLocalCapabilitiesSnapshot } from '@/hooks/useAgentCapabilities';
import { createMemoryOrcaSavedTeamsIpc } from '../../../../test/orcaSavedTeamsMemory';
import * as orcaTeamFavorites from '@/state/orcaTeamFavorites';
import { listOrcaTeamFavorites, saveOrcaTeamFavorite, type OrcaTeamFavoriteMember } from '@/state/orcaTeamFavorites';
import { ensureBotProfilesLoaded } from '@/features/bots/botStore';
import { setRemoteBotsSnapshot } from '@/features/bots/remoteBotsSnapshot';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  applyWorkerRolesMutation,
  readWorkerCreationPrefs,
  readWorkerRolePrefs,
  rememberWorkerRoleSubmission,
  restoreWorkerPermissionModePreference,
  setWorkerPermissionModePreference,
  toRemoteWorkerRoles,
  workerPermissionOverride,
  workerModelSelectionScope,
  workerRoleOwnerKey,
  writeWorkerCreationPrefs,
  type WorkerCreationPrefs,
} from '@/state/workerCreationPrefs';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { sharedTaskHostPeer } from '@cindy/device-link';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { Profiler, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Tooltip } from '@/components/ui/tooltip';
import { agentDeviceModelMemoryAccessors } from '@/state/agentDeviceModelMemory';
import userEvent from '@testing-library/user-event';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const workerPrefsOwnerScopeKey = dataOwnerStorageKey;

import {
  __resetForTest as resetProviderModelMemoryForTest,
  getProviderModelChoice,
  getProviderModelEffort,
  setProviderModelChoice,
  setProviderModelFast,
} from '@/state/providerModelMemory';
import {
  CreateWorkerPopover,
  isAbsoluteRemoteDir,
  parseExecutionDevices,
  type CreateWorkerForm,
  type CreateWorkerPopoverProps,
} from '../CreateWorkerPopover';
import { OrcaTeamEnableDialog, useOrcaTeamEnableRun } from '../OrcaTeamEnableDialog';
import { useOrcaTeamSettingsRestore } from '../orcaTeamSettingsReturn';
import { useOrcaTeamCanvasProgress } from '../OrcaTeamEnableProgress';
import { isTeamEnableRunForSession, orcaTeamEnableRuns, type TeamEnableMember, type TeamEnableRun } from '../orcaTeamEnableRun';
import { createOrcaEnableRequest, type OrcaMemberCreationResult } from '../orcaMemberCreation';
import { createSingleOrcaWorker } from '../createSingleOrcaWorker';
import { OrcaTeamEnableChatCard, OrcaTeamCardActionsContext } from '../OrcaTeamEnableChatCard';
import { useOrcaWorkerCreationDialog } from '../useOrcaWorkerCreationDialog';
import { useExistingWorkerRuntime } from '../useExistingWorkerRuntime';
import { WorkerListToolbar } from '../RolePillDropdown';
import { snapshotWorkerTeamAppend } from '../workerTeamAppend';
import { restoreWorkerTeamFavoriteMember, snapshotWorkerTeamMember } from '../workerTeamFavoriteDraft';
import { newTaskWorkerTeamDraftScope, readWorkerTeamDraftMemory, useWorkerTeamDraftMemory, workerTeamAppendDraftScope, workerTeamDraftScope } from '../workerTeamDraftMemory';
import { createWorkerDraft } from '../workerFormDraft';
import { getDraft as getNewMakerDraft, patchDraft, setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { NEW_MAKER_DRAFT_KEY } from '../newMakerDraftKeys';
import { useStopOrcaCollabWithoutNavigation } from '../hooks/useStopOrcaCollab';
import { clearWorkerProjectionStore, refreshWorkerCreationState, revalidateWorkersProjection, type WorkerInfo } from '../hooks/workerProjectionStore';
import type { WorkerTeamCanvas, WorkerTeamDraft } from '../workerTeamDraft';
import { OPENAI_MARK_PATH } from '../../../../shared/brandMarkPaths';
import type { ModelGroupsConfig } from '../../../../shared/modelGroups';
import { resolveModelSelectorRoutingMode } from '@/components/new-chat/modelSelectorSmartRouting';

const mocks = vi.hoisted(() => ({
  region: 'global',
  modelsByAgent: {
    codex: [] as Array<{
      id: string;
      efforts: string[];
      defaultEffort: string | null;
      supportsFastMode?: boolean;
    }>,
    'claude-code': [] as Array<{
      id: string;
      efforts: string[];
      defaultEffort: string | null;
      supportsFastMode?: boolean;
    }>,
  },
  capabilitiesByAgent: {
    codex: null as {
      availableModels: Array<{ id: string }>;
      supportsOrcaWorkerPermissionMode?: boolean;
      supportsOrcaWorkerAgentDevice?: boolean;
      supportsOrcaWorkerProject?: boolean;
      supportsOrcaWorkerDialogue?: boolean;
    } | null,
    'claude-code': null as {
      availableModels: Array<{ id: string }>;
      supportsOrcaWorkerPermissionMode?: boolean;
      supportsOrcaWorkerAgentDevice?: boolean;
      supportsOrcaWorkerProject?: boolean;
      supportsOrcaWorkerDialogue?: boolean;
    } | null,
  },
  capabilitiesLoading: false,
  capabilitiesError: null as string | null,
  linkedDevices: [] as Array<{deviceId: string; name: string; platform: string}>,
  providersLoading: false,
  remoteUnsupported: false,
  hiddenModels: [] as string[],
  localProviders: [] as Array<{
    id: string;
    name: string;
    connected: boolean;
    agents: string[];
    routing?: Record<string, { wireProtocol?: string }>;
    models: Record<
      string,
      Array<{
        id: string;
        supportsFastMode?: boolean;
        efforts?: string[];
        defaultEffort?: string | null;
        mode?: string;
        disabled?: boolean;
      }>
    >;
  }>,
  remoteProviders: [] as Array<{
    id: string;
    name: string;
    connected: boolean;
    remoteInvocationEnabled?: boolean;
    agents: string[];
    models: Record<
      string,
      Array<{
        id: string;
        supportsFastMode?: boolean;
        efforts?: string[];
        defaultEffort?: string | null;
      }>
    >;
  }>,
  sidebarWindow: false,
  navigate: vi.fn<(path: string) => void>(),
  localExecutionSources: [] as Array<{ deviceId: string; name: string }>,
  localExecutionSourceReads: vi.fn(),
  executionRoutes: {} as Record<string, { devices?: Array<{ deviceId: string; name: string }>; catalogHostDeviceId?: string }>,
  executionRouteReads: vi.fn(),
  confirm: vi.fn<(_options: { content?: ReactNode }) => Promise<boolean>>(async () => true),
  directoryPath: '/Users/demo/Interviews',
  realDirectoryDialog: false,
  deviceProvidersFor: undefined as string | undefined,
  deviceProviderReads: [] as Array<string | undefined>,
  capabilityReads: [] as Array<{ agent: string; deviceId?: string }>,
  controllerDevices: [] as Array<{ deviceId: string; name: string; platform: string | null; online: boolean }>,
  pluginEngineSubscriptions: [] as boolean[],
  pluginEngineCalls: [] as Array<{ enabled: boolean; hostDeviceId?: string | null }>,
  pluginIdentityCalls: [] as Array<{ providerId?: string; deviceId?: string; readRemote?: boolean }>,
  pluginEngines: null as Array<{
    key: string; providerId: string; ghostId: string; harnessId: string; name: string;
    deviceId?: string; deviceName?: string;
    availability: { state: 'available' };
    models: Array<{ id: string; displayName: string }>;
    permissionModes: Array<{ id: string }>;
    defaultPermissionMode: string;
    defaultModelAllowed?: boolean;
    hostModelRouting?: { protocols: string[] };
  }> | null,
  pluginEnginesSettled: true,
  modelGroupsConfig: {
    routes: [] as Array<{
      id: string;
      name: string;
      strategy: 'priority';
      candidates: Array<{ agentKind: 'claude-code' | 'codex' | 'pi' | 'acp'; providerId: string; model: string }>;
      parent?: { id: string; name: string };
    }>,
    sourceRoutes: [] as Array<{ id: string; name: string; sources: Array<{ providerId: string }> }>,
  },
  modelGroupsLoaded: true,
}));

vi.mock('../../../../shared/brandRegion', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../shared/brandRegion')>(),
  get CURRENT_CINDY_REGION() { return mocks.region; },
}));

vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroups: () => ({
    config: mocks.modelGroupsConfig,
    loaded: mocks.modelGroupsLoaded,
    loadFailed: false,
  }),
}));

vi.mock('@/hooks/useControllableDevices', () => ({
  useControllableDevices: () => mocks.controllerDevices,
  useSelectableDevices: () => ({ devices: mocks.controllerDevices, loaded: true }),
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>()),
  useDeviceLinkDeviceList: () => mocks.linkedDevices,
}));

vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: (input: { controlledDeviceId: string | null | undefined; leadAgentDeviceId: string | null }) => {
    if (input.controlledDeviceId === undefined) return { leadAgentDeviceId: null, devices: undefined };
    if (input.controlledDeviceId === null) {
      mocks.localExecutionSourceReads(input);
      return { leadAgentDeviceId: null, devices: mocks.localExecutionSources };
    }
    mocks.executionRouteReads(input);
    const route = mocks.executionRoutes[input.controlledDeviceId];
    return { leadAgentDeviceId: input.leadAgentDeviceId, devices: route?.devices,
      ...(route?.catalogHostDeviceId ? { catalogHostDeviceId: route.catalogHostDeviceId } : {}) };
  },
}));

vi.mock('@/hooks/usePickerPluginEngines', () => ({
  usePickerPluginEngines: (opts: { enabled?: boolean; hostDeviceId?: string | null } = {}) => {
    const enabled = opts.enabled ?? true;
    mocks.pluginEngineSubscriptions.push(enabled);
    mocks.pluginEngineCalls.push({ enabled, hostDeviceId: opts.hostDeviceId });
    const engines = enabled
      ? (mocks.pluginEngines ?? [{
          key: 'dsh-acp:dsh', providerId: 'acp-plugin:dsh-acp:dsh', ghostId: 'dsh-acp', harnessId: 'dsh', name: 'DSH',
          availability: { state: 'available' }, models: [{ id: 'dsh-pro', displayName: 'DSH Pro' }],
          permissionModes: [{ id: 'ask' }, { id: 'bypassPermissions' }], defaultPermissionMode: 'ask',
        }])
      : [];
    return {
      engines,
      hasSources: engines.length > 0,
      readCatalogue: () => {},
      findEngine: (providerId: string | null | undefined, deviceId?: string | null) =>
        engines.find((e) => e.providerId === providerId && (e.deviceId ?? null) === (deviceId ?? null)) ?? null,
      isDeviceSettled: () => mocks.pluginEnginesSettled,
    };
  },
}));

vi.mock('@/hooks/usePluginEngines', () => ({
  usePluginEngines: (enabled = true) => {
    mocks.pluginEngineSubscriptions.push(enabled);
    return enabled ? [{
      key: 'dsh-acp:dsh', providerId: 'acp-plugin:dsh-acp:dsh', ghostId: 'dsh-acp', harnessId: 'dsh', name: 'DSH',
      availability: { state: 'available' }, models: [{ id: 'dsh-pro', displayName: 'DSH Pro' }],
      permissionModes: [{ id: 'ask' }, { id: 'bypassPermissions' }], defaultPermissionMode: 'ask',
    }] : [];
  },
  findPluginEngine: () => null,
  usePluginEngineIdentity: (providerId?: string, deviceId?: string, options?: { readRemote?: boolean }) => {
    mocks.pluginIdentityCalls.push({ providerId, deviceId, readRemote: options?.readRemote });
    return { name: '', providerName: '' };
  },
  useRemotePluginEngines: () => ({ engines: null }),
  requestPluginEnginesRefresh: () => {},
}));

vi.mock('@/hooks/useCCSessions', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useCCSessions')>(),
  useCCSessions: () => ({ sessions: [] }),
}));

vi.mock('@/components/new-chat/AddRemoteProjectDialog', async (importOriginal) => {
  const { AddRemoteProjectDialog: RealDialog } = await importOriginal<typeof import('@/components/new-chat/AddRemoteProjectDialog')>();
  return { AddRemoteProjectDialog: (props: Parameters<typeof RealDialog>[0] & { fixedDeviceId: string }) =>
    mocks.realDirectoryDialog ? <RealDialog {...props} /> : props.open ? <button data-testid="choose-worker-folder" data-device={props.fixedDeviceId} data-existing-only={String(props.existingOnly === true)} data-initial-mode={props.initialMode} data-existing-projects={props.existingDeviceProjects?.rows.map(row => row.path).join(",")}
    onClick={() => {
      props.onProjectAdded({ kind: 'device-link', deviceId: props.fixedDeviceId, deviceName: 'Mac mini', path: mocks.directoryPath });
      props.onOpenChange(false);
    }}>Choose worker folder</button> : null };
});

function model(id: string, efforts = ['high'], defaultEffort = 'high') {
  return { id, efforts, defaultEffort, supportsFastMode: true };
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: Record<string, unknown>) =>
    key === 'orca.teamView.favorites.removeNamed' ? `${key} ${values?.name}`
      : key === 'orca.teamView.memberPermissionLabel' || key === 'orca.createWorker.permissionFollowingDefault'
      ? `${key} ${values?.mode}`
      : (key.startsWith('orca.workerProject.') || key === 'orca.createWorker.errors.dirRejected') && values ? `${key} ${Object.values(values).join(' ')}` : key }),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    insertSystemCard: vi.fn(), forgetWindowSystemCard: vi.fn(), getRunningSnapshot: () => new Map(),
    subscribeAll: () => () => {},
  },
}));

vi.mock('@/hooks/useAgentCapabilities', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: (agent: 'codex' | 'claude-code' | null, deviceId?: string) => ({
    ...(agent ? (mocks.capabilityReads.push({ agent, deviceId }), {}) : {}),
    capabilities: agent ? mocks.capabilitiesByAgent[agent] : null,
    loading: mocks.capabilitiesLoading,
    error: mocks.capabilitiesError,
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: mocks.localProviders.map((provider) => ({
      ...provider,
      routing: provider.routing ?? Object.fromEntries(provider.agents.map((agent) => [agent, {}])),
    })),
    loading: mocks.providersLoading,
  }),
}));

vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: (deviceId?: string) => ({
    ...((mocks.deviceProvidersFor = deviceId), mocks.deviceProviderReads.push(deviceId), {}),
    unsupported: mocks.remoteUnsupported,
    providers: mocks.remoteProviders.map((provider) => ({
      ...provider,
      routing: Object.fromEntries(provider.agents.map((agent) => [agent, {}])),
    })),
    loading: mocks.providersLoading,
    error: null,
  }),
}));

vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => mocks.sidebarWindow,
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(mocks.navigate),
}));

vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: (props: {
    modelId: string;
    onUnifiedSelect?: (selection: { engine: 'cc' | 'codex'; modelId: string; providerId: string; effort: string; fast: boolean; favoriteUid: null;
      agentDevice?: { deviceId: string; name: string } }) => void;
    effort?: string;
    currentProviderId?: string | null;
    onProviderChange?: (providerId: string | null, modelId?: string, effort?: string, fast?: boolean) => void;
    onEffortChange: (effort: string) => void;
    reselectEmitsChange?: boolean;
    fastMode?: boolean;
    onFastModeChange?: (enabled: boolean) => void;
    onNavigateToProviders?: () => void;
    modelMemory?: unknown;
    deviceId?: string;
    remoteAgent?: { selectedDeviceId: string | null; homeDeviceId?: string; homeDeviceName?: string; catalogHostDeviceId?: string;
      devices: Array<{ deviceId: string }> };
    agentDevice?: { deviceId: string; name?: string | null } | null;
    pluginEngines?: { engines: readonly unknown[]; active: { providerId: string; modelId?: string } | null; onSelect(selection: { providerId: string; modelId: string; deviceId?: string }): void };
    modelGroups?: {
      taskEffort?: { onChange(value: string | null): void };
      active: { type: 'route'; id: string } | null;
      memberPinned?: boolean;
      onSelect(selection: { type: 'route'; id: string }): void;
      onAttach?: (selection: { type: 'route'; id: string }) => void;
      onAttachSourceModel?: (selection: { type: 'route'; id: string }, model: {
        providerId: string; modelId: string; effort: string; effortChosen?: true;
      }) => void;
    };
    vendorKey?: string;
  }) => (
    <div
      data-testid="model-selector"
      data-vendor={props.vendorKey ?? ''}
      data-plugin-engines={String(props.pluginEngines?.engines.length ?? 0)}
      data-plugin-engine-active={props.pluginEngines?.active?.providerId ?? ''}
      data-plugin-engine-model={props.pluginEngines?.active?.modelId ?? ''}
      data-model-group={props.modelGroups?.active?.id ?? ''}
      data-member-pinned={String(props.modelGroups?.memberPinned ?? '')}
      data-catalog-device={props.deviceId ?? ''}
      data-remote-selected={props.remoteAgent ? String(props.remoteAgent.selectedDeviceId) : 'none'}
      data-remote-home={props.remoteAgent?.homeDeviceId ?? ''}
      data-remote-devices={props.remoteAgent?.devices.map(device => device.deviceId).join(',') ?? ''}
      data-agent-device={props.agentDevice?.deviceId ?? ''}
      data-agent-device-name={props.agentDevice?.name ?? ''}
      data-remote-home-name={props.remoteAgent?.homeDeviceName ?? ''}
      data-remote-catalog-host={props.remoteAgent?.catalogHostDeviceId ?? ''}
      data-sources-enabled={String(props.onProviderChange !== undefined)}
      data-current-provider={props.currentProviderId ?? ''}
      data-reselect-emits={String(props.reselectEmitsChange === true)}
      data-fast-wired={String(props.onFastModeChange !== undefined)}
      data-fast={String(props.fastMode ?? false)}
      data-memory-wired={String(props.modelMemory !== undefined)}
      data-navigate-wired={String(props.onNavigateToProviders !== undefined)}
      data-effort={props.effort ?? ''}
    >
      {props.modelId}
      <button type="button" data-testid="navigate-to-providers" onClick={() => props.onNavigateToProviders?.()} />
      <button data-testid="pick-plugin-engine" onClick={() => props.pluginEngines?.onSelect({ providerId: 'acp-plugin:dsh-acp:dsh', modelId: 'dsh-pro' })} />
      <button data-testid="pick-plugin-engine-merged" onClick={() => {
        props.pluginEngines?.onSelect({ providerId: 'acp-plugin:dsh-acp:dsh', modelId: 'dsh-pro' });
        props.modelGroups?.onAttach?.({ type: 'route', id: 'src:merged-dsh:dsh-pro' });
      }} />
      <button data-testid="pick-merged-luna" onClick={() => {
        props.onUnifiedSelect?.({ engine: 'codex', modelId: 'gpt-5.4', providerId: 'openai', effort: 'high', fast: false, favoriteUid: null });
        props.modelGroups?.onAttachSourceModel?.({ type: 'route', id: 'src:luna' }, {
          providerId: 'sroute:auto:openai', modelId: 'gpt-5.4', effort: 'high',
        });
      }} />
      <button aria-label="pick-openai-source" onClick={() => props.onUnifiedSelect?.({ engine: 'codex', modelId: 'gpt-5.4', providerId: 'openai', effort: 'high', fast: false, favoriteUid: null })} />
      <button data-testid="pick-merged-luna-with-remote-source" onClick={() => {
        props.onUnifiedSelect?.({ engine: 'codex', modelId: 'gpt-5.4', providerId: 'openai', effort: 'high', fast: false,
          favoriteUid: null, agentDevice: { deviceId: 'route-source-pc', name: 'Route source' } });
        props.modelGroups?.onAttachSourceModel?.({ type: 'route', id: 'src:luna' }, {
          providerId: 'sroute:auto:openai', modelId: 'gpt-5.4', effort: 'high',
        });
      }} />
      <button data-testid="configure-merged-luna-low" onClick={() => {
        props.onUnifiedSelect?.({ engine: 'codex', modelId: 'gpt-5.4', providerId: 'openai', effort: 'low', fast: false, favoriteUid: null });
        props.modelGroups?.onAttachSourceModel?.({ type: 'route', id: 'src:luna' }, {
          providerId: 'sroute:auto:openai', modelId: 'gpt-5.4', effort: 'low', effortChosen: true,
        });
      }} />
      <button data-testid="pick-route-low" onClick={() => props.modelGroups?.taskEffort?.onChange('low')} />
      <button data-testid="pick-route-default" onClick={() => props.modelGroups?.taskEffort?.onChange(null)} />
      <button data-testid="pick-model-group" onClick={() => props.modelGroups?.onSelect({ type: 'route', id: 'route-aesthetic' })} />
      <button data-testid="pick-remote-plugin-engine" onClick={() => props.pluginEngines?.onSelect({ providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', deviceId: 'agent-pc' })} />
      <button data-testid="pick-claude-model" onClick={() => props.onUnifiedSelect?.({ engine: 'cc', modelId: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'high', fast: false, favoriteUid: null })} />
      <button data-testid="pick-codex-config" onClick={() => props.onUnifiedSelect?.({ engine: 'codex', modelId: 'gpt-5.5', providerId: 'xd', effort: 'low', fast: false, favoriteUid: null })} />
      <button data-testid="pick-shared-codex" onClick={() => (props.onUnifiedSelect as ((selection: unknown) => void) | undefined)?.({ engine: 'codex', modelId: 'codex/gpt-5.5', providerId: 'openai', effort: 'high', fast: false, favoriteUid: null, agentDevice: { deviceId: 'share:s1', name: 'Shared' } })} />
      <button data-testid="pick-execution-share-codex" onClick={() => (props.onUnifiedSelect as ((selection: unknown) => void) | undefined)?.({ engine: 'codex', modelId: 'codex/gpt-5.5', providerId: 'openai', effort: 'high', fast: false, favoriteUid: null, agentDevice: { deviceId: 'share:studio', name: 'Shared' } })} />
      <button data-testid="pick-remote-codex" onClick={() => (props.onUnifiedSelect as ((selection: unknown) => void) | undefined)?.({ engine: 'codex', modelId: 'codex/gpt-5.5', providerId: 'openai', effort: 'high', fast: false, favoriteUid: null, agentDevice: { deviceId: 'agent-pc', name: 'Agent PC' } })} />
      <button data-testid="pick-home-codex" onClick={() => (props.onUnifiedSelect as ((selection: unknown) => void) | undefined)?.({ engine: 'codex', modelId: 'codex/gpt-5.5', providerId: 'xd', effort: 'high', fast: false, favoriteUid: null, agentDevice: null })} />
      <button
        type="button"
        data-testid="pick-openai-row"
        onClick={() => props.onProviderChange?.('openai', 'gpt-5.5', 'medium', true)}
      />
      <button
        type="button"
        data-testid="pick-openai-row-bare"
        onClick={() => props.onProviderChange?.('openai', 'gpt-5.5')}
      />
      <button
        type="button"
        data-testid="edit-active-effort"
        onClick={() => props.onEffortChange('low')}
      />
      <button type="button" data-testid="pick-medium-effort" onClick={() => props.onEffortChange('medium')} />
      <button type="button" data-testid="edit-active-fast" onClick={() => props.onFastModeChange?.(true)} />
      <button
        type="button"
        data-testid="pick-xd-row-bare"
        onClick={() => props.onProviderChange?.('xd', 'gpt-5.5')}
      />
    </div>
  ),
}));

vi.mock('@/components/new-chat/PermissionSelector', () => ({
  PermissionSelector: (props: {
    permissionMode: 'auto' | 'bypassPermissions';
    onPermissionModeChange: (mode: 'auto' | 'bypassPermissions') => void;
    allowedModes?: string[];
    footer?: (close: () => void) => import('react').ReactNode;
  }) => (
    <><button
      type="button"
      data-testid="permission-selector"
      data-mode={props.permissionMode}
      data-allowed={props.allowedModes?.join(',') ?? ''}
      onClick={() =>
        props.onPermissionModeChange(
          props.permissionMode === 'auto' ? 'bypassPermissions' : 'auto',
        )
      }
    >
      {props.permissionMode}
    </button>{props.footer?.(() => {})}</>
  ),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: (_agent: string, providerId: string, m: { id: string }) =>
    !mocks.hiddenModels.includes(`${providerId}:${m.id}`),
  useModelVisibilityVersion: () => 0,
}));

vi.mock('../workerModelAvailability', () => ({
  selectWorkerModels: ({ agent }: { agent: 'codex' | 'claude-code' }) => mocks.modelsByAgent[agent],
}));

async function openMoreSettings() {
  fireEvent.click(await screen.findByRole('button', { name: /^orca\.createWorker\.moreSettings/ }));
}

function installRemoteHost(kind: 'memoryHost' | 'oldHost', initial: WorkerCreationPrefs = DEFAULT_WORKER_CREATION_PREFS) {
  let prefs = initial;
  const invoke = vi.fn(async (_device: string, channel: string, args?: unknown[]) => {
    if (!channel.startsWith('maker:worker-roles:')) return undefined;
    if (kind === 'oldHost') throw new Error(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${channel}' is not allowed`);
    if (channel === 'maker:worker-roles:get') return toRemoteWorkerRoles(prefs, 'host-owner');
    prefs = applyWorkerRolesMutation(prefs, 'host-owner', args![0] as never);
    return { ok: true };
  });
  const host = window as unknown as { electronAPI?: unknown };
  host.electronAPI = { workerPrefsOwnerScopeKey, deviceLink: { invoke } };
  onTestFinished(() => { delete host.electronAPI; });
  return { invoke, prefs: () => prefs };
}

describe('CreateWorkerPopover', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    (window as unknown as { electronAPI: unknown }).electronAPI = { workerPrefsOwnerScopeKey };
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    mocks.modelsByAgent.codex = [model('codex/gpt-5.5')];
    mocks.modelsByAgent['claude-code'] = [model('claude-opus-4-7')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'codex/gpt-5.5' }] };
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
    };
    mocks.capabilitiesLoading = false;
    mocks.providersLoading = false;
    mocks.localProviders = [];
    mocks.remoteProviders = [];
    mocks.remoteUnsupported = false;
    mocks.hiddenModels = [];
    mocks.sidebarWindow = false;
    mocks.navigate.mockReset();
    mocks.pluginEngineCalls.length = 0;
    mocks.pluginIdentityCalls.length = 0;
    mocks.pluginEngines = null;
    mocks.pluginEnginesSettled = true;
    mocks.modelGroupsConfig = { routes: [], sourceRoutes: [] };
    mocks.modelGroupsLoaded = true;
    mocks.confirm.mockReset();
    mocks.confirm.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('audit storage: reads pre-upgrade role data and rewrites new fields according to this version', () => {
    vi.stubEnv('ORCA_REVIEW_OLD_VERSION', '1');
    const roleKey = workerRoleOwnerKey(null);
    const scope = workerModelSelectionScope(null, 'mac-mini');
    const local = workerModelSelectionScope(null, 'local');
    const old = { recentRoles: ['reviewer'], removedBuiltinRoles: [], memory: { reviewer: {
      task: 'Review changes', permission: 'auto',
      modelSelectionByHost: { [local]: {
        agent: 'codex', model: 'codex/gpt-5.5', agentDeviceId: null, providerId: null, effort: 'high', fast: false,
      } },
    } } };
    localStorage.setItem('workerCreationPrefs', JSON.stringify({ rolesByOwner: { [roleKey]: old } }));
    expect(readWorkerRolePrefs(readWorkerCreationPrefs(), null).memory.reviewer).toEqual(old.memory.reviewer);
    const newRole = { ...old.memory.reviewer, permissionByHost: { [scope]: 'bypassPermissions' } };
    localStorage.setItem('workerCreationPrefs', JSON.stringify({
      rolesByOwner: { [roleKey]: { ...old, memory: { reviewer: newRole } } },
    }));
    const expected = process.env.ORCA_REVIEW_OLD_VERSION ? old.memory.reviewer : newRole;
    const prefs = readWorkerCreationPrefs();
    expect(readWorkerRolePrefs(prefs, null).memory.reviewer).toEqual(expected);
    expect(JSON.parse(localStorage.getItem('workerCreationPrefs')!).rolesByOwner[roleKey].memory.reviewer).toEqual(newRole);
    writeWorkerCreationPrefs(prefs);
    expect(JSON.parse(localStorage.getItem('workerCreationPrefs')!).rolesByOwner[roleKey].memory.reviewer).toEqual(expected);
  });

  it('audit single: retains the manually selected model when switching to a role without memory', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    mocks.localProviders = [{ id: 'anthropic', name: 'Anthropic', connected: true, agents: ['claude-code'],
      models: { 'claude-code': [model('claude-sonnet-4-6')] } }];
    mocks.modelsByAgent['claude-code'] = [model('claude-sonnet-4-6')];
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: mocks.modelsByAgent['claude-code'] };
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }} />);
    expect(screen.queryByRole('radio', { name: 'orca.teamMode.team' })).toBeNull();
    fireEvent.click(screen.getByTestId('pick-claude-model'));
    expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe('claude-sonnet-4-6');
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe('claude-sonnet-4-6');
  });

  it('audit single: retains manually chosen Auto review when switching to a role without memory', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    const permission = () => screen.getByTestId('permission-selector').dataset.mode;
    expect(permission()).toBe('bypassPermissions');
    fireEvent.click(screen.getByTestId('permission-selector'));
    expect(permission()).toBe('auto');
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect(permission()).toBe('auto');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ workerPermissionMode: 'auto' }));
  });

  it('audit single: follows the restored default on the next opening even with old role memory', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    const account = 'test-reset-audit';
    setDataOwnerGeneration(account);
    onTestFinished(() => setDataOwnerGeneration(null));
    const saved = rememberWorkerRoleSubmission(DEFAULT_WORKER_CREATION_PREFS, account, { role: 'reviewer', permission: 'auto' });
    writeWorkerCreationPrefs(saved);
    setWorkerPermissionModePreference('auto', account);
    Object.assign(window.electronAPI, { workerPermissionPreference: async (request?: unknown) => {
      if (request) setWorkerPermissionModePreference(null, account);
      return { defaultMode: 'bypassPermissions', override: workerPermissionOverride(readWorkerCreationPrefs(), account) };
    } });
    const props = { onClose: vi.fn(), onCreate: vi.fn() };
    const view = render(<CreateWorkerPopover open {...props} />);
    const reset = await screen.findByRole('button', { name: 'orca.createWorker.permissionRestoreDefault' });
    fireEvent.click(reset);
    await waitFor(() => expect(screen.getByTestId('permission-selector').dataset.mode).toBe('bypassPermissions'));
    expect(workerPermissionOverride(readWorkerCreationPrefs(), account)).toBeNull();
    view.unmount();
    render(<CreateWorkerPopover open {...props} />);
    await act(async () => {});
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe('bypassPermissions');
  });

  it('audit single: resumes the current companion task after delayed remote role preferences', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'codex/gpt-5.5' }], supportsOrcaWorkerPermissionMode: true };
    const roles = Promise.withResolvers<unknown>();
    Object.assign(window.electronAPI, { deviceLink: { invoke: async (_device: string, channel: string) =>
      channel === 'maker:worker-roles:get' ? roles.promise : undefined } });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open deviceId="device-a" leadSessionId="lead" projectSelectionEnabled={false}
      leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
      companionLaunchContext={{ companionName: 'Companion', messageCount: 1, latestTopic: null }}
      onClose={vi.fn()} onCreate={onCreate} />);
    const task = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.companionGoalLabel' });
    expect(task.value).toBe('');
    fireEvent.click(task);
    await act(async () => roles.resolve({ roles: [{ role: 'reviewer', task: 'Review a different project' }] }));
    expect(task.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      initialTask: expect.stringContaining('orca.createWorker.companionDefaultContinueTask'), carrySourceContext: true,
    }));
  });

  it('audit single: changing only effort does not make the inherited model a saved Worker model', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    const gpt = model('codex/gpt-5.5', ['low', 'high'], 'high');
    mocks.modelsByAgent.codex = [gpt];
    mocks.capabilitiesByAgent.codex = { availableModels: [gpt] };
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate}
      leadModel={{ agent: 'codex', model: gpt.id, effort: 'high' }} />);
    fireEvent.click(screen.getByTestId('edit-active-effort'));
    expect(screen.getByTestId('model-selector').dataset.effort).toBe('low');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(readWorkerCreationPrefs().modelSelectionByHost?.[workerModelSelectionScope(null, 'local')]).toBeUndefined();
  });

  it('recheck scope: applies remembered Auto for the chosen role on a legacy task computer', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    const owner = 'orca-review-legacy-remote';
    setDataOwnerGeneration(owner);
    onTestFinished(() => setDataOwnerGeneration(null));
    mocks.capabilitiesByAgent.codex = {
      availableModels: [model('codex/gpt-5.5')], supportsOrcaWorkerPermissionMode: true,
    };
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [model('claude-opus-4-7')], supportsOrcaWorkerPermissionMode: true,
    };
    Object.assign(window.electronAPI, { deviceLink: { invoke: async (_device: string, channel: string) => {
      if (channel === 'maker:worker-roles:get') return { roles: [{ role: 'reviewer' }, { role: 'developer', permission: 'auto' }] };
      if (channel === 'maker:worker-permission-preference') return { defaultMode: 'bypassPermissions', override: null };
      return undefined;
    } } });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open deviceId="legacy-lead" leadSessionId="lead" projectSelectionEnabled={false}
      leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }} onClose={vi.fn()} onCreate={onCreate} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect.soft(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ workerPermissionMode: 'auto' }));
  });

  it('recheck scope: retains explicit Auto with a Full access Lead when the target role also remembers Auto', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    const account = 'orca-review-lead-full';
    setDataOwnerGeneration(account);
    onTestFinished(() => setDataOwnerGeneration(null));
    writeWorkerCreationPrefs(rememberWorkerRoleSubmission(DEFAULT_WORKER_CREATION_PREFS, account, {
      role: 'developer', permission: 'auto',
    }));
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadPermissionMode="bypassPermissions" onClose={vi.fn()} onCreate={onCreate} />);
    const desired = screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' });
    if (desired.getAttribute('aria-checked') === 'true') {
      fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    }
    fireEvent.click(screen.getByTestId('permission-selector'));
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
    fireEvent.click(desired);
    expect.soft(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ workerPermissionMode: 'auto' }));
  });

  it.each([
    [false, 'global', undefined, true],
    [false, 'cn', undefined, true],
    [false, 'dev', undefined, true],
    [false, 'global', '0', false],
    [false, 'cn', '0', false],
    [true, 'global', '0', false],
    [true, 'global', '1', true],
  ] as const)('offers the team switch for the expected build (DEV %s, region %s, switch %s)', async (dev, region, flag, available) => {
    vi.stubEnv('DEV', dev);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', flag);
    mocks.region = region;
    onTestFinished(() => {
      mocks.region = 'global';
    });
    await act(async () => { render(<CreateWorkerPopover
      leadSessionId="lead"
      open
      onClose={vi.fn()}
      onCreate={vi.fn()}
      teamEnable={{ leadName: 'Task', onSubmit: vi.fn() }}
    />); });
    expect(Boolean(screen.queryByRole('radio', { name: 'orca.teamMode.team' }))).toBe(available);
  });

  it('opens the local add popover from the collaboration dialog with the keyboard and restores focus on Escape', async () => {
    vi.stubEnv('DEV', true);
    commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), [['codex', {
      availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [], supportsOrcaWorkerProject: false,
    }]]);
    onTestFinished(() => { commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), []); });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      maker: { listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
    };
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<OrcaTeamEnableDialog
      viewId="team-add-keyboard"
      leadSessionId="lead"
      leadName="Task"
      leadModel={{ agent: 'codex', model: 'codex/gpt-5.5', providerId: 'openai' }}
      eligible
      open
      onClose={onClose}
      onCreate={vi.fn()}
      enableFirst={createOrcaEnableRequest()}
      onFirstCreated={vi.fn()}
    />);
    const single = screen.getByRole('radio', { name: 'orca.teamMode.single' });
    expect(single.getAttribute('aria-checked')).toBe('true');
    single.focus();
    await user.keyboard('{ArrowRight}');

    expect(screen.getByRole('radio', { name: 'orca.teamMode.team' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('codex/gpt-5.5 · orca.createWorker.thisComputer')).toBeTruthy();
    expect(screen.queryByText('Codex · codex/gpt-5.5 · orca.createWorker.thisComputer')).toBeNull();
    expect(screen.getByRole('img', { name: 'Codex' }).getAttribute('title')).toBe('Codex');
    expect(screen.getByRole('img', { name: 'Codex' }).querySelector('path')?.getAttribute('d')).toBe(OPENAI_MARK_PATH);
    expect((screen.getByRole('button', { name: 'orca.createWorker.enableCollabSubmit' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'orca.teamView.start' })).toBeNull();
    const picker = await screen.findByRole('dialog', { name: 'orca.teamView.addMember' });
    const local = within(screen.getByTestId('worker-team-local-device'));
    const add = local.getByRole('button', { name: 'orca.teamView.addMember' });
    expect(add.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(picker.contains(document.activeElement)).toBe(true));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(add));
    expect(screen.queryByRole('dialog', { name: 'orca.teamView.addMember' })).toBeNull();
    expect(add.getAttribute('aria-expanded')).toBe('false');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('saves a team for the Lead composer before any session exists', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const getCollaborationSettings = vi.fn(async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }));
    const enableOrca = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: { enableOrca, listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: { getCollaborationSettings } },
    };
    const submit = vi.fn(() => true);
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<CreateWorkerPopover
      open
      onClose={vi.fn()}
      onCreate={onCreate}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit: submit }}
    />);
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const template = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.developmentReview' });
    await waitFor(() => expect(template.disabled).toBe(false));
    await user.click(template);
    expect(screen.getByText('orca.newTaskTeam.createTogether')).toBeTruthy();
    const writeToLead = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    await waitFor(() => expect(writeToLead.disabled).toBe(false));
    await user.click(writeToLead);

    expect(getCollaborationSettings).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'developer' }) }),
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer' }) }),
    ], expect.objectContaining({ members: [expect.anything(), expect.anything()] }), expect.objectContaining({ members: expect.any(Object) }));
    expect(enableOrca).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
  });

  function setNewTaskDialogueCapability(dialogue: boolean | null) {
    commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), dialogue === null ? [] : [['codex', {
      availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [],
      supportsOrcaWorkerProject: true, supportsOrcaWorkerDialogue: dialogue,
    }]]);
  }

  function setUpNewTaskFavorites(owner: string, dialogue = true) {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    setDataOwnerGeneration(owner);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
      maker: { listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
    };
    setNewTaskDialogueCapability(dialogue);
    onTestFinished(() => {
      setNewTaskDialogueCapability(null);
      setDataOwnerGeneration(null);
    });
  }

  it('confirms a custom role with a button and removes presets through the shared role list', async () => {
    setUpNewTaskFavorites('team-role-editor');
    const user = userEvent.setup();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit: vi.fn() }} />);
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const picker = await screen.findByRole('dialog', { name: 'orca.teamView.addMember' });
    const reviewer = () => within(picker).queryByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' });
    expect(reviewer()).toBeTruthy();
    await user.click(within(reviewer()!.parentElement!).getByRole('button', { name: 'orca.createWorker.removePreset' }));
    await waitFor(() => expect(reviewer()).toBeNull());
    await user.click(within(picker).getByRole('button', { name: 'orca.createWorker.addRole' }));
    const confirm = within(picker).getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.useCustomRole' });
    expect(confirm.disabled).toBe(true);
    await user.type(within(picker).getByRole('textbox', { name: 'orca.createWorker.roleLabel' }), 'Release coordinator');
    await user.click(confirm);
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    expect(canvas.getByRole('button', { name: 'Release coordinator' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
    const roleEditor = within(screen.getByRole('dialog', { name: 'orca.createWorker.roleLabel' }));
    expect(roleEditor.queryByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
    expect(roleEditor.getByRole('radio', { name: 'Release coordinator' })).toBeTruthy();
  });

  it('clears a removed role from all matching team drafts and waits for new roles', async () => {
    setUpNewTaskFavorites('remove-used-team-role');
    const user = userEvent.setup();
    const onSubmit = vi.fn(() => true);
    const editDraft: WorkerTeamDraft = {
      members: [
        { id: 'first', values: { ...createWorkerDraft(false), selectedRole: 'developer', initialTask: 'Keep first task' } },
        { id: 'second', values: { ...createWorkerDraft(false), selectedRole: null, customRole: 'developer', initialTask: 'Keep second task' } },
        { id: 'reviewer', values: { ...createWorkerDraft(false), selectedRole: 'reviewer', initialTask: 'Keep review task' } },
      ],
      pinnedDevices: [], customRoles: [],
    };
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit }} />);

    const canvas = within(screen.getByTestId('worker-team-canvas'));
    await user.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await user.click(settings.getByRole('button', { name: 'orca.teamView.changeRole' }));
    const rolePicker = within(screen.getByRole('dialog', { name: 'orca.createWorker.roleLabel' }));
    const developer = rolePicker.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' });
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    expect(submit.disabled).toBe(false);

    await user.click(within(developer.parentElement!).getByRole('button', { name: 'orca.createWorker.removePreset' }));
    expect(canvas.getAllByRole('button', { name: 'orca.teamView.chooseRole' })).toHaveLength(2);
    expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeTruthy();
    expect(settings.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' }).value).toBe('Keep first task');
    expect(submit.disabled).toBe(true);

    await user.click(rolePicker.getByRole('radio', { name: 'orca.createWorker.templates.tester.name' }));
    expect(submit.disabled).toBe(true);
    await user.click(canvas.getByRole('button', { name: 'orca.teamView.chooseRole' }));
    expect(settings.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' }).value).toBe('Keep second task');
    await user.click(settings.getByRole('button', { name: 'orca.teamView.chooseRole' }));
    await user.click(within(screen.getByRole('dialog', { name: 'orca.createWorker.roleLabel' }))
      .getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'tester', initialTask: 'Keep first task' }) }),
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask: 'Keep second task' }) }),
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask: 'Keep review task' }) }),
    ], expect.anything(), expect.anything());
  });

  it.each(['cancelled', 'failed', 'unused'] as const)('preserves team member drafts when role removal is %s', async (outcome) => {
    setUpNewTaskFavorites('team-role-removal-outcome');
    const user = userEvent.setup();
    const onSubmit = vi.fn(() => true);
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'reviewer', values: {
        ...createWorkerDraft(false), selectedRole: 'reviewer', initialTask: 'Keep review task',
      } }],
      pinnedDevices: [], customRoles: [],
    };
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit }} />);

    const canvas = within(screen.getByTestId('worker-team-canvas'));
    await user.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await user.click(settings.getByRole('button', { name: 'orca.teamView.changeRole' }));
    const rolePicker = within(screen.getByRole('dialog', { name: 'orca.createWorker.roleLabel' }));
    const role = outcome === 'unused' ? 'developer' : 'reviewer';
    const roleName = `orca.createWorker.templates.${role}.name`;
    const preset = rolePicker.getByRole('radio', { name: roleName });
    if (outcome === 'cancelled') mocks.confirm.mockResolvedValueOnce(false);
    if (outcome === 'failed') {
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new Error('Storage unavailable');
      });
      onTestFinished(() => { setItem.mockRestore(); });
    }
    await user.click(within(preset.parentElement!).getByRole('button', { name: 'orca.createWorker.removePreset' }));
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(Boolean(rolePicker.queryByRole('radio', { name: roleName }))).toBe(outcome !== 'unused');
    expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeTruthy();
    expect(settings.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' }).value).toBe('Keep review task');
    await user.keyboard('{Escape}');
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    expect(submit.disabled).toBe(false);
    await user.click(submit);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask: 'Keep review task' }) }),
    ], expect.anything(), expect.anything());
  });

  it.each(['saved', 'cancelled', 'failed'] as const)('handles the parked single Worker draft when team role removal is %s', async (outcome) => {
    setUpNewTaskFavorites('parked-single-worker-role');
    const user = userEvent.setup();
    const onCreate = vi.fn();
    const onSubmit = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit }} />);
    const reviewer = 'orca.createWorker.templates.reviewer.name';
    const task = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    await user.click(screen.getByRole('radio', { name: reviewer }));
    fireEvent.change(task(), { target: { value: 'Keep the single Worker task' } });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' }).disabled).toBe(false);

    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const addMember = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
    await user.click(addMember.getByRole('radio', { name: reviewer }));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await user.click(settings.getByRole('button', { name: 'orca.teamView.changeRole' }));
    const picker = within(screen.getByRole('dialog', { name: 'orca.createWorker.roleLabel' }));
    if (outcome === 'cancelled') mocks.confirm.mockResolvedValueOnce(false);
    if (outcome === 'failed') {
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new Error('Storage unavailable');
      });
      onTestFinished(() => { setItem.mockRestore(); });
    }
    await user.click(within(picker.getByRole('radio', { name: reviewer }).parentElement!)
      .getByRole('button', { name: 'orca.createWorker.removePreset' }));
    const saved = outcome === 'saved';
    expect(Boolean(canvas.queryByRole('button', { name: reviewer }))).toBe(!saved);
    expect(Boolean(canvas.queryByRole('button', { name: 'orca.teamView.chooseRole' }))).toBe(saved);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' }).disabled).toBe(saved);
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.single' }));
    expect(task().value).toBe('Keep the single Worker task');
    expect(Boolean(screen.queryByRole('radio', { name: reviewer, checked: true }))).toBe(!saved);
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    expect(submit.disabled).toBe(saved);
    if (saved) {
      fireEvent.click(submit);
      expect(onCreate).not.toHaveBeenCalled();
      await user.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
      expect(submit.disabled).toBe(false);
      expect(task().value).toBe('Keep the single Worker task');
    }
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('clears the parked team role while the visible single Worker picks the next role', async () => {
    setUpNewTaskFavorites('parked-team-worker-role');
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit }} />);
    const reviewer = 'orca.createWorker.templates.reviewer.name';
    await user.click(screen.getByRole('radio', { name: reviewer }));
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const addMember = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
    await user.click(addMember.getByRole('radio', { name: reviewer }));
    const task = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    fireEvent.change(task(), { target: { value: 'Keep the team member task' } });

    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.single' }));
    const selected = screen.getByRole('radio', { name: reviewer, checked: true });
    await user.click(within(selected.parentElement!).getByRole('button', { name: 'orca.createWorker.removePreset' }));
    expect(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name', checked: true })).toBeTruthy();

    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    await user.click(canvas.getByRole('button', { name: 'orca.teamView.chooseRole' }));
    expect(task().value).toBe('Keep the team member task');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' }).disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps a companion draft intact while forgetting its former Worker role', async () => {
    const owner = 'remove-companion-worker-role';
    setUpNewTaskFavorites(owner);
    writeWorkerCreationPrefs(applyWorkerRolesMutation(readWorkerCreationPrefs(), owner, { kind: 'remember', role: 'tester' }));
    const api = window.electronAPI;
    const companion = { id: 'schedule-bot', name: 'Schedule buddy', status: 'active' };
    window.electronAPI = { ...api, localDb: { ...api.localDb, bots: { list: async () => [companion] } } } as typeof api;
    await ensureBotProfilesLoaded(true);
    onTestFinished(async () => {
      window.electronAPI = { ...api, localDb: { ...api.localDb, bots: { list: async () => [] } } } as unknown as typeof api;
      await ensureBotProfilesLoaded(true);
      window.electronAPI = api;
    });
    const editDraft: WorkerTeamDraft = {
      members: [
        { id: 'reviewer', values: { ...createWorkerDraft(false), selectedRole: 'reviewer' } },
        { id: 'companion', values: {
          ...createWorkerDraft(false), selectedRole: 'developer', customRole: 'developer', selectedBotKey: 'local:schedule-bot',
          initialTask: 'Keep the companion task',
        } },
      ],
      pinnedDevices: [], customRoles: [],
    };
    const onSubmit = vi.fn(() => true);
    const user = userEvent.setup();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit }} />);
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    await user.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await user.click(settings.getByRole('button', { name: 'orca.teamView.changeRole' }));
    const rolePicker = within(screen.getByRole('dialog', { name: 'orca.createWorker.roleLabel' }));
    const developer = rolePicker.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' });
    await user.click(within(developer.parentElement!).getByRole('button', { name: 'orca.createWorker.removePreset' }));
    expect(rolePicker.queryByRole('radio', { name: 'orca.createWorker.templates.developer.name' })).toBeNull();
    await user.keyboard('{Escape}');
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    expect(submit.disabled).toBe(false);

    await user.click(canvas.getByRole('button', { name: companion.name }));
    expect(settings.getByRole('radio', { name: companion.name, checked: true })).toBeTruthy();
    const task = () => settings.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' }).value;
    expect(task()).toBe('Keep the companion task');
    await user.click(settings.getByRole('radio', { name: 'orca.createWorker.plainWorker' }));
    expect(settings.getByRole('button', { name: 'orca.teamView.changeRole' }).textContent).toBe('orca.createWorker.templates.tester.name');
    expect(task()).toBe('Keep the companion task');
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer' }) }),
      expect.objectContaining({ form: expect.objectContaining({ role: 'tester', initialTask: 'Keep the companion task' }) }),
    ], expect.anything(), expect.anything());
  });

  it.each(['saved', 'refused', 'disconnected'] as const)('waits for remote role removal before affecting a team draft (%s)', async (outcome) => {
    setUpNewTaskFavorites('remote-team-role-removal');
    const removal = Promise.withResolvers<{ ok: boolean }>();
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:worker-roles:apply') return removal.promise;
      if (channel === 'maker:worker-roles:get') return { roles: [{ role: 'reviewer' }, { role: 'developer' }] };
      if (channel === 'maker:collaboration-settings:get') return { workerHardLimit: 5, workerSoftLimit: 3 };
      return null;
    });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'reviewer', values: {
        ...createWorkerDraft(false), selectedRole: 'reviewer', initialTask: 'Keep remote task',
      } }],
      pinnedDevices: [], customRoles: [],
    };
    const user = userEvent.setup();
    render(<CreateWorkerPopover open deviceId="remote-host" onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit: vi.fn() }} />);
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const reviewerName = 'orca.createWorker.templates.reviewer.name';
    await user.click(canvas.getByRole('button', { name: reviewerName }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await user.click(settings.getByRole('button', { name: 'orca.teamView.changeRole' }));
    const rolePicker = within(screen.getByRole('dialog', { name: 'orca.createWorker.roleLabel' }));
    const reviewer = await rolePicker.findByRole('radio', { name: reviewerName });
    await user.click(within(reviewer.parentElement!).getByRole('button', { name: 'orca.createWorker.removePreset' }));
    expect(invoke).toHaveBeenCalledWith('remote-host', 'maker:worker-roles:apply', [{ kind: 'forget', role: 'reviewer' }]);
    expect(canvas.getByRole('button', { name: reviewerName })).toBeTruthy();
    expect(rolePicker.getByRole('radio', { name: reviewerName })).toBeTruthy();

    const saved = outcome === 'saved';
    await act(async () => {
      if (outcome === 'disconnected') removal.reject(new Error('Remote device disconnected'));
      else removal.resolve({ ok: saved });
    });
    expect(Boolean(canvas.queryByRole('button', { name: 'orca.teamView.chooseRole' }))).toBe(saved);
    expect(Boolean(canvas.queryByRole('button', { name: reviewerName }))).toBe(!saved);
    expect(Boolean(rolePicker.queryByRole('radio', { name: reviewerName }))).toBe(!saved);
    expect(settings.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' }).value).toBe('Keep remote task');
  });

  it('switches draft member identity on the same computer without adding or duplicating a companion', async () => {
    setUpNewTaskFavorites('team-companion-editor');
    const api = window.electronAPI;
    const companion = { id: 'schedule-bot', name: 'Schedule buddy', description: 'Helps plan a release', status: 'active' };
    window.electronAPI = { ...api, localDb: { ...api.localDb, bots: { list: async () => [companion] } } } as typeof api;
    await ensureBotProfilesLoaded(true);
    onTestFinished(async () => {
      window.electronAPI = { ...api, localDb: { ...api.localDb, bots: { list: async () => [] } } } as unknown as typeof api;
      await ensureBotProfilesLoaded(true);
      window.electronAPI = api;
    });
    const user = userEvent.setup();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      projectSelectionEnabled={false} teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit: vi.fn() }} />);
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const picker = await screen.findByRole('dialog', { name: 'orca.teamView.addMember' });
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    await user.click(within(picker).getByRole('radio', { name: 'Schedule buddy' }));
    expect(within(picker).getByText(companion.description)).toBeTruthy();
    expect(canvas.queryByRole('button', { name: 'Schedule buddy' })).toBeNull();
    await user.click(within(picker).getByRole('button', { name: 'orca.teamView.addMember' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    expect(settings.getByRole('radio', { name: 'Schedule buddy', checked: true })).toBeTruthy();
    expect(settings.getByText(companion.description)).toBeTruthy();
    fireEvent.change(settings.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), { target: { value: 'Keep this task' } });
    await user.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    const nextPicker = within(screen.getByRole('dialog', { name: 'orca.teamView.addMember' }));
    expect(nextPicker.queryByRole('radio', { name: 'Schedule buddy' })).toBeNull();
    await user.click(nextPicker.getByRole('radio', { name: 'orca.createWorker.templates.tester.name' }));
    expect(settings.queryByRole('radio', { name: 'Schedule buddy' })).toBeNull();
    await user.click(canvas.getByRole('button', { name: 'Schedule buddy' }));
    await user.click(settings.getByRole('radio', { name: 'orca.createWorker.plainWorker' }));
    expect(canvas.queryByRole('button', { name: 'Schedule buddy' })).toBeNull();
    expect(settings.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' }).value).toBe('Keep this task');
    await user.click(settings.getByRole('radio', { name: 'Schedule buddy' }));
    expect(canvas.getAllByRole('button', { name: 'Schedule buddy' })).toHaveLength(1);
  });

  async function loadTeamCompanion() {
    const api = window.electronAPI;
    const companion = { id: 'schedule-bot', name: 'Schedule buddy', status: 'active' };
    window.electronAPI = { ...api, localDb: { ...api.localDb, bots: { list: async () => [companion] } } } as typeof api;
    await ensureBotProfilesLoaded(true);
    onTestFinished(async () => {
      window.electronAPI = { ...api, localDb: { ...api.localDb, bots: { list: async () => [] } } } as unknown as typeof api;
      await ensureBotProfilesLoaded(true);
      window.electronAPI = api;
    });
    return companion;
  }

  it('recognizes a directly re-added companion after clearing the team and cancels removal without duplicating it', async () => {
    const owner = 'rebuild-companion-favorite';
    setUpNewTaskFavorites(owner);
    const companion = await loadTeamCompanion();
    const user = userEvent.setup();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit: vi.fn() }} />);
    const addCompanion = async () => {
      const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
      await user.click(picker.getByRole('radio', { name: companion.name }));
      await user.click(picker.getByRole('button', { name: 'orca.teamView.addMember' }));
    };
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await addCompanion();
    await user.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' }));
    const original = listOrcaTeamFavorites(owner);
    expect(original).toHaveLength(1);
    const nav = within(screen.getByRole('navigation'));
    await user.click(nav.getByRole('button', { name: 'orca.teamView.favorites.blank' }));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    expect(canvas.queryByRole('button', { name: companion.name })).toBeNull();
    await user.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    await addCompanion();
    const footer = within(screen.getByRole('dialog').querySelector('footer')!);
    const saved = footer.getByRole('button', { name: `orca.teamView.favorites.removeNamed ${companion.name}` });
    expect(saved.textContent).toBe('orca.teamView.favorites.saved');
    await user.click(saved);
    const confirmation = within(await screen.findByRole('alertdialog'));
    await user.click(confirmation.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(listOrcaTeamFavorites(owner)).toEqual(original);
    expect(nav.getAllByRole('button', { name: companion.name })).toHaveLength(1);
  });

  it.each(['direct', 'blank role'] as const)('saves a local companion from a %s draft', async (entry) => {
    const owner = 'save-team-companion-role';
    setUpNewTaskFavorites(owner);
    const companion = await loadTeamCompanion();
    const legacy = await saveOrcaTeamFavorite(owner, {
      name: 'Existing favorite',
      members: [{ role: 'developer', botId: companion.id, agent: 'codex', model: '', providerId: null }],
    });
    expect(legacy.ok).toBe(true);
    const editDraft: WorkerTeamDraft | undefined = entry === 'blank role' ? {
      members: [{ id: 'blank', values: { ...createWorkerDraft(false), selectedRole: null, customRole: '  ' } }],
      pinnedDevices: [], customRoles: [],
    } : undefined;
    const user = userEvent.setup();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit: vi.fn() }} />);
    const canvas = () => within(screen.getByTestId('worker-team-canvas'));
    if (entry === 'direct') {
      await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
      const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
      await user.click(picker.getByRole('radio', { name: companion.name }));
      await user.click(picker.getByRole('button', { name: 'orca.teamView.addMember' }));
    } else {
      await user.click(canvas().getByRole('button', { name: 'orca.teamView.chooseRole' }));
      const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
      await user.click(settings.getByRole('radio', { name: companion.name }));
    }
    const nav = within(screen.getByRole('navigation'));
    expect(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })).toBeTruthy();
    await user.click(nav.getByRole('button', { name: 'orca.teamView.favorites.saveNew' }));
    const stored = () => listOrcaTeamFavorites(owner).find(({ name }) => name === companion.name);
    expect(stored()?.members).toMatchObject([{ role: companion.name, botId: companion.id }]);
    const favorite = nav.getByRole('button', { name: companion.name });
    const modified = () => within(favorite).queryByText('orca.teamView.favorites.modified');
    expect(modified()).toBeNull();

    if (entry === 'direct') {
      await user.click(canvas().getByRole('button', { name: 'orca.teamView.addMember' }));
      await user.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
      expect(modified()).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'orca.teamView.favorites.update' }));
      expect(stored()?.members.map(({ role }) => role)).toEqual([companion.name, 'reviewer']);
      expect(modified()).toBeNull();
      await user.click(canvas().getByRole('button', { name: companion.name }));
      const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
      await user.click(settings.getByRole('radio', { name: 'orca.createWorker.plainWorker' }));
      expect(settings.getByRole('button', { name: 'orca.teamView.changeRole' }).textContent)
        .toBe('orca.createWorker.templates.reviewer.name');
      expect(modified()).toBeTruthy();
      await user.click(within(favorite.parentElement!).getByRole('button', { name: 'orca.teamView.favorites.renameNamed' }));
      await user.click(screen.getByRole('button', { name: 'orca.teamView.favorites.restore' }));
      expect(modified()).toBeNull();
    }
    const legacyFavorite = nav.getByRole('button', { name: 'Existing favorite' });
    await user.click(legacyFavorite);
    expect(within(legacyFavorite).queryByText('orca.teamView.favorites.modified')).toBeNull();
    expect(screen.getByText('orca.teamView.favorites.saved')).toBeTruthy();
    await user.click(canvas().getByRole('button', { name: 'orca.teamView.addMember' }));
    await user.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    await user.click(screen.getByRole('button', { name: 'orca.teamView.favorites.update' }));
    expect(listOrcaTeamFavorites(owner).find(({ name }) => name === 'Existing favorite')?.members.map(({ role }) => role))
      .toEqual(['developer', 'reviewer']);
    await user.click(favorite);
    expect(modified()).toBeNull();
    expect(screen.getByText('orca.teamView.favorites.saved')).toBeTruthy();
  });

  it.each([
    { previousRole: 'developer', expectedRole: 'developer' },
    { previousRole: null, expectedRole: 'tester' },
    { previousRole: null, expectedRole: null },
  ])('restores a Worker role after leaving a companion draft ($previousRole to $expectedRole)', async ({ previousRole, expectedRole }) => {
    const owner = 'team-companion-role';
    setUpNewTaskFavorites(owner);
    const prefs = readWorkerCreationPrefs();
    writeWorkerCreationPrefs(expectedRole
      ? applyWorkerRolesMutation(prefs, owner, { kind: 'remember', role: 'tester' })
      : ['reviewer', 'developer', 'tester'].reduce((current, role) =>
        applyWorkerRolesMutation(current, owner, { kind: 'forget', role }), prefs));
    const api = window.electronAPI;
    const companion = { id: 'schedule-bot', name: 'Schedule buddy', status: 'active' };
    window.electronAPI = { ...api, localDb: { ...api.localDb, bots: { list: async () => [companion] } } } as typeof api;
    await ensureBotProfilesLoaded(true);
    onTestFinished(async () => {
      window.electronAPI = { ...api, localDb: { ...api.localDb, bots: { list: async () => [] } } } as unknown as typeof api;
      await ensureBotProfilesLoaded(true);
      window.electronAPI = api;
    });
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'companion', values: {
        ...createWorkerDraft(false), selectedRole: previousRole, selectedBotKey: 'local:schedule-bot',
        initialTask: 'Keep this task',
      } }],
      pinnedDevices: [], customRoles: [],
    };
    const onSubmit = vi.fn(() => true);
    const user = userEvent.setup();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit }} />);
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    await user.click(await canvas.findByRole('button', { name: companion.name }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await user.click(settings.getByRole('radio', { name: 'orca.createWorker.plainWorker' }));
    expect(settings.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' }).value).toBe('Keep this task');

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    if (!expectedRole) {
      expect(settings.getByRole('button', { name: 'orca.teamView.chooseRole' })).toBeTruthy();
      expect(canvas.getByRole('button', { name: 'orca.teamView.chooseRole' })).toBeTruthy();
      expect(submit.disabled).toBe(true);
      return;
    }

    const name = `orca.createWorker.templates.${expectedRole}.name`;
    expect(settings.getByRole('button', { name: 'orca.teamView.changeRole' }).textContent).toBe(name);
    expect(canvas.getByRole('button', { name })).toBeTruthy();
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    expect(onSubmit).toHaveBeenCalledWith([
      expect.objectContaining({ form: expect.objectContaining({ role: expectedRole, initialTask: 'Keep this task' }) }),
    ], expect.anything(), expect.anything());
  });

  function submitTeamWithReceipts({ appendTeamId, leadDeviceId, rejectRole }: {
    appendTeamId?: string; leadDeviceId?: string; rejectRole?: string;
  } = {}) {
    const leadSessionId = crypto.randomUUID();
    const teamId = appendTeamId ?? 'new-team';
    let activeTeamId = appendTeamId ?? null;
    const workers: Array<{ workerId: string; sessionId: string; label: string; status: 'idle' }> = [];
    const create = async ({ form, label }: { form: CreateWorkerForm; label: string }): Promise<OrcaMemberCreationResult> => {
      if (form.role === rejectRole) return {
        status: 'not-created', leadSessionId, error: { code: 'OTHER', cause: new Error('Worker rejected') },
      };
      const workerId = `worker-${label}`;
      const workerSessionId = `session-${label}`;
      workers.push({ workerId, sessionId: workerSessionId, label, status: 'idle' });
      activeTeamId = teamId;
      return { status: 'created', leadSessionId, workerId, workerSessionId, label, dispatched: false };
    };
    let run: ReturnType<typeof orcaTeamEnableRuns.start>;
    const submit = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>((members, draft, canvas) => {
      run = orcaTeamEnableRuns.start({
        translate: key => key,
        leadSessionId, leadDeviceId, members, append: create,
        readActiveTeamState: async () => ({ teamId: activeTeamId, hardLimit: 5, workers }),
        ...(appendTeamId ? { expectedTeamId: appendTeamId } : { enableFirst: create }),
      }, draft, undefined, { canvas, appendTeam: appendTeamId ? { id: appendTeamId, existingMembers: [] } : undefined });
      return Boolean(run);
    });
    return { submit, finish: async () => act(async () => { await run!.queue.start(); }) };
  }

  it('keeps explicit team role choices for future members on the same computer until creation', async () => {
    const owner = 'team-panel-role-memory';
    const remote = 'mac-mini';
    const localModel = model('codex/gpt-5.5', ['high'], 'high');
    const pickedModel = model('gpt-5.5', ['low', 'medium', 'high'], 'high');
    const remoteModel = model('codex/remote-default', ['low'], 'low');
    const role = 'Architect';
    setUpNewTaskFavorites(owner);
    mocks.modelsByAgent.codex = [localModel, pickedModel, remoteModel];
    mocks.capabilitiesByAgent.codex = { availableModels: mocks.modelsByAgent.codex };
    mocks.localProviders = [{ id: 'xd', name: 'Local', connected: true, agents: ['codex'],
      models: { codex: [localModel, pickedModel] } }];
    Object.assign(window.electronAPI.localDb.orcaWorkflows, {
      listExecutionDevices: async () => ({ devices: [{ deviceId: remote, name: 'Mac mini', supported: true }] }),
      getCollaborationSettings: async () => ({
        workerHardLimit: 5, workerSoftLimit: 3,
        remoteWorkerModel: { agent: 'codex', model: remoteModel.id, effort: 'low' },
      }),
    });
    const { submit, finish } = submitTeamWithReceipts();
    const props = {
      open: true, executionDevicesEnabled: true, projectSelectionEnabled: false,
      onClose: vi.fn(), onCreate: vi.fn(), forceInitialTeamMode: true,
      leadModel: { agent: 'codex', model: localModel.id } as const,
      teamEnable: { leadName: 'Lead', newTask: { draftKey: owner }, onSubmit: submit },
    };
    const pick = async (roleName = role) => fireEvent.click(await screen.findByRole('radio', { name: roleName }));
    const addLocal = () => fireEvent.click(within(screen.getByTestId('worker-team-local-device')).getByRole('button', { name: 'orca.teamView.addMember' }));
    const expectModel = (id: string) => waitFor(() => expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe(id));
    const permission = () => screen.getByTestId('permission-selector').dataset.mode;
    const view = render(<CreateWorkerPopover {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.addRole' }));
    const customRole = screen.getByRole('textbox', { name: 'orca.createWorker.roleLabel' });
    fireEvent.change(customRole, { target: { value: role } });
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.useCustomRole' }));
    await expectModel(localModel.id);
    fireEvent.click(screen.getByTestId('pick-codex-config'));
    fireEvent.click(screen.getByTestId('permission-selector'));
    expect(permission()).toBe('auto');
    await expectModel(pickedModel.id);
    fireEvent.click(screen.getByTestId('edit-active-effort'));
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), { target: { value: 'First member only' } });
    addLocal();
    await pick();
    await expectModel(pickedModel.id);
    expect(permission()).toBe('auto');
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' }).value).toBe('');
    const inheritedText = 'orca.teamView.inheritedRoleSettings';
    const inherited = () => screen.queryByText(inheritedText);
    expect(screen.getAllByText(inheritedText)).toHaveLength(1);
    expect(inherited()?.parentElement?.textContent).toContain('orca.rolePill.modelLabel');
    await userEvent.hover(inherited()!);
    const inheritedTip = await screen.findByRole('tooltip');
    expect(inheritedTip.textContent).toContain('orca.createWorker.effortLabel');
    expect(inheritedTip.textContent).toContain('orca.teamView.permission');
    await userEvent.hover(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
    expect(await screen.findByRole('radio', { name: 'orca.createWorker.templates.tester.name' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(inherited()).toBeTruthy();
    fireEvent.click(screen.getByTestId('pick-medium-effort'));
    await userEvent.hover(inherited()!);
    const remainingTip = await screen.findByRole('tooltip');
    expect(remainingTip.textContent).not.toContain('orca.createWorker.effortLabel');
    expect(remainingTip.textContent).toContain('orca.teamView.permission');
    await userEvent.hover(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }));
    expect(getProviderModelEffort('codex', 'xd', pickedModel.id)).toBeUndefined();
    view.unmount();

    const single = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} leadModel={props.leadModel} />);
    await pick('orca.createWorker.templates.reviewer.name');
    await expectModel(localModel.id);
    expect(permission()).not.toBe('auto');
    expect(inherited()).toBeNull();
    single.unmount();

    render(<CreateWorkerPopover {...props} />);
    await screen.findByTestId('worker-team-local-device');
    addLocal();
    await pick('orca.createWorker.templates.tester.name');
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
    await pick();
    await expectModel(pickedModel.id);
    expect(inherited()?.parentElement?.textContent).toContain('orca.rolePill.modelLabel');
    fireEvent.click(screen.getByTestId('edit-active-fast'));
    fireEvent.click(screen.getByTestId('pick-home-codex'));
    await expectModel(localModel.id);
    expect(inherited()?.parentElement?.textContent).toContain('orca.teamView.permission');
    await waitFor(() => expect(inherited()).toBeTruthy());
    await userEvent.click(await screen.findByRole('button', { name: /Mac mini.*deviceOnline/ }));
    const computer = within(await screen.findByRole('region', { name: 'Mac mini' }));
    const add = computer.getByRole('button', { name: /orca.teamView.addToComputer/ });
    if (add.getAttribute('aria-expanded') !== 'true') fireEvent.click(add);
    await pick();
    await expectModel(remoteModel.id);
    expect(permission()).toBe('auto');
    expect(inherited()?.parentElement?.textContent).toContain('orca.teamView.permission');
    fireEvent.click(screen.getByTestId('permission-selector'));
    expect(inherited()).toBeNull();

    const scope = newTaskWorkerTeamDraftScope(getDataOwnerGeneration(), owner)!;
    const remembered = readWorkerTeamDraftMemory(scope).roleSettings?.get(role);
    expect(remembered?.models?.size).toBe(1);
    expect(readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory[role]).toBeUndefined();
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    expect(submit.mock.calls[0][0].map(member => member.form.model)).toEqual([
      pickedModel.id, pickedModel.id, localModel.id, remoteModel.id,
    ]);
    expect(submit.mock.calls[0][0].slice(0, 2).map(member => member.form.effort)).toEqual(['low', 'medium']);
    expect(submit.mock.calls[0][0].slice(0, 2).map(member => member.form.initialTask)).toEqual(['First member only', '']);
    for (const member of submit.mock.calls[0][0]) {
      expect(member.form).not.toHaveProperty('pendingModelMemoryEdits');
      expect(member.form).not.toHaveProperty('teamRoleSources');
    }
    expect(getProviderModelEffort('codex', 'xd', pickedModel.id)).toBeUndefined();
    await finish();
    expect(getProviderModelEffort('codex', 'xd', pickedModel.id)).toBe('medium');
    expect(readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory[role]?.modelSelectionByHost?.[
      workerModelSelectionScope(owner, 'local')
    ]).toMatchObject({ model: localModel.id });
  });

  it('keeps role source labels scoped to the device snapshot and clears a catalog fallback', async () => {
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    onTestFinished(() => {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });
    const owner = 'team-role-source-snapshots';
    const local = model('codex/local-role', ['medium'], 'medium');
    const remote = model('codex/remote-role', ['low'], 'low');
    setUpNewTaskFavorites(owner);
    mocks.modelsByAgent.codex = [local, remote];
    mocks.capabilitiesByAgent.codex = { availableModels: [local, remote] };
    Object.assign(window.electronAPI.localDb.orcaWorkflows, {
      listExecutionDevices: async () => ({ devices: [{ deviceId: 'mac-mini', name: 'Mac mini', supported: true }] }),
      getCollaborationSettings: async () => ({
        workerHardLimit: 5, workerSoftLimit: 3, remoteWorkerModel: { agent: 'codex', model: remote.id, effort: 'low' },
      }),
    });
    const scope = newTaskWorkerTeamDraftScope(getDataOwnerGeneration(), owner)!;
    const { result } = renderHook(() => useWorkerTeamDraftMemory(scope));
    const localChoice = { ...createWorkerDraft(false), selectedRole: 'reviewer', model: local.id,
      modelSelectionChosen: true, effort: 'high' as const, permissionChosen: true, selectedWorkerPermissionMode: 'auto' as const };
    const localScope = workerModelSelectionScope(owner, 'local');
    const withModel = rememberTeamRoleEdit(undefined, localChoice, localScope, 'model');
    act(() => result.current[1](memory => ({ ...memory,
      roleSettings: rememberTeamRoleEdit(withModel, localChoice, localScope, 'permission'),
    })));
    render(<CreateWorkerPopover open forceInitialTeamMode executionDevicesEnabled projectSelectionEnabled={false}
      leadModel={{ agent: 'codex', model: local.id }} onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: { draftKey: owner }, onSubmit: vi.fn() }} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    const values = () => readWorkerTeamDraftMemory(scope).draft?.members[0]?.values;
    await waitFor(() => expect(values()?.effort).toBe('medium'));
    expect(values()?.teamRoleSources).toEqual(['model', 'permission']);
    const selectComputer = async (name: string | RegExp) => {
      const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
      fireEvent.keyDown(picker, { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name }));
    };
    await selectComputer(/Mac mini/);
    await waitFor(() => expect(values()?.model).toBe(remote.id));
    expect(values()?.teamRoleSources).toEqual(['permission']);
    await selectComputer('orca.createWorker.thisComputer');
    await waitFor(() => expect(values()?.model).toBe(local.id));
    expect(values()?.effort).toBe('medium');
    expect(values()?.teamRoleSources).toEqual(['model', 'permission']);
  });

  it('applies staged team role settings when switching a member to another computer', async () => {
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    onTestFinished(() => {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });
    const owner = 'team-role-switch-computer';
    const localDefault = model('codex/local-default', ['medium'], 'medium');
    const localPicked = model('codex/local-picked', ['low', 'medium'], 'medium');
    const remoteDefault = model('codex/remote-default', ['low', 'high'], 'high');
    const remotePicked = model('codex/remote-picked', ['low', 'medium'], 'medium');
    setUpNewTaskFavorites(owner);
    mocks.modelsByAgent.codex = [localDefault, localPicked, remoteDefault, remotePicked];
    mocks.capabilitiesByAgent.codex = { availableModels: mocks.modelsByAgent.codex };
    Object.assign(window.electronAPI.localDb.orcaWorkflows, {
      listExecutionDevices: async () => ({ devices: [{ deviceId: 'mac-mini', name: 'Mac mini', supported: true }] }),
      getCollaborationSettings: async () => ({
        workerHardLimit: 5, workerSoftLimit: 3, remoteWorkerModel: { agent: 'codex', model: remoteDefault.id, effort: 'high' },
      }),
    });
    const scope = newTaskWorkerTeamDraftScope(getDataOwnerGeneration(), owner)!;
    const { result } = renderHook(() => useWorkerTeamDraftMemory(scope));
    const localScope = workerModelSelectionScope(owner, 'local');
    const remoteScope = workerModelSelectionScope(owner, 'mac-mini');
    const localChoice = {
      ...createWorkerDraft(false), selectedRole: 'reviewer', agent: 'codex' as const,
      model: localPicked.id, effort: 'low' as const, modelSelectionChosen: true,
    };
    const remoteChoice = {
      ...createWorkerDraft(false), selectedRole: 'reviewer', agent: 'codex' as const,
      model: remotePicked.id, effort: 'low' as const, modelSelectionChosen: true,
    };
    const testerEffortOnly = {
      ...createWorkerDraft(false), selectedRole: 'tester', effort: 'low' as const, modelSettingsEdited: true as const,
    };
    const seeded = rememberTeamRoleEdit(
      rememberTeamRoleEdit(
        rememberTeamRoleEdit(undefined, localChoice, localScope, 'model'),
        remoteChoice,
        remoteScope,
        'model',
      ),
      testerEffortOnly,
      remoteScope,
      'effort',
    );
    act(() => result.current[1](memory => ({ ...memory, roleSettings: seeded })));
    render(<CreateWorkerPopover open forceInitialTeamMode executionDevicesEnabled projectSelectionEnabled={false}
      leadModel={{ agent: 'codex', model: localDefault.id }} onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: { draftKey: owner }, onSubmit: vi.fn() }} />);
    const selectComputer = async (name: string | RegExp) => {
      const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
      fireEvent.keyDown(picker, { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name }));
    };
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    const first = () => readWorkerTeamDraftMemory(scope).draft?.members[0]?.values;
    await waitFor(() => expect(first()?.model).toBe(localPicked.id));
    await selectComputer(/Mac mini/);
    await waitFor(() => expect(first()?.model).toBe(remotePicked.id));
    expect(first()?.effort).toBe('low');
    expect(first()?.teamRoleSources).toEqual(['model', 'effort']);

    const computer = within(await screen.findByRole('region', { name: 'Mac mini' }));
    const add = computer.getByRole('button', { name: /orca.teamView.addMember|orca.teamView.addToComputer/ });
    if (add.getAttribute('aria-expanded') !== 'true') fireEvent.click(add);
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    const second = () => readWorkerTeamDraftMemory(scope).draft?.members[1]?.values;
    await waitFor(() => expect(second()?.model).toBe(remotePicked.id));
    await selectComputer('orca.createWorker.thisComputer');
    await waitFor(() => expect(second()?.model).toBe(localPicked.id));
    expect(second()?.effort).toBe('low');
    expect(second()?.teamRoleSources).toEqual(['model', 'effort']);

    fireEvent.click(within(screen.getByTestId('worker-team-local-device')).getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.templates.tester.name' }));
    const third = () => readWorkerTeamDraftMemory(scope).draft?.members[2]?.values;
    await waitFor(() => expect(third()?.model).toBe(localDefault.id));
    await selectComputer(/Mac mini/);
    await waitFor(() => expect(third()?.model).toBe(remoteDefault.id));
    expect(third()?.effort).toBe('low');
    expect(third()?.teamRoleSources).toEqual(['effort']);
  });

  it.each(['single', 'team'] as const)('uses the remote role model before the collaboration default in %s creation', async mode => {
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    onTestFinished(() => {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });
    const owner = 'remote-role-priority';
    const target = 'mac-mini';
    const scope = workerModelSelectionScope(owner, target);
    setUpNewTaskFavorites(owner);
    const rememberedModel = model('codex/remembered', ['high']);
    const defaultModel = model('codex/remote-default', ['low']);
    mocks.modelsByAgent.codex = [rememberedModel, defaultModel];
    mocks.capabilitiesByAgent.codex = { availableModels: [rememberedModel, defaultModel] };
    Object.assign(window.electronAPI.localDb.orcaWorkflows, {
      listExecutionDevices: async () => ({ devices: [{ deviceId: target, name: 'Mac mini', supported: true }] }),
      getCollaborationSettings: async () => ({
        workerHardLimit: 5, workerSoftLimit: 3,
        remoteWorkerModel: { agent: 'codex', model: defaultModel.id, effort: 'low' },
      }),
    });
    writeWorkerCreationPrefs(rememberWorkerRoleSubmission(readWorkerCreationPrefs(), owner, {
      role: 'reviewer',
      model: { scope, selection: { agent: 'codex', agentDeviceId: null, model: rememberedModel.id,
        effort: 'high', fast: false, providerId: null } },
    }));
    const { submit, finish } = submitTeamWithReceipts();
    const onCreate = vi.fn();
    const team = mode === 'team';
    render(<CreateWorkerPopover open leadSessionId={team ? undefined : 'lead'} executionDevicesEnabled
      projectSelectionEnabled={false} onClose={vi.fn()} onCreate={onCreate}
      teamEnable={team ? { leadName: 'Lead', newTask: {}, onSubmit: submit } : undefined} />);
    const roleName = (role: string) => `orca.createWorker.templates.${role}.name`;
    if (team) {
      fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
      await screen.findByRole('radio', { name: roleName('reviewer') });
      await userEvent.keyboard('{Escape}');
      await userEvent.click(await screen.findByRole('button', { name: /Mac mini.*deviceOnline/ }));
      const computer = within(await screen.findByRole('region', { name: 'Mac mini' }));
      const add = computer.getByRole('button', { name: /orca.teamView.addToComputer/ });
      if (add.getAttribute('aria-expanded') !== 'true') fireEvent.click(add);
      fireEvent.click(await screen.findByRole('radio', { name: roleName('reviewer') }));
    } else {
      fireEvent.click(screen.getByRole('radio', { name: roleName('reviewer') }));
      await openMoreSettings();
      fireEvent.keyDown(await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    }
    const expectModel = async (id: string, effort: string) => {
      await waitFor(() => {
        const selector = screen.getByTestId('model-selector');
        expect(selector.firstChild?.textContent).toBe(id);
        expect(selector.dataset.effort).toBe(effort);
      });
    };
    await expectModel(rememberedModel.id, 'high');
    expect(screen.queryByText('settings.collaboration.remoteWorkerModelUnavailable')).toBeNull();
    const selectRole = async (role: string) => {
      if (team) fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
      fireEvent.click(await screen.findByRole('radio', { name: roleName(role) }));
    };
    await selectRole('tester');
    await expectModel(defaultModel.id, 'low');
    await selectRole('reviewer');
    await expectModel(rememberedModel.id, 'high');
    await selectRole('tester');
    await expectModel(defaultModel.id, 'low');
    const send = screen.getByRole<HTMLButtonElement>('button', {
      name: team ? 'orca.newTaskTeam.writeToLead' : 'orca.createWorker.submit',
    });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    const expected = expect.objectContaining({ role: 'tester', executionDeviceId: target, model: defaultModel.id, effort: 'low' });
    if (team) {
      expect(submit).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ form: expected })], expect.anything(), expect.anything());
      await finish();
    } else {
      await waitFor(() => expect(onCreate).toHaveBeenCalledExactlyOnceWith(expected));
    }
    const memories = readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory;
    expect(memories.tester?.modelSelectionByHost?.[scope]).toBeUndefined();
    expect(memories.reviewer?.modelSelectionByHost?.[scope]).toMatchObject({ model: rememberedModel.id });
  });

  it.each([
    { mode: 'single', remoteDefault: false },
    { mode: 'team', remoteDefault: false },
    { mode: 'single', remoteDefault: true },
    { mode: 'team', remoteDefault: true },
  ])('restores the current $mode model settings when revisiting a computer (remote default: $remoteDefault)', async ({ mode, remoteDefault }) => {
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    onTestFinished(() => {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });
    const owner = 'execution-model-snapshots';
    setUpNewTaskFavorites(owner);
    const local = model('codex/local-role', ['medium', 'high'], 'high');
    const remote = model('codex/remote-role', ['medium', 'high'], 'high');
    const fallback = model('codex/remote-default', ['low', 'medium'], 'low');
    mocks.modelsByAgent.codex = [local, remote, fallback];
    mocks.capabilitiesByAgent.codex = { availableModels: mocks.modelsByAgent.codex };
    Object.assign(window.electronAPI.localDb.orcaWorkflows, {
      listExecutionDevices: async () => ({ devices: [{ deviceId: 'mac-mini', name: 'Mac mini', supported: true }] }),
      getCollaborationSettings: async () => ({
        workerHardLimit: 5, workerSoftLimit: 3,
        ...(remoteDefault ? { remoteWorkerModel: { agent: 'codex', model: fallback.id, effort: 'low' } } : {}),
      }),
    });
    const localScope = workerModelSelectionScope(owner, 'local');
    const remoteScope = workerModelSelectionScope(owner, 'mac-mini');
    const selection = (id: string) => ({ agent: 'codex' as const, agentDeviceId: null, model: id,
      effort: 'high' as const, fast: false, providerId: null });
    const initial = rememberWorkerRoleSubmission(readWorkerCreationPrefs(), owner, {
      role: 'reviewer', model: { scope: localScope, selection: selection(local.id) },
    });
    let prefs = rememberWorkerRoleSubmission(initial, owner, {
      role: 'tester', model: { scope: remoteScope, selection: selection(remote.id) },
    });
    if (!remoteDefault) prefs = rememberWorkerRoleSubmission(prefs, owner, {
      role: 'reviewer', model: { scope: remoteScope, selection: selection(remote.id) },
    });
    writeWorkerCreationPrefs(prefs);
    const team = mode === 'team';
    render(<CreateWorkerPopover open leadSessionId={team ? undefined : 'lead'} executionDevicesEnabled
      projectSelectionEnabled={false} onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={team ? { leadName: 'Lead', newTask: {}, onSubmit: vi.fn() } : undefined} />);
    const roleName = (role: string) => `orca.createWorker.templates.${role}.name`;
    if (team) fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    fireEvent.click(await screen.findByRole('radio', { name: roleName('reviewer') }));
    if (!team) await openMoreSettings();
    const selectComputer = async (name: string | RegExp) => {
      const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
      fireEvent.keyDown(picker, { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name }));
    };
    const expectModel = async (id: string, effort: string) => {
      await waitFor(() => {
        const selector = screen.getByTestId('model-selector');
        expect(selector.firstChild?.textContent).toBe(id);
        expect(selector.dataset.effort).toBe(effort);
      });
    };
    await expectModel(local.id, 'high');
    fireEvent.click(screen.getByTestId('pick-medium-effort'));
    await expectModel(local.id, 'medium');
    await selectComputer(/Mac mini/);
    const firstRemoteModel = remoteDefault ? fallback.id : remote.id;
    await expectModel(firstRemoteModel, remoteDefault ? 'low' : 'high');
    fireEvent.click(screen.getByTestId('pick-medium-effort'));
    await expectModel(firstRemoteModel, 'medium');
    await selectComputer('orca.createWorker.thisComputer');
    await expectModel(local.id, 'medium');
    await selectComputer(/Mac mini/);
    await expectModel(firstRemoteModel, 'medium');
    if (team) fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
    fireEvent.click(await screen.findByRole('radio', { name: roleName('tester') }));
    await expectModel(remote.id, 'high');
    if (team) fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
    fireEvent.click(await screen.findByRole('radio', { name: roleName('reviewer') }));
    await expectModel(firstRemoteModel, team ? 'medium' : remoteDefault ? 'low' : 'high');
    await selectComputer('orca.createWorker.thisComputer');
    await expectModel(local.id, team ? 'medium' : 'high');
  });

  it.each([
    ['', 'Review the release checklist'],
    ['Review the migration', 'Review the migration'],
  ])('remembers the reviewer task after submitting a new team with task %j', async (initialTask, rememberedTask) => {
    const owner = 'new-task-reviewer-memory';
    setUpNewTaskFavorites(owner);
    writeWorkerCreationPrefs(applyWorkerRolesMutation(readWorkerCreationPrefs(), owner, {
      kind: 'remember', role: 'reviewer', task: 'Review the release checklist',
    }));
    const { submit, finish } = submitTeamWithReceipts();
    const editDraft: WorkerTeamDraft = {
      members: [{
        id: 'reviewer', values: { ...createWorkerDraft(false), selectedRole: 'reviewer', initialTask },
      }],
      pinnedDevices: [], customRoles: [],
    };
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit: submit }} />);

    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);

    expect(submit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask }) }),
    ], expect.anything(), expect.anything());
    await finish();
    expect(readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory.reviewer?.task).toBe(rememberedTask);
  });

  const pickNewTaskFavorite = async (name: string) => {
    const favorite = await screen.findByRole<HTMLButtonElement>('button', { name });
    await waitFor(() => expect(favorite.disabled).toBe(false));
    await act(async () => fireEvent.click(favorite));
  };

  it.each(['effort', 'Fast'] as const)('preserves only edited %s in a reopened team draft', async setting => {
    const owner = 'reopen-team-model-settings';
    setUpNewTaskFavorites(owner);
    const lead = model('gpt-5.5', ['low', 'high'], 'high');
    mocks.modelsByAgent.codex = [lead];
    mocks.capabilitiesByAgent.codex = { availableModels: [lead], hasFastMode: true } as never;
    mocks.localProviders = [{ id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], models: { codex: [lead] } }];
    const { submit, finish } = submitTeamWithReceipts();
    const leadModel = { agent: 'codex', model: lead.id, effort: 'high', fast: false } as const;
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'tester', values: { ...createWorkerDraft(false), selectedRole: 'tester' } }],
      pinnedDevices: [], customRoles: [],
    };
    const props = { open: true, onClose: vi.fn(), onCreate: vi.fn(), leadModel };
    const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    const view = render(<CreateWorkerPopover {...props}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit: submit }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    fireEvent.click(screen.getByTestId(setting === 'effort' ? 'edit-active-effort' : 'edit-active-fast'));
    const expected = setting === 'effort' ? { effort: 'low' } : { fast: true };
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    expect(submit).toHaveBeenCalledOnce();
    const [queued, saved] = submit.mock.calls[0];
    const values = saved.members[0].values;
    expect(values).toMatchObject({ ...expected, modelSettingsEdited: true, modelSelectionChosen: false });
    expect(snapshotWorkerTeamMember(values)).toMatchObject(expected);
    expect(snapshotWorkerTeamMember(values)).not.toHaveProperty('modelSettingsEdited');
    expect(queued[0].form).toMatchObject(expected);
    expect(queued[0].form).not.toHaveProperty('modelSettingsEdited');
    view.unmount();
    render(<CreateWorkerPopover {...props}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft: saved, onSubmit: submit }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    const selector = screen.getByTestId('model-selector');
    expect(setting === 'effort' ? selector.dataset.effort : selector.dataset.fast).toBe(setting === 'effort' ? 'low' : 'true');
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1][0][0].form).toMatchObject(expected);
    await finish();
    const prefs = readWorkerCreationPrefs();
    expect(readWorkerRolePrefs(prefs, owner).memory.tester?.modelSelectionByHost).toBeUndefined();
    expect(prefs.modelSelectionByHost?.[workerModelSelectionScope(owner, 'local')]).toBeUndefined();
    expect(JSON.stringify(prefs)).not.toContain('modelSettingsEdited');
  });

  it.each([
    ['effort', true], ['Fast', true], ['effort', false], ['Fast', false],
  ] as const)('reloads team draft %s with member override = %s', async (setting, edited) => {
    const owner = 'reloaded-team-model-settings';
    setUpNewTaskFavorites(owner);
    const lead = model('gpt-5.5', ['low', 'high'], 'high');
    mocks.modelsByAgent.codex = [lead];
    mocks.capabilitiesByAgent.codex = { availableModels: [lead], hasFastMode: true } as never;
    mocks.localProviders = [{ id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], models: { codex: [lead] } }];
    const { submit } = submitTeamWithReceipts();
    const leadModel = { agent: 'codex', model: lead.id, effort: 'high', fast: false } as const;
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'tester', values: { ...createWorkerDraft(false), selectedRole: 'tester' } }],
      pinnedDevices: [], customRoles: [],
    };
    const props = { open: true, onClose: vi.fn(), onCreate: vi.fn(), leadModel };
    const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    const view = render(<CreateWorkerPopover {...props}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit: submit }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    if (edited) fireEvent.click(screen.getByTestId(setting === 'effort' ? 'edit-active-effort' : 'edit-active-fast'));
    const expected = setting === 'effort' ? { effort: 'low' as const } : { fast: true };
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    const [queued, saved] = submit.mock.calls[0];
    view.unmount();
    setNewMakerDraftOwner(owner);
    onTestFinished(() => setNewMakerDraftOwner(null));
    patchDraft({ collab: { enabled: true, worker: 'codex', team: { version: 1, draft: saved, members: queued } } });
    const key = `xdt:newMakerTeamDraft:v1:${owner}`;
    await waitFor(() => expect(window.localStorage.getItem(key)).not.toBeNull());
    expect(JSON.parse(window.localStorage.getItem(key)!).team.draft.members[0].values).not.toHaveProperty('modelSettingsEdited');
    setNewMakerDraftOwner(null);
    setNewMakerDraftOwner(owner);
    const reloaded = getNewMakerDraft().collab.team!;
    render(<CreateWorkerPopover {...props} leadModel={edited ? leadModel : { ...leadModel, ...expected }}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft: reloaded.draft, onSubmit: submit }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    const selector = screen.getByTestId('model-selector');
    expect(setting === 'effort' ? selector.dataset.effort : selector.dataset.fast).toBe(setting === 'effort' ? 'low' : 'true');
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    expect(submit.mock.calls[1][0][0].form).toMatchObject(expected);
  });

  it.each(['plugin engine', 'model group'] as const)('keeps the companion default in a team request when the Lead uses a %s', async route => {
    setUpNewTaskFavorites('companion-default-team');
    const bot = { id: 'companion-default-worker', name: 'Writing buddy', avatar: '✍️', avatarColor: 'violet' };
    const leadSessionId = 'companion-default-lead';
    const enableOrca = vi.fn(async (_leadId: string, _options: Parameters<typeof window.electronAPI.maker.enableOrca>[1]) => ({
      workerId: 'worker-companion-default', workerSessionId: 'session-companion-default', dispatched: false,
    }));
    Object.assign(window.electronAPI, {
      maker: { ...window.electronAPI.maker, enableOrca },
      localDb: {
        ...window.electronAPI.localDb,
        bots: { list: async () => [bot] },
        orcaWorkflows: {
          ...window.electronAPI.localDb.orcaWorkflows,
          listWorkersByLeads: async () => ({ [leadSessionId]: [] }),
          getByLeadSession: async () => null,
        },
      },
    });
    await ensureBotProfilesLoaded(true);
    mocks.modelGroupsConfig = { routes: [{
      id: 'team-lead-group', name: 'Lead group', strategy: 'priority',
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'codex/gpt-5.5' }],
    }], sourceRoutes: [] };
    const props = {
      open: true, leadSessionId, leadName: 'Lead', eligible: true, viewId: 'companion-default-team',
      onClose: vi.fn(), onCreate: vi.fn(), onFirstCreated: vi.fn(), enableFirst: createOrcaEnableRequest(),
      projectSelectionEnabled: false, pluginEnginesEnabled: true,
    };
    const view = render(<OrcaTeamEnableDialog {...props} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
    fireEvent.click(picker.getByRole('radio', { name: bot.name }));
    fireEvent.click(picker.getByRole('button', { name: 'orca.teamView.addMember' }));
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start' });
    await waitFor(() => expect(start.disabled).toBe(false));
    const leadModel = route === 'plugin engine'
      ? { agent: 'acp', model: 'dsh-pro', providerId: 'acp-plugin:dsh-acp:dsh' } as const
      : { agent: 'codex', model: 'codex/gpt-5.5', modelGroup: 'team-lead-group' } as const;
    view.rerender(<OrcaTeamEnableDialog {...props} leadModel={leadModel} />);
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(enableOrca).toHaveBeenCalledOnce());
    const [leadId, options] = enableOrca.mock.calls[0];
    expect(leadId).toBe(leadSessionId);
    expect(options).toMatchObject({ botId: bot.id, model: '' });
    expect(options).not.toHaveProperty('modelGroup');
    expect(options.workerAgent).not.toBe('acp');
  });

  it('offers team creation for a local SSH Lead while keeping local-only choices closed', () => {
    render(<CreateWorkerPopover open sshRemote leadSessionId="ssh-lead" onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', onSubmit: vi.fn() }} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    expect(screen.queryByRole('button', { name: 'orca.createWorker.submit' })).toBeNull();
    expect(screen.getByTestId('worker-team-local-device')).toBeTruthy();
    expect(screen.queryByTestId('worker-execution-device')).toBeNull();
    expect(mocks.pluginEngineCalls.some(call => call.enabled)).toBe(false);
  });

  it('keeps team mode closed when Device Link controls an SSH Lead on another computer', () => {
    render(<CreateWorkerPopover open sshRemote deviceId="host-b" leadSessionId="ssh-lead"
      onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      appendTeam={{ id: 'active-team', existingMembers: [] }} appendTeamLimits={{ activeCount: 1, hardLimit: 5 }}
      teamEnable={{ leadName: 'Lead', onSubmit: vi.fn() }} />);
    expect(screen.queryByRole('radio', { name: 'orca.teamMode.team' })).toBeNull();
    expect(screen.queryByTestId('worker-team-canvas')).toBeNull();
  });

  it('applies a late Lead model to an unconfigured team member', async () => {
    setUpNewTaskFavorites('late-team-lead-model');
    const fallback = model('codex/gpt-5.5');
    const lead = model('gpt-5.5');
    mocks.modelsByAgent.codex = [fallback, lead];
    mocks.capabilitiesByAgent.codex = { availableModels: [fallback, lead] };
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'tester', values: { ...createWorkerDraft(false), selectedRole: 'tester' } }],
      pinnedDevices: [], customRoles: [],
    };
    const props = { open: true, onClose: vi.fn(), onCreate: vi.fn(),
      teamEnable: { leadName: 'Lead', newTask: {}, editDraft, onSubmit: vi.fn() } };
    const view = render(<CreateWorkerPopover {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe(fallback.id);
    view.rerender(<CreateWorkerPopover {...props} leadModel={{ agent: 'codex', model: lead.id }} />);
    await waitFor(() => expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe(lead.id));
  });

  it('applies late Lead effort on the same model to an unconfigured team member', async () => {
    setUpNewTaskFavorites('late-team-lead-model');
    const lead = model(createWorkerDraft(false).model, ['low', 'high'], 'high');
    mocks.modelsByAgent.codex = [lead];
    mocks.capabilitiesByAgent.codex = { availableModels: [lead] };
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'tester', values: { ...createWorkerDraft(false), selectedRole: 'tester' } }],
      pinnedDevices: [], customRoles: [],
    };
    const props = { open: true, onClose: vi.fn(), onCreate: vi.fn(),
      teamEnable: { leadName: 'Lead', newTask: {}, editDraft, onSubmit: vi.fn() } };
    const view = render(<CreateWorkerPopover {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    expect(screen.getByTestId('model-selector').dataset.effort).toBe('high');
    view.rerender(<CreateWorkerPopover {...props} leadModel={{ agent: 'codex', model: lead.id, effort: 'low' }} />);
    await waitFor(() => expect(screen.getByTestId('model-selector').dataset.effort).toBe('low'));
  });

  it.each([0, 2])('restores a single companion launch with %i source messages', async messageCount => {
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate}
      companionLaunchContext={{ companionName: 'Companion', messageCount, initialDraft: '  Review the handoff  ' }} />);
    const task = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.companionGoalLabel' });
    expect(task.value).toBe('Review the handoff');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      carrySourceContext: messageCount > 0, initialTask: 'Review the handoff',
    })));
  });

  it.each([0, 2])('explains a missing companion team goal with %i recent messages', async messageCount => {
    setUpNewTaskFavorites('companion-team-goal');
    const onSubmit = vi.fn(() => true);
    render(<CreateWorkerPopover open forceInitialTeamMode leadSessionId="lead" projectSelectionEnabled={false}
      onClose={vi.fn()} onCreate={vi.fn()} teamEnable={{ leadName: 'Lead', onSubmit }}
      favoritesContext={{ leadSessionId: 'lead', leadIsOnCurrentComputer: true, capabilities: { supportsOrcaWorkerProject: true } }}
      companionLaunchContext={{ companionName: 'Companion', messageCount, latestTopic: null }} />);
    const role = 'orca.createWorker.templates.reviewer.name';
    fireEvent.click(await screen.findByRole('radio', { name: role }));
    const goal = screen.getByRole('textbox', { name: 'orca.createWorker.companionGoalLabel' });
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start' });
    const carry = messageCount ? screen.getByRole('checkbox', { name: /orca.createWorker.carrySourceContext/ }) : null;
    if (carry) {
      await waitFor(() => expect(start.disabled).toBe(false));
      fireEvent.click(carry);
    }
    fireEvent.change(goal, { target: { value: '   ' } });
    expect(start.disabled).toBe(true);
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    expect(screen.queryAllByText('orca.teamView.favorites.fix.model')).toHaveLength(0);
    expect(canvas.getByRole('button', { name: role, description: /orca.createWorker.companionGoalRequired/ })).toBeTruthy();
    expect(start.closest('footer')?.textContent).toContain('orca.createWorker.companionGoalRequired');
    if (carry) fireEvent.click(carry);
    else fireEvent.change(goal, { target: { value: 'Review the release notes' } });
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(screen.queryByText('orca.createWorker.companionGoalRequired')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(['new task', 'existing session'] as const)('keeps added and reassigned team tasks empty for %s', async (entry) => {
    const owner = 'team-initial-tasks';
    const remembered = 'Review the release checklist';
    const newTask = entry === 'new task' ? {} : undefined;
    setUpNewTaskFavorites(owner);
    writeWorkerCreationPrefs(applyWorkerRolesMutation(readWorkerCreationPrefs(), owner, {
      kind: 'remember', role: 'reviewer', task: remembered,
    }));
    render(<CreateWorkerPopover open leadSessionId={newTask ? undefined : 'lead'} onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask, onSubmit: vi.fn() }} />);
    const instruction = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    const role = (name: string) => `orca.createWorker.templates.${name}.name`;
    const pickRole = async (name: string) => fireEvent.click(await screen.findByRole('radio', { name: role(name) }));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const add = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
    await waitFor(() => expect(add.disabled).toBe(false));
    if (add.getAttribute('aria-expanded') !== 'true') fireEvent.click(add);
    await pickRole('reviewer');
    expect(instruction().value).toBe('');
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const reviewer = canvas.getByRole('button', { name: role('reviewer') });
    expect(reviewer.getAttribute('title')).toBeNull();
    const fill = () => screen.queryByRole('button', { name: 'orca.teamView.fillInitialTask' });
    const append = () => screen.queryByRole('button', { name: 'orca.teamView.appendInitialTask' });
    const fillButton = fill()!;
    expect(fillButton.hasAttribute('title')).toBe(false);
    await userEvent.hover(fillButton);
    expect((await screen.findByRole('tooltip')).textContent).toBe(remembered);
    expect(instruction().value).toBe('');
    await userEvent.hover(instruction());
    fireEvent.click(fillButton);
    expect(document.activeElement).toBe(instruction());
    expect(instruction().value).toBe(remembered);
    expect(within(reviewer).getByText(remembered)).toBeTruthy();
    expect(reviewer.getAttribute('title')).toBe(remembered);
    expect(append()).toBeNull();
    fireEvent.change(instruction(), { target: { value: `  ${remembered}\n  ` } });
    expect(append()).toBeNull();
    fireEvent.change(instruction(), { target: { value: 'Keep the existing task.' } });
    expect(fill()).toBeNull();
    fireEvent.click(append()!);
    const appended = `Keep the existing task.\n${remembered}`;
    expect(instruction().value).toBe(appended);
    expect(append()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
    await pickRole('tester');
    expect(instruction().value).toBe(appended);
    expect(screen.getByRole('button', { name: 'orca.teamView.appendInitialTask' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    const developer = canvas.getByRole('button', { name: role('developer') });
    fireEvent.click(developer);
    expect(instruction().value).toBe('');
    expect(screen.queryByRole('button', { name: /^orca\.teamView\.fillInitialTask/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
    await pickRole('tester');
    expect(instruction().value).toBe('');
    expect(within(canvas.getByRole('button', { name: role('tester') }))
      .queryByText('orca.createWorker.initialTaskLabel:', { exact: false })).toBeNull();
  });

  it('updates the new team assignment hint when one member has instructions', async () => {
    setUpNewTaskFavorites('new-team-assignment-hint');
    render(<CreateWorkerPopover open leadSessionId="lead" projectSelectionEnabled={false} onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', onSubmit: vi.fn() }} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const template = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.developmentReview' });
    await waitFor(() => expect(template.disabled).toBe(false));
    fireEvent.click(template);
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    expect(canvas.getByText('orca.teamView.leadAssignsWork', { exact: false })).toBeTruthy();
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    const task = screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    fireEvent.change(task, { target: { value: 'Review the release notes' } });
    expect(canvas.getByText('orca.teamView.unassignedByLead', { exact: false })).toBeTruthy();
    expect(await screen.findByText('orca.teamView.waitForLead')).toBeTruthy();
    fireEvent.change(task, { target: { value: '   ' } });
    expect(canvas.getByText('orca.teamView.leadAssignsWork', { exact: false })).toBeTruthy();
  });

  it('prefills only single creation and keeps append examples out of submitted tasks', async () => {
    const owner = 'append-starter-tasks';
    setUpNewTaskFavorites(owner);
    const onSubmit = vi.fn(() => true);
    const onSingleSubmit = vi.fn(() => true);
    render(<CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={vi.fn()}
      onSingleSubmit={onSingleSubmit} projectSelectionEnabled={false}
      appendTeam={{ id: 'active-team', existingMembers: [] }} appendTeamLimits={{ activeCount: 1, hardLimit: 5 }}
      teamEnable={{ leadName: 'Lead', onSubmit }} />);
    const task = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    const role = (name: string) => `orca.createWorker.templates.${name}.name`;
    const template = (name: string) => `orca.createWorker.templates.${name}.task`;
    fireEvent.click(screen.getByRole('radio', { name: role('reviewer') }));
    expect(task().value).toBe(template('reviewer'));
    fireEvent.click(screen.getByRole('radio', { name: role('tester') }));
    expect(task().value).toBe(template('tester'));
    fireEvent.change(task(), { target: { value: 'Keep this instruction' } });
    fireEvent.click(screen.getByRole('radio', { name: role('reviewer') }));
    expect(task().value).toBe('Keep this instruction');

    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const addRole = async (name: string) => {
      fireEvent.click(screen.getAllByRole('button', { name: 'orca.teamView.addMember' })[0]);
      const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
      fireEvent.click(picker.getByRole('radio', { name: role(name) }));
    };
    const changeRole = async (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.changeRole' }));
      fireEvent.click(await screen.findByRole('radio', { name: role(name) }));
    };
    await addRole('reviewer');
    expect(task().value).toBe('');
    expect(task().placeholder).toBe('orca.createWorker.templates.reviewer.example');
    await changeRole('tester');
    expect(task().value).toBe('');
    expect(task().placeholder).toBe('orca.createWorker.templates.tester.example');
    expect(canvas.getByText('orca.teamView.leadAssignsWork', { exact: false })).toBeTruthy();
    expect(screen.getByText('orca.teamView.waitForLead')).toBeTruthy();
    fireEvent.change(task(), { target: { value: 'Only check the release notes' } });
    await changeRole('reviewer');
    expect(task().value).toBe('Only check the release notes');
    await addRole('tester');
    expect(task().value).toBe('');
    expect(canvas.getByText('orca.teamView.unassignedByLead', { exact: false })).toBeTruthy();
    expect(screen.getByText('orca.teamView.waitForLead')).toBeTruthy();
    fireEvent.click(canvas.getByRole('button', { name: role('reviewer') }));
    expect(task().value).toBe('Only check the release notes');
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask: 'Only check the release notes' }) }),
      expect.objectContaining({ form: expect.objectContaining({ role: 'tester', initialTask: '' }) }),
    ], expect.anything(), expect.anything());
    expect(onSingleSubmit).not.toHaveBeenCalled();
  });

  it('uses a remembered task for an appended favorite only after filling it explicitly', async () => {
    const owner = 'append-favorite-task';
    const remembered = 'Review the release checklist';
    setUpNewTaskFavorites(owner);
    writeWorkerCreationPrefs(rememberWorkerRoleSubmission(readWorkerCreationPrefs(), owner, { role: 'reviewer', task: remembered }));
    expect((await saveOrcaTeamFavorite(owner, { name: 'Release review', members: [
      { role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' },
    ] })).ok).toBe(true);
    const onSubmit = vi.fn(() => true);
    render(<CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      appendTeam={{ id: 'favorite-team', existingMembers: [] }} appendTeamLimits={{ activeCount: 1, hardLimit: 5 }}
      favoritesContext={{ leadSessionId: 'lead', leadIsOnCurrentComputer: true, capabilities: { supportsOrcaWorkerProject: true } }}
      teamEnable={{ leadName: 'Lead', onSubmit }} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await pickNewTaskFavorite('Release review');
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    const task = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    expect(task.value).toBe('');
    expect(task.placeholder).toBe('orca.createWorker.templates.reviewer.example');
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.fillInitialTask' }));
    expect(task.value).toBe(remembered);
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask: remembered }) }),
    ], expect.anything(), expect.anything());
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['built-in default', 'orca.createWorker.templates.reviewer.task'],
    ['too long to remember', 'x'.repeat(2001)],
    ['edited', 'Review the migration'],
  ])(
    'keeps the single-form role memory consistent after submitting a %s team task',
    async (scenario, initialTask) => {
      const owner = 'team-task-memory';
      const remembered = 'Review the release checklist';
      setUpNewTaskFavorites(owner);
      writeWorkerCreationPrefs(applyWorkerRolesMutation(readWorkerCreationPrefs(), owner, {
        kind: 'remember', role: 'reviewer', task: remembered,
      }));
      const { submit, finish } = submitTeamWithReceipts();
      const team = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
        teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit: submit }} />);
      fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
      const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
      const role = 'orca.createWorker.templates.reviewer.name';
      fireEvent.click(picker.getByRole('radio', { name: role }));
      const task = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
      expect(task().value).toBe('');
      if (initialTask) fireEvent.change(task(), { target: { value: initialTask } });
      const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
      await waitFor(() => expect(send.disabled).toBe(false));
      fireEvent.click(send);
      expect(submit).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask }) }),
      ], expect.anything(), expect.anything());
      await finish();
      const expected = scenario === 'edited' ? initialTask : remembered;
      expect(readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory.reviewer?.task).toBe(expected);
      team.unmount();
      render(<CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={vi.fn()} />);
      fireEvent.click(screen.getByRole('radio', { name: role }));
      expect(task().value).toBe(expected);
      expect(screen.queryByRole('button', { name: /^orca\.teamView\.fillInitialTask/ })).toBeNull();
    },
  );

  it('fifth review: retains prior prefs when the accepted new team fails to create its first member', async () => {
    const owner = 'fifth-review-first-rejected';
    setUpNewTaskFavorites(owner);
    const initial = readWorkerCreationPrefs();
    const response = Promise.withResolvers<OrcaMemberCreationResult>();
    const enableFirst = vi.fn(() => response.promise);
    const user = userEvent.setup();
    const onSubmit = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>((members, draft) =>
      Boolean(orcaTeamEnableRuns.start({
        translate: key => key,
        leadSessionId: 'fifth-review-queue-fails', members, enableFirst,
        readActiveTeamState: async () => ({ teamId: null, hardLimit: 5, workers: [] }),
        append: async () => ({ status: 'not-created', leadSessionId: 'fifth-review-queue-fails',
          error: { code: 'OTHER', cause: new Error('Host rejected Worker') } }),
      }, draft, undefined, {})));
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} projectSelectionEnabled={false}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit }} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const add = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
    await waitFor(() => expect(add.disabled).toBe(false));
    if (add.getAttribute('aria-expanded') !== 'true') fireEvent.click(add);
    const reviewer = await screen.findByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' });
    fireEvent.click(reviewer);
    await user.click(screen.getByTestId('permission-selector'));
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(enableFirst).toHaveBeenCalledOnce());
    await act(async () => response.resolve({
      status: 'not-created', leadSessionId: 'fifth-review-queue-fails', error: { code: 'OTHER', cause: new Error('Host rejected Worker') },
    }));
    expect(readWorkerCreationPrefs()).toEqual(initial);
  });

  it('does not remember permissions from an abandoned new-task team draft', async () => {
    setUpNewTaskFavorites('abandoned-team-permissions');
    const originalPreferences = readWorkerCreationPrefs();
    const saveDraft = vi.fn(() => true);
    const team = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit: saveDraft }} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
    fireEvent.click(picker.getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.click(screen.getByTestId('permission-selector'));
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');

    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', workerPermissionMode: 'auto' }) }),
    ], expect.anything(), expect.anything());
    team.unmount();
    expect(readWorkerCreationPrefs()).toEqual(originalPreferences);
  });

  it.each([
    { scenario: 'new team', rejectDeveloper: false },
    { scenario: 'append', rejectDeveloper: false },
    { scenario: 'append', rejectDeveloper: true },
  ])('remembers only created roles after $scenario (developer rejected: $rejectDeveloper)', async ({ scenario, rejectDeveloper }) => {
    const owner = 'shared-role-permissions';
    const previousTask = 'Review the release checklist';
    setUpNewTaskFavorites(owner);
    writeWorkerCreationPrefs(rememberWorkerRoleSubmission(readWorkerCreationPrefs(), owner, {
      role: 'reviewer', task: previousTask,
    }));
    const originalPreferences = readWorkerCreationPrefs();
    expect(workerPermissionOverride(originalPreferences, owner)).toBeNull();
    Object.assign(window.electronAPI, { workerPermissionPreference: async () => ({
      defaultMode: 'bypassPermissions', override: workerPermissionOverride(readWorkerCreationPrefs(), owner),
    }) });
    const append = scenario === 'append';
    const { submit, finish } = submitTeamWithReceipts({
      appendTeamId: append ? 'permission-team' : undefined,
      rejectRole: rejectDeveloper ? 'developer' : undefined,
    });
    const team = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      leadSessionId={append ? 'lead' : undefined} projectSelectionEnabled={false}
      appendTeam={append ? { id: 'permission-team', existingMembers: [] } : undefined}
      appendTeamLimits={append ? { activeCount: 1, hardLimit: 5 } : undefined}
      teamEnable={{ leadName: 'Lead', newTask: append ? undefined : {}, onSubmit: submit }} />);
    const permission = () => screen.getByTestId('permission-selector');
    const task = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    const addMember = () => fireEvent.click(screen.getAllByRole('button', { name: 'orca.teamView.addMember' })[0]);
    const selectRole = async (role: string) => {
      const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
      fireEvent.click(picker.getByRole('radio', { name: `orca.createWorker.templates.${role}.name` }));
    };
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    if (append) addMember();
    await selectRole('reviewer');
    expect(task().value).toBe('');
    expect(permission().dataset.mode).toBe('bypassPermissions');
    fireEvent.click(permission());
    expect(permission().dataset.mode).toBe('auto');

    addMember();
    await selectRole('developer');
    expect(permission().dataset.mode).toBe('bypassPermissions');
    fireEvent.click(permission());
    fireEvent.click(permission());
    expect(permission().dataset.mode).toBe('bypassPermissions');
    expect(readWorkerCreationPrefs()).toEqual(originalPreferences);

    const send = screen.getByRole<HTMLButtonElement>('button', {
      name: append ? 'orca.teamView.appendMembers' : 'orca.newTaskTeam.writeToLead',
    });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    expect(submit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({
        role: 'reviewer', initialTask: '', workerPermissionMode: 'auto',
      }) }),
      expect.objectContaining({ form: expect.objectContaining({
        role: 'developer', workerPermissionMode: 'bypassPermissions',
      }) }),
    ], expect.anything(), expect.anything());
    expect(readWorkerCreationPrefs()).toEqual(originalPreferences);
    await finish();
    const saved = readWorkerCreationPrefs();
    expect(readWorkerRolePrefs(saved, owner).memory).toMatchObject({
      reviewer: { permission: 'auto', task: previousTask },
    });
    expect(readWorkerRolePrefs(saved, owner).memory.developer?.permission).toBe(rejectDeveloper ? undefined : 'bypassPermissions');
    expect(workerPermissionOverride(saved, owner)).toBe(rejectDeveloper ? 'auto' : 'bypassPermissions');
    team.unmount();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    await waitFor(() => expect(permission().dataset.mode).toBe(rejectDeveloper ? 'auto' : 'bypassPermissions'));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect(permission().dataset.mode).toBe('auto');
    expect(task().value).toBe(previousTask);
  });

  it.each(['new team', 'append'] as const)('shares developer model choices between single creation and %s', async scenario => {
    setUpNewTaskFavorites('shared-role-memory');
    const codex = { id: 'gpt-5.5', efforts: ['low', 'high'], defaultEffort: 'high' };
    const claude = { id: 'claude-sonnet-4-6', efforts: ['high'], defaultEffort: 'high' };
    mocks.modelsByAgent.codex = [codex];
    mocks.modelsByAgent['claude-code'] = [claude];
    mocks.capabilitiesByAgent.codex = { availableModels: [codex] };
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: [claude] };
    mocks.localProviders = [
      { id: 'xd', name: 'XD', connected: true, agents: ['codex'], models: { codex: [codex] } },
      { id: 'anthropic', name: 'Anthropic', connected: true, agents: ['claude-code'], models: { 'claude-code': [claude] } },
    ];
    const developer = 'orca.createWorker.templates.developer.name';
    const leadModel = { agent: 'codex' as const, model: codex.id };
    const onCreate = vi.fn();
    const single = render(<CreateWorkerPopover open leadModel={leadModel} onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.click(screen.getByRole('radio', { name: developer }));
    fireEvent.click(await screen.findByTestId('pick-codex-config'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      role: 'developer', model: codex.id, providerId: 'xd', effort: 'low',
    }));
    single.unmount();

    const reviewer = render(<CreateWorkerPopover open leadModel={leadModel} onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.click(await screen.findByTestId('pick-claude-model'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({ role: 'reviewer', model: claude.id }));
    reviewer.unmount();

    const { rolesByOwner, ...globalBeforeTeam } = readWorkerCreationPrefs();
    const fallback = { ...globalBeforeTeam, lastAgent: 'pi' as const };
    writeWorkerCreationPrefs({ ...fallback, rolesByOwner });
    const append = scenario === 'append';
    const { submit, finish } = submitTeamWithReceipts({ appendTeamId: append ? 'shared-role-team' : undefined });
    const team = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      leadSessionId={append ? 'lead' : undefined} leadModel={leadModel} projectSelectionEnabled={false}
      appendTeam={append ? { id: 'shared-role-team', existingMembers: [] } : undefined}
      appendTeamLimits={append ? { activeCount: 1, hardLimit: 5 } : undefined}
      teamEnable={{ leadName: 'Lead', newTask: append ? undefined : {}, onSubmit: submit }} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    if (append) fireEvent.click(screen.getAllByRole('button', { name: 'orca.teamView.addMember' })[0]);
    const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
    fireEvent.click(picker.getByRole('radio', { name: developer }));
    const model = () => screen.getByTestId('model-selector');
    await waitFor(() => expect(model().dataset.currentProvider).toBe('xd'));
    expect(model().firstChild?.textContent).toBe(codex.id);
    expect(model().dataset.effort).toBe('low');

    fireEvent.click(screen.getByTestId('pick-claude-model'));
    const send = screen.getByRole<HTMLButtonElement>('button', {
      name: append ? 'orca.teamView.appendMembers' : 'orca.newTaskTeam.writeToLead',
    });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    expect(submit).toHaveBeenCalledWith([
      expect.objectContaining({ form: expect.objectContaining({
        role: 'developer', model: claude.id, providerId: 'anthropic', effort: 'high', initialTask: '',
      }) }),
    ], expect.anything(), expect.anything());
    await finish();
    const { rolesByOwner: rolesAfterTeam, ...globalAfterTeam } = readWorkerCreationPrefs();
    expect(globalAfterTeam).toEqual(fallback);
    expect(rolesAfterTeam).not.toEqual(rolesByOwner);
    team.unmount();

    render(<CreateWorkerPopover open leadModel={leadModel} onClose={vi.fn()} onCreate={vi.fn()} />);
    await waitFor(() => expect(model().dataset.currentProvider).toBe('anthropic'));
    expect(model().firstChild?.textContent).toBe(claude.id);
    expect(model().dataset.effort).toBe('high');
    const preferences = readWorkerRolePrefs(readWorkerCreationPrefs(), 'shared-role-memory');
    expect(Object.values(preferences.memory.developer?.modelSelectionByHost ?? {})).toEqual([
      expect.objectContaining({ model: claude.id, providerId: 'anthropic', effort: 'high' }),
    ]);
  });

  it.each([true, false])('honors the task host capability for a new-task favorite with an independent dialogue (%s)', async (supported) => {
    const owner = 'new-task-dialogue-favorite';
    setUpNewTaskFavorites(owner, supported);
    expect((await saveOrcaTeamFavorite(owner, { name: 'Independent review', members: [
      { role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high', workerDialogue: true },
    ] })).ok).toBe(true);
    const submit = vi.fn(() => true);
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit: submit }} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await pickNewTaskFavorite('Independent review');
    await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    if (!supported) {
      expect(send.disabled).toBe(true);
      fireEvent.click(send);
      expect(submit).not.toHaveBeenCalled();
      return;
    }
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    expect(submit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', workerDialogue: true }) }),
    ], expect.anything(), expect.objectContaining({ members: expect.any(Object) }));
  });

  it.each([true, false])('honors the task host capability when reopening an independent dialogue draft (%s)', async (supported) => {
    setUpNewTaskFavorites('new-task-dialogue-draft', supported);
    const submit = vi.fn(() => true);
    const values = createWorkerDraft(false);
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'reviewer', values: {
        ...values, selectedRole: 'reviewer', project: { ...values.project, target: { dialogue: true } },
      } }],
      pinnedDevices: [], customRoles: [],
    };
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft, onSubmit: submit }} />);
    await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    await act(async () => {});
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    expect(send.disabled).toBe(!supported);
    fireEvent.click(send);
    if (supported) {
      expect(submit).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', workerDialogue: true }) }),
      ], expect.anything(), expect.objectContaining({ members: expect.any(Object) }));
    } else {
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it.each([false, null])('keeps a favorite dialogue selected when the open composer loses capability (%s)', async (capability) => {
    const owner = 'new-task-favorite-dialogue-refresh';
    setUpNewTaskFavorites(owner);
    expect((await saveOrcaTeamFavorite(owner, { name: 'Independent review', members: [
      { role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high', workerDialogue: true },
    ] })).ok).toBe(true);
    const submit = vi.fn(() => true);
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: {}, onSubmit: submit }} />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await pickNewTaskFavorite('Independent review');
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    await waitFor(() => expect(send.disabled).toBe(false));

    act(() => setNewTaskDialogueCapability(capability));
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(submit).not.toHaveBeenCalled();

    act(() => setNewTaskDialogueCapability(true));
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    expect(submit).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', workerDialogue: true }) }),
    ], expect.anything(), expect.objectContaining({ members: expect.any(Object) }));
  });

  it.each([true, false, null])('checks the remote task host before confirming a restored independent dialogue (%s)', async (supported) => {
    setUpNewTaskFavorites('remote-new-task-dialogue');
    mocks.capabilitiesByAgent['claude-code'] = supported === null ? null : {
      ...mocks.capabilitiesByAgent['claude-code']!,
      supportsOrcaWorkerProject: true, supportsOrcaWorkerDialogue: supported,
    };
    Object.assign(window.electronAPI, {
      deviceLink: { invoke: async (_device: string, channel: string) =>
        channel === 'maker:collaboration-settings:get' ? { workerHardLimit: 5, workerSoftLimit: 3 } : null },
    });
    const submit = vi.fn(() => true);
    const values = createWorkerDraft(false);
    render(<CreateWorkerPopover open deviceId="remote-host" onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: { draftKey: NEW_MAKER_DRAFT_KEY }, onSubmit: submit, editDraft: {
        members: [{ id: 'reviewer', values: {
          ...values, selectedRole: 'reviewer', project: { ...values.project, target: { dialogue: true } },
        } }],
        pinnedDevices: [], customRoles: [],
      } }} />);
    await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    await act(async () => {});
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    expect(send.disabled).toBe(supported !== true);
    expect(screen.getAllByText('orca.teamView.favorites.unavailable').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'orca.teamView.favorites.saveNew' })).toBeNull();
    fireEvent.click(send);
    if (supported) {
      expect(submit).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', workerDialogue: true }) }),
      ], expect.anything(), expect.objectContaining({ members: expect.any(Object) }));
    } else {
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it('reopens the latest confirmed team after confirming changes on a different host', async () => {
    const owner = 'new-task-confirmed-team-host';
    setUpNewTaskFavorites(owner);
    for (const name of ['Parked favorite', 'Active favorite', 'Editing favorite']) {
      expect((await saveOrcaTeamFavorite(owner, { name, members: [
        { role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' },
      ] })).ok).toBe(true);
    }
    Object.assign(window.electronAPI, {
      deviceLink: { invoke: async (_device: string, channel: string) =>
        channel === 'maker:collaboration-settings:get' ? { workerHardLimit: 5, workerSoftLimit: 3 } : null },
    });
    const submit = vi.fn();
    function Composer() {
      const [open, setOpen] = useState(true);
      const [deviceId, setDeviceId] = useState<string>();
      const [confirmed, setConfirmed] = useState<WorkerTeamDraft>({
        members: [{ id: 'reviewer', values: { ...createWorkerDraft(false), selectedRole: 'reviewer' } }],
        pinnedDevices: [], customRoles: [],
      });
      const reopen = (target?: string) => { setDeviceId(target); setOpen(true); };
      return open ? <CreateWorkerPopover open deviceId={deviceId} onClose={() => setOpen(false)} onCreate={vi.fn()}
        teamEnable={{ leadName: 'Lead', newTask: { draftKey: NEW_MAKER_DRAFT_KEY }, editDraft: confirmed, onSubmit: (members, draft) => {
          submit(members);
          setConfirmed(draft);
          setOpen(false);
          return true;
        } }} /> : <>
        <button onClick={() => reopen()}>Open local team</button>
        <button onClick={() => reopen('remote-host')}>Open remote team</button>
      </>;
    }
    const selectReviewerTask = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
      return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    };
    const editTask = async (task: string) => fireEvent.change(await selectReviewerTask(), { target: { value: task } });
    const saveTask = async () => {
      const send = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
      await waitFor(() => expect(send.disabled).toBe(false));
      fireEvent.click(send);
    };
    const expectSavedTask = (call: number, initialTask: string) => {
      expect(submit).toHaveBeenNthCalledWith(call, [
        expect.objectContaining({ form: expect.objectContaining({ initialTask }) }),
      ]);
    };
    render(<Composer />);
    await editTask('Parked blank task');
    await pickNewTaskFavorite('Parked favorite');
    await editTask('Parked favorite task');
    await pickNewTaskFavorite('Active favorite');
    await editTask('Task A');
    await saveTask();
    expectSavedTask(1, 'Task A');
    fireEvent.click(screen.getByRole('button', { name: 'Open local team' }));
    await pickNewTaskFavorite('Editing favorite');
    await editTask('Task not yet parked');
    expect(within(screen.getByRole('button', { name: 'Editing favorite' }))
      .getByText('orca.teamView.favorites.modified')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open remote team' }));
    await editTask('Task B');
    await saveTask();
    expectSavedTask(2, 'Task B');
    fireEvent.click(screen.getByRole('button', { name: 'Open local team' }));
    await saveTask();
    expectSavedTask(3, 'Task B');
    fireEvent.click(screen.getByRole('button', { name: 'Open local team' }));
    expect(within(await screen.findByRole('button', { name: 'Editing favorite' }))
      .getByText('orca.teamView.favorites.modified')).toBeTruthy();
    expect(within(await screen.findByRole('button', { name: 'Parked favorite' }))
      .getByText('orca.teamView.favorites.modified')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    expect((await selectReviewerTask()).value).toBe('Parked blank task');
    await pickNewTaskFavorite('Parked favorite');
    expect((await selectReviewerTask()).value).toBe('Parked favorite task');
    await pickNewTaskFavorite('Editing favorite');
    expect((await selectReviewerTask()).value).toBe('Task not yet parked');
  });

  it.each(['sent', 'discarded', 'replaced after an owner change'] as const)('restores an edited favorite from the same new-task composer until it is %s', async (end) => {
    const owner = 'new-task-parked-favorites';
    const composerKey = NEW_MAKER_DRAFT_KEY;
    setUpNewTaskFavorites(owner);
    for (const [name, role] of [['Favorite A', 'reviewer'], ['Favorite B', 'developer']]) {
      expect((await saveOrcaTeamFavorite(owner, { name, members: [
        { role, agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' },
      ] })).ok).toBe(true);
    }

    function Composer({ draftKey = composerKey }: { draftKey?: string }) {
      const [open, setOpen] = useState(true);
      const [confirmed, setConfirmed] = useState<WorkerTeamDraft>();
      return <>
        {!open && <button onClick={() => setOpen(true)}>Open team composer</button>}
        {open && <CreateWorkerPopover open onClose={() => setOpen(false)} onCreate={vi.fn()} teamEnable={{
          leadName: 'Lead', newTask: { draftKey }, editDraft: confirmed,
          onSubmit: (_members, draft) => {
            setConfirmed(draft);
            setOpen(false);
            return true;
          },
        }} />}
      </>;
    }
    const selectReviewer = () => fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    const view = render(<Composer />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const selectDeveloper = () => fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    const template = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.developmentReview' });
    await waitFor(() => expect(template.disabled).toBe(false));
    fireEvent.click(template);
    selectDeveloper();
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
      target: { value: 'Keep this with the unsaved team' },
    });
    await pickNewTaskFavorite('Favorite A');
    selectReviewer();
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
      target: { value: 'Keep this with Favorite A' },
    });
    await pickNewTaskFavorite('Favorite B');
    const favoriteA = () => screen.getByRole('button', { name: 'Favorite A' });
    expect(within(favoriteA()).getByText('orca.teamView.favorites.modified')).toBeTruthy();
    const writeToLead = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    await waitFor(() => expect(writeToLead.disabled).toBe(false));
    fireEvent.click(writeToLead);
    fireEvent.click(screen.getByRole('button', { name: 'Open team composer' }));
    expect(within(favoriteA()).getByText('orca.teamView.favorites.modified')).toBeTruthy();
    await pickNewTaskFavorite('Favorite A');
    selectReviewer();
    expect(screen.getByDisplayValue('Keep this with Favorite A')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    selectDeveloper();
    expect(screen.getByDisplayValue('Keep this with the unsaved team')).toBeTruthy();
    await pickNewTaskFavorite('Favorite B');
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
    view.rerender(<Composer key="other" draftKey="another-new-task" />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await pickNewTaskFavorite('Favorite A');
    selectReviewer();
    expect(screen.queryByDisplayValue('Keep this with Favorite A')).toBeNull();
    view.rerender(<></>);
    if (end === 'sent') clearDraftAndNotify(composerKey, { reason: 'sent' });
    else if (end === 'discarded') discardDraft(composerKey);
    else {
      setDataOwnerGeneration('another-owner');
      setDataOwnerGeneration(owner);
    }
    view.rerender(<Composer key="fresh" />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await pickNewTaskFavorite('Favorite A');
    selectReviewer();
    expect(within(favoriteA()).queryByText('orca.teamView.favorites.modified')).toBeNull();
    expect(screen.queryByDisplayValue('Keep this with Favorite A')).toBeNull();
  });

  it.each(['removing every member', 'changing accounts'] as const)(
    'reopens unconfirmed new-task members in team mode and discards them after %s',
    async (clearWith) => {
      vi.stubEnv('DEV', true);
      vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
      setDataOwnerGeneration('new-task-planning-owner');
      onTestFinished(() => setDataOwnerGeneration(null));
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        maker: { listAvailableAgents: async () => ['codex'] },
        localDb: { orcaWorkflows: {
          getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        } },
      };
      const submit = vi.fn(() => true);
      const user = userEvent.setup();
      function Planner() {
        const [open, setOpen] = useState(false);
        return <>
          <button onClick={() => setOpen(true)}>Open planner</button>
          <CreateWorkerPopover
            open={open}
            onClose={() => setOpen(false)}
            onCreate={vi.fn()}
            teamEnable={{ leadName: 'New task', newTask: { draftKey: NEW_MAKER_DRAFT_KEY }, onSubmit: submit }}
          />
        </>;
      }
      const openTeam = async () => {
        await user.click(screen.getByRole('button', { name: 'Open planner' }));
        expect(screen.getByRole('radio', { name: 'orca.teamMode.single' }).getAttribute('aria-checked')).toBe('true');
        await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
      };
      const close = () => user.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
      const selectMember = (role: 'developer' | 'reviewer') =>
        user.click(within(screen.getByTestId('worker-team-canvas')).getByRole('button', { name: `orca.createWorker.templates.${role}.name` }));
      const instruction = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
      render(<Planner />);
      await openTeam();
      const template = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.developmentReview' });
      await waitFor(() => expect(template.disabled).toBe(false));
      await user.click(template);
      await selectMember('developer');
      fireEvent.change(instruction(), { target: { value: 'Check the release notes' } });
      await close();

      await user.click(screen.getByRole('button', { name: 'Open planner' }));
      expect(await screen.findByRole('radio', { name: 'orca.teamMode.team', checked: true })).toBeTruthy();
      await selectMember('developer');
      expect(instruction().value).toBe('Check the release notes');
      expect(within(screen.getByTestId('worker-team-canvas')).getByRole('button', {
        name: 'orca.createWorker.templates.reviewer.name',
      })).toBeTruthy();
      expect(submit).not.toHaveBeenCalled();

      if (clearWith === 'removing every member') {
        const remove = () => user.click(within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }))
          .getByRole('button', { name: 'orca.teamView.removeMember' }));
        await remove();
        await selectMember('reviewer');
        await remove();
        await close();
      } else {
        await close();
        act(() => {
          setDataOwnerGeneration('another-planning-owner');
          setDataOwnerGeneration('new-task-planning-owner');
        });
      }
      await openTeam();
      expect(within(screen.getByTestId('worker-team-canvas')).queryByRole('button', {
        name: 'orca.createWorker.templates.developer.name',
      })).toBeNull();
      expect(within(screen.getByTestId('worker-team-canvas')).queryByRole('button', {
        name: 'orca.createWorker.templates.reviewer.name',
      })).toBeNull();
    },
  );

  it('keeps remote member cards stable while the execution directory refreshes and rechecks them on return', async () => {
    const draftKey = 'refresh-team-devices';
    setUpNewTaskFavorites(draftKey);
    const remote = { deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, supportsCompanionWorker: true };
    const linked = { ...remote, online: true, remoteControlEnabled: true, controlEnabled: true };
    mocks.linkedDevices = [linked];
    setRemoteBotsSnapshot([{
      deviceId: remote.deviceId, deviceName: remote.name, id: 'tutor', name: 'Tutor', online: true,
      avatar: '🎓', avatarColor: '', description: '', preview: '', activityAt: 1, sessionId: 's', followingSessionIds: [],
    }]);
    onTestFinished(() => {
      mocks.linkedDevices = [];
      setRemoteBotsSnapshot([]);
    });
    const online = { devices: [remote] };
    const pending = Promise.withResolvers<typeof online>();
    const listExecutionDevices = vi.fn().mockResolvedValueOnce(online).mockReturnValueOnce(pending.promise).mockResolvedValue(online);
    Object.assign(window.electronAPI.localDb.orcaWorkflows, { listExecutionDevices });
    const values = { ...createWorkerDraft(false), executionDeviceId: remote.deviceId, model: 'codex/gpt-5.5' };
    const editDraft = {
      members: [
        { id: 'dev', values: { ...values, selectedRole: 'developer' } },
        { id: 'bot', values: { ...values, selectedBotKey: 'mini:tutor' } },
      ],
      pinnedDevices: [], customRoles: [],
    };
    const teamEnable = { leadName: 'Lead', newTask: { draftKey }, editDraft, onSubmit: vi.fn() };
    const planner = () => <CreateWorkerPopover open executionDevicesEnabled projectSelectionEnabled={false}
      onClose={vi.fn()} onCreate={vi.fn()} teamEnable={teamEnable} />;
    const view = render(planner());
    const submit = await screen.findByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const checkCards = (offline: boolean) => {
      for (const [id, name] of [
        ['dev', 'orca.createWorker.templates.developer.name'],
        ['bot', offline ? 'orca.teamView.companionUnavailable' : 'Tutor'],
      ]) {
        const card = canvas.getByRole('button', { name });
        expect(card.querySelector('.lucide-triangle-alert') !== null).toBe(offline);
        expect(card.getAttribute('aria-describedby')?.split(' ')).toEqual(
          offline ? [`${id}-error`, `${id}-permission`] : [`${id}-permission`],
        );
        const warning = document.getElementById(`${id}-error`);
        if (offline) expect(warning?.textContent).toContain('orca.teamView.favorites.fix.executionDevice');
        else expect(warning).toBeNull();
      }
      expect(submit.closest('footer')?.textContent?.includes('orca.teamView.invalidMember')).toBe(offline);
    };
    await waitFor(() => expect(submit.disabled).toBe(false));
    checkCards(false);
    fireEvent.click(canvas.getByRole('button', { name: 'Tutor' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    mocks.linkedDevices = [];
    view.rerender(planner());
    await waitFor(() => expect(listExecutionDevices).toHaveBeenCalledTimes(2));
    expect(submit.disabled).toBe(true);
    expect(canvas.getByRole('region', { name: remote.name }).textContent).toContain('orca.createWorker.deviceOnline');
    checkCards(false);
    expect(settings.getByText('bots.cloud.loadingDevices')).toBeTruthy();
    expect(settings.queryByText('orca.teamView.companionUnavailable')).toBeNull();
    await act(async () => pending.resolve({ devices: [] }));
    checkCards(true);
    expect(settings.getAllByText('orca.teamView.companionUnavailable').length).toBeGreaterThan(0);
    expect(submit.disabled).toBe(true);
    mocks.linkedDevices = [linked];
    view.rerender(planner());
    await waitFor(() => expect(submit.disabled).toBe(false));
    checkCards(false);
  });

  it('keeps an unavailable previous-host companion visible until the member is reconfigured', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: {
        invoke: async (_device: string, channel: string) => {
          if (channel === 'maker:collaboration-settings:get') return { workerHardLimit: 5, workerSoftLimit: 3 };
          return null;
        },
      },
    };
    const submit = vi.fn(() => true);
    const values = { ...createWorkerDraft(false), selectedBotKey: 'local:previous-bot' };
    const user = userEvent.setup();
    render(<CreateWorkerPopover
      open deviceId="host-b" onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{
        leadName: 'Lead', newTask: { recheckMembers: new Set(['member']) },
        editDraft: { members: [{ id: 'member', values }], pinnedDevices: [], customRoles: [] },
        onSubmit: submit,
      }}
    />);

    const member = await screen.findByRole('button', { name: 'orca.teamView.companionUnavailable' });
    await user.click(member);
    expect(screen.getByText('orca.newTaskTeam.recheckMember')).toBeTruthy();
    const writeToLead = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    expect(writeToLead.disabled).toBe(true);
    await user.click(writeToLead);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(['remote', 'local'] as const)('recalculates a saved mixed team before saving on a %s host', async (target) => {
    vi.stubEnv('DEV', true);
    setDataOwnerGeneration('worker-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    mocks.capabilitiesByAgent['claude-code']!.supportsOrcaWorkerPermissionMode = true;
    const newHostPermission = Promise.withResolvers<{ defaultMode: 'auto'; override: null }>();
    const readLocalPermission = vi.fn(() => newHostPermission.promise);
    const getCollaborationSettings = vi.fn(async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }));
    const targetDeviceId = target === 'remote' ? 'host-b' : undefined;
    const invoke = vi.fn(async (device: string, channel: string, _args: unknown[]) => {
      if (channel === 'maker:worker-permission-preference') {
        return device === 'host-a' ? { defaultMode: 'bypassPermissions', override: null } : newHostPermission.promise;
      }
      if (channel === 'maker:collaboration-settings:get') return getCollaborationSettings();
      if (channel === 'maker:worker-roles:get') return { roles: [] };
      return null;
    });
    Object.assign(window.electronAPI, {
      deviceLink: { invoke },
      workerPermissionPreference: readLocalPermission,
      localDb: { orcaWorkflows: { getCollaborationSettings } },
    });
    const draft = {
      members: (['developer', 'reviewer', 'tester'] as const).map((role, index) => ({
        id: role,
        values: {
          ...createWorkerDraft(false),
          selectedRole: role,
          permissionChosen: index !== 1,
          selectedWorkerPermissionMode: index === 0 ? 'auto' as const : 'bypassPermissions' as const,
        },
      })),
      pinnedDevices: [],
      customRoles: [],
    };
    const onSubmitA = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>().mockReturnValue(true);
    const user = userEvent.setup();
    const panel = render(<CreateWorkerPopover open deviceId="host-a" onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', newTask: {}, editDraft: draft, onSubmit: onSubmitA }}
    />);
    const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.newTaskTeam.writeToLead' });
    await user.click(await screen.findByRole('button', { name: /^orca\.createWorker\.templates\.reviewer\.name/ }));
    await waitFor(() => expect(screen.getByTestId('permission-selector').dataset.mode).toBe('bypassPermissions'));
    await waitFor(() => expect(save().disabled).toBe(false));
    await user.click(save());
    const [members, savedDraft] = onSubmitA.mock.calls[0];
    expect(members[1].form).toMatchObject({ followsWorkerPermissionDefault: true, workerPermissionMode: 'bypassPermissions' });
    const savedTeam = { version: 1 as const, hostDeviceId: 'host-a', draft: savedDraft, members };
    const recheckMembers = new Set(getNewTaskTeamMembersToRecheck(savedTeam, targetDeviceId ?? null));
    const onSubmitB = vi.fn(() => true);
    panel.rerender(<CreateWorkerPopover open deviceId={targetDeviceId} onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{
        leadName: 'Lead',
        newTask: {
          recheckMembers,
          recheckPermissionDefaults: members.some(({ id, form }) => recheckMembers.has(id) && hasWorkerPermissionSnapshot(form)),
        },
        editDraft: savedDraft,
        onSubmit: onSubmitB,
      }}
    />);
    expect(await screen.findByText('orca.newTaskTeam.recheckMember')).toBeTruthy();
    expect(getCollaborationSettings).toHaveBeenCalledTimes(2);
    if (target === 'local') expect(readLocalPermission).toHaveBeenCalledOnce();
    expect(save().disabled).toBe(true);
    await user.click(save());
    expect(onSubmitB).not.toHaveBeenCalled();
    await act(async () => newHostPermission.resolve({ defaultMode: 'auto', override: null }));
    await waitFor(() => expect(save().disabled).toBe(false));
    await user.click(save());
    expect(onSubmitB).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: 'developer', form: expect.objectContaining({ workerPermissionMode: 'auto' }) }),
      expect.objectContaining({ id: 'reviewer', form: expect.objectContaining({ followsWorkerPermissionDefault: true, workerPermissionMode: 'auto' }) }),
      expect.objectContaining({ id: 'tester', form: expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }) }),
    ], expect.anything(), expect.objectContaining({ members: expect.any(Object) }));
    if (target === 'remote') {
      expect(invoke.mock.calls).not.toContainEqual(['host-b', 'maker:worker-roles:apply', [
        expect.objectContaining({ role: 'reviewer', permission: 'bypassPermissions' }),
      ]]);
    }
  });

  it('uses the Lead context to apply favorites through the team creation form', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const owner = 'team-favorites-entry';
    setDataOwnerGeneration(owner);
    vi.stubGlobal('navigator', {
      locks: { request: async <T,>(_key: string, run: () => T) => run() },
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      setDataOwnerGeneration(null);
    });
    const inherited = { directory: '/lead', baseRepo: null, branch: null, exists: true };
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
      maker: { listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        listWorkersByLeads: async () => ({ lead: [] }),
        projectContext: async (_lead: string, directory?: string) => directory
          ? { ...inherited, directory, exists: false }
          : { selected: inherited, inherited, dialogue: false, projects: [] },
      } },
    };
    const member = { role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' } as const;
    writeWorkerCreationPrefs(applyWorkerRolesMutation(readWorkerCreationPrefs(), owner, {
      kind: 'remember', role: member.role, task: 'Review the release checklist',
    }));
    expect((await saveOrcaTeamFavorite(owner, { name: 'Release review', members: [member] })).ok).toBe(true);
    expect((await saveOrcaTeamFavorite(owner, {
      name: 'Removed project', members: [{ ...member, workingDir: '/removed' }],
    })).ok).toBe(true);

    const onSubmit = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>().mockReturnValue(true);
    const form = (supportsOrcaWorkerProject: boolean) => <CreateWorkerPopover
      leadSessionId="lead"
      open
      onClose={vi.fn()}
      onCreate={vi.fn()}
      leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
      teamEnable={{ leadName: 'Task', onSubmit }}
      favoritesContext={{ leadSessionId: 'lead', leadIsOnCurrentComputer: true, capabilities: { supportsOrcaWorkerProject } }}
    />;
    const view = render(form(false));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    expect(screen.getAllByText('orca.teamView.favorites.unavailable').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Release review' })).toBeNull();

    view.rerender(form(true));
    const removed = await screen.findByRole('button', { name: 'Removed project' });
    await waitFor(() => expect((removed as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.developmentTest' }));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.click(within(canvas.getByRole('button', { pressed: true }).parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    expect(screen.getByText('orca.teamView.modifiedTemplate')).toBeTruthy();
    const start = () => screen.getByRole('button', { name: 'orca.teamView.start' }) as HTMLButtonElement;
    await waitFor(() => expect(start().disabled).toBe(false));

    await act(async () => fireEvent.click(removed));
    expect(start().disabled).toBe(true);
    expect(document.getElementById(removed.getAttribute('aria-describedby')!)?.getAttribute('aria-label'))
      .toBe('orca.teamView.favorites.invalid');
    const card = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    expect(card.getAttribute('aria-describedby')?.split(' ').map(id => document.getElementById(id)?.textContent))
      .toContain('orca.teamView.favorites.fix.project');
    fireEvent.click(start());
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.single' }));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const blank = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.favorites.restoreDraft' });
    await waitFor(() => expect(blank.disabled).toBe(false));
    fireEvent.click(blank);
    expect(within(screen.getByTestId('worker-team-canvas')).getByRole('button', { name: 'orca.createWorker.templates.tester.name' })).toBeTruthy();
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.favorites.save' });
    await waitFor(() => expect(save.disabled).toBe(false));
    await act(async () => fireEvent.click(save));
    expect(listOrcaTeamFavorites(owner)[0].members).toEqual([expect.objectContaining({ role: 'tester' })]);

    const release = screen.getByRole('button', { name: 'Release review' }) as HTMLButtonElement;
    await waitFor(() => expect(release.disabled).toBe(false));
    await act(async () => fireEvent.click(release));
    expect(release.getAttribute('aria-pressed')).toBe('true');
    const restored = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    await waitFor(() => expect(restored.getAttribute('aria-describedby')?.split(' ')).toEqual([expect.stringMatching(/-permission$/)]));
    await waitFor(() => expect(start().disabled).toBe(false));
    fireEvent.click(start());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', model: 'codex/gpt-5.5', effort: 'high' }) })],
      expect.objectContaining({ members: [expect.objectContaining({ values: expect.objectContaining({ initialTask: '' }) })] }),
      expect.objectContaining({ members: expect.any(Object) }),
    );
    expect(Object.values(onSubmit.mock.calls[0][2].members)).toEqual([
      expect.objectContaining({ name: 'orca.createWorker.templates.reviewer.name', followsCompanionModel: false }),
    ]);
  });

  it('flags an SSH saved team member whose Agent is on another computer and moves it to the SSH host', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const owner = 'ssh-team-shared-agent-entry';
    setDataOwnerGeneration(owner);
    vi.stubGlobal('navigator', {
      locks: { request: async <T,>(_key: string, run: () => T) => run() },
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      setDataOwnerGeneration(null);
    });
    const invoke = vi.fn(async (..._args: unknown[]) => undefined);
    mocks.deviceProviderReads = [];
    mocks.capabilityReads = [];
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
      maker: { listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 10, workerSoftLimit: 8 }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
      worktreeListBranches: vi.fn(async () => []),
      getNewMakerWorktreeBranchPreference: vi.fn(async () => null),
      deviceLink: { invoke },
    };
    const base = { agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' } as const;
    const members: OrcaTeamFavoriteMember[] = [
      { ...base, role: 'shared', agentDeviceId: 'share:abc' },
      { ...base, role: 'reviewer' },
    ];
    expect((await saveOrcaTeamFavorite(owner, { name: 'SSH shared agent', members })).ok).toBe(true);
    const onSubmit = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>().mockReturnValue(true);
    render(<CreateWorkerPopover
      leadSessionId="lead"
      open
      sshRemote
      onClose={vi.fn()}
      onCreate={vi.fn()}
      leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
      teamEnable={{ leadName: 'Task', onSubmit }}
      favoritesContext={{ leadSessionId: 'lead', leadIsOnCurrentComputer: true, sshRemote: true, capabilities: null }}
    />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const favorite = await screen.findByRole<HTMLButtonElement>('button', { name: 'SSH shared agent' });
    await waitFor(() => expect(favorite.disabled).toBe(false));
    await act(async () => fireEvent.click(favorite));
    await waitFor(() => expect(favorite.getAttribute('aria-pressed')).toBe('true'));
    const start = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start' });
    const memberList = within(screen.getByRole('region', { name: 'orca.teamView.members' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    const card = (name: string) => memberList.getByRole('button', { name });
    const warning = (name: string) => {
      const described = card(name).getAttribute('aria-describedby')?.split(' ')
        .map(id => document.getElementById(id)?.textContent).filter(Boolean).join(' ');
      return described ?? '';
    };
    await waitFor(() => expect(start().disabled).toBe(true));
    expect(warning('shared')).toContain('orca.teamView.favorites.fix.executionDevice');
    expect(warning('orca.createWorker.templates.reviewer.name')).not.toContain('orca.teamView.favorites.fix.');
    fireEvent.click(card('shared'));
    await settings.findByRole('button', { name: 'orca.teamView.favorites.clearExecutionDevice' });
    expect(settings.getAllByText('orca.teamView.favorites.fix.executionDevice').length).toBeGreaterThan(0);
    expect(settings.queryByText('orca.createWorker.savedModelUnavailable')).toBeNull();
    expect(settings.queryByTestId('model-selector')).toBeNull();
    expect(mocks.deviceProviderReads).not.toContain('share:abc');
    expect(mocks.capabilityReads.filter(({ deviceId }) => deviceId === 'share:abc')).toEqual([]);
    expect(invoke.mock.calls.filter(([device]) => device === 'share:abc')).toEqual([]);
    await act(async () => fireEvent.click(await settings.findByRole('button', { name: 'orca.teamView.favorites.clearExecutionDevice' })));
    await waitFor(() => expect(start().disabled).toBe(false));
    fireEvent.click(start());
    expect(onSubmit).toHaveBeenCalledOnce();
    const [created] = onSubmit.mock.calls[0]!;
    expect(created.map(({ form }) => ({ role: form.role, model: form.model, agentDeviceId: form.agentDeviceId }))).toEqual([
      { role: 'shared', model: 'codex/gpt-5.5', agentDeviceId: undefined },
      { role: 'reviewer', model: 'codex/gpt-5.5', agentDeviceId: undefined },
    ]);
    expect(listOrcaTeamFavorites(owner)[0]?.members).toEqual(members);
  });

  it('clears the remote plugin engine location when an SSH saved team member moves to the SSH host', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const owner = 'ssh-team-remote-plugin-entry';
    setDataOwnerGeneration(owner);
    vi.stubGlobal('navigator', {
      locks: { request: async <T,>(_key: string, run: () => T) => run() },
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      setDataOwnerGeneration(null);
    });
    const invoke = vi.fn(async (..._args: unknown[]) => undefined);
    mocks.deviceProviderReads = [];
    mocks.capabilityReads = [];
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
      maker: { listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 10, workerSoftLimit: 8 }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
      worktreeListBranches: vi.fn(async () => []),
      getNewMakerWorktreeBranchPreference: vi.fn(async () => null),
      deviceLink: { invoke },
    };
    const base = { agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' } as const;
    const members: OrcaTeamFavoriteMember[] = [
      { role: 'plugin', agent: 'acp', model: 'dsh-pro', providerId: 'acp-plugin:dsh-acp:dsh', effort: 'high', agentDeviceId: 'peer-1' },
      { ...base, role: 'reviewer' },
    ];
    expect((await saveOrcaTeamFavorite(owner, { name: 'SSH remote plugin', members })).ok).toBe(true);
    expect((await saveOrcaTeamFavorite(owner, { name: 'SSH plain', members: [{ ...base, role: 'reviewer' }] })).ok).toBe(true);
    const onSubmit = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>().mockReturnValue(true);
    render(<CreateWorkerPopover
      leadSessionId="lead"
      open
      sshRemote
      onClose={vi.fn()}
      onCreate={vi.fn()}
      leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
      teamEnable={{ leadName: 'Task', onSubmit }}
      favoritesContext={{ leadSessionId: 'lead', leadIsOnCurrentComputer: true, sshRemote: true, capabilities: null }}
    />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const pick = async (name: string) => {
      const favorite = await screen.findByRole<HTMLButtonElement>('button', { name });
      await waitFor(() => expect(favorite.disabled).toBe(false));
      await act(async () => fireEvent.click(favorite));
      await waitFor(() => expect(favorite.getAttribute('aria-pressed')).toBe('true'));
    };
    await pick('SSH remote plugin');
    const start = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start' });
    const memberList = within(screen.getByRole('region', { name: 'orca.teamView.members' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    const card = (name: string) => memberList.getByRole('button', { name });
    await waitFor(() => expect(start().disabled).toBe(true));
    fireEvent.click(card('plugin'));
    expect(settings.getAllByText('orca.teamView.favorites.fix.executionDevice').length).toBeGreaterThan(0);
    expect(settings.queryByText('orca.createWorker.savedModelUnavailable')).toBeNull();
    expect(settings.queryByTestId('model-selector')).toBeNull();
    expect(mocks.deviceProviderReads).not.toContain('peer-1');
    expect(mocks.capabilityReads.filter(({ deviceId }) => deviceId === 'peer-1')).toEqual([]);
    expect(invoke.mock.calls.filter(([device]) => device === 'peer-1')).toEqual([]);
    expect(mocks.pluginIdentityCalls.filter(({ deviceId }) => deviceId === 'peer-1').every(({ readRemote }) => readRemote === false)).toBe(true);
    await act(async () => fireEvent.click(await settings.findByRole('button', { name: 'orca.teamView.favorites.clearExecutionDevice' })));
    const pluginFavorite = () => screen.getByRole('button', { name: 'SSH remote plugin' });
    await waitFor(() => expect(within(pluginFavorite()).getByText('orca.teamView.favorites.modified')).toBeTruthy());
    await pick('SSH plain');
    await pick('SSH remote plugin');
    expect(within(pluginFavorite()).getByText('orca.teamView.favorites.modified')).toBeTruthy();
    fireEvent.click(card('plugin'));
    await act(async () => fireEvent.click(await settings.findByRole('button', { name: 'orca.createWorker.reselectModel' })));
    await act(async () => fireEvent.click(await screen.findByTestId('pick-home-codex')));
    await waitFor(() => expect(start().disabled).toBe(false));
    fireEvent.click(start());
    expect(onSubmit).toHaveBeenCalledOnce();
    const [created] = onSubmit.mock.calls[0]!;
    expect(created.map(({ form }) => ({ role: form.role, agent: form.agent, model: form.model, agentDeviceId: form.agentDeviceId }))).toEqual([
      { role: 'plugin', agent: 'codex', model: 'codex/gpt-5.5', agentDeviceId: undefined },
      { role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', agentDeviceId: undefined },
    ]);
    expect(listOrcaTeamFavorites(owner).find(({ name }) => name === 'SSH remote plugin')?.members).toEqual(members);
  });

  it('applies SSH saved teams with draft-only fixes for incompatible members and never changes the saved template', async () => {
    for (const sheet of [...document.styleSheets]) {
      const owner = sheet.ownerNode;
      if (owner instanceof HTMLStyleElement && !owner.isConnected) owner.textContent = '';
    }
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const owner = 'ssh-team-favorites-entry';
    setDataOwnerGeneration(owner);
    vi.stubGlobal('navigator', {
      locks: { request: async <T,>(_key: string, run: () => T) => run() },
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      setDataOwnerGeneration(null);
    });
    const projectContext = vi.fn(() => { throw new Error('local project context must not be read'); });
    const worktreeListBranches = vi.fn(() => { throw new Error('local worktree branches must not be read'); });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
      maker: { listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 10, workerSoftLimit: 8 }),
        listWorkersByLeads: async () => ({ lead: [] }),
        projectContext,
      } },
      worktreeListBranches,
      getNewMakerWorktreeBranchPreference: vi.fn(async () => null),
    };
    const base = { agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' } as const;
    const members: OrcaTeamFavoriteMember[] = [
      { ...base, role: 'reviewer' },
      { ...base, role: 'developer', workingDir: '/repo' },
      { ...base, role: 'tester', worktree: { sourceBranch: 'release' } },
      { ...base, role: 'chat', workerDialogue: true },
      { ...base, role: 'reviewer', botId: 'bot-1' },
      { ...base, role: 'driver', executionDeviceId: 'other-pc' },
      { ...base, role: 'route', modelGroup: 'route-aesthetic' },
      { ...base, role: 'plugin', agent: 'acp', model: 'dsh-pro', providerId: 'acp-plugin:dsh-acp:dsh' },
      { ...base, role: 'sub', model: 'chatgpt/gpt-5.5', providerId: 'chatgpt' },
    ];
    expect((await saveOrcaTeamFavorite(owner, { name: 'SSH mix', members })).ok).toBe(true);
    const onSubmit = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>().mockReturnValue(true);
    render(<CreateWorkerPopover
      leadSessionId="lead"
      open
      sshRemote
      onClose={vi.fn()}
      onCreate={vi.fn()}
      leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
      teamEnable={{ leadName: 'Task', onSubmit }}
      favoritesContext={{ leadSessionId: 'lead', leadIsOnCurrentComputer: true, sshRemote: true, capabilities: null }}
    />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const favorite = await screen.findByRole<HTMLButtonElement>('button', { name: 'SSH mix' });
    await waitFor(() => expect(favorite.disabled).toBe(false));
    await act(async () => fireEvent.click(favorite));
    await waitFor(() => expect(favorite.getAttribute('aria-pressed')).toBe('true'));
    expect(projectContext).not.toHaveBeenCalled();
    expect(worktreeListBranches).not.toHaveBeenCalled();
    const start = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start' });
    const memberList = within(screen.getByRole('region', { name: 'orca.teamView.members' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    const card = (name: string) => memberList.getByRole('button', { name });
    const warning = (name: string) => {
      const described = card(name).getAttribute('aria-describedby')?.split(' ')
        .map(id => document.getElementById(id)?.textContent).filter(Boolean).join(' ');
      return described ?? '';
    };
    await waitFor(() => expect(start().disabled).toBe(true));
    expect(warning('orca.createWorker.templates.developer.name')).toContain('orca.teamView.favorites.fix.project');
    expect(warning('orca.createWorker.templates.tester.name')).toContain('orca.teamView.favorites.fix.worktree');
    expect(warning('chat')).toContain('orca.teamView.favorites.fix.project');
    expect(warning('driver')).toContain('orca.teamView.favorites.fix.executionDevice');
    expect(warning('route')).toContain('orca.teamView.favorites.fix.model');
    expect(warning('plugin')).toContain('orca.teamView.favorites.fix.model');
    expect(warning('sub')).toContain('orca.teamView.favorites.fix.model');
    fireEvent.click(start());
    expect(onSubmit).not.toHaveBeenCalled();

    const fixProject = async (name: string) => {
      fireEvent.click(card(name));
      await act(async () => fireEvent.click(await settings.findByRole('button', { name: 'orca.workerProject.useDefault' })));
    };
    await fixProject('orca.createWorker.templates.developer.name');
    await fixProject('orca.createWorker.templates.tester.name');
    await fixProject('chat');

    fireEvent.click(card('orca.teamView.companionUnavailable'));
    await act(async () => fireEvent.click(await settings.findByRole('button', { name: 'orca.teamView.favorites.clearCompanion' })));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'orca.teamView.companionUnavailable' })).toBeNull());

    fireEvent.click(card('driver'));
    await act(async () => fireEvent.click(await settings.findByRole('button', { name: 'orca.teamView.favorites.clearExecutionDevice' })));

    for (const name of ['route', 'plugin', 'sub']) {
      fireEvent.click(card(name));
      await act(async () => fireEvent.click(await settings.findByRole('button', { name: 'orca.createWorker.reselectModel' })));
      await act(async () => fireEvent.click(await screen.findByTestId('pick-home-codex')));
    }
    await waitFor(() => expect(start().disabled).toBe(false));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(start());
    expect(onSubmit).toHaveBeenCalledOnce();
    const [created, , canvas] = onSubmit.mock.calls[0]!;
    expect(created.map(({ form }) => [form.role, form.agent, form.model, form.workingDir, form.projectPath, form.worktree, form.botId, form.executionDeviceId, form.modelGroup]))
      .toEqual([
        ['reviewer', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
        ['developer', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
        ['tester', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
        ['chat', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
        ['reviewer', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
        ['driver', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
        ['route', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
        ['plugin', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
        ['sub', 'codex', 'codex/gpt-5.5', undefined, undefined, undefined, undefined, undefined, undefined],
      ]);
    expect(canvas).toBeTruthy();
    expect(listOrcaTeamFavorites(owner)[0]?.members).toEqual(members);
  });

  it.each(['sidebar', 'team panel', 'switch off', 'no active team'] as const)(
    'submits a manual member from the %s',
    async source => {
      const teamModeEnabled = source !== 'switch off';
      const hasActiveTeam = source !== 'no active team';
      const cardEnabled = teamModeEnabled && hasActiveTeam;
      vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', teamModeEnabled ? '1' : '0');
      setDataOwnerGeneration('manual-append-owner');
      onTestFinished(() => {
        setDataOwnerGeneration(null);
        clearWorkerProjectionStore();
      });
      const leadSessionId = 'manual-append-lead';
      const first = Promise.withResolvers<unknown>();
      const createWorker = vi.fn().mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ workerId: 'worker-added', workerSessionId: 'session-added' });
      const getByLeadSession = vi.fn(async () => hasActiveTeam ? { id: 'team', leadSessionId, status: 'active' } : null);
      const toastError = vi.spyOn(toast, 'error').mockReturnValue('test-toast');
      onTestFinished(() => toastError.mockRestore());
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        workerPrefsOwnerScopeKey,
        localDb: { orcaWorkflows: {
          createWorker, getByLeadSession,
          getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
          listWorkersByLeads: async () => ({ [leadSessionId]: [] }),
        } },
      };

      function Harness() {
        const [open, setOpen] = useState(false);
        const { dialog, openCreate } = useOrcaWorkerCreationDialog({
          leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen,
          refreshCreationState: () => refreshWorkerCreationState(leadSessionId),
        });
        const { runs } = orcaTeamEnableRuns.getSnapshot();
        return <>
          <button onClick={() => void openCreate(source === 'team panel' ? 'team' : 'single')}>Open</button>
          <CreateWorkerPopover {...dialog} projectSelectionEnabled={false}
            onCreate={async form => {
              if (await createSingleOrcaWorker({ leadSessionId, form, workers: [], t: (key => String(key)) as import('i18next').TFunction })) {
                dialog.onClose();
              }
            }}
          />
          <OrcaTeamCardActionsContext.Provider value={{ viewId: 'lead-view' }}>
            {runs.map(run => <OrcaTeamEnableChatCard key={run.id} sessionId={leadSessionId} runId={run.id} />)}
          </OrcaTeamCardActionsContext.Provider>
        </>;
      }

      render(<Harness />);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open' })));
      if (source === 'team panel') fireEvent.click(await screen.findByRole('radio', { name: 'orca.teamMode.single' }));
      const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
      await waitFor(() => expect(submit().disabled).toBe(false));
      fireEvent.click(submit());
      await waitFor(() => expect(createWorker).toHaveBeenCalledOnce());
      const failure = new Error('[NO_PROVIDER_FOR_AGENT] no provider');
      if (!cardEnabled) {
        await act(async () => first.reject(failure));
        expect(toastError).toHaveBeenCalledExactlyOnceWith('newChat.collaboration.errors.NO_PROVIDER_FOR_AGENT');
        expect(getByLeadSession).toHaveBeenCalledTimes(teamModeEnabled ? 1 : 0);
        expect(orcaTeamEnableRuns.getSnapshot().runs).toEqual([]);
        await waitFor(() => expect(submit().disabled).toBe(false));
        await act(async () => fireEvent.click(submit()));
        expect(createWorker).toHaveBeenCalledTimes(2);
        expect(createWorker.mock.calls[0]).toEqual(createWorker.mock.calls[1]);
        expect(screen.queryByRole('button', { name: 'orca.createWorker.submit' })).toBeNull();
        return;
      }

      expect(screen.getByRole('heading', { name: 'orca.teamChatCard.append.creating' })).toBeTruthy();
      expect(orcaTeamEnableRuns.getSnapshot().runs[0].members).toHaveLength(1);
      await act(async () => first.reject(failure));
      expect(screen.getByRole('heading', { name: 'orca.teamChatCard.append.incomplete' })).toBeTruthy();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamChatCard.retryFailed' })));
      await screen.findByRole('heading', { name: 'orca.teamChatCard.append.finished' });
      expect(createWorker).toHaveBeenCalledTimes(2);
      expect(createWorker.mock.calls.every(([request]) => !Object.hasOwn(request, 'followsWorkerPermissionDefault'))).toBe(true);
      expect(toastError).not.toHaveBeenCalled();
      expect(orcaTeamEnableRuns.getSnapshot().runs).toHaveLength(1);
    },
  );

  it.each(['matching team', 'different team', 'archived lead', 'no permission', 'owner changed'] as const)(
    'consumes the settings restore once and refreshes the matching append team (%s)', async scenario => {
      vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', scenario === 'no permission' ? '0' : '1');
      vi.stubGlobal('AbortController', transferableAbortController().constructor);
      onTestFinished(() => { vi.unstubAllGlobals(); });
      setDataOwnerGeneration('settings-append-owner');
      onTestFinished(() => setDataOwnerGeneration(null));
      const owner = getDataOwnerGeneration();
      const leadSessionId = 'restore-lead';
      const worker: WorkerInfo = {
        workerId: 'worker', sessionId: 'worker-task', teamId: 'team', leadSessionId,
        role: 'reviewer', label: 'reviewer', agent: 'codex', model: 'nova-pro', effort: 'low',
        status: 'running', focused: false, idleSince: null,
      };
      const teamId = scenario === 'different team' ? 'previous-team' : 'team';
      const path = '/cc-agent/restore-lead?tab=workers';
      const refresh = vi.fn(async () => ({ status: 'applied' as const, workers: [worker], hardLimit: 12, softLimit: 9 }));
      const scope = workerTeamAppendDraftScope(owner, 'team')!;
      const draft: WorkerTeamDraft = {
        members: [{ id: 'pending', values: { ...createWorkerDraft(false), initialTask: 'Keep this draft' } }],
        pinnedDevices: [], customRoles: [],
      };
      function SeedDraft() {
        const [, update] = useWorkerTeamDraftMemory(scope);
        return <button onClick={() => update(() => ({ draft }))}>Seed draft</button>;
      }
      const seed = render(<SeedDraft />);
      fireEvent.click(screen.getByText('Seed draft'));
      seed.unmount();

      let view: ReturnType<typeof useOrcaWorkerCreationDialog>;
      function Harness() {
        const location = useLocation();
        const [open, setOpen] = useState(false);
        view = useOrcaWorkerCreationDialog({
          leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen, refreshCreationState: refresh,
        });
        return <>
          <output>{location.pathname + location.search}</output>
          <output>{JSON.stringify(location.state)}</output>
        </>;
      }
      if (scenario === 'owner changed') setDataOwnerGeneration('another-owner');
      if (scenario === 'archived lead') {
        const findLead = vi.spyOn(sessionsStore, 'findById').mockReturnValue({ id: leadSessionId, status: 'archived' } as Session);
        onTestFinished(() => findLead.mockRestore());
      }
      const router = createMemoryRouter([{ path: '/cc-agent/*', element: <Harness /> }], {
        initialEntries: ['/cc-agent', {
          pathname: '/cc-agent/restore-lead', search: '?tab=workers',
          state: { keep: true, restoreOrcaTeam: { kind: 'append-team', teamId, leadSessionId, owner } },
        }],
      });
      render(<RouterProvider router={router} />);
      await screen.findByText('{"keep":true}');
      expect(screen.getByText(path)).toBeTruthy();
      if (scenario === 'matching team') {
        await waitFor(() => expect(view!.dialog.open).toBe(true));
        expect(view!.dialog.forceInitialTeamMode).toBe(true);
        expect(view!.dialog.appendTeamLimits).toEqual({ activeCount: 1, hardLimit: 12, softLimit: 9 });
        expect(readWorkerTeamDraftMemory(scope).draft).toEqual(draft);
      } else expect(view!.dialog.open).toBe(false);
      act(() => view.dialog.onClose());
      await act(async () => router.navigate(-1));
      expect(screen.getByText('/cc-agent')).toBeTruthy();
      await act(async () => router.navigate(1));
      expect(screen.getByText(path)).toBeTruthy();
      expect(view!.dialog.open).toBe(false);
      expect(refresh).toHaveBeenCalledTimes(scenario === 'matching team' || scenario === 'different team' ? 1 : 0);
    },
  );

  it.each(['new-task', 'enable-team'] as const)('restores the %s planner', async kind => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    setDataOwnerGeneration('settings-plan-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    const leadSessionId = 'restore-enable-lead';
    const target = kind === 'new-task' ? { kind, draftKey: NEW_MAKER_DRAFT_KEY } : { kind, leadSessionId };
    function NewTaskPlanner() {
      const [opened, setOpened] = useState(false);
      useOrcaTeamSettingsRestore(
        target => target.kind === 'new-task' && target.draftKey === NEW_MAKER_DRAFT_KEY,
        () => setOpened(true),
      );
      return <CreateWorkerPopover open={opened} forceInitialTeamMode onClose={() => setOpened(false)}
        onCreate={vi.fn()} teamEnable={{ leadName: 'Lead', newTask: { draftKey: NEW_MAKER_DRAFT_KEY }, onSubmit: vi.fn() }} />;
    }
    render(<MemoryRouter initialEntries={[{
      pathname: kind === 'new-task' ? '/cc-agent/new' : '/cc-agent/restore-enable-lead',
      state: { restoreOrcaTeam: { ...target, owner: getDataOwnerGeneration() } },
    }]}>
      {kind === 'new-task' ? <NewTaskPlanner /> : <OrcaTeamEnableDialog
        viewId="restored-plan" eligible leadSessionId={leadSessionId} leadName="Lead"
        open={false} onClose={vi.fn()} onCreate={vi.fn()} enableFirst={vi.fn()} onFirstCreated={vi.fn()}
      />}
    </MemoryRouter>);
    const team = await screen.findByRole('radio', { name: 'orca.teamMode.team' });
    await waitFor(() => expect(team.getAttribute('aria-checked')).toBe('true'));
  });

  it.each(['running', 'finished', 'stopped'] as const)('only restores the identified progress run while running (%s)', async scenario => {
    const running = scenario === 'running';
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    setDataOwnerGeneration('settings-run-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    const leadSessionId = 'restore-running-lead';
    const response = Promise.withResolvers<OrcaMemberCreationResult>();
    const member = { id: 'first', displayName: 'Reviewer', form: {
      role: 'reviewer', agent: 'codex' as const, model: 'gpt-5.5', initialTask: '', providerId: null,
    } };
    const run = orcaTeamEnableRuns.start({
      translate: key => key, leadSessionId, members: [member], enableFirst: () => response.promise,
      readActiveTeamState: async () => ({ teamId: null, hardLimit: 8, workers: [] }), append: vi.fn(),
    }, { members: [{ id: 'first', values: createWorkerDraft(false) }], pinnedDevices: [], customRoles: [] }, vi.fn(), {})!;
    const finish = async () => {
      response.resolve({ status: 'created', leadSessionId, workerId: 'worker', workerSessionId: 'worker-task', label: 'reviewer', dispatched: false });
      await run.queue.start();
    };
    try {
      if (scenario === 'finished') await finish();
      if (scenario === 'stopped') run.queue.stop();
      render(<MemoryRouter initialEntries={[{
        pathname: '/cc-agent/restore-running-lead',
        state: { restoreOrcaTeam: { kind: 'progress', leadSessionId, runId: run.id, owner: getDataOwnerGeneration() } },
      }]}>
        <OrcaTeamEnableDialog viewId="restored-progress" eligible leadSessionId={leadSessionId} leadName="Lead"
          open={false} onClose={vi.fn()} onCreate={vi.fn()} enableFirst={vi.fn()} onFirstCreated={vi.fn()} />
      </MemoryRouter>);
      expect(orcaTeamEnableRuns.getSnapshot().viewing?.run).toBe(running ? run : undefined);
      expect(Boolean(screen.queryByText('orca.teamProgress.title'))).toBe(running);
    } finally {
      await act(finish);
    }
  });

  it.each(['saved', 'archived', 'closed', 'owner changed'] as const)('scopes append identity replies to the live roster (%s)', async (scenario) => {
    const leadSessionId = 'identity-lead';
    const member: WorkerInfo = {
      workerId: 'identity-worker', sessionId: 'identity-task', teamId: 'team', leadSessionId,
      role: 'developer', label: 'developer', agent: 'codex', model: 'nova-pro', effort: 'low',
      status: 'running', focused: false, idleSince: null,
    };
    const teammate: WorkerInfo = { ...member, workerId: 'teammate', sessionId: 'teammate-task', role: 'tester', label: 'tester' };
    const reply = Promise.withResolvers<{ ok: true; workerId: string; role: string; label: string }>();
    const updateWorker = vi.fn(() => reply.promise);
    (window as unknown as { electronAPI: unknown }).electronAPI = { localDb: { orcaWorkflows: { updateWorker } } };
    const refresh = vi.fn(async () => ({ status: 'applied' as const, workers: [member, teammate], hardLimit: 8 }))
      .mockResolvedValueOnce({ status: 'applied', workers: [member, teammate], hardLimit: 8 })
      .mockResolvedValueOnce({
        status: 'applied',
        workers: scenario === 'archived' ? [teammate] : [{ ...member, role: 'release', label: 'layout' }, teammate],
        hardLimit: 8,
      });
    let view: ReturnType<typeof useOrcaWorkerCreationDialog>;
    function Harness() {
      const [open, setOpen] = useState(false);
      view = useOrcaWorkerCreationDialog({
        leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen, refreshCreationState: refresh,
      });
      return null;
    }
    const rendered = render(<Harness />);
    await act(async () => { await view.openCreate('team'); });
    expect(view!.dialog.appendTeam?.occupiedLabels).toEqual(['developer', 'tester']);
    let pending: Promise<unknown>;
    act(() => { pending = view!.dialog.appendMemberEdit!('identity-worker', { role: 'release', label: 'layout' }); });
    expect(updateWorker).toHaveBeenCalledExactlyOnceWith({ leadSessionId, workerId: 'identity-worker', role: 'release', label: 'layout' });

    if (scenario === 'closed') act(() => view!.dialog.onClose());
    if (scenario === 'owner changed') {
      setDataOwnerGeneration('identity-other-owner');
      onTestFinished(() => setDataOwnerGeneration(null));
      rendered.rerender(<Harness />);
    }
    await act(async () => {
      reply.resolve({ ok: true, workerId: 'identity-worker', role: 'release', label: 'layout' });
      expect(await pending!).toBe(scenario === 'saved' ? true : undefined);
    });
    if (scenario === 'saved') {
      expect(view!.dialog.appendTeam?.occupiedLabels).toEqual(['layout', 'tester']);
      expect(view!.dialog.appendTeam?.existingMembers[0]?.identity).toMatchObject({ role: 'release', label: 'layout' });
      expect(view!.dialog.appendTeam?.id).toBe('team');
    } else if (scenario === 'archived') {
      expect(view!.dialog.appendTeam?.existingMembers.map(worker => worker.id)).toEqual(['teammate']);
      expect(view!.dialog.appendTeam?.occupiedLabels).not.toContain('layout');
    } else {
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(view!.dialog.appendTeam).toBeUndefined();
    }
  });

  it('refreshes the visible roster after detecting a concurrent identity edit', async () => {
    const leadSessionId = 'conflict-lead';
    const member: WorkerInfo = {
      workerId: 'conflict-member', sessionId: 'conflict-task', teamId: 'conflict-team', leadSessionId,
      role: 'developer', label: 'developer-2', agent: 'codex', model: 'nova-pro', effort: 'low',
      status: 'idle', focused: false, idleSince: null,
    };
    const remote: WorkerInfo = { ...member, role: 'reviewer', label: 'reviewer-2' };
    const updateWorker = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = { localDb: { orcaWorkflows: { updateWorker } } };
    const refresh = vi.fn(async () => ({ status: 'applied' as const, workers: [remote], hardLimit: 8 }))
      .mockResolvedValueOnce({ status: 'applied', workers: [member], hardLimit: 8 });
    let view!: ReturnType<typeof useOrcaWorkerCreationDialog>;
    function Harness() {
      const [open, setOpen] = useState(false);
      view = useOrcaWorkerCreationDialog({
        leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen, refreshCreationState: refresh,
      });
      return null;
    }
    render(<Harness />);
    await act(async () => { await view.openCreate('team'); });
    expect(view.dialog.appendTeam?.occupiedLabels).toEqual(['developer-2']);
    const save = view.dialog.appendMemberRuntime!.beginSave!(member.workerId)!;
    await act(async () => {
      expect(await view.dialog.appendMemberEdit!(member.workerId, { label: 'next' }, {
        baseline: { role: member.role, label: member.label },
        save,
      })).toBe('orca.teamView.existingEdit.identityConflict');
    });
    save.release();
    expect(updateWorker).not.toHaveBeenCalled();
    expect(view.dialog.appendTeam?.existingMembers[0]?.identity).toMatchObject({ role: remote.role, label: remote.label });
    expect(view.dialog.appendTeam?.occupiedLabels).toEqual(['reviewer-2']);
    expect(view.dialog.appendTeamLimits?.activeCount).toBe(1);
  });

  it('merges late worktree metadata into an open team without overwriting observed settings or replacing unchanged members', async () => {
    const leadSessionId = 'worktree-metadata-lead';
    const member: WorkerInfo = {
      workerId: 'metadata-member', sessionId: 'metadata-task', teamId: 'metadata-team', leadSessionId,
      role: 'developer', label: 'developer', agent: 'codex', model: 'cached-model', effort: 'low', permissionMode: 'auto',
      status: 'idle', focused: false, idleSince: null, workingDir: '/projects/repo/.cindy-worktrees/checkout/src',
    };
    const teammate = { ...member, workerId: 'other-member', sessionId: 'other-task', workingDir: '/projects/other' };
    const refresh = vi.fn(async () => ({ status: 'applied' as const, workers: [member, teammate], hardLimit: 8 }));
    const metadata: WorktreeMeta = {
      sessionId: member.sessionId, name: 'checkout', path: '/projects/repo/.cindy-worktrees/checkout',
      branch: 'feature/live', baseRepo: '/projects/repo', sourceBranch: 'main', createdAt: '2026-12-19',
    };
    const initialWorktrees = Promise.withResolvers<WorktreeMeta[]>();
    let worktreeChanged!: (event: { sessionId: string }) => void;
    const getForSession = vi.fn(async () => ({ ...metadata }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      worktreeListAll: () => initialWorktrees.promise,
      worktreeGetForSession: getForSession,
      onWorktreeChanged: (listener: typeof worktreeChanged) => {
        worktreeChanged = listener;
        return () => {};
      },
      localDb: { sessions: { get: async (id: string) => ({
        id, status: 'active', orcaRole: 'worker', orcaLeadSessionId: leadSessionId, workingDir: member.workingDir,
        agentKind: 'codex', model: 'observed-model', effort: 'high', permissionMode: 'bypassPermissions',
      }) } },
      maker: { getSessionAgentSwitchIntent: async () => null },
      modelGroups: { getSessionBinding: async () => null },
    };
    let view!: ReturnType<typeof useOrcaWorkerCreationDialog>;
    let editor!: ReturnType<typeof useExistingWorkerRuntime>;
    function Harness() {
      const [open, setOpen] = useState(false);
      view = useOrcaWorkerCreationDialog({
        leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen, refreshCreationState: refresh,
      });
      editor = useExistingWorkerRuntime(view.dialog.appendMemberRuntime, member.workerId);
      return null;
    }
    render(<WorktreeProvider><Harness /></WorktreeProvider>);
    await act(async () => { await view.openCreate('team'); });
    const observed = { modelId: 'observed-model', effort: 'high', permissionMode: 'bypassPermissions' };
    const currentTeam = () => view.dialog.appendTeam!;
    await waitFor(() => expect(currentTeam().existingMembers[0]).toMatchObject({ ...observed, worktreeBranch: 'checkout' }));
    const before = currentTeam();
    const opening = view.dialog.appendMemberRuntime!.key;
    expect(refresh).toHaveBeenCalledTimes(2);
    act(() => {
      editor.changeRuntime({ ...editor.runtime!, model: 'unsaved-model' });
      editor.changePermission('auto');
    });

    await act(async () => { initialWorktrees.resolve([metadata]); });
    expect(currentTeam().existingMembers[0]).toMatchObject({
      ...observed, worktreeBranch: metadata.branch, worktreePath: metadata.path,
    });
    expect(currentTeam().existingMembers[1]).toBe(before.existingMembers[1]);
    expect(view.dialog.appendMemberRuntime!.key).toBe(opening);
    expect(editor.runtime?.model).toBe('unsaved-model');
    expect(editor.runtimeDirty).toBe(true);
    expect(editor.permission).toBe('auto');
    expect(editor.permissionDirty).toBe(true);
    const updated = currentTeam();
    await act(async () => { worktreeChanged({ sessionId: member.sessionId }); });
    expect(getForSession).toHaveBeenCalledOnce();
    expect(currentTeam()).toBe(updated);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('keeps runtime saves, identity saves, and archive requests mutually exclusive', async () => {
    const leadSessionId = 'member-settings-lead';
    const member: WorkerInfo = {
      workerId: 'settings-member', sessionId: 'settings-task', teamId: 'settings-team', leadSessionId,
      role: 'developer', label: 'developer', agent: 'codex', model: 'nova-pro', effort: 'low',
      status: 'running', focused: false, idleSince: null,
    };
    const updateWorker = vi.fn().mockResolvedValue({ ok: true, workerId: member.workerId, role: member.role, label: 'changed' });
    (window as unknown as { electronAPI: unknown }).electronAPI = { localDb: { orcaWorkflows: { updateWorker } } };
    const refresh = vi.fn(async () => ({ status: 'applied' as const, workers: [member], hardLimit: 8 }));
    let view: ReturnType<typeof useOrcaWorkerCreationDialog>;
    function Harness() {
      const [open, setOpen] = useState(false);
      view = useOrcaWorkerCreationDialog({
        leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen, refreshCreationState: refresh,
      });
      return null;
    }
    render(<Harness />);
    await act(async () => { await view.openCreate('team'); });
    const saved = Promise.withResolvers<void>();
    const started = vi.fn(async () => saved.promise);
    let writing: Promise<void>;
    await act(async () => {
      writing = view.dialog.appendMemberRuntime!.run(member.workerId, () => true, true, started);
      await Promise.resolve();
    });
    expect(started).toHaveBeenCalledOnce();
    const confirmArchive = vi.fn(async () => false);
    await act(async () => {
      await view.dialog.appendMemberArchive!.request(member.workerId, confirmArchive);
      expect(await view.dialog.appendMemberEdit!(member.workerId, { label: 'changed' })).toBeUndefined();
    });
    expect(confirmArchive).not.toHaveBeenCalled();
    expect(updateWorker).not.toHaveBeenCalled();
    await act(async () => { saved.resolve(); await writing; });
    await act(async () => { await view.dialog.appendMemberEdit!(member.workerId, { label: 'changed' }); });
    expect(updateWorker).toHaveBeenCalledWith({ leadSessionId, workerId: member.workerId, label: 'changed' });
  });

  it('drops a cross-device operation if the refreshed roster points to a different Worker task', async () => {
    const leadSessionId = 'cross-settings-lead';
    const member: WorkerInfo = {
      workerId: 'cross-settings-member', sessionId: 'lead-placeholder', teamId: 'settings-team', leadSessionId,
      role: 'developer', label: 'developer', agent: 'codex', model: 'nova-pro', effort: 'low',
      status: 'idle', focused: false, idleSince: null,
      executionDevice: { deviceId: 'execution', remoteSessionId: 'initial', deviceName: null, reachable: true, workingDir: null },
    };
    const refresh = vi.fn(async () => ({ status: 'applied' as const, workers: [member], hardLimit: 8 }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { localDb: { orcaWorkflows: {} } };
    setCurrentAuthDeviceId('local-demo');
    onTestFinished(() => setCurrentAuthDeviceId(null));
    let view: ReturnType<typeof useOrcaWorkerCreationDialog>;
    function Harness() {
      const [open, setOpen] = useState(false);
      view = useOrcaWorkerCreationDialog({
        leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen, refreshCreationState: refresh,
      });
      return null;
    }
    render(<Harness />);
    await act(async () => { await view.openCreate('team'); });
    refresh.mockResolvedValue({
      status: 'applied', hardLimit: 8,
      workers: [{ ...member, executionDevice: { ...member.executionDevice!, remoteSessionId: 'replaced' } }],
    });
    const write = vi.fn(async () => {});
    await expect(view!.dialog.appendMemberRuntime!.run(member.workerId, () => true, true, write)).rejects.toThrow('scope');
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['archive teammate', 'archive selected', 'change task', 'execution device offline and back'] as const)(
    'preserves or invalidates the selected Worker draft on roster changes: %s', async scenario => {
      const leadSessionId = 'roster-edit-lead';
      const crossDevice = scenario === 'execution device offline and back';
      if (crossDevice) {
        setCurrentAuthDeviceId('local-demo');
        onTestFinished(() => setCurrentAuthDeviceId(null));
      }
      const executionDevice = { deviceId: 'execution', remoteSessionId: 'task-a-remote', reachable: true };
      const member = { executionDevice: crossDevice ? executionDevice : undefined, id: 'member-a', sessionId: 'task-a', leadSessionId, teamId: 'team', role: 'developer', status: 'idle',
        session: { permissionMode: 'auto' } };
      const teammate = { ...member, id: 'member-b', sessionId: 'task-b', role: 'reviewer' };
      let rows = [member, teammate];
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      let holdNextRead = false;
      const holdRead = async () => {
        if (!holdNextRead) return;
        holdNextRead = false;
        readStarted.resolve();
        await releaseRead.promise;
      };
      const setPermissionMode = vi.fn(async () => {});
      const invoke = vi.fn(async (_device: string, channel: string) => {
        if (channel !== 'local-db:sessions:get') return null;
        await holdRead();
        return {
          id: executionDevice.remoteSessionId, status: 'active', agentKind: 'codex', model: 'nova', effort: 'low', permissionMode: 'ask',
          orcaRemoteLead: { leadSessionId, leadDeviceId: 'local-demo' },
        };
      });
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        localDb: {
          orcaWorkflows: {
            listWorkersByLeads: async () => ({ [leadSessionId]: rows }),
            getCollaborationSettings: async () => ({ workerHardLimit: 8, workerSoftLimit: 6 }),
          },
          sessions: {
            get: async (id: string) => {
              await holdRead();
              return {
                id, status: 'active', source: 'desktop', orcaRole: 'worker', orcaLeadSessionId: leadSessionId,
                workingDir: '/demo/project', agentKind: 'codex', model: 'nova', effort: 'low', permissionMode: 'ask',
              };
            },
          },
        },
        maker: { getSessionAgentSwitchIntent: async () => null, setPermissionMode },
        modelGroups: { getSessionBinding: async () => null },
        deviceLink: { invoke },
      };
      let view: ReturnType<typeof useOrcaWorkerCreationDialog>;
      let editor!: ReturnType<typeof useExistingWorkerRuntime>;
      function Harness() {
        const [open, setOpen] = useState(false);
        view = useOrcaWorkerCreationDialog({
          leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen,
          refreshCreationState: () => refreshWorkerCreationState(leadSessionId),
        });
        const selected = view.dialog.appendTeam?.existingMembers.find(item => item.id === member.id);
        editor = useExistingWorkerRuntime(selected ? view.dialog.appendMemberRuntime : undefined, selected?.id);
        return null;
      }
      render(<Harness />);
      await act(async () => { await view.openCreate('team'); });
      await waitFor(() => expect(editor.loaded?.target.sessionId).toBe(crossDevice ? executionDevice.remoteSessionId : 'task-a'));
      expect(view!.dialog.appendTeam?.existingMembers.find(item => item.id === member.id)?.permissionMode).toBeUndefined();
      const opening = view!.dialog.appendMemberRuntime!.key;
      act(() => {
        editor.changeRuntime({ ...editor.runtime!, model: 'other-model' });
        editor.changePermission('bypassPermissions');
      });
      let save: ReturnType<typeof editor.saveSections> | undefined;
      if (scenario !== 'archive teammate') {
        holdNextRead = true;
        await act(async () => {
          save = editor.saveSections({ runtime: false, permission: true });
          await readStarted.promise;
        });
      }
      if (crossDevice) {
        rows = [{ ...member, executionDevice: { ...executionDevice, reachable: false } }, teammate];
        await act(async () => { await revalidateWorkersProjection(leadSessionId); });
        await act(async () => { releaseRead.resolve(); await save; });
        expect(editor.permissionFeedback).toEqual({ error: expect.objectContaining({ reason: 'offline' }) });
        await act(async () => { await editor.saveSections({ runtime: true, permission: false }); });
        expect(editor.runtimeFeedback).toEqual({ error: expect.objectContaining({ reason: 'offline' }) });
        rows = [member, teammate];
        await act(async () => { await revalidateWorkersProjection(leadSessionId); });
        expect(editor.runtime?.model).toBe('other-model');
        expect(editor.permission).toBe('bypassPermissions');
        expect(editor.runtimeDirty && editor.permissionDirty).toBe(true);
        expect(invoke.mock.calls.map(([, channel]) => channel)).not.toContain('maker:set-model');
        expect(invoke.mock.calls.map(([, channel]) => channel)).not.toContain('maker:set-permission-mode');
        return;
      }
      rows = scenario === 'archive teammate' ? [member] : scenario === 'archive selected'
        ? [teammate] : [{ ...member, sessionId: 'new-task-a' }, teammate];
      await act(async () => { await revalidateWorkersProjection(leadSessionId); });
      expect(view!.dialog.appendMemberRuntime!.key).toBe(opening);
      if (scenario === 'archive teammate') {
        expect(view!.dialog.appendTeam?.existingMembers.map(item => item.id)).toEqual([member.id]);
        expect(editor.runtime?.model).toBe('other-model');
        expect(editor.permission).toBe('bypassPermissions');
        expect(editor.runtimeDirty).toBe(true);
        expect(editor.permissionDirty).toBe(true);
      } else {
        await act(async () => { releaseRead.resolve(); await save; });
        expect(editor.runtimeDirty).toBe(false);
        expect(editor.permissionDirty).toBe(false);
        if (scenario === 'change task') await waitFor(() => expect(editor.loaded?.target.sessionId).toBe('new-task-a'));
        else expect(editor.loaded).toBeUndefined();
      }
      expect(setPermissionMode).not.toHaveBeenCalled();
    },
  );

  it('shows a refusal when the single-member queue cannot start without bypassing it', async () => {
    const onCreate = vi.fn();
    const onSingleSubmit = vi.fn(() => false);
    const toastError = vi.spyOn(toast, 'error').mockReturnValue('test-toast');
    onTestFinished(() => toastError.mockRestore());
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} onSingleSubmit={onSingleSubmit}
      projectSelectionEnabled={false} />);
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    await act(async () => fireEvent.click(submit));
    expect(onSingleSubmit).toHaveBeenCalledOnce();
    expect(onCreate).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledExactlyOnceWith('orca.teamProgress.reason.state-unavailable');
    expect(submit.disabled).toBe(false);
  });

  it.each([
    'single', 'team', 'collision', 'custom-pair', 'bot-pair', 'custom-append', 'custom-collision',
  ] as const)('uses assigned names and the catalog model across the %s creation views', async mode => {
    vi.stubEnv('DEV', true);
    setDataOwnerGeneration('member-display-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    const tester = 'orca.createWorker.templates.tester.name';
    const model = { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra' };
    const displayModelName = 'GPT-6.3 Astra';
    mocks.capabilitiesByAgent.codex = { availableModels: [model] };
    const selectableModel = { ...model, efforts: [], defaultEffort: null };
    mocks.modelsByAgent.codex = [selectableModel];
    const catalogModel = { id: model.id, name: model.displayName, efforts: [], defaultEffort: null };
    mocks.localProviders = [{
      id: 'fixture-catalog', name: 'Fixture catalog', connected: true, agents: ['codex'],
      models: { codex: [catalogModel] },
    }];
    const custom = mode.startsWith('custom');
    const bot = mode === 'bot-pair' ? {
      id: 'writing-buddy', name: 'Writing buddy', avatar: '✍️', avatarColor: 'violet',
    } : undefined;
    if (bot) {
      const originalApi = window.electronAPI;
      onTestFinished(() => { window.electronAPI = originalApi; });
      window.electronAPI = {
        ...originalApi,
        localDb: { ...originalApi?.localDb, bots: { list: async () => [bot] } },
      } as typeof window.electronAPI;
      await ensureBotProfilesLoaded(true);
    }
    const role = custom ? 'Review crew' : bot?.name ?? 'tester';
    const baseLabel = custom ? 'review-crew' : bot?.id ?? 'tester';
    const worker = (label: string, workerRole = role): WorkerInfo => ({
      workerId: label, sessionId: label, role: workerRole, label, bot, agent: 'codex', model: model.id,
      status: 'idle', effort: null, focused: false, idleSince: null,
    });
    const leadSessionId = 'lead-member-display';
    const initialWorkers = [mode === 'custom-pair' || mode === 'bot-pair'
      ? { ...worker('developer', 'developer'), bot: undefined } : worker(baseLabel)];
    const t = ((key: string) => key) as import('i18next').TFunction;
    const appendTeam = snapshotWorkerTeamAppend('team', initialWorkers, null, t);
    const isTeam = mode !== 'single' && mode !== 'collision';
    const collision = mode === 'collision' || mode === 'custom-collision';
    const knownNamesake = custom && mode !== 'custom-pair';
    const draft: WorkerTeamDraft = {
      members: (mode === 'custom-append' || mode === 'custom-collision' ? ['one'] : ['one', 'two']).map(id => ({
        id,
        values: {
          ...createWorkerDraft(false), selectedRole: bot ? null : role,
          selectedBotKey: bot ? `local:${bot.id}` : null, agent: 'codex', model: model.id, modelSelectionChosen: !!bot,
        },
      })),
      pinnedDevices: [],
      customRoles: custom ? [role] : [],
    };
    const plannedLabels = mode === 'custom-pair' || bot ? [baseLabel, `${baseLabel}-2`]
      : mode === 'team' ? ['tester-2', 'tester-3'] : [`${baseLabel}-2`];
    const displayName = (label: string) => custom || bot ? `${role} #${label}` : `${tester} ${label.split('-').at(-1)}`;
    const actualLabels = collision ? [`${baseLabel}-3`] : plannedLabels;
    const roster = [...initialWorkers];
    const append = vi.fn(async ({ label }: { label: string }): Promise<OrcaMemberCreationResult> => {
      if (collision && label === plannedLabels[0]) {
        roster.push(worker(label));
        return { status: 'not-created', leadSessionId, error: { code: 'DUPLICATE_LABEL', cause: new Error('DUPLICATE_LABEL') } };
      }
      const created = worker(label);
      roster.push(created);
      return { status: 'created', leadSessionId, label, workerId: created.workerId, workerSessionId: created.sessionId, dispatched: false };
    });
    function Fixture() {
      const [open, setOpen] = useState(true);
      const [showSidebar, setShowSidebar] = useState(false);
      const { runs, viewing } = useSyncExternalStore(orcaTeamEnableRuns.subscribe, orcaTeamEnableRuns.getSnapshot);
      const start = (members: readonly TeamEnableMember[], submittedDraft: WorkerTeamDraft, canvas?: WorkerTeamCanvas) => {
        const run = orcaTeamEnableRuns.start({
          translate: key => key,
          leadSessionId, expectedTeamId: 'team', members, append,
          single: isTeam ? undefined : true,
          readActiveTeamState: async () => ({ teamId: 'team', hardLimit: 8, workers: roster }),
        }, submittedDraft, undefined, { appendTeam, canvas });
        if (run) setOpen(false);
        return Boolean(run);
      };
      const progress = useOrcaTeamCanvasProgress(viewing?.run, {
        appending: true, onBackground: vi.fn(), onClose: vi.fn(), onEscape: vi.fn(),
        onDone: () => { orcaTeamEnableRuns.background('member-view'); setShowSidebar(true); return true; },
        onSwitchToSingle: vi.fn(),
      });
      const selected = roster[roster.length - 1];
      return <>
        <CreateWorkerPopover open={open} onClose={() => setOpen(false)} onCreate={vi.fn()} projectSelectionEnabled={false}
          leadSessionId={leadSessionId} openInSingleMode={!isTeam} forceInitialTeamMode={isTeam}
          leadModel={{ agent: 'codex', model: model.id }} appendTeam={appendTeam} teamProgress={progress}
          appendTeamLimits={{ activeCount: 1, hardLimit: 8 }}
          teamEnable={{ leadName: 'Lead', editDraft: isTeam ? draft : undefined, onSubmit: start }}
          onSingleSubmit={(member, submittedDraft) => start([member], submittedDraft)} />
        <OrcaTeamCardActionsContext.Provider value={{ viewId: 'member-view' }}>
          {runs.map(run => <OrcaTeamEnableChatCard key={run.id} sessionId={leadSessionId} runId={run.id} />)}
        </OrcaTeamCardActionsContext.Provider>
        {showSidebar && <WorkerListToolbar worker={selected} workers={roster} selectedWorkerId={selected.workerId}
          activeWorkerCount={roster.length} softLimit={4} hardLimit={8} onSwitchFocus={vi.fn()}
          onArchiveWorker={vi.fn()} onOpenCreate={vi.fn()} />}
      </>;
    }

    localStorage.setItem('orca-worker-list-layout-v1', 'dropdown');
    render(<Fixture />);
    if (isTeam) {
      const canvas = within(screen.getByTestId('worker-team-canvas'));
      for (const label of plannedLabels) {
        const card = canvas.getByRole('button', { name: displayName(label) });
        await waitFor(() => expect(card.textContent).toContain(displayModelName));
      }
      if (knownNamesake) expect(canvas.getByText(displayName(baseLabel))).toBeTruthy();
    } else {
      fireEvent.click(screen.getByRole('radio', { name: tester }));
    }
    const submit = screen.getByRole<HTMLButtonElement>('button', {
      name: isTeam ? 'orca.teamView.appendMembers' : 'orca.createWorker.submit',
    });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    const card = await screen.findByRole('region', { name: collision
      ? 'orca.teamChatCard.append.incomplete' : 'orca.teamChatCard.append.finished' });
    expect(orcaTeamEnableRuns.getSnapshot().runs[0].members.map(member => member.displayName)).toEqual(plannedLabels.map(displayName));
    for (const label of plannedLabels) {
      expect(within(card).getByText(displayName(label)).parentElement?.textContent).toContain(displayModelName);
    }
    if (collision) {
      fireEvent.click(within(card).getByRole('button', { name: 'orca.teamChatCard.retryFailed' }));
      await screen.findByRole('region', { name: 'orca.teamChatCard.append.finished' });
      expect(within(card).queryByText(displayName(plannedLabels[0]))).toBeNull();
    }
    expect(append.mock.calls.map(([request]) => request.label)).toEqual(collision
      ? [...plannedLabels, ...actualLabels] : actualLabels);

    fireEvent.click(within(card).getByRole('button', { name: 'orca.teamChatCard.viewTeam' }));
    const progress = await screen.findByRole('dialog');
    const canvas = within(within(progress).getByTestId('worker-team-canvas'));
    const details = within(progress).getByRole('list', { hidden: true });
    for (const label of actualLabels) {
      const name = displayName(label);
      expect(within(card).getByText(name).parentElement?.textContent).toContain(displayModelName);
      expect(canvas.getByRole('button', { name }).textContent).toContain(displayModelName);
      expect(within(details).getByText(name).parentElement?.textContent).toContain(displayModelName);
    }
    if (knownNamesake) expect(canvas.getByText(displayName(baseLabel))).toBeTruthy();
    fireEvent.click(within(progress).getByRole('button', { name: 'orca.teamProgress.done' }));
    const sidebar = await screen.findByRole('button', { name: displayName(actualLabels.at(-1)!) });
    fireEvent.click(sidebar);
    for (const label of knownNamesake ? [baseLabel, ...actualLabels] : actualLabels) {
      const row = screen.getByRole('button', { name: name => name.includes(displayModelName)
        && name.split(displayModelName)[0].replace(/\s/g, '') === displayName(label).replace(/\s/g, '') });
      expect(within(row).getByText(displayModelName, { selector: '[data-worker-model-name]' })).toBeTruthy();
    }
  });

  it.each([true, false])('uses the first-member queue only with the team switch enabled (%s)', async enabled => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', enabled ? '1' : '0');
    setDataOwnerGeneration('manual-first-owner');
    onTestFinished(() => {
      setDataOwnerGeneration(null);
      clearWorkerProjectionStore();
    });
    const enableOrca = vi.fn(async () => ({ workerId: 'worker-first', workerSessionId: 'session-first' }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      maker: { enableOrca },
      localDb: { orcaWorkflows: {
        getByLeadSession: async () => null,
        listWorkersByLeads: async () => ({ lead: [] }),
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
      } },
    };
    const onCreate = vi.fn();
    const onFirstCreated = vi.fn();
    render(<OrcaTeamEnableDialog leadSessionId="lead" viewId="lead-view" leadName="Lead"
      onCreate={onCreate} onFirstCreated={onFirstCreated} enableFirst={createOrcaEnableRequest()}
      onClose={vi.fn()} open openInSingleMode eligible projectSelectionEnabled={false}
    />);
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    await act(async () => fireEvent.click(submit));
    if (!enabled) {
      expect(onCreate).toHaveBeenCalledOnce();
      expect(enableOrca).not.toHaveBeenCalled();
      expect(orcaTeamEnableRuns.getSnapshot().runs).toEqual([]);
      return;
    }

    await waitFor(() => expect(onFirstCreated).toHaveBeenCalledOnce());
    expect(enableOrca).toHaveBeenCalledOnce();
    expect(onCreate).not.toHaveBeenCalled();
    const [run] = orcaTeamEnableRuns.getSnapshot().runs;
    expect(run.members).toHaveLength(1);
    expect(orcaTeamEnableRuns.findChatCardRun('lead', run.id)).toBe(run);
    expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();
  });

  it('shows one progress canvas when both the companion source and the new Lead are mounted', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    setDataOwnerGeneration('canvas-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    const form = { role: 'developer', agent: 'codex' as const, model: 'gpt-5.5', providerId: null, initialTask: '' };
    const draft: WorkerTeamDraft = {
      members: [{ id: 'worker', values: createWorkerDraft(false) }], pinnedDevices: [], customRoles: [],
    };
    const created = {
      status: 'created', leadSessionId: 'actual-lead', label: 'developer', workerId: 'worker', workerSessionId: 'worker-task', dispatched: false,
    } as const;
    const members = [{ id: 'worker', form, displayName: 'Developer' }];
    const run = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId: 'companion-source', members,
      enableFirst: async () => created, append: vi.fn(),
      readActiveTeamState: async () => ({ teamId: null, hardLimit: 5, workers: [] }),
    }, draft, vi.fn(), { viewId: 'source-view', createsCompanionLead: true })!;
    expect((await run.queue.start()).leadSessionId).toBe('actual-lead');
    const props = { eligible: false, leadName: 'Lead', open: false, onClose: vi.fn(), onCreate: vi.fn(),
      enableFirst: async () => created, onFirstCreated: vi.fn() };
    const views = (leadVisible: boolean) => <>
      <OrcaTeamEnableDialog {...props} leadSessionId="companion-source" viewId="source-view" title="Source progress" />
      <OrcaTeamEnableDialog {...props} leadSessionId="actual-lead" viewId="lead-view" viewVisible={leadVisible} title="Lead progress" />
    </>;
    const { rerender } = render(views(true));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Source progress' })).toBeTruthy();

    await act(async () => orcaTeamEnableRuns.view(run, 'lead-view'));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Lead progress' })).toBeTruthy();

    rerender(views(false));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(orcaTeamEnableRuns.getSnapshot().runs).toContain(run);
  });

  it('keeps local favorites during the handoff to a newly created Lead', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const owner = 'new-task-favorites';
    vi.stubGlobal('electronAPI', {
      workerPrefsOwnerScopeKey,
      orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
    });
    setDataOwnerGeneration(owner);
    commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), []);
    vi.stubGlobal('navigator', {
      locks: { request: async <T,>(_key: string, run: () => T) => run() },
    });
    onTestFinished(() => {
      commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), []);
      vi.unstubAllGlobals();
      setDataOwnerGeneration(null);
    });
    const leadSessionId = 'new-task-lead';
    const viewId = 'new-task-view';
    const member = { role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null } as const;
    expect((await saveOrcaTeamFavorite(owner, { name: 'Release review', members: [member] })).ok).toBe(true);
    const first = Promise.withResolvers<OrcaMemberCreationResult>();
    const enableFirst = () => first.promise;
    const created = {
      status: 'created', leadSessionId, workerId: 'reviewer', workerSessionId: 'reviewer-task', label: 'reviewer', dispatched: false,
    } as const;
    const members = [{ id: 'reviewer', displayName: 'Reviewer', form: { ...member, initialTask: '' } }];
    try {
      const run = orcaTeamEnableRuns.start({
        translate: key => key,
        leadSessionId, members,
        enableFirst, append: vi.fn(),
        readActiveTeamState: async () => ({ teamId: null, hardLimit: 5, workers: [] }),
      }, {
        members: [{ id: 'reviewer', values: createWorkerDraft(false) }], pinnedDevices: [], customRoles: [],
      }, vi.fn(), {
        canvas: {
          lead: { name: 'Release checklist', computer: { name: 'Local Mac', platform: 'darwin', isCurrent: true } },
          devices: [],
          members: { reviewer: { name: 'Reviewer', followsCompanionModel: false } },
        },
      });
      expect(run).toBeTruthy();
      orcaTeamEnableRuns.presentNewTaskRun(leadSessionId, viewId);

      const dialog = (leadIsOnCurrentComputer?: boolean) => <OrcaTeamEnableDialog
        leadSessionId={leadSessionId} viewId={viewId} leadName="Release checklist"
        eligible={false} open={false} onClose={vi.fn()} onCreate={vi.fn()}
        enableFirst={enableFirst} onFirstCreated={vi.fn()}
        favoritesContext={leadIsOnCurrentComputer === undefined ? undefined : { leadSessionId, leadIsOnCurrentComputer }}
      />;
      const { rerender } = render(dialog());
      expect(screen.getByRole('complementary', { name: 'orca.teamProgress.title' })).toBeTruthy();
      const nav = document.body.querySelector<HTMLElement>('nav[inert]')!;
      expect(nav).toBeTruthy();
      const favorites = within(nav);
      const saved = () => favorites.queryByRole('button', { name: 'Release review', hidden: true });
      expect(favorites.getByText('ccAgent.common.loading')).toBeTruthy();
      expect(favorites.queryByText('orca.teamView.favorites.unavailable')).toBeNull();

      const cacheCapability = (supportsOrcaWorkerProject: boolean) => act(() => {
        commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), [['codex', {
          availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [], supportsOrcaWorkerProject,
        }]]);
      });
      cacheCapability(false);
      expect(favorites.getByText('orca.teamView.favorites.unavailable')).toBeTruthy();
      expect(saved()).toBeNull();

      cacheCapability(true);
      await waitFor(() => expect(saved()).toBeTruthy());
      expect(favorites.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.favorites.saveNew', hidden: true }).disabled).toBe(true);
      expect(nav.hasAttribute('inert')).toBe(true);

      rerender(dialog(true));
      await waitFor(() => expect(saved()).toBeTruthy());
      rerender(dialog(false));
      expect(favorites.getByText('orca.teamView.favorites.unavailable')).toBeTruthy();
      expect(saved()).toBeNull();
    } finally {
      await act(async () => first.resolve(created));
    }
  });

  it.each(['close', 'escape', 'switch run', 'switch owner', 'unmount', 'success', 'retry'] as const)(
    'only opens soft-limit settings for a current, successful completion (%s)', async (action) => {
      const leadSessionId = 'settings-lead';
      const member = { id: 'first', displayName: 'Reviewer', form: {
        role: 'reviewer', agent: 'codex' as const, model: 'gpt-5.5', initialTask: '', providerId: null,
      } };
      const draft: WorkerTeamDraft = { members: [{ id: 'first', values: createWorkerDraft(false) }], pinnedDevices: [], customRoles: [] };
      const makeRun = (id: string): TeamEnableRun => ({
        id, sourceSessionId: id, draft, members: [member],
        queue: {
          subscribe: () => () => {},
          getSnapshot: () => snapshot,
          canRetry: () => false,
        } as unknown as TeamEnableRun['queue'],
      });
      const snapshot = {
        status: 'finished', leadSessionId,
        members: [{ id: 'first', label: 'reviewer', progress: {
          status: 'created', workerId: 'first', workerSessionId: 'worker-session', softLimitExceeded: true,
        } }],
      };
      const run = makeRun(leadSessionId);
      const receipt = Promise.withResolvers<boolean>();
      const onDone = vi.fn(() => receipt.promise);
      const navigate = vi.fn();
      function Harness({ current }: { current: TeamEnableRun }) {
        const [shown, setShown] = useState(true);
        const close = () => setShown(false);
        const progress = useOrcaTeamCanvasProgress(shown ? current : undefined, {
          onBackground: close, onClose: close, onEscape: close, onSwitchToSingle: close,
          onDone: async () => {
            const completed = await onDone();
            if (completed && (action === 'success' || action === 'retry')) close();
            return completed;
          },
        });
        return progress && <><button onClick={progress.onClose}>Close progress</button>
          <button onClick={progress.onEscape}>Escape progress</button>
          {progress.details(navigate)}{progress.actions}</>;
      }
      const view = render(<Harness current={run} />);
      const settings = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.rolePill.settingsCollaboration' });
      const done = screen.getByRole('button', { name: 'orca.teamProgress.done' });
      act(() => {
        fireEvent.click(settings());
        fireEvent.click(done);
      });
      expect(onDone).toHaveBeenCalledOnce();
      expect(settings().disabled).toBe(true);
      if (action === 'retry') {
        await act(async () => receipt.reject(new Error('Host check failed')));
        expect(settings().disabled).toBe(false);
        expect(navigate).not.toHaveBeenCalled();
        onDone.mockResolvedValueOnce(true);
        await act(async () => fireEvent.click(settings()));
        expect(onDone).toHaveBeenCalledTimes(2);
        expect(navigate).toHaveBeenCalledOnce();
        return;
      }
      if (action === 'close') fireEvent.click(screen.getByRole('button', { name: 'Close progress' }));
      if (action === 'escape') fireEvent.click(screen.getByRole('button', { name: 'Escape progress' }));
      if (action === 'switch run') view.rerender(<Harness current={makeRun('another-lead')} />);
      if (action === 'switch owner') {
        setDataOwnerGeneration('other-settings-owner');
        onTestFinished(() => setDataOwnerGeneration(null));
      }
      if (action === 'unmount') view.unmount();
      await act(async () => receipt.resolve(action !== 'close' && action !== 'escape'));
      expect(navigate).toHaveBeenCalledTimes(action === 'success' ? 1 : 0);
    },
  );

  it('uses the snapshot names and companion models, and separates dismissing from awaiting completion', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    setDataOwnerGeneration('canvas-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    const leadSessionId = 'new-task-lead';
    const queueMembers = [
      { id: 'own', displayName: 'Writing buddy', botName: 'Writing buddy', form: { role: 'custom-1', botId: 'bot-1', agent: 'codex' as const, model: '', providerId: null, initialTask: '' } },
      { id: 'explicit', displayName: 'Review buddy', botName: 'Review buddy', modelLabel: 'Selected model', form: { role: 'custom-2', botId: 'bot-2', agent: 'codex' as const, model: 'codex/gpt-5.5', providerId: null, initialTask: '' } },
    ];
    const draft: WorkerTeamDraft = {
      members: queueMembers.map(({ id }) => ({
        id, values: { ...createWorkerDraft(false), initialTask: id === 'own' ? 'Check the draft' : '' },
      })),
      pinnedDevices: [],
      customRoles: [],
    };
    const canvas: WorkerTeamCanvas = {
      lead: { name: 'Lead', computer: { name: 'This computer', platform: null, isCurrent: true } },
      devices: [{ deviceId: 'mini', name: 'Mini', platform: 'darwin', online: true, supported: true }],
      members: {
        own: { name: 'Writing buddy', model: 'Incorrect fallback model', followsCompanionModel: true },
        explicit: { name: 'Review buddy', model: 'Selected model', followsCompanionModel: false },
      },
    };
    const created = (workerId: string): Extract<OrcaMemberCreationResult, { status: 'created' }> => ({
      status: 'created', leadSessionId, workerId, workerSessionId: `task-${workerId}`, label: workerId, dispatched: false,
    });
    const first = Promise.withResolvers<OrcaMemberCreationResult>();
    const second = Promise.withResolvers<OrcaMemberCreationResult>();
    const enableFirst = vi.fn(() => first.promise);
    const run = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId, members: queueMembers, enableFirst, append: () => second.promise,
      readActiveTeamState: async () => ({
        teamId: enableFirst.mock.calls.length ? 'team' : null, hardLimit: 5,
        workers: enableFirst.mock.calls.length ? [{ workerId: 'first-worker', sessionId: 'task-first-worker', label: 'custom-1', status: 'idle' as const }] : [],
      }),
    }, draft, vi.fn(), { canvas, onLeadInputSent: vi.fn() })!;

    const onClose = vi.fn();
    const onEscape = vi.fn();
    const onSwitchToSingle = vi.fn();
    const confirmation = Promise.withResolvers<void>();
    const onDone = vi.fn(() => confirmation.promise);
    const user = userEvent.setup();
    function Harness({ deviceId }: { deviceId?: string }) {
      const [shown, setShown] = useState(true);
      const progress = useOrcaTeamCanvasProgress(shown ? run : undefined, {
        onBackground: () => { orcaTeamEnableRuns.continueInBackground(run, 'soft-limit-view'); setShown(false); },
        onClose: () => { onClose(); setShown(false); },
        onEscape: () => { onEscape(); setShown(false); },
        onDone: async () => { await onDone(); setShown(false); return true; },
        onSwitchToSingle,
      });
      return <>
        <button onClick={() => setShown(true)}>Open progress</button>
        <CreateWorkerPopover deviceId={deviceId} open={false} onClose={vi.fn()} onCreate={vi.fn()} leadSessionId={leadSessionId} executionDevicesEnabled teamProgress={progress} />
      </>;
    }
    const tree = (deviceId?: string) => <MemoryRouter initialEntries={['/cc-agent/new-task-lead?team=1']}>
      <Harness deviceId={deviceId} />
    </MemoryRouter>;
    const { rerender } = render(tree());
    expect(screen.getByTestId('worker-team-local-device').closest('.worker-team-members')?.getAttribute('data-local-columns')).toBe('1');
    const canvasStatus = (name: string, id: string, status: string) => {
      const canvas = within(screen.getByTestId('worker-team-canvas'));
      const member = canvas.getByRole('button', { name, description: /orca\.teamProgress\.status\./ });
      const label = `orca.teamProgress.status.${status}`;
      expect(member.getAttribute('aria-describedby')?.split(' ')).toContain(`${id}-status`);
      const accessibleStatus = within(member).getByText(label);
      expect(accessibleStatus.classList.contains('sr-only')).toBe(true);
      const indicator = accessibleStatus.parentElement!;
      expect(indicator.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
      expect(indicator.getAttribute('title')).toBe('');
      expect(indicator.tabIndex).toBe(-1);
      return indicator;
    };
    await waitFor(() => canvasStatus('Writing buddy', 'own', 'creating'));
    expect(screen.getByRole('button', { name: 'Writing buddy' }).getAttribute('title')).toBe('Check the draft');
    canvasStatus('Review buddy', 'explicit', 'pending');
    expect(screen.queryByRole('region', { name: 'orca.teamView.anotherComputer' })).toBeNull();
    const single = screen.getByRole<HTMLButtonElement>('radio', { name: 'orca.teamMode.single' });
    const team = screen.getByRole<HTMLButtonElement>('radio', { name: 'orca.teamMode.team' });
    expect(single.disabled).toBe(true);
    expect(team.disabled).toBe(true);
    expect(team.getAttribute('aria-checked')).toBe('true');
    expect(single.closest('[title="orca.teamMode.creatingHint"]')).toBeTruthy();
    await user.click(single);
    team.focus();
    await user.keyboard('{ArrowLeft}{Space}');
    expect(onSwitchToSingle).not.toHaveBeenCalled();
    await act(async () => first.resolve({ ...created('first-worker'), softLimitExceeded: true }));
    await screen.findByText('orca.teamProgress.softLimitExceeded');
    const settings = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'orca.rolePill.settingsCollaboration' });
    rerender(tree('remote-lead'));
    expect(settings()).toBeNull();
    mocks.sidebarWindow = true;
    rerender(tree());
    expect(settings()).toBeNull();
    mocks.sidebarWindow = false;
    rerender(tree());
    act(() => orcaTeamEnableRuns.view(run, 'soft-limit-view'));
    await user.click(settings()!);
    expect(run.queue.getSnapshot().status).not.toBe('finished');
    expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/settings?section=collaboration', {
      state: {
        returnTo: '/cc-agent/new-task-lead?team=1', returnOwner: getDataOwnerGeneration(),
        returnState: { restoreOrcaTeam: { kind: 'progress', leadSessionId, runId: run.id, owner: getDataOwnerGeneration() } },
      },
    });
    await user.click(screen.getByRole('button', { name: 'Open progress' }));
    mocks.navigate.mockClear();

    await act(async () => {
      second.resolve(created('next-worker'));
      await run.queue.start();
      orcaTeamEnableRuns.captureLeadInputAcceptance(leadSessionId)?.();
    });
    const finishedSingle = screen.getByRole<HTMLButtonElement>('radio', { name: 'orca.teamMode.single' });
    expect(finishedSingle.disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('radio', { name: 'orca.teamMode.team' }).disabled).toBe(false);
    await user.click(finishedSingle);
    expect(onSwitchToSingle).toHaveBeenCalledOnce();
    const details = within(screen.getByRole('complementary', { name: 'orca.teamProgress.title' }));
    const rows = details.getAllByRole('listitem');
    expect(rows[0].textContent).toContain('Writing buddy');
    expect(rows[0].textContent).toContain('orca.teamView.companionModel');
    expect(rows[0].textContent).not.toContain('Incorrect fallback model');
    expect(rows[1].textContent).toContain('Review buddy');
    expect(rows[1].textContent).toContain('Selected model');
    await user.hover(canvasStatus('Writing buddy', 'own', 'created'));
    expect((await screen.findByRole('tooltip')).textContent).toBe('orca.teamProgress.status.created');
    expect(within(rows[0]).getByText('orca.teamProgress.status.created').classList.contains('sr-only')).toBe(false);
    expect(screen.getByText('orca.newTaskTeam.firstMessageSent')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onDone).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Open progress' }));
    await user.keyboard('{Escape}');
    expect(onEscape).toHaveBeenCalledOnce();
    expect(onDone).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Open progress' }));
    expect(screen.getByTestId('worker-team-local-device')).toBeTruthy();
    const done = screen.getByRole('button', { name: 'orca.teamProgress.done' });
    expect(screen.queryByText('orca.teamProgress.checkingTeam')).toBeNull();
    await user.click(settings()!);
    expect(onDone).toHaveBeenCalledOnce();
    expect(done.getAttribute('aria-busy')).toBe('true');
    const checking = screen.getByText('orca.teamProgress.checkingTeam');
    expect(checking.getAttribute('role')).toBe('status');
    expect(checking.classList.contains('sr-only')).toBe(false);
    expect(settings()?.disabled).toBe(true);
    expect(mocks.navigate).not.toHaveBeenCalled();
    await user.click(settings()!);
    expect(onDone).toHaveBeenCalledOnce();
    await act(async () => confirmation.resolve());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/settings?section=collaboration', {
      state: { returnTo: '/cc-agent/new-task-lead?team=1', returnOwner: getDataOwnerGeneration(), returnState: undefined },
    });
  });

  it.each([
    { source: 'shared' as const }, { source: 'bot' as const },
    { companionChat: true }, { hostClientMode: true }, { writeBlocked: true },
    { remoteHostId: 'ssh-host' }, { orcaRole: 'lead' as const }, { orcaRemoteLead: { leadSessionId: 'parent', leadDeviceId: 'parent-host', leadDeviceName: 'Lead computer',
      leadTitle: 'Lead task', workerLabel: 'Worker' } },
    { status: 'archived' as const }, { deviceId: sharedTaskHostPeer('shared', 'host') },
    { mappedDeviceId: 'other-host' }, { mappedDeviceId: null }, { deviceLinkDeviceId: 'other-host' },
  ])('keeps an ineligible remote session out of first team creation (%j)', (overrides) => {
    const { deviceId = 'host', mappedDeviceId = deviceId, companionChat = false, hostClientMode = false,
      writeBlocked = false, ...sessionOverrides } = overrides;
    expect(resolveRemoteFirstTeamDevice({
      session: { id: 'lead', workspaceKind: 'dialogue', status: 'active', workingDir: null, ...sessionOverrides },
      sessionId: 'lead', deviceId, mappedDeviceId, companionChat, hostClientMode, writeBlocked,
    })).toBeUndefined();
  });

  it.each([
    'dialogue', 'project', 'failed enable', 'lost first receipt', 'lost roster',
    'revoked before write', 'account changed', 'origin changed', 'background', 'limit unavailable', 'old host', 'single',
    'limit changed', 'append capability changed',
    'same id', 'mixed permissions', 'missing permissions', 'unsupported permission mode',
  ] as const)('routes an existing remote Lead team from the real editor through Device Link (%s)', async scenario => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const host = 'team-lead-device';
    const lead = 'existing-remote-lead';
    const owner = 'remote-team-account';
    const modelId = 'codex/gpt-5.5';
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    setDataOwnerGeneration(owner);
    remoteProjectsStore.pinSessionOrigin(host, lead);
    const caps = {
      availableModels: [model(modelId)], supportsOrcaWorkerPermissionMode: scenario !== 'unsupported permission mode',
      supportsOrcaWorkerProject: scenario === 'project',
    };
    mocks.capabilitiesByAgent.codex = caps;
    mocks.capabilitiesByAgent['claude-code'] = caps;
    mocks.modelsByAgent.codex = [model(modelId)];
    onTestFinished(() => {
      if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      setDataOwnerGeneration(null);
      revokedDevicesStore.clearAll();
      remoteProjectsStore.__resetPinnedOriginsForTest();
      __resetStickySessionOriginForTest();
      clearWorkerProjectionStore();
    });
    const initialSession = {
      id: lead, status: 'active' as const, source: 'desktop' as const,
      workspaceKind: scenario === 'project' ? 'project' as const : 'dialogue' as const,
      workingDir: scenario === 'project' ? '/remote/repo' : null,
    };
    const projectDirectory = (directory: string) => ({
      directory, baseRepo: directory, branch: 'main', headState: 'branch' as const, exists: true, dirty: false, isWorktree: false,
    });
    const localEnable = vi.fn();
    const localCreate = vi.fn();
    const onCreateSingle = vi.fn();
    const onFirstCreated = vi.fn();
    const onOpenVerifiedTeam = vi.fn();
    const readFavorites = vi.spyOn(orcaTeamFavorites, 'listOrcaTeamFavorites');
    const readFavoritesStatus = vi.spyOn(orcaTeamFavorites, 'readOrcaTeamFavoritesStatus');
    onTestFinished(() => {
      try {
        expect(readFavorites).not.toHaveBeenCalled();
        expect(readFavoritesStatus).not.toHaveBeenCalled();
      } finally {
        readFavorites.mockRestore();
        readFavoritesStatus.mockRestore();
      }
    });
    const releaseRead = Promise.withResolvers<void>();
    const enteredRead = Promise.withResolvers<void>();
    const rows: { id: string; teamId: string; leadSessionId: string; sessionId: string; label: string; status: string }[] = [];
    let enableAttempts = 0;
    let rosterUnavailable = false;
    const readLead = async () => {
      if (scenario === 'revoked before write' || scenario === 'account changed' || scenario === 'origin changed' || scenario === 'background') {
        enteredRead.resolve();
        await releaseRead.promise;
      }
      return initialSession;
    };
    onTestFinished(() => releaseRead.resolve());
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      switch (channel) {
        case 'maker:get-capabilities':
          return scenario === 'old host' || (scenario === 'append capability changed' && rows.length > 0)
            ? { availableModels: caps.availableModels } : caps;
        case 'maker:worker-permission-preference':
          return scenario === 'missing permissions' ? undefined : { defaultMode: 'auto', override: null };
        case 'maker:worker-roles:get':
          return toRemoteWorkerRoles(DEFAULT_WORKER_CREATION_PREFS, owner);
        case 'local-db:sessions:get':
          return readLead();
        case 'local-db:sessions:list':
          return [];
        case 'maker:collaboration-settings:get':
          return scenario === 'limit unavailable' ? { workerSoftLimit: 3 }
            : { workerHardLimit: scenario === 'limit changed' && rows.length > 0 ? 1 : 5, workerSoftLimit: 3 };
        case 'local-db:orca-workflows:get-by-lead':
          return rows.length ? { id: 'remote-team', leadSessionId: lead, status: 'active' } : null;
        case 'local-db:orca-workflows:list-workers-by-lead':
          if (rosterUnavailable) throw new Error('remote roster disconnected');
          return rows.slice();
        case 'maker:worker:project-context':
          if (typeof args[1] === 'string') return projectDirectory(args[1]);
          return { recordedDirectory: '/remote/repo', inherited: projectDirectory('/remote/repo'),
            selected: projectDirectory('/remote/repo'), dialogue: false,
            projects: [{ path: '/remote/other', name: 'other', description: '/remote/other', missing: false }] };
        case 'worktree:list-branches':
          return { branches: ['release'], current: 'main' };
        case 'maker:session:enable-orca':
        case 'maker:worker:create': {
          const isEnable = channel === 'maker:session:enable-orca';
          if (isEnable && ++enableAttempts === 1 && scenario === 'failed enable') throw new Error('[INVALID_PARAMS] rejected fixture');
          const request = (isEnable ? args[1] : args[0]) as { label: string };
          const id = String(rows.length + 1);
          const worker = { id, sessionId: 'session-' + id, teamId: 'remote-team', leadSessionId: lead,
            label: request.label, status: 'idle' };
          rows.push(worker);
          if (isEnable && scenario === 'lost first receipt') return { ok: true };
          if (isEnable && scenario === 'lost roster') rosterUnavailable = true;
          return { workerId: id, workerSessionId: worker.sessionId, label: worker.label, dispatched: false };
        }
        default:
          return undefined;
      }
    });
    Object.assign(window.electronAPI, {
      deviceLink: { invoke },
      maker: { enableOrca: localEnable, listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: { createWorker: localCreate } },
    });
    const writes = () => invoke.mock.calls.filter(([, channel]) =>
      channel === 'maker:session:enable-orca' || channel === 'maker:worker:create');
    const remoteTeamDeviceId = resolveRemoteFirstTeamDevice({
      session: initialSession, sessionId: lead, deviceId: host, mappedDeviceId: host,
      writeBlocked: false, companionChat: false, hostClientMode: false,
    });
    expect(remoteTeamDeviceId).toBe(host);
    const enableFirst = createOrcaEnableRequest();
    function Harness({ switchedTask = false }: { switchedTask?: boolean }) {
      const [open, setOpen] = useState(true);
      return <OrcaTeamEnableDialog viewId="remote-first-team"
        eligible={!switchedTask} leadSessionId={switchedTask ? 'other-lead' : lead} leadName="Remote Lead"
        deviceId={switchedTask ? 'other-device' : host} remoteTeamDeviceId={switchedTask ? undefined : remoteTeamDeviceId}
        requireWorkerPermissionModeSupport={scenario === 'unsupported permission mode'}
        forceInitialTeamMode={scenario !== 'single'} open={open} onClose={() => setOpen(false)} onCreate={onCreateSingle}
        projectSelectionEnabled={scenario === 'project'}
        leadModel={{ agent: 'codex', model: modelId }} enableFirst={enableFirst}
        onFirstCreated={onFirstCreated} onOpenVerifiedTeam={onOpenVerifiedTeam}
        favoritesContext={{ leadSessionId: lead, leadHostDeviceId: host, leadIsOnCurrentComputer: false }} />;
    }
    const view = render(<Harness />);
    const user = userEvent.setup();
    if (scenario === 'single') {
      const reviewer = screen.getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' });
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(host, 'maker:worker-roles:get', []));
      if (reviewer.getAttribute('aria-checked') !== 'true') await user.click(reviewer);
      fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), { target: { value: 'Review the remote task' } });
      const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
      await waitFor(() => expect(submit.disabled).toBe(false));
      await user.click(submit);
      expect(onCreateSingle).toHaveBeenCalledOnce();
      expect(writes()).toEqual([]);
      return;
    }
    const template = await screen.findByRole<HTMLButtonElement>('button', { name: 'orca.teamView.developmentReview' });
    if (scenario === 'limit unavailable') {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(host, 'maker:collaboration-settings:get', []));
      expect(template.disabled).toBe(true);
      expect(writes()).toEqual([]);
      return;
    }
    await waitFor(() => expect(template.disabled).toBe(false));
    await user.click(template);
    const submit = await screen.findByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start' });
    if (scenario === 'unsupported permission mode') {
      expect(submit.disabled).toBe(true);
      expect(screen.queryAllByText('orca.teamView.favorites.fix.model')).toHaveLength(0);
      return;
    }
    const focusMember = async (role: 'developer' | 'reviewer') => {
      await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.' + role + '.name' }));
    };
    if (scenario === 'project') {
      await focusMember('developer');
      fireEvent.click(await screen.findByRole('button', { name: 'orca.workerProject.label' }));
      fireEvent.click(await screen.findByText('other', { exact: true }));
      fireEvent.click(await screen.findByRole('checkbox', { name: 'orca.workerProject.newWorktree' }));
      fireEvent.click(screen.getByRole('button', { name: 'newChat.branchChip.label' }));
      fireEvent.click(await screen.findByRole('option', { name: 'release' }));
    }
    if (scenario === 'mixed permissions' || scenario === 'missing permissions') {
      if (scenario === 'missing permissions') expect(submit.disabled).toBe(true);
      await focusMember('developer');
      await user.click(await screen.findByTestId('permission-selector'));
      if (scenario === 'missing permissions') {
        expect(submit.disabled).toBe(true);
        await focusMember('reviewer');
        await user.click(await screen.findByTestId('permission-selector'));
      } else {
        await user.click(submit);
        expect(await screen.findByText('orca.teamView.permissionConflict')).toBeTruthy();
        await focusMember('reviewer');
        const permission = await screen.findByTestId('permission-selector');
        await user.click(permission);
        await user.click(permission);
      }
    }
    const otherScope = workerTeamDraftScope(getDataOwnerGeneration(), lead, 'other-device')!;
    if (scenario === 'same id') {
      const { result } = renderHook(() => useWorkerTeamDraftMemory(otherScope));
      act(() => result.current[1](previous => ({ ...previous, draft: { customRoles: ['Other role'], members: [], pinnedDevices: [] } })));
    }
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    if (scenario === 'revoked before write' || scenario === 'account changed' || scenario === 'origin changed' || scenario === 'background') {
      await enteredRead.promise;
      await act(async () => {
        if (scenario === 'revoked before write') revokedDevicesStore.markRevoked(host);
        if (scenario === 'account changed') setDataOwnerGeneration('new-remote-team-account');
        if (scenario === 'origin changed') remoteProjectsStore.pinSessionOrigin('other-device', lead);
        if (scenario === 'background') view.rerender(<Harness switchedTask />);
        releaseRead.resolve();
      });
      if (scenario !== 'background') {
        await waitFor(() => expect(orcaTeamEnableRuns.getSnapshot().runs.every(run =>
          run.queue.getSnapshot().status === 'finished')).toBe(true));
        expect(writes()).toEqual([]);
        expect(localEnable).not.toHaveBeenCalled();
        return;
      }
    }
    if (scenario === 'old host') {
      await screen.findByRole('button', { name: 'orca.teamProgress.edit' });
      expect(writes()).toEqual([]);
      expect(localEnable).not.toHaveBeenCalled();
      return;
    }
    if (scenario === 'limit changed' || scenario === 'append capability changed') {
      await waitFor(() => expect(orcaTeamEnableRuns.getSnapshot().runs[0]?.queue.getSnapshot().status).toBe('finished'));
      expect(rows).toHaveLength(1);
      expect(writes().map(([device, channel]) => [device, channel])).toEqual([[host, 'maker:session:enable-orca']]);
      expect(localEnable).not.toHaveBeenCalled();
      expect(localCreate).not.toHaveBeenCalled();
      return;
    }
    if (scenario === 'failed enable') {
      await user.click(await screen.findByRole('button', { name: 'orca.teamProgress.edit' }));
      await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), { target: { value: 'Revised task' } });
      const submitEdited = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start' });
      await waitFor(() => expect(submitEdited.disabled).toBe(false));
      await user.click(submitEdited);
      await waitFor(() => expect(rows).toHaveLength(2));
      expect(writes()[1]).toEqual([host, 'maker:session:enable-orca', [lead, expect.objectContaining({ delegateTask: 'Revised task' })]]);
    } else if (scenario === 'lost first receipt') {
      const openVerified = await screen.findByRole('button', { name: 'orca.teamChatCard.viewTeam' });
      expect(rows).toHaveLength(1);
      await user.click(openVerified);
      await waitFor(() => expect(onOpenVerifiedTeam).toHaveBeenCalledWith(lead, host));
      expect(writes().map(([device, channel]) => [device, channel])).toEqual([[host, 'maker:session:enable-orca']]);
    } else if (scenario === 'lost roster') {
      const retry = await screen.findByRole('button', { name: 'orca.teamProgress.retry' });
      expect(rows).toHaveLength(1);
      rosterUnavailable = false;
      await user.click(retry);
      await waitFor(() => expect(rows).toHaveLength(2));
    } else {
      await waitFor(() => expect(rows).toHaveLength(2));
      if (scenario === 'dialogue') await waitFor(() => expect(onFirstCreated).toHaveBeenCalledOnce());
      if (scenario === 'background') {
        expect(onFirstCreated).not.toHaveBeenCalled();
        await waitFor(() => expect(invoke.mock.calls.some(([device, channel]) => device === host && channel === 'local-db:sessions:list')).toBe(true));
      }
    }
    expect(writes().map(([device, channel]) => [device, channel])).toEqual([
      [host, 'maker:session:enable-orca'],
      ...(scenario === 'failed enable' ? [[host, 'maker:session:enable-orca']] : []),
      ...(scenario === 'lost first receipt' ? [] : [[host, 'maker:worker:create']]),
    ]);
    if (scenario === 'project') {
      expect(invoke).toHaveBeenCalledWith(host, 'worktree:list-branches', [{ baseRepo: '/remote/other' }]);
      expect(writes()[0]?.[2][1]).toMatchObject({ workingDir: '/remote/other', projectPath: '/remote/other',
        worktree: { sourceBranch: 'release' } });
    }
    if (scenario === 'mixed permissions') {
      expect(writes()[0]?.[2][1]).toMatchObject({ workerPermissionMode: 'bypassPermissions' });
      expect(writes()[1]?.[2][0]).toMatchObject({ workerPermissionMode: 'auto' });
    }
    if (scenario === 'same id') {
      const [run] = orcaTeamEnableRuns.getSnapshot().runs;
      expect(isTeamEnableRunForSession(run!, lead, host)).toBe(true);
      expect(isTeamEnableRunForSession(run!, lead, 'other-device')).toBe(false);
      expect(readWorkerTeamDraftMemory(otherScope).draft?.customRoles).toEqual(['Other role']);
      expect(orcaTeamEnableRuns.tracksRemoteFirstEnable(lead, host)).toBe(true);
      expect(orcaTeamEnableRuns.tracksRemoteFirstEnable(lead, 'other-device')).toBe(false);
      act(() => orcaTeamEnableRuns.confirmTeamEnd(lead, host));
      expect(orcaTeamEnableRuns.tracksRemoteFirstEnable(lead, host)).toBe(false);
    }
    expect(localEnable).not.toHaveBeenCalled();
    expect(localCreate).not.toHaveBeenCalled();
  });

  it.each(['close button', 'escape'] as const)(
    'keeps passive reveal suppressed when a remote first team progress panel is dismissed with the %s', async via => {
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
      onTestFinished(() => { vi.unstubAllGlobals(); });
      vi.stubEnv('DEV', true);
      const lead = 'remote-first-dismiss-lead';
      const host = 'remote-first-dismiss-device';
      const viewId = 'remote-first-dismiss-view';
      setDataOwnerGeneration('remote-first-dismiss-owner');
      remoteProjectsStore.pinSessionOrigin(host, lead);
      onTestFinished(() => {
        setDataOwnerGeneration(null);
        remoteProjectsStore.__resetPinnedOriginsForTest();
        __resetStickySessionOriginForTest();
        clearWorkerProjectionStore();
      });
      Object.assign(window.electronAPI, {
        maker: { enableOrca: vi.fn(), listAvailableAgents: async () => ['codex'] },
        localDb: { orcaWorkflows: {
          getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
          listWorkersByLeads: async () => ({ lead: [] }),
          getByLeadSession: async () => null,
          createWorker: vi.fn(),
        } },
      });
      const form: CreateWorkerForm = { role: 'developer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null, initialTask: '' };
      const teamMembers = [{ id: 'first', form, displayName: 'Developer' }];
      const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
      const enableFirst = vi.fn(() => receipt.promise);
      const run = orcaTeamEnableRuns.start({
        translate: (key: string) => key,
        leadSessionId: lead, leadDeviceId: host, remoteFirstTeam: true,
        members: teamMembers,
        enableFirst,
        append: async () => ({
          status: 'created', leadSessionId: lead, workerId: 'next-worker', workerSessionId: 'next-session',
          label: 'developer', dispatched: false,
        }),
        readActiveTeamState: async () => ({ teamId: null, hardLimit: 5, workers: [] }),
      }, { members: [], pinnedDevices: [], customRoles: [] }, undefined, { viewId })!;
      await waitFor(() => expect(enableFirst).toHaveBeenCalledOnce());
      render(<OrcaTeamEnableDialog viewId={viewId} eligible leadSessionId={lead} leadName="Remote Lead"
        deviceId={host} remoteTeamDeviceId={host}
        open={false} onClose={vi.fn()} onCreate={vi.fn()}
        projectSelectionEnabled={false}
        leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }} enableFirst={enableFirst}
        onFirstCreated={vi.fn()} />);
      const progress = await screen.findByRole('complementary', { name: 'orca.teamProgress.title' });
      expect(within(progress).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('0');
      expect(orcaTeamEnableRuns.suppressesPassiveReveal(run)).toBe(false);
      const user = userEvent.setup();
      if (via === 'close button') await user.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
      else await user.keyboard('{Escape}');
      await waitFor(() => expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull());
      expect(orcaTeamEnableRuns.suppressesPassiveReveal(run)).toBe(true);
      expect(orcaTeamEnableRuns.tracksRemoteFirstEnable(lead, host)).toBe(true);
      await act(async () => {
        receipt.resolve({
          status: 'created', leadSessionId: lead, workerId: 'first-worker', workerSessionId: 'first-session',
          label: 'developer', dispatched: true,
        });
      });
      await run.queue.start();
      expect(orcaTeamEnableRuns.suppressesPassiveReveal(run)).toBe(true);
      expect(orcaTeamEnableRuns.tracksRemoteFirstEnable(lead, host)).toBe(true);
    });

  it('enables favorites for a local ACP Lead using the task computer snapshot', async () => {
    vi.stubEnv('DEV', true);
    const owner = 'local-acp-favorites';
    setDataOwnerGeneration(owner);
    vi.stubGlobal('navigator', {
      locks: { request: async <T,>(_key: string, run: () => T) => run() },
    });
    const getCapabilities = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
      maker: { listAvailableAgents: async () => ['codex'], getCapabilities },
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
    };
    onTestFinished(() => {
      commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), []);
      vi.unstubAllGlobals();
      setDataOwnerGeneration(null);
    });
    expect((await saveOrcaTeamFavorite(owner, {
      name: 'Release review', members: [{ role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' }],
    })).ok).toBe(true);
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'codex/gpt-5.5' }], supportsOrcaWorkerProject: true };

    render(<OrcaTeamEnableDialog
      viewId="acp-lead-view"
      leadSessionId="lead"
      leadName="ACP task"
      leadModel={{ agent: 'acp', model: 'plugin-model', providerId: 'plugin' }}
      favoritesContext={{ leadSessionId: 'lead', leadIsOnCurrentComputer: true }}
      eligible
      open
      onClose={vi.fn()}
      onCreate={vi.fn()}
      projectSelectionEnabled={false}
      enableFirst={createOrcaEnableRequest()}
      onFirstCreated={vi.fn()}
    />);
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    expect(screen.queryByRole('button', { name: 'Release review' })).toBeNull();

    act(() => {
      commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), [['codex', {
        availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [], supportsOrcaWorkerProject: true,
      }]]);
    });
    const favorite = await screen.findByRole('button', { name: 'Release review' }) as HTMLButtonElement;
    await waitFor(() => expect(favorite.disabled).toBe(false));
    await act(async () => fireEvent.click(favorite));
    expect(await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeTruthy();
    expect(favorite.getAttribute('aria-pressed')).toBe('true');
    expect(getCapabilities).not.toHaveBeenCalled();
  });

  it.each([
    'same Lead', 'different Lead', 'account changed', 'generation changed', 'creation succeeded',
    'cleared a different draft', 'edited after reopening', 'capabilities arrived while closed', 'edited favorite',
  ])(
    'restores only the matching draft after closing the collaboration dialog (%s)', async (scenario) => {
      vi.stubEnv('DEV', true);
      const owner = 'favorite-reopen-owner';
      setDataOwnerGeneration(owner);
      const capabilitiesArrivedWhileClosed = scenario === 'capabilities arrived while closed';
      vi.stubGlobal('navigator', {
        locks: { request: async <T,>(_key: string, run: () => T) => run() },
      });
      const worker = { id: 'worker', sessionId: 'worker-session', teamId: 'team', leadSessionId: 'lead', label: 'reviewer', status: 'idle' };
      const enableOrca = vi.fn(async () => ({ workerId: worker.id, workerSessionId: worker.sessionId, dispatched: false }));
      const onFirstCreated = vi.fn();
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        workerPrefsOwnerScopeKey,
        orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
        maker: { enableOrca, listAvailableAgents: async () => ['codex'] },
        localDb: { orcaWorkflows: {
          getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
          listWorkersByLeads: async () => ({ lead: enableOrca.mock.calls.length ? [worker] : [], other: [] }),
          getByLeadSession: async () => null,
        } },
      };
      const enableFavorites = () => commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), [['codex', {
        availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [], supportsOrcaWorkerProject: true,
      }]]);
      if (capabilitiesArrivedWhileClosed) commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), []);
      else enableFavorites();
      onTestFinished(() => {
        commitLocalCapabilitiesSnapshot(beginLocalCapabilitiesRefresh(), []);
        vi.unstubAllGlobals();
        setDataOwnerGeneration(null);
        clearWorkerProjectionStore();
      });
      expect((await saveOrcaTeamFavorite(owner, {
        name: 'Saved review', members: [{ role: 'reviewer', agent: 'codex', model: 'codex/gpt-5.5', providerId: null, effort: 'high' }],
      })).ok).toBe(true);
      const enableFirst = createOrcaEnableRequest();
      function Harness({ lead = 'lead' }: { lead?: string }) {
        const [open, setOpen] = useState(false);
        return <>
          <button onClick={() => setOpen(true)}>Open collaboration</button>
          <OrcaTeamEnableDialog
            viewId="favorites-reopen-view"
            leadSessionId={lead}
            leadName="Task"
            leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
            favoritesContext={{ leadSessionId: lead, leadIsOnCurrentComputer: true }}
            eligible
            open={open}
            onClose={() => setOpen(false)}
            onCreate={vi.fn()}
            projectSelectionEnabled={false}
            enableFirst={enableFirst}
            onFirstCreated={onFirstCreated}
          />
        </>;
      }
      const view = render(<Harness />);
      const open = () => fireEvent.click(screen.getByRole('button', { name: 'Open collaboration' }));
      const switchToTeam = () => fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
      const close = () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
      const developer = () => screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
      open();
      switchToTeam();
      const draftScope = workerTeamDraftScope(getDataOwnerGeneration(), 'lead')!;
      expect(readWorkerTeamDraftMemory(draftScope)).toEqual({});
      if (capabilitiesArrivedWhileClosed) {
        expect(screen.queryByRole('button', { name: 'Saved review' })).toBeNull();
        const add = await screen.findByRole('button', { name: 'orca.teamView.addMember' });
        await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
        expect(add.getAttribute('aria-expanded')).toBe('false');
        fireEvent.click(add);
        fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
      } else {
        const template = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.developmentTest' });
        await waitFor(() => expect(template.disabled).toBe(false));
        fireEvent.click(template);
      }
      const editedAfterReopening = scenario === 'edited after reopening';
      if (editedAfterReopening) {
        const tester = screen.getByRole('button', { name: 'orca.createWorker.templates.tester.name' });
        fireEvent.click(tester);
        fireEvent.click(within(tester.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
      }
      fireEvent.click(developer());
      fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
        target: { value: 'Keep this unsent task' },
      });
      if (capabilitiesArrivedWhileClosed) {
        expect(readWorkerTeamDraftMemory(draftScope).unsavedDraft).toBeUndefined();
        close();
        expect(screen.queryByTestId('worker-team-canvas')).toBeNull();
        act(() => { enableFavorites(); });
        open();
        fireEvent.click(developer());
        expect(screen.getByDisplayValue('Keep this unsent task')).toBeTruthy();
      }
      if (editedAfterReopening) {
        close();
        open();
        fireEvent.click(developer());
        expect(screen.getByDisplayValue('Keep this unsent task')).toBeTruthy();
        fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
          target: { value: 'Keep the new text too' },
        });
      }
      const saved = await screen.findByRole('button', { name: 'Saved review' }) as HTMLButtonElement;
      await waitFor(() => expect(saved.disabled).toBe(false));
      await act(async () => fireEvent.click(saved));
      expect(saved.getAttribute('aria-pressed')).toBe('true');
      expect(readWorkerTeamDraftMemory(draftScope).unsavedDraft?.length).toBeGreaterThan(0);
      const editFavorite = scenario === 'edited favorite';
      const selectReviewer = () => fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
      if (editFavorite) {
        selectReviewer();
        fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
          target: { value: 'Keep this task with the saved review' },
        });
      }
      if (scenario === 'creation succeeded') {
        const start = screen.getByRole('button', { name: 'orca.teamView.start' }) as HTMLButtonElement;
        await waitFor(() => expect(start.disabled).toBe(false));
        fireEvent.click(start);
        await waitFor(() => expect(onFirstCreated).toHaveBeenCalledTimes(1));
        fireEvent.click(await screen.findByRole('button', { name: 'orca.teamProgress.done' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        open();
        switchToTeam();
        expect(screen.queryByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
        return;
      }
      if (scenario === 'cleared a different draft') {
        const reviewer = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
        fireEvent.click(reviewer);
        fireEvent.click(within(reviewer.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
        expect(screen.queryByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
        expect(readWorkerTeamDraftMemory(draftScope).unsavedDraft?.length).toBeGreaterThan(0);
      }
      close();
      expect(screen.queryByTestId('worker-team-canvas')).toBeNull();

      if (scenario !== 'same Lead' && scenario !== 'cleared a different draft'
        && !editedAfterReopening && !capabilitiesArrivedWhileClosed && !editFavorite) {
        if (scenario === 'different Lead') view.rerender(<Harness lead="other" />);
        else act(() => setDataOwnerGeneration(scenario === 'account changed' ? 'other-owner' : owner));
        open();
        switchToTeam();
        expect(screen.queryByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
        close();
        if (scenario !== 'different Lead') return;
        view.rerender(<Harness />);
      }
      open();
      expect(screen.getByRole('button', { name: 'Saved review' }).getAttribute('aria-pressed'))
        .toBe(scenario === 'cleared a different draft' ? 'false' : 'true');
      if (editFavorite) {
        selectReviewer();
        expect(screen.getByDisplayValue('Keep this task with the saved review')).toBeTruthy();
      }
      const parked = screen.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }) as HTMLButtonElement;
      await waitFor(() => expect(parked.disabled).toBe(false));
      fireEvent.click(parked);
      fireEvent.click(developer());
      expect((screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }) as HTMLTextAreaElement).value)
        .toBe(editedAfterReopening ? 'Keep the new text too' : 'Keep this unsent task');
      expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();
      if (editFavorite) {
        const favorite = screen.getByRole<HTMLButtonElement>('button', { name: 'Saved review' });
        expect(within(favorite).getByText('orca.teamView.favorites.modified')).toBeTruthy();
        await act(async () => fireEvent.click(favorite));
        selectReviewer();
        expect(screen.getByDisplayValue('Keep this task with the saved review')).toBeTruthy();
      }
      if (scenario === 'same Lead') {
        const canvas = within(screen.getByTestId('worker-team-canvas'));
        for (const member of ['developer', 'tester']) {
          const card = canvas.getByRole('button', { name: `orca.createWorker.templates.${member}.name` });
          fireEvent.click(card);
          fireEvent.click(within(card.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
        }
        expect(readWorkerTeamDraftMemory(draftScope)).toEqual({});
        close();
        open();
        switchToTeam();
        expect(screen.queryByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
      }
    },
  );

  it.each([
    'background', 'first rejected', 'capacity', 'state unavailable',
    'uncertain ended here', 'uncertain ended elsewhere', 'uncertain still active', 'uncertain lookup failed',
    'uncertain wrong team', 'uncertain wrong Lead', 'uncertain stopped on another device',
    'uncertain first member', 'uncertain first member ended here',
  ] as const)('keeps the team draft across modes and handles the real queue (%s)', async scenario => {
    let workers: { id: string; sessionId: string; teamId: string; leadSessionId: string; label: string; status: 'idle' }[] = [];
    let blockBeforeWrite = false;
    const uncertain = scenario.startsWith('uncertain');
    const firstUncertain = scenario === 'uncertain first member' || scenario === 'uncertain first member ended here';
    const firstWrite = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const add = (label: string) => {
      const workerId = `worker-${label}`;
      const workerSessionId = `session-${label}`;
      workers = [...workers, { id: workerId, sessionId: workerSessionId, teamId: 'team', leadSessionId: 'lead', label, status: 'idle' }];
      return { workerId, workerSessionId, dispatched: false };
    };
    const enableOrca = vi.fn(async (_id: string, { label }: { label: string }) => {
      firstWrite.resolve();
      await releaseFirst.promise;
      if (scenario === 'first rejected' && enableOrca.mock.calls.length === 1) {
        throw new Error('[WORKER_LIMIT_HARD_EXCEEDED] Member limit reached');
      }
      if (firstUncertain) {
        add(label);
        throw new Error('[DEVICE_LINK_TIMEOUT] No creation reply');
      }
      return add(label);
    });
    const createWorker = vi.fn(async ({ label }: { label: string }) => {
      if (uncertain) throw new Error('[DEVICE_LINK_TIMEOUT] No creation reply');
      return add(label);
    });
    const getByWorkerSession = vi.fn(async (_workerSessionId: string) => {
      if (scenario === 'uncertain lookup failed') throw new Error('Team read failed');
      return {
        id: scenario === 'uncertain wrong team' ? 'another-team' : 'team',
        leadSessionId: scenario === 'uncertain wrong Lead' ? 'another-lead' : 'lead',
        status: scenario === 'uncertain still active' ? 'active' : 'completed',
      };
    });
    const disableOrca = vi.fn(async () => { workers = []; return { ok: true }; });
    const invokeRemote = vi.fn(async () => ({ ok: true }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      maker: { enableOrca, disableOrca, listAvailableAgents: async () => ['codex'] },
      deviceLink: { invoke: invokeRemote },
      localDb: { sessions: { list: async () => [] }, orcaWorkflows: {
        getCollaborationSettings: async () => {
          if (blockBeforeWrite && scenario === 'state unavailable') throw new Error('Settings unavailable');
          return { workerHardLimit: blockBeforeWrite && scenario === 'capacity' ? 0 : 5, workerSoftLimit: 3 };
        },
        listWorkersByLeads: async () => ({ lead: workers }),
        getByLeadSession: async () => null,
        getByWorkerSession,
        createWorker,
      } },
    };
    const user = userEvent.setup();
    const onCreateSingle = vi.fn();
    const enable = createOrcaEnableRequest();
    const viewId = 'lead-view';
    let stopFromOtherView: () => Promise<boolean>;
    function Harness() {
      const [open, setOpen] = useState<boolean | 'single'>(false);
      const { run, blockingRun } = useOrcaTeamEnableRun('lead', viewId, null);
      const { requestStop } = useStopOrcaCollabWithoutNavigation({ leadSessionId: 'lead' });
      stopFromOtherView = requestStop;
      return <>
        <button onClick={() => blockingRun ? orcaTeamEnableRuns.view(blockingRun, viewId) : setOpen(true)}>Open collaboration</button>
        {run && <button onClick={() => orcaTeamEnableRuns.view(run, viewId)}>View progress</button>}
        <OrcaTeamEnableDialog
          viewId={viewId}
          leadSessionId="lead"
          leadName="Task"
          leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
          open={Boolean(open)}
          openInSingleMode={open === 'single'}
          onSwitchToSingle={activeLeadId => { if (!activeLeadId) setOpen('single'); }}
          onClose={() => setOpen(false)}
          onCreate={onCreateSingle}
          projectSelectionEnabled={false}
          enableFirst={enable}
          onFirstCreated={vi.fn()}
          eligible
        />
      </>;
    }
    onTestFinished(() => {
      releaseFirst.resolve();
      setDataOwnerGeneration(null);
      clearWorkerProjectionStore();
    });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Open collaboration' }));
    expect(screen.getByRole('radio', { name: 'orca.teamMode.team' }).title).toBe('orca.teamMode.newHint');
    expect(screen.getByTestId('orca-team-new-dot')).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    expect(screen.queryByTestId('orca-team-new-dot')).toBeNull();
    await waitFor(() => expect((screen.getByRole('button', { name: 'orca.teamView.developmentReview' }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.single' }));
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    expect(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
    const submit = await screen.findByRole('button', { name: 'orca.teamView.start' });
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    const task = screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    fireEvent.change(task, { target: { value: 'Review the local changes' } });
    blockBeforeWrite = scenario === 'capacity' || scenario === 'state unavailable';
    const canvas = screen.getByTestId('worker-team-canvas');
    const progressPanel = () => within(screen.getByRole('complementary', { name: 'orca.teamProgress.title' }));
    const developer = 'orca.createWorker.templates.developer.name';
    const reviewer = 'orca.createWorker.templates.reviewer.name';
    await user.click(submit);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByTestId('worker-team-canvas')).toBe(canvas);
    if (blockBeforeWrite) {
      const edit = await screen.findByRole('button', { name: 'orca.teamProgress.edit' });
      expect(enableOrca).not.toHaveBeenCalled();
      expect(createWorker).not.toHaveBeenCalled();
      blockBeforeWrite = false;
      await user.click(edit);
      expect(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
      expect(screen.getByDisplayValue('Review the local changes')).toBeTruthy();
      return;
    }
    await waitFor(() => expect(enableOrca).toHaveBeenCalledTimes(1));
    await firstWrite.promise;
    expect(createWorker).not.toHaveBeenCalled();
    const local = within(screen.getByTestId('worker-team-local-device'));
    expect(canvas.querySelector('.worker-team-members[data-team-creating=true]')?.contains(screen.getByTestId('worker-team-local-device'))).toBe(true);
    expect(canvas.querySelector('.worker-team-device[data-creating=true]')).toBe(screen.getByTestId('worker-team-local-device'));
    expect(local.getByRole('button', { name: developer }).textContent).toContain('orca.teamProgress.status.creating');
    expect(local.getByRole('button', { name: reviewer }).textContent).toContain('orca.teamProgress.status.pending');
    expect(progressPanel().getByText(developer)).toBeTruthy();
    expect(progressPanel().getByText(reviewer)).toBeTruthy();
    expect(progressPanel().getByRole('progressbar').getAttribute('aria-valuenow')).toBe('0');
    if (scenario === 'first rejected') {
      await act(async () => { releaseFirst.resolve(); });
      const single = await screen.findByRole<HTMLButtonElement>('radio', { name: 'orca.teamMode.single' });
      await waitFor(() => expect(single.disabled).toBe(false));
      await user.click(single);
      await screen.findByRole('radio', { name: 'orca.teamMode.single', checked: true });
      expect(screen.queryByTestId('worker-team-canvas')).toBeNull();
      await user.keyboard('{Escape}');
      await user.click(screen.getByRole('button', { name: 'View progress' }));
      await user.click(await screen.findByRole('button', { name: 'orca.teamProgress.edit' }));
      await user.click(screen.getByRole('button', { name: developer }));
      expect(screen.getByDisplayValue('Review the local changes')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeTruthy();
      expect(enableOrca).toHaveBeenCalledTimes(1);
      expect(createWorker).not.toHaveBeenCalled();
      await waitFor(() => expect((screen.getByRole('button', { name: 'orca.teamView.start' }) as HTMLButtonElement).disabled).toBe(false));
      await user.click(screen.getByRole('button', { name: 'orca.teamView.start' }));
      await waitFor(() => expect(createWorker).toHaveBeenCalledTimes(1));
      await user.click(await screen.findByRole('button', { name: 'orca.teamProgress.done' }));
      expect(enableOrca).toHaveBeenCalledTimes(2);
      expect(onCreateSingle).not.toHaveBeenCalled();
      return;
    }
    await user.click(screen.getByRole('button', { name: 'orca.teamProgress.background' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { releaseFirst.resolve(); });
    if (!firstUncertain) {
      await waitFor(() => expect(createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leadSessionId: 'lead', label: 'reviewer' })));
    }
    if (uncertain) {
      await user.click(screen.getByRole('button', { name: 'Open collaboration' }));
      await screen.findByRole('button', { name: 'orca.teamProgress.done' });
      expect(screen.queryByRole('button', { name: 'orca.teamProgress.edit' })).toBeNull();
      expect(progressPanel().getByText('orca.teamProgress.status.uncertain')).toBeTruthy();
      const endedHere = scenario === 'uncertain ended here' || scenario === 'uncertain first member ended here';
      const endedElsewhere = scenario === 'uncertain ended elsewhere';
      const stoppedOnAnotherDevice = scenario === 'uncertain stopped on another device';
      if (endedHere) {
        expect(workers).toHaveLength(1);
        await act(async () => { expect(await stopFromOtherView()).toBe(true); });
        expect(disableOrca).toHaveBeenCalledExactlyOnceWith('lead');
        expect(workers).toHaveLength(0);
      } else if (stoppedOnAnotherDevice) {
        onTestFinished(() => {
          remoteProjectsStore.__resetPinnedOriginsForTest();
          __resetStickySessionOriginForTest();
        });
        await act(async () => {
          remoteProjectsStore.pinSessionOrigin('other-device', 'lead');
          expect(await stopFromOtherView()).toBe(true);
        });
        expect(invokeRemote).toHaveBeenCalledExactlyOnceWith('other-device', 'maker:session:disable-orca', ['lead']);
        expect(disableOrca).not.toHaveBeenCalled();
        expect(workers).toHaveLength(1);
      }
      if (endedElsewhere) workers = [];
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(getByWorkerSession).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Open collaboration' }));
      await user.click(screen.getByRole('button', { name: 'orca.teamProgress.done' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      const readsOriginalTeam = !endedHere && !firstUncertain && !stoppedOnAnotherDevice;
      if (!readsOriginalTeam) expect(getByWorkerSession).not.toHaveBeenCalled();
      else expect(getByWorkerSession).toHaveBeenCalledExactlyOnceWith('session-developer');

      await user.click(screen.getByRole('button', { name: 'Open collaboration' }));
      if (endedHere || endedElsewhere) {
        expect(screen.getByRole('radio', { name: 'orca.teamMode.team' })).toBeTruthy();
        await user.keyboard('{Escape}');
        await user.click(screen.getByRole('button', { name: 'View progress' }));
        await user.click(screen.getByRole('button', { name: 'orca.teamProgress.done' }));
        await user.click(screen.getByRole('button', { name: 'View progress' }));
      }
      expect(progressPanel().getByText('orca.teamProgress.status.uncertain')).toBeTruthy();
      expect(enableOrca).toHaveBeenCalledTimes(1);
      expect(createWorker).toHaveBeenCalledTimes(firstUncertain ? 0 : 1);
      expect(getByWorkerSession).toHaveBeenCalledTimes(readsOriginalTeam ? 1 : 0);
      return;
    }
    workers = [];
    await user.click(screen.getByRole('button', { name: 'Open collaboration' }));
    expect(screen.getByRole('radio', { name: 'orca.teamMode.team' })).toBeTruthy();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'View progress' }));
    await screen.findByRole('button', { name: 'orca.teamProgress.done' });
    expect(progressPanel().getAllByText('orca.teamProgress.status.created')).toHaveLength(2);
    expect(progressPanel().getByRole('progressbar').getAttribute('aria-valuenow')).toBe('2');
    expect(screen.getByTestId('worker-team-canvas').querySelector('[data-creating=true]')).toBeNull();
    expect(enableOrca).toHaveBeenCalledTimes(1);
    expect(onCreateSingle).not.toHaveBeenCalled();
  });

  it.each([
    'all follow', 'all follow Auto-review default', 'all follow a Full access Lead', 'mixed with a Full access Lead',
    'snapshot on enable', 'snapshot on append', 'conflict on a later member', 'conflict on the first member',
  ] as const)('preserves the permissions shown in team setup (%s)', async scenario => {
    const owner = 'team-permission-owner';
    setDataOwnerGeneration(owner);
    onTestFinished(() => {
      setDataOwnerGeneration(null);
      clearWorkerProjectionStore();
    });
    const defaultMode = scenario === 'all follow Auto-review default' ? 'auto' : 'bypassPermissions';
    const fullAccessLead = scenario.includes('Full access Lead');
    const leadMode = fullAccessLead ? 'bypassPermissions' : 'auto';
    const originalPreference = fullAccessLead ? 'auto' : null;
    setWorkerPermissionModePreference(originalPreference, owner);
    const currentPreference = () => workerPermissionOverride(readWorkerCreationPrefs(), owner);
    type Request = { label: string; workerPermissionMode?: OrcaWorkerPermissionMode; followsWorkerPermissionDefault?: true };
    const created: { label: string; actual: OrcaWorkerPermissionMode }[] = [];
    const workers: { id: string; sessionId: string; teamId: string; leadSessionId: string; label: string; status: 'idle' }[] = [];
    const add = (request: Request) => {
      const mode = request.workerPermissionMode;
      const actual = mode ?? resolveDefaultOrcaWorkerPermissionMode(currentPreference() ?? defaultMode, leadMode);
      if (mode) setWorkerPermissionModePreference(mode, owner);
      created.push({ label: request.label, actual });
      const workerId = `worker-${request.label}`;
      const workerSessionId = `session-${request.label}`;
      workers.push({ id: workerId, sessionId: workerSessionId, teamId: 'team', leadSessionId: 'lead', label: request.label, status: 'idle' });
      return { workerId, workerSessionId, dispatched: false };
    };
    const enableOrca = vi.fn(async (_lead: string, request: Request) => add(request));
    const createWorker = vi.fn(async (request: Request) => add(request));
    const preference = vi.fn(async () => ({ defaultMode, override: currentPreference(), followsLeadPermissionDefault: true }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      workerPermissionPreference: preference,
      maker: { enableOrca, listAvailableAgents: async () => ['codex'] },
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        listWorkersByLeads: async () => ({ lead: [...workers] }),
        getByLeadSession: async () => null,
        createWorker,
      } },
    };
    const enable = createOrcaEnableRequest();
    function Harness() {
      const [open, setOpen] = useState(true);
      return <OrcaTeamEnableDialog
        viewId="lead-permission-view"
        leadSessionId="lead"
        leadName="Task"
        leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
        leadPermissionMode={leadMode}
        open={open}
        onClose={() => setOpen(false)}
        onCreate={vi.fn()}
        projectSelectionEnabled={false}
        enableFirst={enable}
        onFirstCreated={vi.fn()}
        eligible
      />;
    }
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await user.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    const selectMember = (role: string) => user.click(screen.getByRole('button', { name: `orca.createWorker.templates.${role}.name` }));
    const permission = () => screen.getByTestId('permission-selector');
    const permissionIcon = (role: string, mode: OrcaWorkerPermissionMode, followingDefault: boolean) => {
      const card = screen.getByRole('button', { name: `orca.createWorker.templates.${role}.name` });
      const label = 'orca.teamView.memberPermissionLabel '
        + (followingDefault ? 'orca.createWorker.permissionFollowingDefault ' : '')
        + `newChat.permissionSelector.modes.codex.${mode}.label`;
      expect(card.getAttribute('aria-describedby')?.split(' ').some(id => document.getElementById(id)?.textContent?.includes(label))).toBe(true);
      const icon = within(card).getByRole('img', { name: label });
      expect(icon.classList.contains(mode === 'auto' ? 'lucide-sparkles' : 'lucide-lock-open')).toBe(true);
    };
    permissionIcon('developer', defaultMode, true);
    permissionIcon('reviewer', defaultMode, true);
    const selectAuto = async (role: string) => {
      await selectMember(role);
      expect(permission().dataset.mode).toBe('bypassPermissions');
      await user.click(permission());
      expect(permission().dataset.mode).toBe('auto');
      permissionIcon(role, 'auto', false);
    };
    if (scenario === 'snapshot on enable' || scenario === 'conflict on the first member') {
      await selectAuto('reviewer');
    } else if (!scenario.startsWith('all follow')) {
      await selectAuto('developer');
    }
    if (scenario.startsWith('snapshot')) {
      await user.click(screen.getByRole('button', { name: 'orca.teamView.addMember' }));
      await user.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
      if (scenario === 'snapshot on append') {
        expect(permission().dataset.mode).toBe('auto');
        await user.click(permission());
      } else {
        expect(permission().dataset.mode).toBe('bypassPermissions');
        await user.click(permission());
        await user.click(permission());
      }
      expect(permission().dataset.mode).toBe('bypassPermissions');
    }
    const submit = async () => {
      const start = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start' });
      await waitFor(() => expect(start.disabled).toBe(false));
      await user.click(start);
    };
    if (scenario.startsWith('conflict')) {
      const initialPrefs = localStorage.getItem('workerCreationPrefs');
      await submit();
      const conflict = await screen.findByText('orca.teamView.permissionConflict');
      const role = scenario === 'conflict on the first member' ? 'developer' : 'reviewer';
      const card = screen.getByRole('button', { name: `orca.createWorker.templates.${role}.name` });
      expect(card.getAttribute('aria-describedby')?.split(' ')).toContain(conflict.id);
      expect(screen.queryByText('orca.teamProgress.title')).toBeNull();
      expect(enableOrca).not.toHaveBeenCalled();
      expect(createWorker).not.toHaveBeenCalled();
      expect(localStorage.getItem('workerCreationPrefs')).toBe(initialPrefs);
      await selectAuto(role);
      expect(screen.queryByText('orca.teamView.permissionConflict')).toBeNull();
      await submit();
      await screen.findByRole('button', { name: 'orca.teamProgress.done' });
      expect(created).toEqual([{ label: 'developer', actual: 'auto' }, { label: 'reviewer', actual: 'auto' }]);
      return;
    }

    await submit();
    await screen.findByRole('button', { name: 'orca.teamProgress.done' });
    permissionIcon('reviewer', scenario === 'snapshot on enable' ? 'auto' : defaultMode, scenario !== 'snapshot on enable');
    const enableOptions = enableOrca.mock.calls[0]?.[1];
    const reviewerOptions = createWorker.mock.calls.find(([request]) => request.label === 'reviewer')?.[0];
    expect(enableOptions?.workerPermissionMode).toBe(scenario === 'snapshot on enable' ? 'bypassPermissions'
      : scenario.startsWith('all follow') ? undefined : 'auto');
    expect(reviewerOptions?.workerPermissionMode).toBe(scenario === 'snapshot on append' ? 'bypassPermissions'
      : scenario === 'snapshot on enable' ? 'auto' : undefined);
    if (scenario !== 'snapshot on enable') expect(reviewerOptions?.followsWorkerPermissionDefault).toBe(true);
    expect(created).toEqual(expect.arrayContaining([
      { label: 'developer', actual: scenario.startsWith('all follow') || scenario === 'snapshot on enable' ? defaultMode : 'auto' },
      { label: 'reviewer', actual: scenario === 'snapshot on enable' ? 'auto' : defaultMode },
    ]));
    if (scenario.startsWith('snapshot')) {
      expect(created).toHaveLength(3);
      expect(created).toContainEqual({ label: 'developer-2', actual: 'bypassPermissions' });
      expect(['auto', 'bypassPermissions']).toContain(currentPreference());
    } else {
      expect(created).toHaveLength(2);
      expect(currentPreference()).toBe(scenario.startsWith('all follow') ? originalPreference : 'auto');
    }
  });

  it.each([
    'default task', 'adopted draft', 'existing attachment', 'draft edited', 'attachment added',
    'browser comment', 'composer quote', 'background', 'background refresh failed', 'not dispatched',
    'queued instruction', 'unknown delivery', 'missing outcome', 'two views',
    'sidebar tab hidden', 'unrelated session', 'hidden before receipt',
    'first member changes project with a default reviewer directory',
    'first member changes project with an inferred reviewer directory',
    'first member changes project with an explicit reviewer directory',
    'first member selects the recorded directory',
    'first member selects dialogue',
    'first member selects the recorded directory and reviewer selects the source worktree',
  ] as const)(
    'finishes a companion team without losing an unsent draft or taking over the route (%s)', async scenario => {
      const source = 'companion-team-source';
      const initialTask = scenario === 'default task' ? 'orca.createWorker.companionDefaultContinueTask' : 'Use the original draft';
      const text = plainTextToTiptapDoc(initialTask);
      const attachment = {
        id: 'attachment', name: 'notes.txt', path: '/notes.txt', ext: 'txt', size: 8, category: 'text' as const, mimeType: 'text/plain',
      };
      saveDraft(source, {
        text,
        quotes: scenario === 'composer quote' ? [{ text: 'This quote was not copied into the task' }] : undefined,
        attachments: scenario === 'existing attachment' ? [attachment] : [],
        browserComments: scenario === 'browser comment' ? [{
          id: 'comment', markerNumber: 1, pageUrl: 'https://example.test', comment: 'Comment on the page',
          target: {
            kind: 'element', markerNumber: 1, point: { x: 8, y: 8 }, viewport: { width: 100, height: 100 },
            region: null, selectedText: null, immediate: false, targetTag: null, targetLabel: null, targetRole: null,
            targetSelector: null, targetPath: null, nearbyText: null, themeVariant: null, designBaseline: null,
          },
          screenshot: { ...attachment, name: 'screenshot.png', ext: 'png', category: 'image', mimeType: 'image/png' },
        }] : undefined,
      });
      const firstWrite = Promise.withResolvers<string>();
      const releaseFirst = Promise.withResolvers<void>();
      const onFirstCreated = vi.fn();
      const firstRequest = vi.fn<(form: CreateWorkerForm) => void>();
      const listSessions = vi.fn(async () => {
        if (scenario === 'background refresh failed') throw new Error('Session list unavailable');
        return [];
      });
      const actualLead = 'companion-team-lead';
      const testsMemberProjects = scenario.startsWith('first member');
      const firstSelectsDialogue = scenario === 'first member selects dialogue';
      const usesSourceWorktree = scenario.startsWith('first member selects');
      const explicitReviewerDirectory = scenario === 'first member changes project with an explicit reviewer directory'
        || scenario === 'first member selects the recorded directory and reviewer selects the source worktree';
      const sourceRecordedDirectory = usesSourceWorktree ? '/repo-a'
        : scenario === 'first member changes project with an inferred reviewer directory' ? '/source-session' : '/repo-b';
      const gitProject = (directory: string) => ({
        directory, baseRepo: directory, branch: 'main', exists: true, dirty: false, isWorktree: false,
      });
      const sourceProject = usesSourceWorktree
        ? { ...gitProject('/repo-b'), baseRepo: sourceRecordedDirectory, isWorktree: true }
        : gitProject('/repo-b');
      let reviewerWorkingDir: string | undefined;
      const createWorker = vi.fn(async (request: { leadSessionId: string; workingDir?: string }) => {
        if (scenario === 'two views') throw new Error('[DEVICE_LINK_TIMEOUT] No creation reply');
        reviewerWorkingDir = request.workingDir ?? firstRequest.mock.calls[0]?.[0].workingDir ?? sourceRecordedDirectory;
        return { workerId: 'second-worker', workerSessionId: 'second-worker-session', dispatched: false };
      });
      const queued = scenario === 'queued instruction';
      const rejected = scenario === 'not dispatched';
      const unknown = scenario === 'unknown delivery';
      const dispatchOutcome = queued
        ? { kind: 'session-dispatch', source: 'test', dispatched: true, wakeKind: 'queued' } as const
        : rejected || unknown
          ? {
              kind: 'host-send', source: 'test', context: 'test', accepted: false,
              code: rejected ? 'SEND_FAILED' : 'DELIVERY_UNKNOWN', message: 'First instruction was not confirmed',
            } as const
          : undefined;
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        workerPrefsOwnerScopeKey,
        showOpenDirectoryDialog: async () => ({ canceled: false, path: '/repo-a' }),
        maker: { listAvailableAgents: async () => ['codex'] },
        localDb: { sessions: { list: listSessions }, orcaWorkflows: {
          getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
          projectContext: async (_leadId: string, directory?: string) => directory
            ? directory === sourceProject.directory ? sourceProject : gitProject(directory)
            : {
                recordedDirectory: sourceRecordedDirectory, inherited: sourceProject, selected: sourceProject, dialogue: false,
                projects: [{ path: '/repo-b', name: 'Source project B', description: '', missing: false }],
              },
          listWorkersByLeads: async () => ({
            [source]: [],
            [actualLead]: [{
              id: 'first-worker', sessionId: 'first-worker-session', teamId: 'team',
              leadSessionId: actualLead, label: 'developer', status: 'idle',
            }],
          }),
          getByLeadSession: async () => null,
          createWorker,
        } },
      };
      onTestFinished(() => {
        releaseFirst.resolve();
        clearDraft(source);
        setDataOwnerGeneration(null);
        clearWorkerProjectionStore();
      });
      const user = userEvent.setup();
      function Harness({ viewVisible, currentSession }: { viewVisible: boolean; currentSession: string }) {
        const [open, setOpen] = useState(true);
        return <OrcaTeamEnableDialog
          viewId="companion-view"
          viewVisible={viewVisible}
          leadSessionId={currentSession}
          leadName="Companion"
          leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
          companionLaunchContext={{ companionName: 'Companion', messageCount: 1, initialDraft: initialTask, latestTopic: null }}
          companionDraftKey={source}
          onCreate={vi.fn()}
          open={open}
          onClose={() => setOpen(false)}
          projectSelectionEnabled={testsMemberProjects}
          enableFirst={async ({ form, label }) => {
            firstRequest(form);
            firstWrite.resolve(form.initialTask);
            await releaseFirst.promise;
            return {
              status: 'created', leadSessionId: actualLead, label, workerId: 'first-worker',
              workerSessionId: 'first-worker-session',
              dispatched: !queued && !rejected && !unknown && scenario !== 'missing outcome',
              dispatchOutcome,
            };
          }}
          onFirstCreated={onFirstCreated}
          eligible
        />;
      }
      function LeadPreview() {
        const viewId = 'embedded-lead-view';
        const { run } = useOrcaTeamEnableRun(actualLead, viewId);
        return <>
          {run && <button onClick={() => orcaTeamEnableRuns.view(run, viewId)}>View Lead progress</button>}
          <OrcaTeamEnableDialog
            viewId={viewId}
            leadSessionId={actualLead}
            leadName="Lead preview"
            onCreate={vi.fn()}
            open={false}
            onClose={vi.fn()}
            enableFirst={vi.fn()}
            onFirstCreated={vi.fn()}
            eligible={false}
          />
        </>;
      }
      const switchedView = scenario === 'sidebar tab hidden' || scenario === 'unrelated session' || scenario === 'hidden before receipt';
      const renderViews = (viewVisible = true, currentSession = source) => <>
        <Harness viewVisible={viewVisible} currentSession={currentSession} />
        {(scenario === 'two views' || switchedView) && <LeadPreview />}
      </>;
      const { rerender } = render(renderViews());
      await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
      await user.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
      await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
      const start = await screen.findByRole('button', { name: 'orca.teamView.start' });
      await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
      if (testsMemberProjects) {
        const project = screen.getByRole('button', { name: 'orca.workerProject.label' });
        await user.click(project);
        if (firstSelectsDialogue) {
          await user.click(await screen.findByRole('button', { name: 'newChat.folderPicker.dialogue' }));
        } else {
          await user.click(screen.getByRole('button', { name: 'newChat.folderPicker.browseProjectFolder' }));
          await waitFor(() => expect(within(screen.getByRole('button', { name: 'orca.workerProject.label' })).getByText('repo-a')).toBeTruthy());
        }
        await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
      }
      if (scenario !== 'default task') {
        fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.companionGoalLabel' }), { target: { value: initialTask } });
      }
      if (explicitReviewerDirectory) {
        await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
        const project = screen.getByRole('button', { name: 'orca.workerProject.label' });
        await user.click(project);
        await user.click(await screen.findByRole('button', { name: 'Source project B' }));
        await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
      }
      await user.click(start);
      expect(await firstWrite.promise).toBe(initialTask);
      if (scenario === 'draft edited') saveDraft(source, { text: plainTextToTiptapDoc('A newer draft'), attachments: [] });
      if (scenario === 'attachment added') saveDraft(source, { text, attachments: [attachment] });
      const clickedBackground = scenario === 'background' || scenario === 'background refresh failed';
      const hiddenBeforeReceipt = scenario === 'hidden before receipt';
      if (clickedBackground) {
        await user.click(screen.getByRole('button', { name: 'orca.teamProgress.background' }));
      } else if (hiddenBeforeReceipt) {
        expect(screen.getByRole('dialog')).toBeTruthy();
        rerender(renderViews(false));
        expect(screen.queryByRole('dialog')).toBeNull();
      }
      const expectedDraft = getDraft(source);
      await act(async () => { releaseFirst.resolve(); });
      if (testsMemberProjects) {
        expect(firstRequest).toHaveBeenCalledTimes(1);
        const [firstForm] = firstRequest.mock.calls[0];
        if (usesSourceWorktree) expect(firstForm).not.toHaveProperty('workingDir');
        else expect(firstForm.workingDir).toBe('/repo-a');
        expect(firstForm.workerDialogue).toBe(firstSelectsDialogue ? true : undefined);
        await waitFor(() => expect(createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leadSessionId: actualLead })));
        if (explicitReviewerDirectory) expect(createWorker.mock.calls[0]?.[0].workingDir).toBe('/repo-b');
        else expect(createWorker.mock.calls[0]?.[0]).not.toHaveProperty('workingDir');
        expect(reviewerWorkingDir).toBe(explicitReviewerDirectory ? '/repo-b' : '/repo-a');
      }
      const findProgress = () => within(screen.getByRole('complementary', { name: 'orca.teamProgress.title' }));
      if (scenario === 'two views') {
        await findProgress().findByText('orca.teamProgress.status.uncertain');
        expect(screen.getAllByRole('dialog')).toHaveLength(1);
        await user.keyboard('{Escape}');
        expect(screen.queryByRole('dialog')).toBeNull();
        await user.click(screen.getByRole('button', { name: 'View Lead progress' }));
        expect(screen.getAllByRole('dialog')).toHaveLength(1);
        expect(findProgress().getByText('orca.teamProgress.status.uncertain')).toBeTruthy();
      }
      if (switchedView) {
        if (!hiddenBeforeReceipt) {
          await screen.findByRole('button', { name: 'orca.teamProgress.done' });
          if (scenario === 'sidebar tab hidden') rerender(renderViews(false));
          else rerender(renderViews(true, 'unrelated-task'));
        }
        expect(screen.queryByRole('dialog')).toBeNull();
        rerender(renderViews());
        expect(screen.queryByRole('dialog')).toBeNull();
        await user.click(screen.getByRole('button', { name: 'View Lead progress' }));
        expect(await findProgress().findAllByText('orca.teamProgress.status.created')).toHaveLength(2);
        expect(screen.getAllByRole('dialog')).toHaveLength(1);
      }
      if (clickedBackground || hiddenBeforeReceipt) {
        expect(onFirstCreated).not.toHaveBeenCalled();
        expect(listSessions).toHaveBeenCalledOnce();
      } else {
        expect(onFirstCreated).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ leadSessionId: actualLead }),
          expect.objectContaining({ initialTask }),
        );
        expect(screen.getAllByText('orca.teamProgress.status.created').length).toBeGreaterThan(0);
        expect(Boolean(screen.queryByText('orca.teamProgress.initialInstructionNotSent'))).toBe(rejected);
        expect(Boolean(screen.queryByText('orca.teamProgress.initialInstructionUnconfirmed'))).toBe(
          unknown || scenario === 'missing outcome',
        );
      }
      const adoptedDraft = scenario === 'adopted draft' || scenario === 'two views'
        || scenario === 'sidebar tab hidden' || scenario === 'unrelated session' || testsMemberProjects;
      expect(getDraft(source)).toEqual(adoptedDraft ? undefined : expectedDraft);
    },
  );

  it('submits a plugin engine Worker only when plugin engines are offered, and a built-in pick replaces it', async () => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engines')).toBe('0');
    unmount();

    mocks.pluginEngineSubscriptions.length = 0;
    const closed = render(<CreateWorkerPopover open={false} pluginEnginesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    expect(mocks.pluginEngineSubscriptions.length).toBeGreaterThan(0);
    expect(mocks.pluginEngineSubscriptions.some(Boolean)).toBe(false);
    closed.unmount();

    const panel = render(<CreateWorkerPopover open pluginEnginesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engines')).toBe('1');
    await user.click(screen.getByTestId('pick-plugin-engine'));
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engine-active')).toBe('acp-plugin:dsh-acp:dsh');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    const submitted = onCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(submitted).toMatchObject({ agent: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'dsh-pro' });
    expect(submitted.fast).toBeUndefined();
    expect(submitted.worktree).toBeUndefined();

    await user.click(screen.getByTestId('pick-claude-model'));
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engine-active')).toBe('');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    const builtIn = onCreate.mock.calls[1]![0] as Record<string, unknown>;
    expect(builtIn.agent).toBe('claude-code');
    expect(String(builtIn.providerId ?? '')).not.toContain('acp-plugin:');
    panel.unmount();

    render(<CreateWorkerPopover open pluginEnginesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    const role = (id: string) => screen.getByRole('radio', { name: `orca.createWorker.templates.${id}.name` });
    expect(role('reviewer').getAttribute('aria-checked')).toBe('true');
    await user.click(role('tester'));
    await user.click(screen.getByTestId('pick-plugin-engine'));
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engine-active')).toBe('acp-plugin:dsh-acp:dsh');
    await user.click(role('reviewer'));
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engine-active')).toBe('');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(3));
    expect(onCreate.mock.calls[2]![0]).toMatchObject({ role: 'reviewer', agent: 'claude-code' });
  });

  it('guards remote-Lead plugin engines by host capability and shared-task peer boundary', async () => {
    const user = userEvent.setup();
    mocks.pluginEngines = [
      {
        key: 'dsh-acp:dsh', providerId: 'acp-plugin:dsh-acp:dsh', ghostId: 'dsh-acp', harnessId: 'dsh', name: 'DSH',
        availability: { state: 'available' }, models: [{ id: 'dsh-pro', displayName: 'DSH Pro' }],
        permissionModes: [{ id: 'ask' }, { id: 'bypassPermissions' }], defaultPermissionMode: 'ask',
      },
      {
        key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
        deviceId: 'agent-pc', deviceName: 'Mac Mini',
        availability: { state: 'available' }, models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
        permissionModes: [{ id: 'ask' }, { id: 'bypassPermissions' }], defaultPermissionMode: 'ask',
      },
    ];
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
      supportsOrcaWorkerPermissionMode: true,
      supportsOrcaWorkerAgentDevice: true,
    };
    const onCreate = vi.fn();
    const modern = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        deviceId="host-b"
        catalogHostDeviceId="host-b"
        remoteAgentDevices={[{ deviceId: 'agent-pc', name: 'Mac Mini' }]}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );
    expect(mocks.pluginEngineCalls).toContainEqual({ enabled: true, hostDeviceId: 'host-b' });
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engines')).toBe('2');
    await user.click(screen.getByTestId('pick-remote-plugin-engine'));
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({
      agent: 'acp',
      providerId: 'acp-plugin:agy:agy',
      model: 'gemini-4-neon',
      agentDeviceId: 'agent-pc',
    });
    modern.unmount();

    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
      supportsOrcaWorkerPermissionMode: true,
      supportsOrcaWorkerAgentDevice: false,
    };
    const legacyProps = {
      open: true,
      pluginEnginesEnabled: true,
      deviceId: 'host-b',
      catalogHostDeviceId: 'host-b',
      remoteAgentDevices: [{ deviceId: 'agent-pc', name: 'Mac Mini' }],
      onClose: vi.fn(),
      onCreate,
    };
    const legacy = render(<CreateWorkerPopover {...legacyProps} leadAgentDeviceId={null} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engines')).toBe('1');
    await user.click(screen.getByTestId('pick-plugin-engine'));
    legacy.rerender(<CreateWorkerPopover {...legacyProps} leadAgentDeviceId="agent-pc" />);
    expect(screen.getByTestId('model-selector').getAttribute('data-agent-device')).toBe('');
    const submitButton = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(submitButton.disabled).toBe(true);
    await user.click(submitButton);
    expect(onCreate).toHaveBeenCalledOnce();
    legacy.unmount();

    const degradedProps = {
      open: true,
      pluginEnginesEnabled: true,
      deviceId: 'host-b',
      leadAgentDeviceId: null,
      remoteAgentDevices: undefined,
      onClose: vi.fn(),
      onCreate,
    };
    const degradedOpen = render(
      <CreateWorkerPopover {...degradedProps} actualLeadAgentDeviceId="self-pc" />,
    );
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engines')).toBe('0');
    degradedOpen.unmount();

    const degradedAsync = render(
      <CreateWorkerPopover {...degradedProps} actualLeadAgentDeviceId={null} />,
    );
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engines')).toBe('1');
    await user.click(screen.getByTestId('pick-plugin-engine'));
    degradedAsync.rerender(
      <CreateWorkerPopover {...degradedProps} actualLeadAgentDeviceId="share:only-host" />,
    );
    const degradedSubmit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(degradedSubmit.disabled).toBe(true);
    await user.click(degradedSubmit);
    expect(onCreate).toHaveBeenCalledOnce();
    degradedAsync.rerender(
      <CreateWorkerPopover {...degradedProps} actualLeadAgentDeviceId="unknown" />,
    );
    expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(true);
    degradedAsync.unmount();

    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
      supportsOrcaWorkerPermissionMode: true,
      supportsOrcaWorkerAgentDevice: true,
    };
    const remoteDegradeProps = {
      open: true,
      pluginEnginesEnabled: true,
      deviceId: 'host-b',
      catalogHostDeviceId: 'host-b',
      leadAgentDeviceId: 'agent-pc',
      actualLeadAgentDeviceId: 'agent-pc',
      remoteAgentDevices: [{ deviceId: 'agent-pc', name: 'Mac Mini' }],
      onClose: vi.fn(),
      onCreate,
    };
    const remoteDegrade = render(<CreateWorkerPopover {...remoteDegradeProps} />);
    await user.click(screen.getByTestId('pick-remote-plugin-engine'));
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engine-active')).toBe('acp-plugin:agy:agy');
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
      supportsOrcaWorkerPermissionMode: true,
      supportsOrcaWorkerAgentDevice: false,
    };
    remoteDegrade.rerender(<CreateWorkerPopover {...remoteDegradeProps} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engine-active')).toBe('acp-plugin:agy:agy');
    const remoteDegradeSubmit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(remoteDegradeSubmit.disabled).toBe(true);
    await user.click(remoteDegradeSubmit);
    expect(onCreate).toHaveBeenCalledOnce();
    remoteDegrade.unmount();

    mocks.pluginEngineCalls.length = 0;
    const sharedPeer = sharedTaskHostPeer('st-1', 'host-b');
    const guest = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        deviceId={sharedPeer}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );
    expect(mocks.pluginEngineCalls.some((c) => c.enabled)).toBe(false);
    expect(screen.getByTestId('model-selector').getAttribute('data-plugin-engines')).toBe('0');
    guest.unmount();
  });

  it('centers the setup and uses one model picker without a competing Harness control', () => {
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);

    const panel = screen.getByText('orca.createWorker.title').closest('.relative.z-raised');
    const overlay = panel?.parentElement;
    expect(overlay?.className).toContain('items-center');
    expect(overlay?.className).not.toContain('items-start');
    expect(overlay?.className).not.toContain('pt-[10vh]');
    expect(panel?.className).toContain('w-[500px]');
    expect(panel?.className).toContain('p-6');

    expect(screen.queryByRole('tablist', { name: 'orca.createWorker.agentLabel' })).toBeNull();
    const taskBox = screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' })
      .parentElement!;
    expect(within(taskBox).getAllByTestId('model-selector')).toHaveLength(1);
    expect(
      within(within(taskBox).getByTestId('worker-permission-mode'))
        .getByTestId('permission-selector')
        .getAttribute('data-allowed'),
    ).toBe('auto,bypassPermissions');
  });

  it('keeps the draft when clicking the scrim and closes via the explicit button', () => {
    const onClose = vi.fn();
    render(<CreateWorkerPopover open onClose={onClose} onCreate={vi.fn()} />);

    const initialTask = screen.getByPlaceholderText(
      'orca.createWorker.initialTaskPlaceholder',
    ) as HTMLTextAreaElement;
    fireEvent.change(initialTask, { target: { value: 'Draft a plan' } });
    const panel = screen.getByText('orca.createWorker.title').closest('.relative.z-raised');
    fireEvent.click(panel!.closest('.modal-scrim')!);

    expect(onClose).not.toHaveBeenCalled();
    expect(initialTask.value).toBe('Draft a plan');

    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.closeAria' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('focuses the first task, traps Tab, closes with Esc (tooltip first), and returns focus on reopen', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return <><button onClick={() => setOpen(true)}>Add worker</button><CreateWorkerPopover open={open} onClose={() => setOpen(false)} onCreate={vi.fn()} /></>;
    }
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Add worker' });
    for (let attempt = 0; attempt < 2; attempt++) {
      await user.click(opener);
      expect(document.activeElement).toBe(screen.getByPlaceholderText('orca.createWorker.initialTaskPlaceholder'));
      const close = screen.getByRole('button', { name: 'orca.createWorker.closeAria' });
      const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' });
      close.focus();
      await user.tab({ shift: true });
      expect(document.activeElement).toBe(submit);
      await user.tab();
      expect(document.activeElement).toBe(close);
      expect(screen.getByRole('tooltip').textContent).toBe('orca.createWorker.closeAria');
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
      expect(screen.queryByRole('dialog')).not.toBeNull();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(opener));
    }
    await user.click(opener);
    expect(document.activeElement).toBe(screen.getByPlaceholderText('orca.createWorker.initialTaskPlaceholder'));
    expect(screen.queryByRole('tooltip')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it.each([
    ['role', 'orca.createWorker.roleLabel', { isComposing: true }],
    ['role', 'orca.createWorker.roleLabel', { keyCode: 229 }],
    ['task', 'orca.createWorker.initialTaskPlaceholder', { isComposing: true }],
    ['task', 'orca.createWorker.initialTaskPlaceholder', { keyCode: 229 }],
  ] as const)('preserves the %s draft in %s on IME Esc (%j)', (_field, placeholder, ime) => {
    const onClose = vi.fn();
    render(<CreateWorkerPopover open onClose={onClose} onCreate={vi.fn()} />);
    if (_field === 'role') {
      fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.addRole' }));
    }
    const input = screen.getByPlaceholderText(placeholder) as HTMLInputElement | HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'Worker draft' } });
    input.focus();

    fireEvent.keyDown(input, { key: 'Escape', ...ime });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(input.value).toBe('Worker draft');
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('blocks both Esc and the close button until creation settles', async () => {
    let finish!: () => void;
    const onCreate = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<CreateWorkerPopover open onClose={onClose} onCreate={onCreate} />);
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenCalledOnce();
    const close = screen.getByRole('button', { name: 'orca.createWorker.closeAria' }) as HTMLButtonElement;
    expect(close.disabled).toBe(true);
    await user.keyboard('{Escape}');
    fireEvent.click(close);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => finish());
    expect(close.disabled).toBe(false);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('submits the preset role with its starter task and keeps a task the user edited', async () => {
    const onCreate = vi.fn();
    const repo = { directory: '/repo', baseRepo: '/repo', branch: 'main', exists: true, dirty: false, isWorktree: false };
    const host = window as unknown as { electronAPI?: unknown };
    host.electronAPI = { workerPrefsOwnerScopeKey, localDb: { orcaWorkflows: { projectContext: vi.fn().mockResolvedValue({
      recordedDirectory: '/repo', inherited: repo, selected: repo, dialogue: false, projects: [],
    }) } } };
    onTestFinished(() => { delete host.electronAPI; });
    render(<CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={onCreate} />);
    const task = screen.getByRole('textbox', {
      name: 'orca.createWorker.initialTaskLabel',
    }) as HTMLTextAreaElement;
    const pick = (id: string) =>
      fireEvent.click(screen.getByRole('radio', { name: `orca.createWorker.templates.${id}.name` }));

    expect(
      screen
        .getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' })
        .getAttribute('aria-checked'),
    ).toBe('true');
    expect(task.value).toBe('orca.createWorker.templates.reviewer.task');
    pick('tester');
    expect(task.value).toBe('orca.createWorker.templates.tester.task');
    pick('developer');
    expect(task.value).toBe('');

    pick('reviewer');
    fireEvent.change(task, { target: { value: 'Only check the login flow' } });
    pick('tester');
    expect(task.value).toBe('Only check the login flow');
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({
      role: 'tester',
      initialTask: 'Only check the login flow',
    });
  });

  it('does not prefill a review task in a new-task draft, where the Lead has no work yet', async () => {
    mocks.sidebarWindow = true;
    const inTask = render(
      <CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={vi.fn()} />,
    );
    const task = () =>
      screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }) as HTMLTextAreaElement;
    expect(task().value).toBe('orca.createWorker.templates.reviewer.task');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(task().value).toBe('orca.createWorker.templates.reviewer.task'));
    inTask.unmount();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(
      screen
        .getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' })
        .getAttribute('aria-checked'),
    ).toBe('true');
    expect(task().value).toBe('');
  });

  it('keeps a custom role as a removable preset with its own task, model and permission', async () => {
    const user = userEvent.setup();
    const radio = (name: string) => screen.getByRole('radio', { name });
    const builtin = (id: string) => radio(`orca.createWorker.templates.${id}.name`);
    const submit = () => user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    const task = () =>
      screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }) as HTMLTextAreaElement;
    const model = () => screen.getByTestId('model-selector').firstChild?.textContent;
    const permission = () => screen.getByTestId('permission-selector').dataset.mode;

    const onCreate = vi.fn();
    const first = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.addRole' }));
    await user.type(screen.getByRole('textbox', { name: 'orca.createWorker.roleLabel' }), 'researcher');
    await user.type(task(), 'Read the changelog');
    await user.click(screen.getByTestId('pick-claude-model'));
    await waitFor(() => expect(model()).toBe('claude-opus-4-7'));
    await user.click(screen.getByTestId('permission-selector'));
    expect(permission()).toBe('auto');
    await submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    first.unmount();

    const second = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(radio('researcher').getAttribute('aria-checked')).toBe('true');
    expect(task().value).toBe('Read the changelog');
    expect(model()).toBe('claude-opus-4-7');
    expect(permission()).toBe('auto');
    expect(document.activeElement).toBe(task());
    expect(screen.queryByRole('textbox', { name: 'orca.createWorker.roleLabel' })).toBeNull();
    await user.click(builtin('developer'));
    expect(task().value).toBe('');
    expect(model()).toBe('claude-opus-4-7');
    await user.click(screen.getByTestId('pick-codex-config'));
    await waitFor(() => expect(model()).toBe('codex/gpt-5.5'));
    await user.click(screen.getByTestId('permission-selector'));
    await waitFor(() => expect(permission()).toBe('bypassPermissions'));
    await submit();
    second.unmount();

    const third = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(builtin('developer').getAttribute('aria-checked')).toBe('true');
    expect(model()).toBe('codex/gpt-5.5');
    expect(permission()).toBe('bypassPermissions');
    await user.click(radio('researcher'));
    expect(task().value).toBe('Read the changelog');
    expect(model()).toBe('claude-opus-4-7');
    expect(permission()).toBe('auto');

    await user.click(
      within(radio('researcher').parentElement!).getByRole('button', {
        name: 'orca.createWorker.removePreset',
      }),
    );
    expect(screen.queryByRole('radio', { name: 'researcher' })).toBeNull();
    expect(builtin('developer').getAttribute('aria-checked')).toBe('true');
    expect(task().value).toBe('');
    expect(model()).toBe('codex/gpt-5.5');
    expect(permission()).toBe('bypassPermissions');
    third.unmount();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(screen.queryByRole('radio', { name: 'researcher' })).toBeNull();
    expect(builtin('developer').getAttribute('aria-checked')).toBe('true');
  });

  it('does not show another account’s roles or remembered task', async () => {
    const user = userEvent.setup();
    onTestFinished(() => setDataOwnerGeneration(null));
    setDataOwnerGeneration('owner-a');
    const first = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.addRole' }));
    await user.type(screen.getByRole('textbox', { name: 'orca.createWorker.roleLabel' }), 'researcher');
    await user.type(
      screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }),
      'Private notes',
    );
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    first.unmount();

    setDataOwnerGeneration('owner-b');
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(screen.queryByRole('radio', { name: 'researcher' })).toBeNull();
    expect(
      screen
        .getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' })
        .getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      (screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }) as HTMLTextAreaElement)
        .value,
    ).toBe('');
  });

  describe('remote task roles', () => {
    const host = window as unknown as { electronAPI?: unknown };
    const builtin = (id: string) => `orca.createWorker.templates.${id}.name`;
    const names = () => screen.queryAllByRole('radio').map((item) => item.textContent);
    const task = () =>
      screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }) as HTMLTextAreaElement;
    const useRemote = (invoke: ReturnType<typeof vi.fn>) => {
      host.electronAPI = { workerPrefsOwnerScopeKey, deviceLink: { invoke } };
      onTestFinished(() => { delete host.electronAPI; });
      mocks.capabilitiesByAgent['claude-code'] = {
        availableModels: [{ id: 'claude-opus-4-7' }],
        supportsOrcaWorkerPermissionMode: true,
      } as never;
    };

    it.each(['', 'Review the migration'] as const)('saves a remote append permission only with a writable task %j', async initialTask => {
      const owner = 'remote-append-permission';
      const previousTask = 'Review the release checklist';
      setUpNewTaskFavorites(owner);
      let hostPrefs = rememberWorkerRoleSubmission(DEFAULT_WORKER_CREATION_PREFS, owner, {
        role: 'reviewer', task: previousTask,
      });
      const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
        if (channel === 'maker:worker-roles:get') return toRemoteWorkerRoles(hostPrefs, owner);
        if (channel === 'maker:worker-roles:apply') {
          hostPrefs = applyWorkerRolesMutation(hostPrefs, owner, args[0] as Parameters<typeof applyWorkerRolesMutation>[2]);
        }
        return { ok: true };
      });
      useRemote(invoke);
      const { submit: onSubmit, finish } = submitTeamWithReceipts({ appendTeamId: 'remote-permission-team', leadDeviceId: 'device-a' });
      const editDraft: WorkerTeamDraft = {
        members: [{ id: 'reviewer', values: {
          ...createWorkerDraft(false), selectedRole: 'reviewer', initialTask,
          permissionChosen: true, selectedWorkerPermissionMode: 'auto',
        } }],
        customRoles: [], pinnedDevices: [],
      };
      render(<CreateWorkerPopover open deviceId="device-a" leadSessionId="lead" projectSelectionEnabled={false}
        onClose={vi.fn()} onCreate={vi.fn()} appendTeam={{ id: 'remote-permission-team', existingMembers: [] }}
        appendTeamLimits={{ activeCount: 1, hardLimit: 5 }} teamEnable={{ leadName: 'Lead', editDraft, onSubmit }} />);
      const append = await screen.findByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
      await waitFor(() => expect(append.disabled).toBe(false));
      await act(async () => fireEvent.click(append));
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask, workerPermissionMode: 'auto' }) }),
      ], expect.anything(), expect.anything());
      await finish();
      await waitFor(() => expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker-roles:apply'))
        .toHaveLength(initialTask ? 1 : 0));
      expect(readWorkerRolePrefs(hostPrefs, owner).memory.reviewer).toEqual(initialTask
        ? { task: initialTask, permission: 'auto' }
        : { task: previousTask });
      expect(workerPermissionOverride(hostPrefs, owner)).toBeNull();
    });

    it('keeps an edited team setting when remote role preferences arrive', async () => {
      const owner = 'remote-team-edited-settings';
      setUpNewTaskFavorites(owner);
      const currentModel = model('claude-opus-4-7', ['low', 'high'], 'high');
      const remoteRoles = Promise.withResolvers<ReturnType<typeof toRemoteWorkerRoles>>();
      const invoke = vi.fn(async (_device: string, channel: string) =>
        channel === 'maker:worker-roles:get' ? remoteRoles.promise : { ok: true });
      useRemote(invoke);
      mocks.modelsByAgent['claude-code'] = [currentModel];
      mocks.capabilitiesByAgent['claude-code'] = { availableModels: [currentModel], supportsOrcaWorkerPermissionMode: true };
      const editDraft: WorkerTeamDraft = {
        pinnedDevices: [], customRoles: [],
        members: [{ id: 'reviewer', values: { ...createWorkerDraft(false), agent: 'claude-code', selectedRole: 'reviewer',
          model: currentModel.id, effort: 'low', modelSettingsEdited: true, awaitingRolePreferences: true } }],
      };
      render(<CreateWorkerPopover open deviceId="device-a" leadSessionId="lead" projectSelectionEnabled={false}
        onClose={vi.fn()} onCreate={vi.fn()} appendTeam={{ id: 'remote-edited-settings', existingMembers: [] }}
        appendTeamLimits={{ activeCount: 1, hardLimit: 5 }}
        teamEnable={{ leadName: 'Lead', editDraft, onSubmit: vi.fn() }} />);
      fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
      expect(screen.getByTestId('model-selector').dataset.effort).toBe('low');
      const hostPrefs = rememberWorkerRoleSubmission(DEFAULT_WORKER_CREATION_PREFS, owner, {
        role: 'reviewer', task: 'Review the deployment',
        model: { scope: workerModelSelectionScope(owner, 'local'), selection: {
          agent: 'claude-code', agentDeviceId: null, model: currentModel.id, providerId: null, fast: false, effort: 'high',
        } },
      });
      await act(async () => remoteRoles.resolve(toRemoteWorkerRoles(hostPrefs, owner)));
      expect(await screen.findByRole('button', { name: 'orca.teamView.fillInitialTask' })).toBeTruthy();
      expect(task().value).toBe('');
      expect(screen.getByTestId('model-selector').dataset.effort).toBe('low');
    });

    it('third review: does not overwrite a newer Host task when appending a member without instructions', async () => {
      const owner = 'third-review-remote-role-memory';
      setUpNewTaskFavorites(owner);
      let hostPrefs = rememberWorkerRoleSubmission(DEFAULT_WORKER_CREATION_PREFS, owner, {
        role: 'reviewer', task: 'Review the old release notes',
      });
      const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
        if (channel === 'maker:worker-roles:get') {
          const task = readWorkerRolePrefs(hostPrefs, owner).memory.reviewer?.task;
          return { roles: [{ role: 'reviewer', task }] };
        }
        if (channel === 'maker:worker-roles:apply') {
          const mutation = args[0] as Parameters<typeof applyWorkerRolesMutation>[2];
          hostPrefs = applyWorkerRolesMutation(hostPrefs, owner, mutation);
        }
        return { ok: true };
      });
      useRemote(invoke);
      const { submit: onSubmit, finish } = submitTeamWithReceipts({ appendTeamId: 'third-review-remote-team', leadDeviceId: 'device-a' });
      const editDraft: WorkerTeamDraft = {
        members: [{ id: 'reviewer', values: { ...createWorkerDraft(false), selectedRole: 'reviewer' } }],
        customRoles: [], pinnedDevices: [],
      };
      render(<CreateWorkerPopover open deviceId="device-a" leadSessionId="lead" projectSelectionEnabled={false}
        onClose={vi.fn()} onCreate={vi.fn()} appendTeam={{ id: 'third-review-remote-team', existingMembers: [] }}
        appendTeamLimits={{ activeCount: 1, hardLimit: 5 }} teamEnable={{ leadName: 'Lead', editDraft, onSubmit }} />);
      const append = await screen.findByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
      await waitFor(() => expect(append.disabled).toBe(false));
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker-roles:get')).not.toHaveLength(0);
      hostPrefs = rememberWorkerRoleSubmission(hostPrefs, owner, { role: 'reviewer', task: 'Review the new rollout checklist' });
      await act(async () => fireEvent.click(append));
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask: '' }) }),
      ], expect.anything(), expect.anything());
      await finish();
      expect(readWorkerRolePrefs(hostPrefs, owner).memory.reviewer?.task).toBe('Review the new rollout checklist');
    });

    it.each([true, false])('protects the previous remote role task when adding a member without instructions (readable: %s)', async readable => {
      setUpNewTaskFavorites('remote-team-role-memory');
      const remoteRoles = Promise.withResolvers<{ roles: { role: string; task: string }[] }>();
      const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) => {
        if (channel === 'maker:worker-roles:get') return remoteRoles.promise;
        return { ok: true };
      });
      useRemote(invoke);
      const { submit: onSubmit, finish } = submitTeamWithReceipts({ appendTeamId: 'remote-role-team', leadDeviceId: 'device-a' });
      const editDraft: WorkerTeamDraft = {
        members: [{ id: 'reviewer', values: { ...createWorkerDraft(false), selectedRole: 'reviewer' } }],
        customRoles: [],
        pinnedDevices: [],
      };
      render(<CreateWorkerPopover open deviceId="device-a" leadSessionId="lead" projectSelectionEnabled={false}
        onClose={vi.fn()} onCreate={vi.fn()} appendTeam={{ id: 'remote-role-team', existingMembers: [] }}
        appendTeamLimits={{ activeCount: 1, hardLimit: 5 }} teamEnable={{ leadName: 'Lead', editDraft, onSubmit }} />);
      const append = await screen.findByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
      expect(append.disabled).toBe(true);
      fireEvent.click(append);
      expect(onSubmit).not.toHaveBeenCalled();
      const instruction = 'Review the release notes';
      await act(async () => {
        if (readable) remoteRoles.resolve({ roles: [{ role: 'reviewer', task: instruction }] });
        else remoteRoles.reject(new Error('[DEVICE_LINK_TIMEOUT] no reply'));
      });
      await waitFor(() => expect(append.disabled).toBe(false));
      await act(async () => fireEvent.click(append));
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ form: expect.objectContaining({ role: 'reviewer', initialTask: '' }) }),
      ], expect.anything(), expect.anything());
      await finish();
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker-roles:get')).toHaveLength(1);
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker-roles:apply')).toEqual([]);
    });

    it.each(['single', 'team'] as const)('restores delayed remote role settings after selecting a reviewer in %s mode', async mode => {
      setUpNewTaskFavorites('delayed-remote-role');
      const gpt = model('codex/gpt-5.5', ['low', 'high'], 'high');
      const fallback = model('codex/fallback');
      mocks.modelsByAgent.codex = [fallback, gpt];
      mocks.capabilitiesByAgent.codex = { availableModels: [fallback, gpt], supportsOrcaWorkerPermissionMode: true };
      mocks.remoteProviders = [{ id: 'xd', name: 'XD', connected: true, agents: ['codex'], models: { codex: [gpt] } }];
      const roles = Promise.withResolvers<unknown>();
      const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) => {
        if (channel === 'maker:worker-roles:get') return roles.promise;
        if (channel === 'maker:worker-permission-preference') return { defaultMode: 'auto', override: null };
        return { ok: true };
      });
      useRemote(invoke);
      const reviewer = builtin('reviewer');
      const onSubmit = vi.fn(() => true);
      render(<CreateWorkerPopover open deviceId="device-a" leadSessionId="lead" projectSelectionEnabled={false}
        leadModel={{ agent: 'codex', model: fallback.id }} onClose={vi.fn()} onCreate={vi.fn()}
        appendTeam={{ id: 'delayed-remote-team', existingMembers: [] }}
        appendTeamLimits={{ activeCount: 1, hardLimit: 5 }} teamEnable={{ leadName: 'Lead', onSubmit }} />);
      if (mode === 'team') {
        fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
        fireEvent.click(screen.getAllByRole('button', { name: 'orca.teamView.addMember' })[0]);
      }
      fireEvent.click(await screen.findByRole('radio', { name: reviewer }));
      expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe(fallback.id);
      const instruction = 'Review the changelog';
      await act(async () => roles.resolve({ roles: [{
        role: 'reviewer', task: instruction, permission: 'bypassPermissions',
        model: { agent: 'codex', agentDeviceId: null, model: gpt.id, providerId: 'xd', effort: 'low', fast: false },
      }] }));
      const selector = screen.getByTestId('model-selector');
      expect(selector.firstChild?.textContent).toBe(gpt.id);
      expect(selector.dataset.currentProvider).toBe('xd');
      expect(selector.dataset.effort).toBe('low');
      expect(task().value).toBe(mode === 'single' ? instruction : '');
      if (mode === 'team') expect(screen.getByRole('button', { name: 'orca.teamView.fillInitialTask' })).toBeTruthy();
      expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker-roles:get')).toHaveLength(1);
    });

    it.each(['kept', 'changed', 'failed', 'disconnected'] as const)('handles remote removal after the single Worker selection is %s', async (outcome) => {
      const pendingRemoval = Promise.withResolvers<{ ok: boolean }>();
      const invoke = vi.fn(async (_device: string, channel: string) => {
        if (channel === 'maker:worker-roles:get') return { roles: [
          { role: 'reviewer' }, { role: 'developer' }, { role: 'tester' },
        ] };
        if (channel === 'maker:worker-roles:apply') return pendingRemoval.promise;
        return { ok: true };
      });
      useRemote(invoke);
      const user = userEvent.setup();
      render(<CreateWorkerPopover open deviceId="device-a" projectSelectionEnabled={false} onClose={vi.fn()} onCreate={vi.fn()} />);
      const reviewer = await screen.findByRole('radio', { name: builtin('reviewer'), checked: true });
      fireEvent.change(task(), { target: { value: 'Keep the remote Worker task' } });
      await user.click(within(reviewer.parentElement!).getByRole('button', { name: 'orca.createWorker.removePreset' }));
      expect(invoke).toHaveBeenCalledWith('device-a', 'maker:worker-roles:apply', [{ kind: 'forget', role: 'reviewer' }]);
      if (outcome === 'changed') await user.click(screen.getByRole('radio', { name: builtin('tester') }));
      await act(async () => {
        if (outcome === 'disconnected') pendingRemoval.reject(new Error('Remote device disconnected'));
        else pendingRemoval.resolve({ ok: outcome !== 'failed' });
      });
      const selected = outcome === 'changed' ? 'tester' : outcome === 'kept' ? 'developer' : 'reviewer';
      expect(screen.getByRole('radio', { name: builtin(selected), checked: true })).toBeTruthy();
      expect(Boolean(screen.queryByRole('radio', { name: builtin('reviewer') }))).toBe(selected === 'reviewer');
      expect(task().value).toBe('Keep the remote Worker task');
    });

    it('lists, restores, remembers and removes roles on the controlled computer only', async () => {
      const user = userEvent.setup();
      const invoke = vi.fn(async (_device: string, channel: string) =>
        channel === 'maker:worker-roles:get'
          ? { roles: [
              { role: 'researcher', task: 'Read the changelog', permission: 'auto' },
              { role: 'reviewer' },
              { role: 'developer' },
            ] }
          : { ok: true });
      useRemote(invoke);
      window.localStorage.setItem(
        'workerCreationPrefs',
        JSON.stringify({ lastAgent: 'claude-code', 'claude-code': { model: 'local-only-model', effort: 'high', fast: false } }),
      );
      writeWorkerCreationPrefs(
        applyWorkerRolesMutation(readWorkerCreationPrefs(), null, { kind: 'remember', role: 'local-only' }),
      );
      const stored = window.localStorage.getItem('workerCreationPrefs');
      const onCreate = vi.fn();
      render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);

      await waitFor(() => expect(names()).toEqual(['researcher', builtin('reviewer'), builtin('developer')]));
      expect(screen.getByRole('radio', { name: 'researcher' }).getAttribute('aria-checked')).toBe('true');
      expect(task().value).toBe('Read the changelog');
      expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
      expect(screen.getByTestId('model-selector').textContent).not.toContain('local-only-model');

      await user.click(
        within(screen.getByRole('radio', { name: builtin('developer') }).parentElement!).getByRole('button', {
          name: 'orca.createWorker.removePreset',
        }),
      );
      expect(names()).toEqual(['researcher', builtin('reviewer')]);
      expect(invoke).toHaveBeenLastCalledWith('device-a', 'maker:worker-roles:apply', [
        { kind: 'forget', role: 'developer' },
      ]);

      await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(invoke).toHaveBeenLastCalledWith('device-a', 'maker:worker-roles:apply', [
        expect.objectContaining({
          kind: 'remember',
          role: 'researcher',
          task: 'Read the changelog',
          permission: 'auto',
          choice: expect.objectContaining({ agent: expect.any(String) }),
        }),
      ]);
      expect(window.localStorage.getItem('workerCreationPrefs')).toBe(stored);
    });

    it('opens on the controlled computer’s last choice and brings a remembered route back from it', async () => {
      const remote = installRemoteHost('memoryHost', {
        ...DEFAULT_WORKER_CREATION_PREFS,
        lastAgent: 'codex',
        codex: { model: 'gpt-host', effort: 'high', fast: false, providerId: null },
        workerPermissionMode: 'auto',
      });
      mocks.capabilitiesByAgent['claude-code'] = {
        availableModels: [{ id: 'claude-opus-4-7' }],
        supportsOrcaWorkerPermissionMode: true,
      } as never;
      mocks.capabilitiesByAgent.codex = {
        availableModels: [{ id: 'gpt-host' }, { id: 'gpt-other' }],
        supportsOrcaWorkerPermissionMode: true,
      } as never;
      mocks.modelsByAgent.codex = [model('gpt-host'), model('gpt-other')];
      window.localStorage.setItem(
        'workerCreationPrefs',
        JSON.stringify({ lastAgent: 'claude-code', workerPermissionMode: 'bypassPermissions' }),
      );
      const stored = window.localStorage.getItem('workerCreationPrefs');
      const onCreate = vi.fn();
      const view = render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);
      await waitFor(() => expect(screen.getByTestId('model-selector').textContent).toContain('gpt-host'));
      expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');

      fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(onCreate.mock.calls[0]![0]).toMatchObject({ agent: 'codex', model: 'gpt-host' });
      await waitFor(() => expect(remote.prefs()).toMatchObject({
        lastAgent: 'codex', codex: { model: 'gpt-host' }, workerPermissionMode: 'auto',
      }));
      expect(window.localStorage.getItem('workerCreationPrefs')).toBe(stored);
      view.unmount();
    });

    it('brings back the provider the controlled computer remembered for its last Agent', async () => {
      const remote = installRemoteHost('memoryHost', {
        ...DEFAULT_WORKER_CREATION_PREFS,
        lastAgent: 'codex',
        codex: { model: 'gpt-host', effort: 'high', fast: false, providerId: 'xd' },
      });
      mocks.capabilitiesByAgent['claude-code'] = {
        availableModels: [{ id: 'claude-opus-4-7' }],
        supportsOrcaWorkerPermissionMode: true,
      } as never;
      mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-host' }] } as never;
      mocks.modelsByAgent.codex = [model('gpt-host')];
      mocks.remoteProviders = [{
        id: 'xd', name: 'XD', connected: true, agents: ['codex'], models: { codex: [model('gpt-host')] },
      }];
      const onCreate = vi.fn();
      render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);
      await waitFor(() => expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('xd'));
      fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(onCreate.mock.calls[0]![0]).toMatchObject({ agent: 'codex', model: 'gpt-host', providerId: 'xd' });
      await waitFor(() => expect(remote.prefs().codex.providerId).toBe('xd'));
    });

    it('keeps the controlled computer’s last choice for later switches when the form was touched before it arrived', async () => {
      mocks.remoteUnsupported = true;
      installRemoteHost('memoryHost', {
        ...DEFAULT_WORKER_CREATION_PREFS,
        codex: { model: 'gpt-host', effort: 'high', fast: false, providerId: null },
      });
      mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-other' }, { id: 'gpt-host' }] } as never;
      mocks.modelsByAgent.codex = [model('gpt-other'), model('gpt-host')];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const real = (window as unknown as { electronAPI: { deviceLink: { invoke: ReturnType<typeof installRemoteHost>['invoke'] } } })
        .electronAPI.deviceLink.invoke;
      (window as unknown as { electronAPI: { deviceLink: { invoke: unknown } } }).electronAPI.deviceLink.invoke =
        vi.fn(async (device: string, channel: string, args?: unknown[]) => {
          if (channel === 'maker:worker-roles:get') await gate;
          return real(device, channel, args);
        });
      render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={vi.fn()} />);
      fireEvent.click(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }));
      release();
      await act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
      fireEvent.click(screen.getByRole('tab', { name: 'Claude' }));
      fireEvent.click(screen.getByRole('tab', { name: 'Codex' }));
      await waitFor(() => expect(screen.getByTestId('model-selector').textContent).toContain('gpt-host'));
    });

    it('opens on first-time defaults without touching local memory when the computer is only unreachable', async () => {
      const invoke = vi.fn(async (_device: string, channel: string) => {
        if (channel === 'maker:worker-roles:get') throw new Error('[DEVICE_LINK_TIMEOUT] no reply');
        return { ok: true };
      });
      useRemote(invoke);
      window.localStorage.setItem('workerCreationPrefs', JSON.stringify({ workerPermissionMode: 'auto' }));
      const stored = window.localStorage.getItem('workerCreationPrefs');
      const onCreate = vi.fn();
      render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('device-a', 'maker:worker-roles:get', []));
      await act(async () => {});
      expect(screen.getByTestId('permission-selector').dataset.mode).toBe('bypassPermissions');
      fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('device-a', 'maker:worker-roles:apply', [
        expect.objectContaining({ kind: 'remember', choice: expect.anything() }),
      ]));
      expect(window.localStorage.getItem('workerCreationPrefs')).toBe(stored);
    });

    it('keeps working with a computer too old to hold the memory: built-in roles, last choice kept on this computer', async () => {
      const user = userEvent.setup();
      const { invoke } = installRemoteHost('oldHost');
      mocks.capabilitiesByAgent['claude-code'] = {
        availableModels: [{ id: 'claude-opus-4-7' }],
        supportsOrcaWorkerPermissionMode: true,
      } as never;
      setDataOwnerGeneration('compat-owner');
      onTestFinished(() => setDataOwnerGeneration(null));
      setWorkerPermissionModePreference('auto', 'compat-owner');
      const onCreate = vi.fn();
      render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);
      const roleCalls = () =>
        invoke.mock.calls.map((call) => call[1]).filter((channel) => String(channel).includes('worker-roles'));
      await waitFor(() => expect(roleCalls()).toEqual(['maker:worker-roles:get']));
      await waitFor(() => expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto'));
      expect(names()).toEqual([builtin('reviewer'), builtin('developer'), builtin('tester')]);
      expect(screen.queryAllByRole('button', { name: 'orca.createWorker.removePreset' })).toEqual([]);
      await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(roleCalls()).toEqual(['maker:worker-roles:get']);
      expect(readWorkerCreationPrefs().lastAgent).toBe(onCreate.mock.calls[0]![0].agent);
      expect(readWorkerRolePrefs(readWorkerCreationPrefs(), null).recentRoles).toEqual([]);
    });
  });

  it('applies a change from a phone or another computer to this computer’s roles', async () => {
    const model = { agent: 'claude-code' as const, agentDeviceId: null, model: 'claude-opus-4-7', effort: 'high', fast: false, providerId: null };
    writeWorkerCreationPrefs(
      applyWorkerRolesMutation(readWorkerCreationPrefs(), null, {
        kind: 'remember', role: 'researcher', task: 'Read the changelog', permission: 'auto', model,
      }),
    );
    writeWorkerCreationPrefs(
      applyWorkerRolesMutation(readWorkerCreationPrefs(), null, { kind: 'forget', role: 'tester' }),
    );
    expect(toRemoteWorkerRoles(readWorkerCreationPrefs(), null).roles).toEqual([
      { role: 'researcher', task: 'Read the changelog', permission: 'auto', model },
      { role: 'reviewer' },
      { role: 'developer' },
    ]);
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(screen.getByRole('radio', { name: 'researcher' }).getAttribute('aria-checked')).toBe('true');
    expect(
      (screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }) as HTMLTextAreaElement).value,
    ).toBe('Read the changelog');
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe('claude-opus-4-7'));
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
    expect(screen.queryByRole('radio', { name: 'orca.createWorker.templates.tester.name' })).toBeNull();

    const before = toRemoteWorkerRoles(readWorkerCreationPrefs(), null).defaults;
    expect(before).toMatchObject({ agent: DEFAULT_WORKER_CREATION_PREFS.lastAgent, permission: 'bypassPermissions' });
    expect(before?.model).toBeUndefined();
    const agentModel = { model: 'claude-opus-4-7', effort: 'low', fast: false, providerId: null };
    writeWorkerCreationPrefs(
      applyWorkerRolesMutation(readWorkerCreationPrefs(), null, {
        kind: 'remember', role: 'researcher', permission: 'auto',
        choice: { agent: 'claude-code', agentModel, route: model },
      }),
    );
    expect(toRemoteWorkerRoles(readWorkerCreationPrefs(), null).defaults).toMatchObject({
      agent: 'claude-code', permission: 'auto', agents: { 'claude-code': agentModel }, model,
    });
    writeWorkerCreationPrefs(
      applyWorkerRolesMutation(readWorkerCreationPrefs(), null, {
        kind: 'remember', role: 'researcher', choice: { agent: 'claude-code', route: null },
      }),
    );
    expect(toRemoteWorkerRoles(readWorkerCreationPrefs(), null).defaults?.model).toBeUndefined();
  });

  it('keeps roles another controller changed while the dialog was open when submitting', async () => {
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    writeWorkerCreationPrefs(
      applyWorkerRolesMutation(readWorkerCreationPrefs(), null, {
        kind: 'remember', role: 'researcher', task: 'Read the changelog',
      }),
    );
    writeWorkerCreationPrefs(
      applyWorkerRolesMutation(readWorkerCreationPrefs(), null, { kind: 'forget', role: 'tester' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    const roles = toRemoteWorkerRoles(readWorkerCreationPrefs(), null).roles;
    expect(roles.map((entry) => entry.role)).toEqual(['reviewer', 'researcher', 'developer']);
    expect(roles.find((entry) => entry.role === 'researcher')?.task).toBe('Read the changelog');
  });

  it('keeps the last choice another controller wrote while the dialog was open when submitting', async () => {
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    const agentModel = { model: 'pi-fast-1', effort: 'low', fast: false, providerId: 'pi-provider' };
    const route = { agent: 'pi' as const, agentDeviceId: null, model: 'pi-fast-1', effort: 'low', fast: false, providerId: 'pi-provider' };
    writeWorkerCreationPrefs(
      applyWorkerRolesMutation(readWorkerCreationPrefs(), null, {
        kind: 'remember', role: 'researcher', choice: { agent: 'pi', agentModel, route },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    const defaults = toRemoteWorkerRoles(readWorkerCreationPrefs(), null).defaults;
    expect(defaults?.model).toEqual(route);
    expect(defaults?.agents.pi).toEqual(agentModel);
  });

  it('requires a role name for a custom Worker and submits it trimmed', async () => {
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.addRole' }));
    const role = screen.getByRole('textbox', { name: 'orca.createWorker.roleLabel' });
    expect(document.activeElement).toBe(role);
    expect(submit.disabled).toBe(true);
    fireEvent.change(role, { target: { value: ' researcher ' } });
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ role: 'researcher' });
  });

  it('removes built-in presets too, restores one by name, and lists the most recent first', async () => {
    const user = userEvent.setup();
    const names = () => screen.queryAllByRole('radio').map((item) => item.textContent);
    const builtin = (id: string) => `orca.createWorker.templates.${id}.name`;
    const remove = (name: string) =>
      user.click(
        within(screen.getByRole('radio', { name }).parentElement!).getByRole('button', {
          name: 'orca.createWorker.removePreset',
        }),
      );
    const submit = () => user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    const onCreate = vi.fn();
    const first = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    expect(names()).toEqual([builtin('reviewer'), builtin('developer'), builtin('tester')]);
    mocks.confirm.mockResolvedValueOnce(false);
    await remove(builtin('reviewer'));
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(names()).toEqual([builtin('reviewer'), builtin('developer'), builtin('tester')]);
    await remove(builtin('reviewer'));
    expect(names()).toEqual([builtin('developer'), builtin('tester')]);
    expect(screen.getByRole('radio', { name: builtin('developer') }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('radio', { name: builtin('tester') }));
    await submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    first.unmount();

    const second = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    expect(names()).toEqual([builtin('tester'), builtin('developer')]);
    expect(screen.getByRole('radio', { name: builtin('tester') }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.addRole' }));
    await user.type(screen.getByRole('textbox', { name: 'orca.createWorker.roleLabel' }), 'Reviewer');
    await submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    expect(onCreate.mock.calls[1]![0]).toMatchObject({ role: 'reviewer' });
    second.unmount();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    expect(names()).toEqual([builtin('reviewer'), builtin('tester'), builtin('developer')]);
    await remove(builtin('reviewer'));
    await remove(builtin('tester'));
    await remove(builtin('developer'));
    expect(screen.queryAllByRole('radio')).toEqual([]);
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'orca.createWorker.roleLabel' }));
    expect(
      (screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('does not claim Auto-review for a device-link worker controlled by an older peer', () => {
    render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={vi.fn()} />);

    expect(screen.queryByTestId('worker-permission-mode')).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it('defaults new Worker creation to Full access', async () => {
    const onCreate = vi.fn();
    render(
      <CreateWorkerPopover
        open
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const selector = screen.getByTestId('permission-selector');
    expect(selector.getAttribute('data-mode')).toBe('bypassPermissions');
    expect(selector.getAttribute('data-allowed')).toBe('auto,bypassPermissions');

    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ followsWorkerPermissionDefault: true }),
      ),
    );
    expect(JSON.parse(localStorage.getItem('workerCreationPrefs') ?? '{}')).toMatchObject({
      workerPermissionMode: null,
    });
  });

  it.each(['auto', 'bypassPermissions'] as const)('restores the default from an explicit %s', async override => {
    setDataOwnerGeneration('worker-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    window.localStorage.setItem('workerCreationPrefs', JSON.stringify({ workerPermissionMode: override }));
    const refresh = Promise.withResolvers<unknown>();
    let reads = 0;
    const preference = vi.fn(async (request?: { kind: 'reset'; confirmedFullAccess: boolean }) => {
      if (!request && ++reads > 1) return refresh.promise;
      return { defaultMode: 'bypassPermissions', override: request ? null : override };
    });
    Object.assign(window.electronAPI, { workerPermissionPreference: preference });
    const onCreate = vi.fn();
    const onClose = vi.fn();
    const view = render(<CreateWorkerPopover open onClose={onClose} onCreate={onCreate} />);
    const reset = await screen.findByRole('button', { name: 'orca.createWorker.permissionRestoreDefault' });
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(reset);
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(preference.mock.calls.filter(([operation]) => operation)).toEqual([]);
    fireEvent.click(reset);
    await screen.findByText('orca.createWorker.permissionFollowingDefault newChat.permissionSelector.modes.codex.bypassPermissions.label');
    expect(preference).toHaveBeenLastCalledWith({ kind: 'reset', confirmedFullAccess: true });
    view.rerender(<CreateWorkerPopover open={false} onClose={onClose} onCreate={onCreate} />);
    view.rerender(<CreateWorkerPopover open onClose={onClose} onCreate={onCreate} />);
    expect(reads).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]?.[0]).not.toHaveProperty('workerPermissionMode');
    await act(async () => refresh.resolve({ defaultMode: 'bypassPermissions', override: null }));
  });

  it('asks to open Cindy on the task computer when the remote reset has no writable window', async () => {
    setDataOwnerGeneration('worker-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
      supportsOrcaWorkerPermissionMode: true,
    };
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel !== 'maker:worker-permission-preference') return undefined;
      if (args.length === 0) return { defaultMode: 'auto', override: 'bypassPermissions' };
      throw new Error("Error invoking remote method 'device-link:invoke': [PRECONDITION_FAILED] worker-prefs-window-unavailable");
    });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    render(<CreateWorkerPopover open deviceId="task-computer" onClose={vi.fn()} onCreate={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.permissionRestoreDefault' }));

    expect(await screen.findByText('orca.createWorker.permissionRestoreWindowUnavailable')).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('task-computer', 'maker:worker-permission-preference', [
      { kind: 'reset', confirmedFullAccess: false },
    ]);
  });

  it('keeps a manually saved Auto-review preference after the product default changes', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({ workerPermissionMode: 'auto' }),
    );
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    const selector = screen.getByTestId('permission-selector');
    await waitFor(() => expect(selector.getAttribute('data-mode')).toBe('auto'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ workerPermissionMode: 'auto' }),
      ),
    );
    expect(JSON.parse(localStorage.getItem('workerCreationPrefs') ?? '{}')).toMatchObject({
      workerPermissionMode: 'auto',
    });
  });

  it('defaults to Full access under a Full access Lead even when Auto was saved globally or per role, without overwriting saved Auto', async () => {
    setDataOwnerGeneration('worker-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    const ownerKey = workerRoleOwnerKey('worker-owner');
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        workerPermissionMode: 'auto',
        workerPermissionOverrideByOwner: { [ownerKey]: 'auto' },
        rolesByOwner: {
          [ownerKey]: {
            recentRoles: ['review', 'developer'],
            removedBuiltinRoles: [],
            memory: {
              review: { permission: 'auto' },
              developer: { permission: 'auto' },
            },
          },
        },
      }),
    );
    Object.assign(window.electronAPI, {
      workerPermissionPreference: vi.fn(async () => ({ defaultMode: 'bypassPermissions', override: 'auto' })),
    });
    const onCreate = vi.fn();
    render(
      <CreateWorkerPopover
        open
        leadPermissionMode="bypassPermissions"
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const selector = screen.getByTestId('permission-selector');
    await waitFor(() => expect(selector.getAttribute('data-mode')).toBe('bypassPermissions'));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect(selector.getAttribute('data-mode')).toBe('bypassPermissions');

    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]?.[0]).toMatchObject({ followsWorkerPermissionDefault: true });
    expect(onCreate.mock.calls[0]?.[0]).not.toHaveProperty('workerPermissionMode');
    const saved = JSON.parse(localStorage.getItem('workerCreationPrefs') ?? '{}');
    expect(saved.workerPermissionOverrideByOwner?.[ownerKey]).toBe('auto');
  });

  it.each([true, false])('does not submit implicit Full access to a remote host (inherits Lead: %s)', async (followsLeadPermissionDefault) => {
    setDataOwnerGeneration('worker-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
      supportsOrcaWorkerPermissionMode: true,
    };
    const invoke = vi.fn(async (_device: string, channel: string, _args?: unknown[]) => {
      if (channel === 'maker:worker-permission-preference') {
        return { defaultMode: 'bypassPermissions', override: 'auto', ...(followsLeadPermissionDefault ? { followsLeadPermissionDefault: true } : {}) };
      }
      if (channel === 'maker:worker-roles:get') {
        return {
          roles: [{ role: 'review', permission: 'auto' }],
          defaults: {
            agent: 'codex',
            permission: 'auto',
            agents: {
              codex: { model: 'codex/gpt-5.5', effort: 'high', fast: false, providerId: null },
              'claude-code': { model: 'claude-opus-4-7', effort: 'high', fast: false, providerId: null },
              pi: { model: 'pi-model', effort: 'high', fast: false, providerId: null },
            },
          },
        };
      }
      return undefined;
    });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const onCreate = vi.fn();
    const { unmount } = render(
      <CreateWorkerPopover
        open
        deviceId="task-computer"
        leadPermissionMode="bypassPermissions"
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const selector = screen.getByTestId('permission-selector');
    await waitFor(() => expect(selector.getAttribute('data-mode')).toBe(followsLeadPermissionDefault ? 'bypassPermissions' : 'auto'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    const submitted = onCreate.mock.calls[0]?.[0];
    if (!followsLeadPermissionDefault) {
      expect(submitted).toMatchObject({ workerPermissionMode: 'auto' });
      unmount();
      return;
    }
    expect(submitted).toMatchObject({ followsWorkerPermissionDefault: true });
    expect(submitted).not.toHaveProperty('workerPermissionMode');
    const roleWrites = invoke.mock.calls.filter(([, ch]) => ch === 'maker:worker-roles:apply');
    for (const [, , args] of roleWrites) {
      const mutation = (args as Array<{ permission?: string }> | undefined)?.[0];
      expect(mutation?.permission).toBeUndefined();
    }
    unmount();
  });

  it('does not submit Full access for a plugin engine when saved Auto is unsupported', async () => {
    window.localStorage.setItem('workerCreationPrefs', JSON.stringify({ workerPermissionMode: 'auto' }));
    const onPluginCreate = vi.fn();
    const user = userEvent.setup();
    render(<CreateWorkerPopover open pluginEnginesEnabled onClose={vi.fn()} onCreate={onPluginCreate} />);
    await user.click(screen.getByTestId('pick-plugin-engine'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onPluginCreate).toHaveBeenCalledOnce());
    expect(onPluginCreate.mock.calls[0]?.[0]).toMatchObject({
      agent: 'acp',
      workerPermissionMode: 'auto',
    });
  });

  it('blocks Worker creation when a device-link peer cannot honor permission selection', () => {
    render(
      <CreateWorkerPopover
        open
        deviceId="old-device"
        requireWorkerPermissionModeSupport
        onClose={vi.fn()}
        onCreate={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('permission-selector')).toBeNull();
    expect(screen.getByText('newChat.collaboration.unsupportedRemoteHint')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it.each([false, true])('appends mixed or inherited Full access without confirmation (inherited: %s)', async inherited => {
    const owner = 'append-permission-owner';
    setDataOwnerGeneration(owner);
    onTestFinished(() => {
      setDataOwnerGeneration(null);
      clearWorkerProjectionStore();
    });
    const leadMode = inherited ? 'bypassPermissions' : 'auto';
    const catalogModel = { id: 'codex/gpt-5.5', displayName: 'Catalog model' };
    mocks.capabilitiesByAgent.codex = { availableModels: [catalogModel] };
    writeWorkerCreationPrefs(applyWorkerRolesMutation(readWorkerCreationPrefs(), owner, {
      kind: 'remember', role: 'reviewer', task: 'Review the release notes',
    }));
    const originalPreferences = readWorkerCreationPrefs();
    Object.assign(window.electronAPI, {
      workerPermissionPreference: async () => ({
        defaultMode: leadMode, override: null, followsLeadPermissionDefault: true,
      }),
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
    });
    const { submit: onSubmit, finish } = submitTeamWithReceipts({ appendTeamId: 'team' });
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<CreateWorkerPopover open openInSingleMode leadSessionId="lead"
      leadPermissionMode={leadMode} leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
      projectSelectionEnabled={false} onClose={vi.fn()} onCreate={onCreate}
      teamEnable={{ leadName: 'Task', onSubmit }}
      appendTeam={{ id: 'team', existingMembers: [{ id: 'existing', name: 'Existing member', executionDeviceId: null, agent: 'codex',
        modelId: 'codex/gpt-5.5', effort: 'high', projectLabel: 'repo', projectPath: '/projects/repo' },
        { id: 'unknown', name: 'Other member', executionDeviceId: null, agent: 'codex', modelId: 'unknown-model' }] }}
    />);

    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamProgress.done' }).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'orca.teamView.appendMembers' })).toBeNull();
    const existing = screen.getByText('Existing member').closest('[data-existing-team-member]') as HTMLElement;
    expect(within(existing).getByText('Catalog model · effortLevels.high')).toBeTruthy();
    expect(within(existing).getByText('repo').title).toBe('/projects/repo');
    expect(screen.getByText('unknown-model')).toBeTruthy();
    expect(within(existing).getByRole('button', { name: 'Existing member' }).getAttribute('aria-pressed')).toBe('false');
    await user.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    if (!inherited) {
      await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
      await user.click(screen.getByRole('button', { name: 'orca.teamView.fillInitialTask' }));
      await user.clear(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }));
      const selector = screen.getByTestId('permission-selector');
      await waitFor(() => expect(selector.dataset.mode).toBe('auto'));
      await user.click(selector);
      expect(selector.dataset.mode).toBe('bypassPermissions');
    }
    const append = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
    await waitFor(() => expect(append.disabled).toBe(false));
    await user.click(append);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0][0]).toEqual([
      expect.objectContaining({ form: expect.objectContaining({ role: 'developer', followsWorkerPermissionDefault: true }) }),
      expect.objectContaining({ form: expect.objectContaining(inherited
        ? { role: 'reviewer', followsWorkerPermissionDefault: true }
        : { role: 'reviewer', workerPermissionMode: 'bypassPermissions', initialTask: '' }) }),
    ]);
    if (inherited) {
      for (const { form } of onSubmit.mock.calls[0][0]) expect(form).not.toHaveProperty('workerPermissionMode');
    } else {
      expect(onSubmit.mock.calls[0][0][0].form.workerPermissionMode).toBe('auto');
    }
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
    await finish();
    const saved = readWorkerCreationPrefs();
    expect(workerPermissionOverride(saved, owner)).toBe(inherited
      ? workerPermissionOverride(originalPreferences, owner) : 'bypassPermissions');
    expect(readWorkerRolePrefs(saved, owner).memory).toMatchObject({
      developer: {},
      reviewer: { task: 'Review the release notes' },
    });
    expect(readWorkerRolePrefs(saved, owner).memory.developer?.permission).toBeUndefined();
    expect(readWorkerRolePrefs(saved, owner).memory.reviewer?.permission).toBe(inherited ? undefined : 'bypassPermissions');
  });

  it('keeps the default permission snapshot when appending across computers', async () => {
    setDataOwnerGeneration('append-concurrent-owner');
    onTestFinished(() => {
      setDataOwnerGeneration(null);
      clearWorkerProjectionStore();
    });
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true,
      remoteInvocationEnabled: true, agents: ['codex'], models: { codex: [model('codex/gpt-5.5')] } }];
    Object.assign(window.electronAPI, {
      workerPermissionPreference: async () => ({ defaultMode: 'auto', override: null, canSkipFullAccessConfirmation: true }),
      deviceLink: { invoke: vi.fn(async () => ({ locations: [] })) },
      localDb: { orcaWorkflows: {
        listExecutionDevices: async () => ({ devices: [{ deviceId: 'studio', name: 'Mac Studio', supported: true }] }),
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3,
          remoteWorkerModel: { agent: 'pi', model: 'new-remote-default', effort: 'low' } }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
    });
    const editDraft: WorkerTeamDraft = {
      members: [
        { id: 'early', values: { ...createWorkerDraft(false), selectedRole: 'developer', model: 'codex/gpt-5.5' } },
        { id: 'later', values: { ...createWorkerDraft(false), selectedRole: 'reviewer', model: 'codex/gpt-5.5',
          executionDeviceId: 'studio', remoteDirMode: 'path', remoteDir: '/projects/review',
          permissionChosen: true, selectedWorkerPermissionMode: 'bypassPermissions' } },
      ],
      pinnedDevices: [], customRoles: [],
    };
    const onSubmit = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>(() => true);
    render(<CreateWorkerPopover open leadSessionId="lead" executionDevicesEnabled projectSelectionEnabled={false}
      leadPermissionMode="auto" leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }} onClose={vi.fn()} onCreate={vi.fn()}
      appendTeam={{ id: 'multi-device', existingMembers: [] }} teamEnable={{ leadName: 'Task', editDraft, onSubmit }} />);
    const append = await screen.findByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
    await waitFor(() => expect(append.disabled).toBe(false));
    await userEvent.click(append);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(mocks.confirm).not.toHaveBeenCalled();
    const [members, draft, canvas] = onSubmit.mock.calls[0];
    expect(draft).toEqual(expect.any(Object));
    expect(canvas).toEqual(expect.any(Object));
    expect(members.map(({ form }) => form.executionDeviceId)).toEqual([undefined, 'studio']);
    expect(members[1].form.model).toBe('codex/gpt-5.5');
    expect(members[0].form).toMatchObject({ followsWorkerPermissionDefault: true, workerPermissionMode: 'auto' });
    expect(members[1].form.workerPermissionMode).toBe('bypassPermissions');

    const releaseEarlier = Promise.withResolvers<void>();
    const sendAppend = vi.fn(async ({ label, form }: { label: string; form: CreateWorkerForm }): Promise<OrcaMemberCreationResult> => {
      if (!form.executionDeviceId) await releaseEarlier.promise;
      return { status: 'created', label, leadSessionId: 'lead', workerId: `worker-${label}`, workerSessionId: `session-${label}`, dispatched: true };
    });
    let run: ReturnType<typeof orcaTeamEnableRuns.start> | undefined;
    act(() => {
      run = orcaTeamEnableRuns.start({
        translate: key => key,
        leadSessionId: 'lead', expectedTeamId: 'multi-device', members,
        readActiveTeamState: async () => ({ teamId: 'multi-device', hardLimit: 5, workers: [] }),
        append: sendAppend,
      }, draft, undefined, { viewId: 'append', appendTeam: { id: 'multi-device', existingMembers: [] }, canvas });
    });
    try {
      await waitFor(() => {
        expect(sendAppend).toHaveBeenCalledTimes(2);
        expect(run?.queue.getSnapshot().members.map(({ progress }) => progress.status)).toEqual(['creating', 'created']);
      });
      expect(sendAppend.mock.calls.map(([{ form }]) => form.workerPermissionMode)).toEqual(['auto', 'bypassPermissions']);
    } finally {
      await act(async () => {
        releaseEarlier.resolve();
        await run?.queue.start();
      });
    }
  });

  it('restores the same append plan on reopen without touching other drafts', async () => {
    setDataOwnerGeneration('append-draft-owner');
    onTestFinished(() => {
      setDataOwnerGeneration(null);
      clearWorkerProjectionStore();
    });
    Object.assign(window.electronAPI, {
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
    });
    const owner = getDataOwnerGeneration();
    const ownScope = workerTeamAppendDraftScope(owner, 'active-team')!;
    const otherScope = workerTeamAppendDraftScope(owner, 'other-team')!;
    const normalScope = workerTeamDraftScope(owner, 'lead')!;
    const parked: WorkerTeamDraft = {
      members: [{ id: 'parked', values: { ...createWorkerDraft(false), selectedRole: 'tester', initialTask: 'Other task' } }],
      pinnedDevices: [], customRoles: [],
    };
    for (const scope of [otherScope, normalScope]) {
      const { result, unmount } = renderHook(() => useWorkerTeamDraftMemory(scope));
      act(() => result.current[1](() => ({ draft: parked, unsavedDraft: parked.members })));
      unmount();
    }
    const user = userEvent.setup();
    function AppendPlanner() {
      const [open, setOpen] = useState(true);
      return <>
        <button onClick={() => setOpen(true)}>Open append</button>
        <CreateWorkerPopover open={open} leadSessionId="lead" onClose={() => setOpen(false)}
          onCreate={vi.fn()} projectSelectionEnabled={false}
          appendTeam={{ id: 'active-team', existingMembers: [] }}
          teamEnable={{ leadName: 'Task', onSubmit: vi.fn() }} />
      </>;
    }
    render(<AppendPlanner />);
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await user.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    const reviewer = () => screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    await user.click(reviewer());
    const instruction = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    expect(instruction().value).toBe('');
    expect(instruction().placeholder).toBe('orca.createWorker.templates.reviewer.example');
    await user.type(instruction(), 'Check the release notes');
    const snapshot = readWorkerTeamDraftMemory(ownScope);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(readWorkerTeamDraftMemory(ownScope)).toEqual(snapshot);
    for (const scope of [otherScope, normalScope]) {
      expect(readWorkerTeamDraftMemory(scope)).toEqual({ draft: parked, unsavedDraft: parked.members });
    }

    await user.click(screen.getByRole('button', { name: 'Open append' }));
    expect(await screen.findByRole('radio', { name: 'orca.teamMode.team', checked: true })).toBeTruthy();
    await user.click(reviewer());
    expect(instruction().value).toBe('Check the release notes');
    expect(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
  });

  it.each([
    { submit: false, leadMode: 'auto', explicitFullAccess: true },
    { submit: true, leadMode: 'auto', explicitFullAccess: true },
    { submit: true, leadMode: 'bypassPermissions', explicitFullAccess: false },
  ] as const)('keeps the append permission reset scoped to the draft ($leadMode, submit: $submit)', async ({ submit, leadMode, explicitFullAccess }) => {
    setDataOwnerGeneration('append-reset-owner');
    onTestFinished(() => {
      setDataOwnerGeneration(null);
      clearWorkerProjectionStore();
    });
    const owner = 'append-reset-owner';
    setWorkerPermissionModePreference('auto', owner);
    const originalPreferences = readWorkerCreationPrefs();
    const onClose = vi.fn();
    const preference = vi.fn(async (_request?: { kind: 'reset'; confirmedFullAccess: boolean }) => ({
      defaultMode: 'bypassPermissions', override: 'auto', canSkipFullAccessConfirmation: true,
    }));
    Object.assign(window.electronAPI, {
      workerPermissionPreference: preference,
      localDb: { orcaWorkflows: {
        getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        listWorkersByLeads: async () => ({ lead: [] }),
      } },
    });
    const onCreate = vi.fn();
    const { submit: onSubmit, finish } = submitTeamWithReceipts({ appendTeamId: 'reset-team' });
    const user = userEvent.setup();
    render(<CreateWorkerPopover open leadSessionId="lead" onClose={onClose} onCreate={onCreate}
      leadPermissionMode={leadMode} projectSelectionEnabled={false}
      appendTeam={{ id: 'reset-team', existingMembers: [] }}
      teamEnable={{ leadName: 'Task', onSubmit }} />);
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    await user.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    if (explicitFullAccess) {
      await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
      await user.click(screen.getByTestId('permission-selector'));
      expect(screen.getByTestId('permission-selector').dataset.mode).toBe('bypassPermissions');
    }
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    const writes = () => preference.mock.calls.flatMap(([request]) => request ? [request] : []);
    await user.click(screen.getByTestId('permission-selector'));
    await user.click(await screen.findByRole('button', { name: 'orca.createWorker.permissionRestoreDefault' }));
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe(leadMode);
    expect(writes()).toEqual([]);
    expect(mocks.confirm).toHaveBeenCalledTimes(leadMode === 'bypassPermissions' ? 1 : 0);

    const append = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
    await waitFor(() => expect(append.disabled).toBe(false));
    if (submit) {
      await user.click(append);
      await finish();
    } else {
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledOnce();
    }
    expect(mocks.confirm).toHaveBeenCalledTimes(leadMode === 'bypassPermissions' ? 1 : 0);
    const saved = readWorkerCreationPrefs();
    if (!submit) expect(saved).toEqual(originalPreferences);
    expect(workerPermissionOverride(saved, owner)).toBe(submit && explicitFullAccess ? 'bypassPermissions' : 'auto');
    const permissions = readWorkerRolePrefs(saved, owner).memory;
    expect(permissions.developer?.permission).toBe(submit && explicitFullAccess ? 'bypassPermissions' : undefined);
    expect(permissions.reviewer?.permission).toBeUndefined();
    expect(writes()).toEqual([]);
    expect(onCreate).not.toHaveBeenCalled();
    if (submit) {
      expect(onSubmit).toHaveBeenCalledOnce();
      const [members, draft, canvas] = onSubmit.mock.calls[0];
      expect(draft).toEqual(expect.any(Object));
      expect(canvas).toEqual(expect.any(Object));
      expect(members.map(({ form }) => form.role)).toEqual(['developer', 'reviewer']);
      const [developer, reviewer] = members.map(({ form }) => form);
      expect(reviewer).toMatchObject({ followsWorkerPermissionDefault: true });
      if (explicitFullAccess) expect(reviewer.workerPermissionMode).toBe('auto');
      else expect(reviewer).not.toHaveProperty('workerPermissionMode');
      expect(developer.workerPermissionMode).toBe(explicitFullAccess ? 'bypassPermissions' : undefined);
    } else {
      expect(onSubmit).not.toHaveBeenCalled();
    }
  });

  it('keeps the edited instruction when retrying the original member from a partial append', async () => {
    setDataOwnerGeneration('append-retry-owner');
    onTestFinished(() => {
      setDataOwnerGeneration(null);
      clearWorkerProjectionStore();
    });
    const appendTeam = { id: 'append-retry', existingMembers: [] };
    const scope = workerTeamAppendDraftScope(getDataOwnerGeneration(), appendTeam.id)!;
    const draft: WorkerTeamDraft = {
      members: ['developer', 'reviewer', 'tester'].map(role => ({
        id: role, values: { ...createWorkerDraft(false), selectedRole: role, initialTask: `Original ${role}` },
      })),
      pinnedDevices: [], customRoles: [],
    };
    const { result } = renderHook(() => useWorkerTeamDraftMemory(scope));
    act(() => result.current[1](() => ({ draft })));
    let allowDeveloper = false;
    const append = vi.fn(async ({ label, form }: { label: string; form: CreateWorkerForm }): Promise<OrcaMemberCreationResult> => {
      if (form.role === 'tester' || (form.role === 'developer' && !allowDeveloper)) {
        return { status: 'not-created', leadSessionId: 'lead', error: { code: 'OTHER', cause: new Error('Rejected') } };
      }
      return { status: 'created', label, leadSessionId: 'lead', workerId: `worker-${label}`, workerSessionId: `session-${label}`, dispatched: true };
    });
    let run: ReturnType<typeof orcaTeamEnableRuns.start>;
    await act(async () => {
      run = orcaTeamEnableRuns.start({
        translate: key => key,
        leadSessionId: 'lead', expectedTeamId: appendTeam.id,
        readActiveTeamState: async () => ({ teamId: appendTeam.id, hardLimit: 8, workers: [] }),
        members: draft.members.map(({ id, values }) => ({
          id, displayName: id, form: { role: id, initialTask: values.initialTask, agent: 'codex', model: 'gpt-5.5', providerId: null },
        })),
        append,
      }, draft, undefined, { viewId: 'append', appendTeam });
      await run?.queue.start();
    });
    expect(readWorkerTeamDraftMemory(scope).draft?.members.map(({ id }) => id)).toEqual(['developer', 'tester']);
    const editor = render(<CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={vi.fn()}
      projectSelectionEnabled={false} appendTeam={appendTeam} teamEnable={{ leadName: 'Task', onSubmit: vi.fn() }} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    const instruction = await screen.findByRole<HTMLInputElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    expect(instruction.value).toBe('Original developer');
    await user.clear(instruction);
    await user.type(instruction, 'New unsubmitted instruction');
    editor.unmount();

    allowDeveloper = true;
    await act(async () => { await run?.queue.retry(['developer']); });
    expect(append).toHaveBeenCalledTimes(4);
    expect(append.mock.calls[3][0].form).toMatchObject({ role: 'developer', initialTask: 'Original developer' });
    expect(readWorkerTeamDraftMemory(scope).draft?.members.map(({ id, values }) => [id, values.initialTask])).toEqual([
      ['developer', 'New unsubmitted instruction'], ['tester', 'Original tester'],
    ]);
  });

  it('removes only the members matched by an append receipt check', async () => {
    setDataOwnerGeneration('append-partial-receipts');
    onTestFinished(() => setDataOwnerGeneration(null));
    const appendTeam = { id: 'reconcile-append-team', existingMembers: [] };
    const scope = workerTeamAppendDraftScope(getDataOwnerGeneration(), appendTeam.id)!;
    const draft: WorkerTeamDraft = {
      members: ['developer', 'reviewer', 'tester'].map(role => ({
        id: role, values: { ...createWorkerDraft(false), selectedRole: role, initialTask: `Task for ${role}` },
      })),
      pinnedDevices: [], customRoles: [],
    };
    const alternate = [{ id: 'other', values: { ...createWorkerDraft(false), selectedRole: 'tester', initialTask: 'Alternate task' } }];
    const { result } = renderHook(() => useWorkerTeamDraftMemory(scope));
    act(() => result.current[1](() => ({ draft, unsavedDraft: alternate })));
    const makeRoster = (roles: string[]) => ({
      teamId: appendTeam.id, hardLimit: 8, workers: roles.map(role => ({
        workerId: `worker-${role}`, sessionId: `session-${role}`, label: role, status: 'idle' as const,
      })),
    });
    const readRoster = vi.fn().mockResolvedValue(makeRoster([]));
    const append = vi.fn(async (): Promise<OrcaMemberCreationResult> => ({
      status: 'uncertain', leadSessionId: 'lead', error: { code: 'OTHER', cause: new Error('Lost reply') },
    }));
    let run: ReturnType<typeof orcaTeamEnableRuns.start>;
    await act(async () => {
      run = orcaTeamEnableRuns.start({
        translate: key => key,
        leadSessionId: 'lead', expectedTeamId: appendTeam.id, readActiveTeamState: async () => makeRoster([]), readRoster,
        members: draft.members.slice(0, 2).map(({ id, values }) => ({
          id, displayName: id, form: { role: id, initialTask: values.initialTask, agent: 'codex', model: 'gpt-5.5', providerId: null },
        })),
        append,
      }, draft, undefined, { viewId: 'append', appendTeam });
      await run?.queue.start();
    });
    expect(append).toHaveBeenCalledTimes(2);
    expect(readWorkerTeamDraftMemory(scope).draft?.members).toEqual(draft.members);

    readRoster.mockResolvedValue(makeRoster(['developer']));
    await act(async () => { await run?.queue.reconcileUncertain(); });
    expect(readWorkerTeamDraftMemory(scope).draft?.members).toEqual(draft.members.slice(1));
    readRoster.mockResolvedValue(makeRoster(['developer', 'reviewer']));
    await act(async () => {
      await run?.queue.reconcileUncertain();
      if (run) await orcaTeamEnableRuns.complete(run, 'append');
    });
    expect(readWorkerTeamDraftMemory(scope).draft?.members).toEqual(draft.members.slice(2));
    expect(readWorkerTeamDraftMemory(scope).unsavedDraft).toEqual(alternate);
  });

  it('applies Full access directly without a confirmation', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({ workerPermissionMode: 'auto' }),
    );
    const onCreate = vi.fn();
    render(
      <CreateWorkerPopover
        open
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const selector = screen.getByTestId('permission-selector');
    fireEvent.click(selector);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(selector.getAttribute('data-mode')).toBe('bypassPermissions');

    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }),
      ),
    );
  });

  it('disables immediately and collapses repeated click events into one request', async () => {
    let finishCreate!: () => void;
    const onCreate = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCreate = resolve;
        }),
    );
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' });

    fireEvent.click(submit);
    fireEvent.click(submit);

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(submit.getAttribute('aria-busy')).toBe('true');

    finishCreate();
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    expect(submit.getAttribute('aria-busy')).toBe('false');
  });

  it.each(['create', 'dismiss'] as const)('handles a delayed modal exit animation after %s', async (action) => {
    const getComputedStyle = window.getComputedStyle.bind(window);
    const computed = vi.spyOn(window, 'getComputedStyle').mockImplementation((node, pseudo) => {
      const style = getComputedStyle(node, pseudo);
      if (node.classList.contains('modal-scrim') || node.classList.contains('modal-panel')) {
        Object.defineProperty(style, 'animationName', {
          get: () => node.getAttribute('data-state') === 'closed' ? 'modal-fade-out' : 'modal-panel-in',
          configurable: true,
        });
      }
      return style;
    });
    onTestFinished(() => computed.mockRestore());
    let finishCreate!: () => void;
    const created = new Promise<void>(resolve => { finishCreate = resolve; });
    function Harness() {
      const [open, setOpen] = useState(true);
      return <CreateWorkerPopover open={open} onClose={() => setOpen(false)} onCreate={async () => {
        await created;
        setOpen(false);
      }} />;
    }
    render(<Harness />);
    const modal = screen.getByRole('dialog');
    const overlay = modal.closest('.modal-scrim')!;
    if (action === 'create') {
      fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
      expect(screen.getByRole('button', { name: 'orca.createWorker.submit' }).getAttribute('aria-busy')).toBe('true');
      await act(async () => finishCreate());
      expect(document.body.contains(modal)).toBe(false);
      expect(document.body.contains(overlay)).toBe(false);
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.closeAria' }));
      expect(modal.getAttribute('data-state')).toBe('closed');
      expect(document.body.contains(overlay)).toBe(true);
    }
  });

  it('replaces a provider-gated local preference with the first available model and valid effort', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'codex/removed', effort: 'high', fast: true },
      }),
    );
    mocks.modelsByAgent.codex = [model('gpt-5.5', ['medium'], 'medium')];
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'codex/removed' }, { id: 'gpt-5.5' }],
    };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    await waitFor(() => expect(screen.getByTestId('model-selector').textContent).toBe('gpt-5.5'));
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' });
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ agent: 'codex', model: 'gpt-5.5', effort: 'medium' }),
      ),
    );
  });

  it('restores an available stored preference before converging a stale default model', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-remembered', effort: 'medium', fast: false },
      }),
    );
    mocks.modelsByAgent.codex = [
      model('gpt-fallback', ['high'], 'high'),
      model('gpt-remembered', ['medium'], 'medium'),
    ];
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'gpt-fallback' }, { id: 'gpt-remembered' }],
    };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toBe('gpt-remembered'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-remembered', effort: 'medium' }),
      ),
    );
  });

  it('waits for the provider catalog before replacing a stale local preference', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'codex/removed', effort: 'high', fast: false },
      }),
    );
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    mocks.providersLoading = true;
    const view = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toBe('codex/removed'),
    );
    expect(
      (screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    mocks.providersLoading = false;
    view.rerender(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('model-selector').textContent).toBe('gpt-5.5'));
  });

  it('replaces a remote preference whose provider disconnected even if capabilities still list it', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'codex/disconnected', effort: 'high', fast: false },
      }),
    );
    mocks.modelsByAgent.codex = [model('gpt-connected', ['medium'], 'medium')];
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'codex/disconnected' }, { id: 'gpt-connected' }],
    };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);

    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toBe('gpt-connected'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-connected', effort: 'medium' }),
      ),
    );
  });

  it('waits for fresh remote capabilities when the provider snapshot arrives first', async () => {
    installRemoteHost('oldHost');
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-remembered', effort: 'high', fast: false },
      }),
    );
    mocks.modelsByAgent.codex = [model('gpt-fallback')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-remembered' }] };
    mocks.capabilitiesLoading = true;
    const view = render(
      <CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={vi.fn()} />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toBe('gpt-remembered'),
    );
    expect(
      (screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    mocks.capabilitiesLoading = false;
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-fallback' }] };
    view.rerender(
      <CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={vi.fn()} />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toBe('gpt-fallback'),
    );
  });

  it('does not announce an empty-model warning before stored preferences are restored', () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'claude-code',
        'claude-code': { model: 'claude-opus-4-7', effort: 'high', fast: false },
      }),
    );
    mocks.modelsByAgent.codex = [];
    mocks.capabilitiesByAgent.codex = { availableModels: [] };

    const initialMarkup = renderToString(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />,
    );

    expect(initialMarkup).not.toContain('orca.createWorker.noAvailableModels');
  });

  it('converges each agent preference independently after switching agents', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'codex/gpt-5.5', effort: 'high', fast: false },
        'claude-code': { model: 'claude-removed', effort: 'high', fast: false },
      }),
    );
    mocks.modelsByAgent['claude-code'] = [model('claude-sonnet-4-6')];
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-sonnet-4-6' }],
    };

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toBe('codex/gpt-5.5'),
    );
    fireEvent.click(screen.getByTestId('pick-claude-model'));

    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toBe('claude-sonnet-4-6'),
    );
    expect(
      (screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it('explains why creation stays disabled when no local model is available', async () => {
    mocks.modelsByAgent.codex = [];
    mocks.capabilitiesByAgent.codex = { availableModels: [] };

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);

    expect((await screen.findByRole('status')).textContent).toContain(
      'orca.createWorker.noAvailableModels',
    );
    expect(
      (screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it.each(['removed', 'disabled', 'disconnected', 'default-source', 'empty'] as const)(
    'explains an unavailable saved selection (%s) and submits only after a manual pick',
    async (reason) => {
      const savedModel = reason === 'default-source' ? 'removed-model' : 'gpt-5.5';
      const savedProvider = reason === 'default-source' ? null : 'saved-provider';
      writeWorkerCreationPrefs({
        ...DEFAULT_WORKER_CREATION_PREFS,
        modelSelectionByHost: {
          [JSON.stringify([null, 'local'])]: {
            agent: 'codex', agentDeviceId: null, model: savedModel,
            providerId: savedProvider, effort: 'high', fast: false,
          },
        },
      });
      mocks.modelsByAgent.codex = reason === 'empty' ? [] : [model('gpt-5.5')];
      mocks.localProviders = [
        { id: 'saved-provider', name: 'Saved', connected: reason !== 'disconnected', agents: ['codex'],
          models: { codex: reason === 'removed' || reason === 'empty' ? [] : [{ ...model('gpt-5.5'), disabled: reason === 'disabled' }] } },
        { id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
          models: { codex: mocks.modelsByAgent.codex } },
      ];
      const onCreate = vi.fn();
      const props = { open: true, onClose: vi.fn(), onCreate };
      mocks.providersLoading = true;
      const view = render(<CreateWorkerPopover {...props} />);
      expect(screen.queryByText('orca.createWorker.savedModelUnavailable')).toBeNull();
      mocks.providersLoading = false;
      view.rerender(<CreateWorkerPopover {...props} />);

      const warning = screen.getByRole('status');
      expect(warning.textContent).toContain(reason === 'empty'
        ? 'orca.createWorker.noAvailableModels' : 'orca.createWorker.savedModelUnavailable');
      expect(screen.getByTestId('model-selector').textContent).toBe(savedModel);
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe(savedProvider ?? '');
      const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      fireEvent.click(submit);
      expect(onCreate).not.toHaveBeenCalled();
      if (reason === 'empty') return;

      fireEvent.click(screen.getByTestId('pick-openai-row-bare'));
      expect(screen.queryByRole('status')).toBeNull();
      expect(submit.disabled).toBe(false);
      fireEvent.click(submit);
      await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
        model: 'gpt-5.5', providerId: 'openai',
      })));
      expect(onCreate.mock.calls[0][0]).not.toHaveProperty('agentDeviceId');
    },
  );

  it('mounts the standard panel with provider sections for local creation', async () => {
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    const selector = await screen.findByTestId('model-selector');
    expect(selector.dataset.sourcesEnabled).toBe('true');
    expect(selector.dataset.fastWired).toBe('true');
    expect(selector.dataset.memoryWired).toBe('true');
    expect(selector.dataset.reselectEmits).toBe('true');
    expect(selector.dataset.navigateWired).toBe('true');
  });

  it('uses remote provider routes without local memory for device-link creation', async () => {
    render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={vi.fn()} />);
    const selector = await screen.findByTestId('model-selector');
    expect(selector.dataset.sourcesEnabled).toBe('true');
    expect(selector.dataset.memoryWired).toBe('false');
  });

  it('persists the remote provider, effort and Fast without modifying local model memory', async () => {
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
      models: { codex: [model('gpt-5.5', ['medium', 'high'], 'high')] } }];
    mocks.modelsByAgent.codex = [model('gpt-5.5', ['medium', 'high'], 'high')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }], hasFastMode: true } as never;
    const before = getProviderModelChoice('codex', 'openai');
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.click(await screen.findByTestId('pick-openai-row'));
    await waitFor(() => expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.5', providerId: 'openai', effort: 'medium', fast: true,
    })));
    expect(getProviderModelChoice('codex', 'openai')).toEqual(before);
  });

  it('retains the capabilities-only fallback for old remote hosts', async () => {
    mocks.remoteUnsupported = true;
    render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={vi.fn()} />);
    const selector = await screen.findByTestId('model-selector');
    expect(selector.dataset.sourcesEnabled).toBe('false');
    expect(selector.dataset.memoryWired).toBe('false');
  });

  it('submits the provider picked from a source section row', async () => {
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [model('gpt-5.5', ['medium'], 'medium')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.click(await screen.findByTestId('pick-openai-row'));
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', providerId: 'openai', effort: 'medium' }),
      ),
    );
  });

  it('narrows a restored provider that no longer offers the model to null', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'ghost-provider' },
      }),
    );
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe(''),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ providerId: null })),
    );
  });

  it('clears a restored chat-bridged Codex provider for SSH worker creation', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'chat-bridge' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'chat-bridge',
        name: 'Chat Bridge',
        connected: true,
        agents: ['codex'],
        routing: { codex: { wireProtocol: 'openai-chat' } },
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open sshRemote onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe(''),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ providerId: null })),
    );
  });

  it('restores remembered effort and Fast for the picked row when the panel omits them', async () => {
    setProviderModelChoice('codex', 'openai', 'gpt-5.5', 'low');
    setProviderModelFast('codex', 'openai', 'gpt-5.5', true);
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5', supportsFastMode: true }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [
      model('codex/gpt-5.5'),
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: true },
    ];
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'codex/gpt-5.5' }, { id: 'gpt-5.5' }],
      hasFastMode: true,
    } as never;
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.click(await screen.findByTestId('pick-openai-row-bare'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gpt-5.5',
          providerId: 'openai',
          effort: 'low',
          fast: true,
        }),
      ),
    );
  });

  it('drops Fast when the picked provider does not support it for the model', async () => {
    setProviderModelFast('codex', 'openai', 'gpt-5.5', true);
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['medium'], defaultEffort: 'medium', supportsFastMode: true },
    ];
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'gpt-5.5' }],
      hasFastMode: true,
    } as never;
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.click(await screen.findByTestId('pick-openai-row-bare'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', providerId: 'openai', fast: undefined }),
      ),
    );
  });

  it('narrows a remembered provider whose model entry is disabled', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5', disabled: true }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe(''),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ providerId: null })),
    );
  });

  it('keeps a remembered provider whose model entry is merely hidden by visibility prefs', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.hiddenModels = ['openai:gpt-5.5'];
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'openai' })),
    );
  });

  it('narrows a remembered provider whose model entry is non-chat (issue #882 第 3 点, 2026-07 review)', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5', mode: 'image_generation' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe(''),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ providerId: null })),
    );
  });

  it('resolves Fast against the effective default provider when no explicit source is set', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: true, providerId: null },
      }),
    );
    mocks.localProviders = [
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'gpt-5.5' }],
      hasFastMode: true,
    } as never;
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'orca.createWorker.submit' }),
    );
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ fast: undefined })),
    );
  });

  it('persists active-row effort edits into the shared model memory', async () => {
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'codex/gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [model('codex/gpt-5.5', ['low', 'high'], 'high')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'codex/gpt-5.5' }] };

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('edit-active-effort'));
    await waitFor(() =>
      expect(getProviderModelEffort('codex', 'openai', 'codex/gpt-5.5')).toBe('low'),
    );
  });

  it.each(['effort', 'fast'] as const)('keeps a single Worker’s model after editing %s before the Lead model arrives', async preference => {
    const selected = { ...model('codex/gpt-5.5', ['low', 'high'], 'high'), supportsFastMode: true };
    const lead = model('gpt-5.5', ['low', 'high'], 'high');
    mocks.modelsByAgent.codex = [selected, lead];
    mocks.capabilitiesByAgent.codex = { availableModels: [selected, lead], hasFastMode: true } as never;
    mocks.localProviders = [{ id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
      models: { codex: [selected, lead] } }];
    const onCreate = vi.fn();
    const props = { open: true, onClose: vi.fn(), onCreate };
    const view = render(<CreateWorkerPopover {...props} />);
    expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe(selected.id);
    fireEvent.click(await screen.findByTestId(`edit-active-${preference}`));
    view.rerender(<CreateWorkerPopover {...props} leadModel={{ agent: 'codex', model: lead.id, effort: 'high', fast: false }} />);
    const selector = screen.getByTestId('model-selector');
    expect(selector.firstChild?.textContent).toBe(selected.id);
    expect(selector.dataset[preference]).toBe(preference === 'effort' ? 'low' : 'true');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model: selected.id, ...(preference === 'effort' ? { effort: 'low' } : { fast: true }),
    })));
  });

  it('restores the target row preset when switching sources that share the same model', async () => {
    setProviderModelChoice('codex', 'xd', 'gpt-5.5', 'low');
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'),
    );
    fireEvent.click(screen.getByTestId('pick-xd-row-bare'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', providerId: 'xd', effort: 'low' }),
      ),
    );
  });

  it('keeps remembered Fast when a stale source narrows to a Fast-capable default', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: true, providerId: 'ghost-provider' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5', supportsFastMode: true }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'gpt-5.5' }],
      hasFastMode: true,
    } as never;
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe(''),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: null, fast: true }),
      ),
    );
  });

  it('saves the complete selected configuration after switching Harness twice', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    mocks.modelsByAgent['claude-code'] = [model('claude-sonnet-4-6')];
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: [{ id: 'claude-sonnet-4-6' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'),
    );
    fireEvent.click(screen.getByTestId('pick-xd-row-bare'));
    fireEvent.click(screen.getByTestId('edit-active-effort'));
    fireEvent.click(screen.getByTestId('pick-claude-model'));
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toContain('claude-sonnet-4-6'),
    );
    fireEvent.click(screen.getByTestId('pick-codex-config'));
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('xd'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', providerId: 'xd', effort: 'low' }),
      ),
    );
  });

  it('falls back to the target row default effort when switching sources without a preset', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'low', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'),
    );
    fireEvent.click(screen.getByTestId('pick-xd-row-bare'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', providerId: 'xd', effort: 'high' }),
      ),
    );
  });

  it('keys memory compatibility copies to the effective source while an explicit source is stale', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'ghost-provider' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    mocks.providersLoading = true;

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('ghost-provider'),
    );
    fireEvent.click(screen.getByTestId('edit-active-effort'));

    expect(getProviderModelEffort('codex', 'openai', 'gpt-5.5')).toBe('low');
    const raw = JSON.parse(window.localStorage.getItem('xdt:providerModelMemory:v2') ?? '{}');
    expect(Object.keys(raw)).toContain('codex:openai');
    expect(Object.keys(raw)).not.toContain('codex:ghost-provider');
  });

  it('resolves effort from the selected provider catalog row, not the flattened union', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: {
          codex: [{ id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }],
          'claude-code': [],
        },
      },
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: {
          codex: [{ id: 'gpt-5.5', efforts: ['low'], defaultEffort: 'low' }],
          'claude-code': [],
        },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'),
    );
    fireEvent.click(screen.getByTestId('pick-xd-row-bare'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', providerId: 'xd', effort: 'low' }),
      ),
    );
  });

  it('persists the picked (source, model) into the provider choice slot', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'),
    );
    fireEvent.click(screen.getByTestId('pick-xd-row-bare'));

    expect(getProviderModelChoice('codex', 'xd')).toEqual({ model: 'gpt-5.5', effort: 'high' });
  });

  it('reconciles a restored stale effort against the saved provider entry on submit', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'xd' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: {
          codex: [{ id: 'gpt-5.5', efforts: ['low'], defaultEffort: 'low' }],
          'claude-code': [],
        },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('xd'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', providerId: 'xd', effort: 'low' }),
      ),
    );
  });

  it('omits effort when the route provider entry has no effort switching', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'xd' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: {
          codex: [{ id: 'gpt-5.5', efforts: [], defaultEffort: null }],
          'claude-code': [],
        },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('xd'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', providerId: 'xd', effort: undefined }),
      ),
    );
  });

  it('records the model choice when re-pinning the current effective source row', async () => {
    setProviderModelChoice('codex', 'openai', 'gpt-other', 'low');
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: 'openai' },
      }),
    );
    mocks.localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5' }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('openai'),
    );
    fireEvent.click(screen.getByTestId('pick-openai-row-bare'));

    expect(getProviderModelChoice('codex', 'openai')).toEqual({ model: 'gpt-5.5', effort: 'high' });
  });

  it('resolves remote Fast against the effective device provider, not the flattened union', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: true },
      }),
    );
    mocks.remoteProviders = [
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: { codex: [{ id: 'gpt-5.5', supportsFastMode: false }], 'claude-code': [] },
      },
    ];
    mocks.modelsByAgent.codex = [model('gpt-5.5')];
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'gpt-5.5' }],
      hasFastMode: true,
    } as never;
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toContain('gpt-5.5'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', fast: undefined }),
      ),
    );
  });

  it('keeps the modal scrim out of the Electron window drag region', () => {
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    const overlay = document.querySelector('.modal-scrim') as HTMLElement | null;
    const panel = document.querySelector('.modal-panel') as HTMLElement | null;
    const appRegion = (element: HTMLElement) =>
      (element.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion;
    expect(overlay).not.toBeNull();
    expect(appRegion(overlay!)).toBe('no-drag');
    expect(appRegion(panel!)).toBe('no-drag');
  });

  it('does not wire provider navigation inside the detached sidebar window', async () => {
    mocks.sidebarWindow = true;
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    const selector = await screen.findByTestId('model-selector');
    expect(selector.dataset.navigateWired).toBe('false');
    expect(selector.dataset.sourcesEnabled).toBe('true');
  });

  it('reconciles remote effort against the effective device provider before showing it', async () => {
    window.localStorage.setItem(
      'workerCreationPrefs',
      JSON.stringify({
        lastAgent: 'codex',
        codex: { model: 'gpt-5.5', effort: 'high', fast: false },
      }),
    );
    mocks.remoteProviders = [
      {
        id: 'xd',
        name: 'XD Gateway',
        connected: true,
        agents: ['codex'],
        models: {
          codex: [{ id: 'gpt-5.5', efforts: ['low'], defaultEffort: 'low' }],
          'claude-code': [],
        },
      },
    ];
    mocks.modelsByAgent.codex = [
      { id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'gpt-5.5' }] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open deviceId="device-a" onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.effort).toBe('low'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-5.5', effort: 'low' }),
      ),
    );
  });
});

describe('CreateWorkerPopover execution device', () => {
  const listExecutionDevices = vi.fn();
  const projectContext = vi.fn();
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollIntoView',
  );

  beforeEach(() => {
    mocks.sidebarWindow = false;
    mocks.localExecutionSources = [];
    mocks.localExecutionSourceReads.mockClear();
    mocks.executionRoutes = {};
    mocks.executionRouteReads.mockClear();
    mocks.deviceProviderReads = [];
    mocks.controllerDevices = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    mocks.modelsByAgent.codex = [model('codex/gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'codex/gpt-5.5' }] };
    mocks.localProviders = [];
    mocks.remoteProviders = [];
    mocks.remoteUnsupported = false;
    projectContext.mockReset().mockResolvedValue({
      recordedDirectory: '/local', dialogue: false, projects: [],
      inherited: {directory: '/local', baseRepo: '/local', branch: 'main', exists: true, dirty: false, isWorktree: false},
      selected: {directory: '/local', baseRepo: '/local', branch: 'main', exists: true, dirty: false, isWorktree: false},
    });
    listExecutionDevices.mockReset();
    listExecutionDevices.mockResolvedValue({
      devices: [
        { deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', supported: true },
        { deviceId: 'old-pc', name: 'Old PC', platform: 'win32', supported: false },
      ],
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey,
      localDb: { orcaWorkflows: { listExecutionDevices, projectContext } },
    };
  });

  afterEach(() => {
    mocks.sidebarWindow = false;
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView);
    } else {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it.each([{deviceId: 'controlled-pc'}, {sshRemote: true}])(
    'submits a remote Lead without local project reads or fields: %j', async (props) => {
      const onCreate = vi.fn();
      render(<CreateWorkerPopover open leadSessionId="remote-lead" {...props} onClose={vi.fn()} onCreate={onCreate} />);
      fireEvent.click(screen.getByRole('button', {name: 'orca.createWorker.submit'}));
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(projectContext).not.toHaveBeenCalled();
      for (const field of ['workingDir', 'worktree', 'projectPath'])
        expect(onCreate.mock.calls[0]![0]).not.toHaveProperty(field);
    },
  );

  it.each(['Lead computer', 'account generation'])('hides the old execution devices when changing %s', async (change) => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const ownerId = 'execution-source-owner';
    setDataOwnerGeneration(ownerId);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      setDataOwnerGeneration(null);
    });

    const previous = { devices: [{ deviceId: 'old-worker-host', name: 'Old worker computer', supported: true }] };
    const next = { devices: [{ deviceId: 'new-worker-host', name: 'New worker computer', supported: true }] };
    const pending = Promise.withResolvers<typeof next>();
    listExecutionDevices.mockResolvedValueOnce(previous).mockReturnValue(pending.promise);
    const invoke = vi.fn(async (_deviceId: string, channel: string) =>
      channel === 'maker:orca:execution-devices' ? listExecutionDevices() : undefined);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });

    const teamEnable = { leadName: 'Lead', newTask: { draftKey: 'execution-source' }, onSubmit: vi.fn() };
    const onClose = vi.fn();
    const onCreate = vi.fn();
    const commits: string[] = [];
    const captureCanvas = () => {
      const canvas = screen.queryByTestId('worker-team-canvas');
      if (canvas) commits.push(canvas.textContent ?? '');
    };
    const planner = (deviceId: string) => (
      <Profiler id="execution-source" onRender={captureCanvas}>
        <CreateWorkerPopover open forceInitialTeamMode executionDevicesEnabled deviceId={deviceId}
          onClose={onClose} onCreate={onCreate} teamEnable={teamEnable} />
      </Profiler>
    );
    const view = render(planner('first-lead-host'));
    const oldDevice = { name: 'Old worker computer orca.createWorker.deviceOnline' };
    await screen.findByRole('button', oldDevice);
    commits.length = 0;

    const switchedComputer = change === 'Lead computer';
    const nextHost = switchedComputer ? 'next-lead-host' : 'first-lead-host';
    if (switchedComputer) view.rerender(planner(nextHost));
    else act(() => setDataOwnerGeneration(ownerId));

    const canvas = within(screen.getByTestId('worker-team-canvas'));
    expect(canvas.getByText('bots.cloud.loadingDevices')).toBeTruthy();
    expect(canvas.queryByRole('button', oldDevice)).toBeNull();
    expect(commits[0]).toContain('bots.cloud.loadingDevices');
    expect(commits.join('\n')).not.toContain('Old worker computer');
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:orca:execution-devices'))
      .toEqual([['first-lead-host', 'maker:orca:execution-devices', []], [nextHost, 'maker:orca:execution-devices', []]]);

    await act(async () => pending.resolve(next));
    expect(canvas.getByRole('button', { name: 'New worker computer orca.createWorker.deviceOnline' })).toBeTruthy();
    expect(canvas.queryByRole('button', oldDevice)).toBeNull();
  });

  it('keeps detached sidebar creation identical to the legacy form without project reads', async () => {
    const legacyCreate = vi.fn();
    const pickDeveloper = () =>
      fireEvent.click(screen.getByRole('radio', {name: 'orca.createWorker.templates.developer.name'}));
    const baseline = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={legacyCreate} />);
    pickDeveloper();
    fireEvent.click(screen.getByRole('button', {name: 'orca.createWorker.submit'}));
    await waitFor(() => expect(legacyCreate).toHaveBeenCalledOnce());
    baseline.unmount();
    window.localStorage.clear();

    mocks.sidebarWindow = true;
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={onCreate} />);
    expect(screen.queryByText('orca.workerProject.label')).toBeNull();
    pickDeveloper();
    fireEvent.click(screen.getByRole('button', {name: 'orca.createWorker.submit'}));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(projectContext).not.toHaveBeenCalled();
    expect(onCreate.mock.calls[0]![0]).toEqual(legacyCreate.mock.calls[0]![0]);
    for (const field of ['workingDir', 'worktree', 'projectPath'])
      expect(onCreate.mock.calls[0]![0]).not.toHaveProperty(field);
  });

  it('keeps the selected work host when choosing a remote model for its Worker', async () => {
    listExecutionDevices.mockResolvedValue({ devices: [
      { deviceId: 'mac-mini', name: 'Mac mini', supported: true, supportsAgentDevice: true },
    ] });
    mocks.executionRoutes['mac-mini'] = { devices: [{ deviceId: 'agent-pc', name: 'Agent PC' }] };
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true,
      remoteInvocationEnabled: true, agents: ['codex'], models: { codex: [model('codex/gpt-5.5')] } }];
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="lead" leadAgentDeviceId="lead-model-pc"
      remoteAgentDevices={[{deviceId: 'agent-pc', name: 'Agent PC'}]} executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await waitFor(() => expect(mocks.executionRouteReads).toHaveBeenCalledWith({ controlledDeviceId: 'mac-mini', leadAgentDeviceId: null }));
    expect(mocks.deviceProvidersFor).toBe('mac-mini');
    await waitFor(() => expect(screen.getByTestId('model-selector').dataset.remoteHome).toBe('mac-mini'));
    fireEvent.click(screen.getByTestId('pick-remote-codex'));
    expect(mocks.deviceProvidersFor).toBe('agent-pc');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini',
      agentDeviceId: 'agent-pc', model: 'codex/gpt-5.5', providerId: 'openai' });
  });

  it('lists shared providers only the execution computer can reach and reads their models through it', async () => {
    listExecutionDevices.mockResolvedValue({ devices: [
      { deviceId: 'mac-mini', name: 'Mac mini', supported: true, supportsAgentDevice: true },
    ] });
    mocks.executionRoutes['mac-mini'] = { catalogHostDeviceId: 'mac-mini', devices: [
      { deviceId: 'agent-pc', name: 'Agent PC' },
      { deviceId: 'share:studio', name: 'Studio team share' },
    ] };
    Object.assign(window.electronAPI, { deviceLink: { invoke: vi.fn(async () => undefined) } });
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true,
      remoteInvocationEnabled: true, agents: ['codex'], models: { codex: [model('codex/gpt-5.5')] } }];
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="lead" remoteAgentDevices={[{ deviceId: 'agent-pc', name: 'Agent PC' }]}
      executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    const selector = () => screen.getByTestId('model-selector');
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await waitFor(() => expect(selector().dataset.remoteDevices).toBe('agent-pc,share:studio'));
    expect(selector().dataset.remoteHome).toBe('mac-mini');
    expect(selector().dataset.remoteHomeName).toBe('Mac mini');
    expect(selector().dataset.remoteCatalogHost).toBe('mac-mini');
    fireEvent.click(screen.getByTestId('pick-execution-share-codex'));
    expect(selector().dataset.agentDevice).toBe('share:studio');
    expect(selector().dataset.agentDeviceName).toBe('Studio team share');
    expect(mocks.deviceProvidersFor).toBe(modelCatalogKey('share:studio', 'mac-mini'));
    expect(mocks.executionRouteReads).toHaveBeenLastCalledWith({ controlledDeviceId: 'mac-mini', leadAgentDeviceId: 'share:studio' });

    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'orca.createWorker.thisComputer' }));
    await waitFor(() => expect(selector().dataset.agentDevice).toBe(''));
    expect(selector().dataset.remoteDevices).toBe('agent-pc');
    expect(selector().dataset.remoteCatalogHost).toBe('');
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await waitFor(() => expect(selector().dataset.agentDevice).toBe('share:studio'));
    expect(selector().dataset.agentDeviceName).toBe('Studio team share');

    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini',
      agentDeviceId: 'share:studio', model: 'codex/gpt-5.5', providerId: 'openai' });
  });

  it('audit single: keeps a supported manual model when moving to a computer without role memory', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const chosen = model('claude-sonnet-4-6');
    mocks.modelsByAgent['claude-code'] = [chosen];
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: [chosen] };
    const anthropic = { id: 'anthropic', name: 'Anthropic', connected: true,
      agents: ['claude-code'], models: { 'claude-code': [chosen] } };
    mocks.localProviders = [anthropic];
    mocks.remoteProviders = [anthropic];
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="lead" leadModel={{ agent: 'codex', model: 'codex/gpt-5.5' }}
      projectSelectionEnabled={false} executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.click(screen.getByTestId('pick-claude-model'));
    expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe(chosen.id);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await act(async () => {});
    expect(screen.getByTestId('model-selector').firstChild?.textContent).toBe(chosen.id);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      executionDeviceId: 'mac-mini', model: chosen.id,
    })));
  });

  it('recheck scope: resetting Mac mini keeps the same role permissions on other computers and the local permission', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    const owner = 'orca-review-scoped-reset';
    setDataOwnerGeneration(owner);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      setDataOwnerGeneration(null);
    });
    writeWorkerCreationPrefs({
      ...DEFAULT_WORKER_CREATION_PREFS,
      workerPermissionMode: 'auto',
      rolesByOwner: { [workerRoleOwnerKey(owner)]: { recentRoles: ['reviewer'], removedBuiltinRoles: [], memory: {
        reviewer: { task: 'Review the rollout', permission: 'auto' },
        tester: { permission: 'auto' },
      } } },
    });
    const preference = vi.fn(async (request?: { kind: 'reset'; confirmedFullAccess: boolean }) => {
      if (request) restoreWorkerPermissionModePreference(owner, request.confirmedFullAccess);
      return { defaultMode: 'bypassPermissions', override: workerPermissionOverride(readWorkerCreationPrefs(), owner) };
    });
    Object.assign(window.electronAPI, { workerPermissionPreference: preference });
    render(<CreateWorkerPopover open leadSessionId="lead" projectSelectionEnabled={false} executionDevicesEnabled
      onClose={vi.fn()} onCreate={vi.fn()} />);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
    fireEvent.click(await screen.findByRole('button', { name: 'orca.createWorker.permissionRestoreDefault' }));
    await waitFor(() => expect(screen.getByTestId('permission-selector').dataset.mode).toBe('bypassPermissions'));
    expect(preference).toHaveBeenCalledWith({ kind: 'reset', confirmedFullAccess: true });
    expect(workerPermissionOverride(readWorkerCreationPrefs(), owner)).toBeNull();
    const roles = readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory;
    expect(roles.tester).toEqual({ permission: 'auto' });
    expect(roles.reviewer).toEqual({ task: 'Review the rollout', permission: 'auto' });
  });

  it('restores each role on the selected computer without crossing the local role defaults', async () => {
    const localModel = model('codex/gpt-5.5', ['low', 'high'], 'high');
    const remoteModel = model('gpt-5.5', ['low', 'high'], 'high');
    mocks.modelsByAgent.codex = [localModel, remoteModel];
    mocks.capabilitiesByAgent.codex = { availableModels: [localModel, remoteModel] };
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [remoteModel] } }];
    const scope = workerModelSelectionScope(null, 'mac-mini');
    writeWorkerCreationPrefs({
      ...DEFAULT_WORKER_CREATION_PREFS,
      rolesByOwner: {
        [workerRoleOwnerKey(null)]: { recentRoles: ['developer'], removedBuiltinRoles: [], memory: {
          developer: { permission: 'auto', modelSelectionByHost: {
            [workerModelSelectionScope(null, 'local')]: { agent: 'codex', agentDeviceId: null, model: localModel.id,
              providerId: null, effort: 'high', fast: false },
            [scope]: { agent: 'codex', agentDeviceId: null, model: remoteModel.id,
              providerId: 'openai', effort: 'low', fast: false },
          } },
        } },
      },
    });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="lead" projectSelectionEnabled={false} executionDevicesEnabled
      onClose={vi.fn()} onCreate={onCreate} />);
    const selector = () => screen.getByTestId('model-selector');
    await waitFor(() => expect(selector().firstChild?.textContent).toBe(localModel.id));
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await waitFor(() => expect(selector().dataset.currentProvider).toBe('openai'));
    expect(selector().firstChild?.textContent).toBe(remoteModel.id);
    expect(selector().dataset.effort).toBe('low');
    expect(screen.getByTestId('permission-selector').dataset.mode).toBe('auto');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      executionDeviceId: 'mac-mini', role: 'developer', model: remoteModel.id, providerId: 'openai',
      effort: 'low', workerPermissionMode: 'auto',
    })));
    expect(workerPermissionOverride(readWorkerCreationPrefs(), null)).toBe('auto');
  });

  it('lists a selected computer’s recent projects once per opening and submits the selected native path', async () => {
    const invoke = vi.fn(async (_device: string, channel: string) => channel === 'local-db:recent-workdirs:list' ? [
      { path: '/projects/alpha', lastUsedAt: '2026-12-07', exists: true },
      { path: '/projects/beta', lastUsedAt: '2026-12-06', exists: true },
    ] : undefined);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="local-lead" executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    expect(invoke).not.toHaveBeenCalled();
    const device = screen.getByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(device, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await waitFor(() => expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list')).toEqual([['mac-mini', 'local-db:recent-workdirs:list', []]]));
    await act(async () => {});
    const picker = screen.getByRole('button', { name: 'orca.workerProject.label' });
    expect(picker.textContent).toContain('newChat.folderPicker.dialogue');
    expect(picker.compareDocumentPosition(device) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('orca.createWorker.remoteDirChatHint')).toBeTruthy();
    fireEvent.click(picker);
    expect(screen.getByRole('textbox', { name: 'newChat.folderPicker.searchProjects' })).toBeTruthy();
    const alpha = await screen.findByRole('button', { name: /alpha/ });
    expect(screen.getByRole('button', { name: /beta/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'newChat.folderPicker.browseProjectFolder' })).toBeTruthy();
    fireEvent.click(alpha);
    await waitFor(() => expect(picker.textContent).toContain('alpha'));
    expect(screen.getByText('orca.createWorker.remoteDirProjectHint')).toBeTruthy();
    await waitFor(() => expect(picker.getAttribute('aria-expanded')).toBe('false'));
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole('button', { name: /beta/ }));
    await waitFor(() => expect(picker.textContent).toContain('beta'));
    await waitFor(() => expect(picker.getAttribute('aria-expanded')).toBe('false'));
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list')).toEqual([['mac-mini', 'local-db:recent-workdirs:list', []]]);
    expect(invoke.mock.calls.every(([, channel]) => ['local-db:recent-workdirs:list', 'maker:list-available-agents'].includes(channel))).toBe(true);
    await openMoreSettings();
    expect(screen.queryByRole('button', { name: 'orca.workerProject.label' })).toBeNull();
    await openMoreSettings();
    expect(screen.getByRole('button', { name: 'orca.workerProject.label' }).textContent).toContain('beta');
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list')).toEqual([['mac-mini', 'local-db:recent-workdirs:list', []]]);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini', workingDir: '/projects/beta' });
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('projectPath');
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('worktree');
  });

  it('uses the controller’s connection to read C and opens its existing browser directly without another project read', async () => {
    mocks.controllerDevices = [{ deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', online: true }];
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:orca:execution-devices') return listExecutionDevices();
      if (channel === 'local-db:recent-workdirs:list') return [{ path: '/c/recent', lastUsedAt: '2026-12-07', exists: true }];
      return undefined;
    });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open deviceId="controlled-pc" executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const device = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(device, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('mac-mini', 'local-db:recent-workdirs:list', []));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'orca.workerProject.label' }));
    await screen.findByRole('button', { name: /recent/ });
    fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.browseProjectFolder' }));
    const browser = await screen.findByTestId('choose-worker-folder');
    expect(browser.dataset.device).toBe('mac-mini');
    expect(browser.dataset.initialMode).toBe('browse');
    expect(browser.dataset.existingProjects).toBe('/c/recent');
    mocks.directoryPath = '/c/browsed';
    fireEvent.click(browser);
    expect(screen.getByRole('button', { name: 'orca.workerProject.label' }).textContent).toContain('browsed');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini', workingDir: '/c/browsed' });
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list'))
      .toEqual([['mac-mini', 'local-db:recent-workdirs:list', []]]);
  });

  it('does not refresh recent projects after control is removed before the device directory catches up', async () => {
    mocks.controllerDevices = [{ deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', online: true }];
    remoteProjectsStore.setDeviceSessions('mac-mini', 'Mac mini', []);
    onTestFinished(() => remoteProjectsStore.clear());
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:orca:execution-devices') return listExecutionDevices();
      if (channel === 'local-db:recent-workdirs:list') return [{ path: '/c/recent', lastUsedAt: '2026-12-07', exists: true }];
      return undefined;
    });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    render(<CreateWorkerPopover open deviceId="controlled-pc" executionDevicesEnabled onClose={vi.fn()} onCreate={vi.fn()} />);
    await openMoreSettings();
    const device = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(device, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    const reads = () => invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list');
    await waitFor(() => expect(reads()).toHaveLength(1));
    await act(async () => remoteProjectsStore.removeDevice('mac-mini'));
    expect(reads()).toHaveLength(1);
    await act(async () => remoteProjectsStore.setDeviceSessions('mac-mini', 'Mac mini', []));
    await waitFor(() => expect(reads()).toHaveLength(2));
    await act(async () => {});
    expect(reads()).toHaveLength(2);
  });

  it('falls back to the original directory field after an old computer rejects the list query', async () => {
    const invoke = vi.fn(async (_device: string, _channel: string) => { throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported'); });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const device = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(device, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    expect((await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirChat' })).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('button', { name: 'orca.workerProject.label' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' }));
    const browser = await screen.findByTestId('choose-worker-folder');
    expect(browser.dataset.initialMode).toBe('existing');
    mocks.directoryPath = '/selected-old-host';
    fireEvent.click(browser);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini', workingDir: '/selected-old-host' });
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list')).toEqual([['mac-mini', 'local-db:recent-workdirs:list', []]]);
  });

  it('says the project list could not be read instead of empty, then retries it from the folder dialog', async () => {
    mocks.realDirectoryDialog = true;
    onTestFinished(() => { mocks.realDirectoryDialog = false; });
    mocks.controllerDevices = [{ deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', online: true }];
    let failing = true;
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel !== 'local-db:recent-workdirs:list') return undefined;
      if (failing) throw new Error('[DEVICE_LINK_TIMEOUT] timed out');
      return [{ path: '/projects/alpha', lastUsedAt: '2026-12-07', exists: true }];
    });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    render(<CreateWorkerPopover open executionDevicesEnabled onClose={vi.fn()} onCreate={vi.fn()} />);
    await openMoreSettings();
    fireEvent.keyDown(await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' }));

    expect((await screen.findByRole('alert')).textContent).toContain('newChat.folderPicker.remoteProjectsLoadFailed');
    expect(screen.queryByText('newChat.addRemoteProject.existingEmpty')).toBeNull();
    const reads = () => invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list');
    expect(reads()).toHaveLength(1);

    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.retryRemoteProjects' }));
    expect(await screen.findByTitle('/projects/alpha')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(reads()).toHaveLength(2);
  });

  it('drops a late list for the previous execution computer and resets the new target to dialogue', async () => {
    listExecutionDevices.mockResolvedValue({ devices: [
      { deviceId: 'slow-c', name: 'Slow C', supported: true },
      { deviceId: 'fast-d', name: 'Fast D', supported: true },
    ] });
    let resolveSlow!: (rows: unknown[]) => void;
    const slow = new Promise<unknown[]>(resolve => { resolveSlow = resolve; });
    const invoke = vi.fn(async (device: string, channel: string) => channel !== 'local-db:recent-workdirs:list' ? undefined : device === 'slow-c' ? slow :
      [{ path: '/fast/d-project', lastUsedAt: '2026-12-07', exists: true }]);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const device = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(device, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Slow C/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('slow-c', 'local-db:recent-workdirs:list', []));
    fireEvent.keyDown(device, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Fast D/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('fast-d', 'local-db:recent-workdirs:list', []));
    await act(async () => {});
    const picker = screen.getByRole('button', { name: 'orca.workerProject.label' });
    expect(picker.textContent).toContain('newChat.folderPicker.dialogue');
    fireEvent.click(picker);
    await screen.findByRole('button', { name: /d-project/ });
    await act(async () => { resolveSlow([{ path: '/slow/c-project', lastUsedAt: '2026-12-07', exists: true }]); await slow; });
    expect(screen.queryByRole('button', { name: /c-project/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.dialogue' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /d-project/ })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'fast-d' });
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:recent-workdirs:list')).toEqual([['slow-c', 'local-db:recent-workdirs:list', []], ['fast-d', 'local-db:recent-workdirs:list', []]]);
  });

  it('lists the controller’s local recent projects when the Worker runs here without a self invoke', async () => {
    setCurrentAuthDeviceId('mac-mini');
    recentWorkdirsStore.reset();
    onTestFinished(() => { setCurrentAuthDeviceId(null); recentWorkdirsStore.reset(); });
    const invoke = vi.fn(async (_device: string, channel: string) =>
      channel === 'maker:orca:execution-devices' ? listExecutionDevices() : undefined);
    const list = vi.fn(async () => [{ path: '/local-recent/project-a', lastUsedAt: '2026-12-07', exists: true }]);
    Object.assign(window.electronAPI, {
      deviceLink: { invoke },
      platform: 'darwin',
      localDb: { ...window.electronAPI.localDb, recentWorkdirs: { list }, projectAliases: { list: async () => [], onChanged: () => () => {} } },
    });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open deviceId="controlled-pc" executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const device = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(device, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await waitFor(() => expect(document.activeElement).toBe(device));
    fireEvent.click(screen.getByRole('button', { name: 'orca.workerProject.label' }));
    fireEvent.click(await screen.findByRole('button', { name: /project-a/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'orca.workerProject.label' }).textContent).toContain('project-a'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini', workingDir: '/local-recent/project-a' });
    expect(list).toHaveBeenCalledOnce();
    expect(invoke.mock.calls.some(([device]) => device === 'mac-mini')).toBe(false);
  });

  it('reads the controlled Lead list once and marks this computer without changing its submitted id', async () => {
    setCurrentAuthDeviceId('mac-mini');
    onTestFinished(() => setCurrentAuthDeviceId(null));
    listExecutionDevices.mockResolvedValue({ devices: [
      { deviceId: 'mac-mini', name: 'Mac mini', supported: true, supportsAgentDevice: true },
      { deviceId: 'old-pc', name: 'Old PC', supported: false },
    ] });
    const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) => {
      if (channel === 'maker:orca:execution-devices') return listExecutionDevices();
      return undefined;
    });
    const pickFolder = vi.fn(async () => ({ canceled: false, path: '/Users/demo/Work' }));
    Object.assign(window.electronAPI, { deviceLink: { invoke }, showOpenDirectoryDialog: pickFolder });
    const onCreate = vi.fn();
    const props = { open: true, deviceId: 'controlled-pc', executionDevicesEnabled: true, onClose: vi.fn(), onCreate };
    const view = render(<CreateWorkerPopover {...props} />);
    expect(await screen.findByText('orca.createWorker.leadComputer')).toBeTruthy();
    view.rerender(<CreateWorkerPopover {...props} />);
    await openMoreSettings();
    const picker = screen.getByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    expect(picker.textContent).toContain('orca.createWorker.leadComputer');
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini · settings.remoteControl.v2.node.thisComputer/ }));
    expect(mocks.deviceProvidersFor).toBeUndefined();
    expect(picker.textContent).toContain('Mac mini · settings.remoteControl.v2.node.thisComputer');
    expect(screen.getByText('orca.createWorker.remoteDirChatHint')).toBeTruthy();
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    expect(screen.queryByText('orca.createWorker.remoteDirPathHint')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' }));
    await waitFor(() => expect(pickFolder).toHaveBeenCalledOnce());
    await screen.findByText('/Users/demo/Work');
    expect(screen.queryByText('orca.createWorker.remoteDirPathHint')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({
      executionDeviceId: 'mac-mini', executionDeviceName: 'Mac mini', workingDir: '/Users/demo/Work',
    });
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:orca:execution-devices')).toEqual([['controlled-pc', 'maker:orca:execution-devices', []]]);
    expect(invoke.mock.calls.some(([device]) => device === 'mac-mini')).toBe(false);
  });

  it('disables a third computer which the Lead can control but this controller cannot read', async () => {
    setCurrentAuthDeviceId('controller');
    onTestFinished(() => setCurrentAuthDeviceId(null));
    listExecutionDevices.mockResolvedValue({ devices: [
      { deviceId: 'controller', name: 'Controller', supported: true },
      { deviceId: 'blocked-pc', name: 'Blocked PC', supported: true },
      { deviceId: 'mac-mini', name: 'Mac mini', supported: true, supportsAgentDevice: true },
    ] });
    mocks.controllerDevices = [{ deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', online: true }];
    mocks.executionRoutes['mac-mini'] = { devices: [] };
    const invoke = vi.fn(async (_device: string, channel: string) =>
      channel === 'maker:orca:execution-devices' ? listExecutionDevices() : undefined);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const onCreate = vi.fn();
    const props = { open: true, leadSessionId: 'lead', deviceId: 'controlled-pc', executionDevicesEnabled: true,
      pluginEnginesEnabled: true, remoteAgentDevices: [], onClose: vi.fn(), onCreate };
    const view = render(<CreateWorkerPopover {...props} />);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    const blocked = await screen.findByRole('option', { name: /Blocked PC/ });
    expect(blocked.getAttribute('aria-disabled')).toBe('true');
    expect(blocked.textContent).toContain('settings.remote.deviceUnavailable');
    fireEvent.click(blocked);
    expect(mocks.executionRouteReads.mock.calls.some(([input]) => input.controlledDeviceId === 'blocked-pc')).toBe(false);
    expect(mocks.deviceProviderReads).not.toContain('blocked-pc');
    expect(invoke.mock.calls.some(([device]) => device === 'blocked-pc')).toBe(false);
    expect(picker.textContent).toContain('orca.createWorker.leadComputer');
    expect(screen.getByRole('option', { name: /Controller ·/ }).getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(screen.getByRole('option', { name: /Mac mini/ }));
    expect(mocks.deviceProvidersFor).toBe('mac-mini');

    await waitFor(() => expect(mocks.executionRouteReads).toHaveBeenCalledWith({ controlledDeviceId: 'mac-mini', leadAgentDeviceId: null }));
    expect(mocks.pluginEngineCalls).toContainEqual({ enabled: true, hostDeviceId: 'mac-mini' });
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' }));
    expect(screen.getByTestId('choose-worker-folder')).toBeTruthy();

    invoke.mockClear();
    mocks.executionRouteReads.mockClear();
    mocks.deviceProviderReads = [];
    mocks.capabilityReads = [];
    mocks.pluginEngineCalls = [];
    mocks.controllerDevices = [];
    view.rerender(<CreateWorkerPopover {...props} remoteAgentDevices={[{ deviceId: 'agent-pc', name: 'Agent PC' }]} />);
    expect(picker.textContent).toContain('Mac mini');
    expect((screen.getByRole('button', { name: 'settings.remote.deviceUnavailable' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('model-selector')).toBeNull();
    expect(screen.queryByTestId('choose-worker-folder')).toBeNull();
    expect((screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(<CreateWorkerPopover {...props} remoteAgentDevices={[{ deviceId: 'agent-pc', name: 'Agent PC updated' }]} />);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(invoke.mock.calls.some(([device]) => device === 'mac-mini')).toBe(false);
    expect(mocks.executionRouteReads).not.toHaveBeenCalled();
    expect(mocks.deviceProviderReads).not.toContain('mac-mini');
    expect(mocks.deviceProviderReads).not.toContain('controlled-pc');
    expect(mocks.capabilityReads.filter(({ deviceId }) => deviceId === 'mac-mini')).toEqual([]);
    expect(mocks.pluginEngineCalls.every(call => !call.enabled)).toBe(true);
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(onCreate).not.toHaveBeenCalled();
    mocks.controllerDevices = [{ deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', online: true }];
    view.rerender(<CreateWorkerPopover {...props} />);
    await waitFor(() => expect(mocks.executionRouteReads).toHaveBeenCalledWith({ controlledDeviceId: 'mac-mini', leadAgentDeviceId: null }));
    expect(screen.getByTestId('model-selector')).toBeTruthy();
    expect(screen.queryByTestId('choose-worker-folder')).toBeNull();
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'orca.createWorker.leadComputer' }));
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(listExecutionDevices).toHaveBeenCalledOnce();
  });

  it.each(['same-computer', 'different-computer'])('resets execution settings before reading a different Lead: %s', async (change) => {
    const previousHost = mocks.capabilitiesByAgent['claude-code'];
    onTestFinished(() => { mocks.capabilitiesByAgent['claude-code'] = previousHost; });
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: [{ id: 'claude-opus-4-7' }], supportsOrcaWorkerAgentDevice: true };
    mocks.controllerDevices = [{ deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', online: true }];
    listExecutionDevices.mockResolvedValue({ devices: [{ deviceId: 'mac-mini', name: 'Mac mini', supported: true, supportsAgentDevice: true }] });
    mocks.executionRoutes['mac-mini'] = { devices: [{ deviceId: 'agent-pc', name: 'Agent PC' }] };
    const invoke = vi.fn(async (_device: string, channel: string) =>
      channel === 'maker:orca:execution-devices' ? listExecutionDevices() : undefined);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [model('codex/gpt-5.5')] } }];
    const onCreate = vi.fn();
    const props = { open: true, leadSessionId: 'lead-1', deviceId: 'controlled-pc', remoteAgentDevices: [{ deviceId: 'agent-pc', name: 'Agent PC' }],
      executionDevicesEnabled: true, onClose: vi.fn(), onCreate };
    const view = render(<CreateWorkerPopover {...props} />);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    await waitFor(() => expect(screen.getByTestId('model-selector').dataset.remoteDevices).toBe('agent-pc'));
    fireEvent.click(screen.getByTestId('pick-remote-codex'));
    expect(mocks.deviceProvidersFor).toBe('agent-pc');
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    mocks.directoryPath = '/old-project';
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' }));
    fireEvent.click(screen.getByTestId('choose-worker-folder'));
    await screen.findByText('/old-project');

    listExecutionDevices.mockResolvedValue({ devices: [{ deviceId: 'other-pc', name: 'Other PC', supported: true }] });
    mocks.deviceProviderReads = [];
    const nextDevice = change === 'same-computer' ? props.deviceId : 'other-lead-host';
    view.rerender(<CreateWorkerPopover {...props} leadSessionId={change === 'same-computer' ? 'lead-2' : props.leadSessionId} deviceId={nextDevice} />);
    await openMoreSettings();
    expect((await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' })).textContent).toContain('orca.createWorker.leadComputer');
    expect(screen.queryByText('/old-project')).toBeNull();
    expect(mocks.deviceProviderReads).not.toContain('mac-mini');
    expect(mocks.deviceProviderReads).not.toContain('agent-pc');
    expect(mocks.deviceProvidersFor).toBe(nextDevice);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    for (const field of ['executionDeviceId', 'workingDir']) expect(onCreate.mock.calls[0]![0]).not.toHaveProperty(field);
    expect(onCreate.mock.calls[0]![0].agentDeviceId ?? null).toBeNull();
  });

  it('offers only dialogue mode when the selected execution computer is this detached sidebar', async () => {
    setCurrentAuthDeviceId('mac-mini');
    onTestFinished(() => setCurrentAuthDeviceId(null));
    mocks.sidebarWindow = true;
    const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) =>
      channel === 'maker:orca:execution-devices' ? listExecutionDevices() : undefined);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    expect(window.electronAPI.showOpenDirectoryDialog).toBeUndefined();
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open deviceId="controlled-pc" executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    expect((await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirChat' })).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('radio', { name: 'orca.createWorker.remoteDirPath' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'orca.createWorker.remoteDirLabel' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini' });
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
    expect(invoke.mock.calls.some(([device]) => device === 'mac-mini')).toBe(false);
  });

  it.each([true, false])('uses this execution computer’s own Agent sources only when the Lead supports selection: %s', async (hostSupportsAgentDevice) => {
    setCurrentAuthDeviceId('mac-mini');
    const previousHost = mocks.capabilitiesByAgent['claude-code'];
    onTestFinished(() => {
      setCurrentAuthDeviceId(null);
      mocks.capabilitiesByAgent['claude-code'] = previousHost;
    });
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
      supportsOrcaWorkerAgentDevice: hostSupportsAgentDevice,
    };
    mocks.localExecutionSources = [{ deviceId: 'agent-pc', name: 'Agent PC' }];
    listExecutionDevices.mockResolvedValue({ devices: [
      { deviceId: 'mac-mini', name: 'Mac mini', supported: true, supportsAgentDevice: true },
    ] });
    const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) =>
      channel === 'maker:orca:execution-devices' ? listExecutionDevices() : undefined);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true,
      remoteInvocationEnabled: true, agents: ['codex'], models: { codex: [model('codex/gpt-5.5')] } }];
    const onCreate = vi.fn();
    const props = {
      deviceId: 'controlled-pc', remoteAgentDevices: [{ deviceId: 'lead-model-pc', name: 'Lead Agent PC' }],
      executionDevicesEnabled: true, onClose: vi.fn(), onCreate,
    };
    const view = render(<CreateWorkerPopover open={false} {...props} />);
    expect(mocks.localExecutionSourceReads).not.toHaveBeenCalled();
    view.rerender(<CreateWorkerPopover open {...props} />);
    await openMoreSettings();
    expect(mocks.localExecutionSourceReads).not.toHaveBeenCalled();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    const selector = screen.getByTestId('model-selector');
    if (hostSupportsAgentDevice) {
      await waitFor(() => expect(selector.dataset.remoteDevices).toBe('agent-pc'));
      expect(mocks.localExecutionSourceReads).toHaveBeenCalledExactlyOnceWith({ controlledDeviceId: null, leadAgentDeviceId: null });
      expect(selector.dataset.remoteHome).toBe('');
      fireEvent.click(screen.getByTestId('pick-remote-codex'));
      expect(mocks.deviceProvidersFor).toBe('agent-pc');
      fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini',
        agentDeviceId: 'agent-pc', model: 'codex/gpt-5.5', providerId: 'openai' });
    } else {
      expect(selector.dataset.remoteDevices).toBe('');
      expect(mocks.localExecutionSourceReads).not.toHaveBeenCalled();
    }
    expect(invoke.mock.calls.some(([device]) => device === 'mac-mini')).toBe(false);
    const reads = mocks.localExecutionSourceReads.mock.calls.length;
    view.rerender(<CreateWorkerPopover open={false} {...props} />);
    expect(mocks.localExecutionSourceReads).toHaveBeenCalledTimes(reads);
  });

  it('offers other computers only when enabled and the list is not empty', async () => {
    const { unmount } = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(listExecutionDevices).not.toHaveBeenCalled();
    expect(screen.queryByTestId('worker-execution-device')).toBeNull();
    unmount();

    listExecutionDevices.mockResolvedValueOnce({ devices: [] });
    render(
      <CreateWorkerPopover open executionDevicesEnabled onClose={vi.fn()} onCreate={vi.fn()} />,
    );
    await waitFor(() => expect(listExecutionDevices).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('worker-execution-device')).toBeNull();
  });

  it('creates on the chosen computer with its folder and leaves outdated computers unselectable', async () => {
    const onCreate = vi.fn();
    render(
      <CreateWorkerPopover open leadSessionId="local-lead" executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />,
    );

    await openMoreSettings();
    const devicePicker = await screen.findByRole('combobox', {
      name: 'orca.createWorker.executionDeviceLabel',
    });
    expect(devicePicker.textContent).toContain('orca.createWorker.thisComputer');
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.keyDown(devicePicker, { key: 'ArrowDown' });
    const oldDevice = await screen.findByRole('option', { name: /Old PC/ });
    expect(oldDevice.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(oldDevice);
    expect(onCreate).not.toHaveBeenCalled();
    expect(devicePicker.textContent).toContain('orca.createWorker.thisComputer');

    fireEvent.click(screen.getByRole('option', { name: /Mac mini/ }));
    projectContext.mockClear();
    expect(screen.getByTestId('model-selector').dataset.memoryWired).toBe('false');
    expect(screen.getByTestId('model-selector').dataset.navigateWired).toBe('false');

    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    const dirPicker = screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' });
    const submit = screen.getByRole('button', {
      name: 'orca.createWorker.submit',
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    mocks.directoryPath = 'Interviews';
    fireEvent.click(dirPicker);
    expect(screen.getByTestId('choose-worker-folder').dataset.device).toBe('mac-mini');
    fireEvent.click(screen.getByTestId('choose-worker-folder'));
    expect(submit.disabled).toBe(true);
    expect(screen.getByText('orca.createWorker.remoteDirInvalid')).toBeTruthy();

    mocks.directoryPath = '/Users/demo/Interviews';
    fireEvent.click(dirPicker);
    fireEvent.click(screen.getByTestId('choose-worker-folder'));
    expect(submit.disabled).toBe(false);
    expect(screen.getByText('orca.createWorker.remoteDirPathHint')).toBeTruthy();
    fireEvent.click(submit);
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          executionDeviceId: 'mac-mini',
          executionDeviceName: 'Mac mini',
          workingDir: '/Users/demo/Interviews',
        }),
      ),
    );
    expect(projectContext).not.toHaveBeenCalled();
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('worktree');
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('projectPath');
  });

  it.each([
    { efforts: ['low', 'high'], effortsUnknown: false, blocked: false },
    { efforts: [], effortsUnknown: true, blocked: false },
    { efforts: ['high'], effortsUnknown: true, blocked: false },
    { efforts: ['high'], effortsUnknown: false, blocked: true },
    { efforts: [], effortsUnknown: false, blocked: true },
  ])('keeps the remote default unless its effort is known to be unsupported (%j)', async ({ efforts, effortsUnknown, blocked }) => {
    const remoteWorkerModel = { agent: 'codex', model: 'codex/remote', effort: 'low' };
    Object.assign(window.electronAPI.localDb.orcaWorkflows, { getCollaborationSettings: async () => ({ remoteWorkerModel }) });
    const remote = { id: remoteWorkerModel.model, efforts, effortsUnknown, defaultEffort: efforts.at(-1) ?? null };
    mocks.modelsByAgent.codex = [model('gpt-5.5', ['low', 'high']), remote];
    mocks.capabilitiesByAgent.codex = { availableModels: mocks.modelsByAgent.codex };
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="local-lead" executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    if (blocked) {
      await screen.findByText('settings.collaboration.remoteWorkerModelUnavailable');
      expect(submit.disabled).toBe(true);
      fireEvent.click(screen.getByTestId('pick-codex-config'));
    }
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini',
      ...(blocked ? { model: 'gpt-5.5', effort: 'low' } : remoteWorkerModel) });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'orca.createWorker.thisComputer' }));
    await waitFor(() => expect(screen.getByTestId('model-selector').textContent).toContain('gpt-5.5'));
  });

  it('creates a chat on the chosen computer without leaking a previously specified folder', async () => {
    const onCreate = vi.fn();
    render(
      <CreateWorkerPopover open leadSessionId="local-lead" executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />,
    );
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', {
      name: 'orca.createWorker.executionDeviceLabel',
    });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    projectContext.mockClear();
    expect(
      (await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirChat' }))
        .getAttribute('aria-checked'),
    ).toBe('true');
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    mocks.directoryPath = '/Users/demo/Interviews';
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' }));
    fireEvent.click(screen.getByTestId('choose-worker-folder'));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.remoteDirChat' }));
    expect(screen.queryByRole('textbox', { name: 'orca.createWorker.remoteDirLabel' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'mac-mini' });
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
    expect(projectContext).not.toHaveBeenCalled();
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('worktree');
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('projectPath');

    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'orca.createWorker.thisComputer' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    expect(onCreate.mock.calls[1]![0]).not.toHaveProperty('executionDeviceId');
    expect(onCreate.mock.calls[1]![0]).not.toHaveProperty('workingDir');
  });

  it('clears the selected folder and resets to chat when switching remote computers', async () => {
    listExecutionDevices.mockResolvedValueOnce({ devices: [
      { deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', supported: true },
      { deviceId: 'windows-pc', name: 'Windows PC', platform: 'win32', supported: true },
    ] });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    mocks.directoryPath = '/Users/demo/Interviews';
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.remoteDirLabel' }));
    fireEvent.click(screen.getByTestId('choose-worker-folder'));
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Windows PC/ }));
    expect((await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirChat' })).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ executionDeviceId: 'windows-pc' });
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.remoteDirPath' }));
    expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps a large device list in the dropdown and locates a device by keyboard typeahead', async () => {
    listExecutionDevices.mockResolvedValueOnce({
      devices: Array.from({ length: 100 }, (_, index) => ({
        deviceId: `device-${index}`,
        name: `Computer ${String(index).padStart(3, '0')}`,
        supported: true,
      })),
    });
    const onCreate = vi.fn();
    render(
      <CreateWorkerPopover open executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />,
    );
    await openMoreSettings();
    const picker = await screen.findByRole('combobox', {
      name: 'orca.createWorker.executionDeviceLabel',
    });
    expect(screen.queryByText('Computer 099')).toBeNull();
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    await screen.findByRole('option', { name: /Computer 099/ });
    await userEvent.keyboard('Computer 099');
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Computer 099'));
    await userEvent.keyboard('{Enter}');
    expect(picker.textContent).toContain('Computer 099');
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          executionDeviceId: 'device-99',
        }),
      ),
    );
  });
});

describe('CreateWorkerPopover remote providers', () => {
  const devices = [{ deviceId: 'agent-pc', name: 'Agent PC' }, { deviceId: 'share:s1', name: 'Shared' }];
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = { workerPrefsOwnerScopeKey };
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    mocks.modelsByAgent.codex = [model('codex/gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'codex/gpt-5.5' }] };
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: [] };
    mocks.localProviders = [];
    mocks.remoteProviders = [];
    mocks.remoteUnsupported = false;
    mocks.deviceProvidersFor = undefined;
  });

  afterEach(() => { cleanup(); delete (window as unknown as { electronAPI?: unknown }).electronAPI; });

  it.each(['agent-pc', 'share:s1'])('keeps %s as the execution identity while reading its catalog through B', async source => {
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [], supportsOrcaWorkerAgentDevice: true,
    } as typeof mocks.capabilitiesByAgent['claude-code'];
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open deviceId="host-b" catalogHostDeviceId="host-b"
      leadAgentDeviceId={source} remoteAgentDevices={devices} onClose={vi.fn()} onCreate={onCreate} />);
    const catalog = modelCatalogKey(source, 'host-b');
    expect(mocks.deviceProvidersFor).toBe(catalog);
    expect(screen.getByTestId('model-selector').dataset.catalogDevice).toBe(catalog);
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0][0]).toMatchObject({ agentDeviceId: source, model: 'codex/gpt-5.5' });
    expect(onCreate.mock.calls[0][0]).not.toHaveProperty('executionDeviceId');
    fireEvent.click(screen.getByTestId('pick-home-codex'));
    expect(mocks.deviceProvidersFor).toBe('host-b');
    expect(screen.getByTestId('model-selector').dataset.catalogDevice).toBe('host-b');
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    expect(onCreate.mock.calls[1][0]).toMatchObject({ agentDeviceId: null, model: 'codex/gpt-5.5' });
    expect(onCreate.mock.calls[1][0]).not.toHaveProperty('executionDeviceId');
  });

  it('keeps provider navigation wired while the Worker agent already uses a share', async () => {
    render(
      <CreateWorkerPopover
        open
        onClose={vi.fn()}
        onCreate={vi.fn()}
        leadAgentDeviceId="share:abc"
        remoteAgentDevices={[{ deviceId: 'share:abc', name: '来自 Magi 的分享' }]}
      />,
    );
    const selector = await screen.findByTestId('model-selector');
    expect(selector.dataset.agentDevice).toBe('share:abc');
    expect(selector.dataset.navigateWired).toBe('true');
  });

  it("does not wire provider navigation for a Lead on a remote-controlled computer", async () => {
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} deviceId="lead-pc" />);
    const selector = await screen.findByTestId('model-selector');
    expect(selector.dataset.navigateWired).toBe('false');
  });

  it("reads the Lead's remote computer by default and submits that location", async () => {
    const onCreate = vi.fn();
    render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} leadAgentDeviceId="agent-pc" remoteAgentDevices={devices} />,
    );
    expect(mocks.deviceProvidersFor).toBe('agent-pc');
    const selector = screen.getByTestId('model-selector');
    expect(selector.dataset.remoteSelected).toBe('agent-pc');
    expect(selector.dataset.agentDevice).toBe('agent-pc');
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: 'agent-pc' })));
  });

  it('moves the Worker between this computer and another one from the panel', async () => {
    const onCreate = vi.fn();
    render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} remoteAgentDevices={devices} />,
    );
    expect(mocks.deviceProvidersFor).toBeUndefined();
    expect(screen.getByTestId('model-selector').dataset.remoteSelected).toBe('null');

    fireEvent.click(screen.getByTestId('pick-remote-codex'));
    expect(mocks.deviceProvidersFor).toBe('agent-pc');
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      agentDeviceId: 'agent-pc', model: 'codex/gpt-5.5',
    })));
    expect(window.localStorage.getItem('workerCreationPrefs') ?? '').not.toContain('openai');

    fireEvent.click(screen.getByTestId('pick-home-codex'));
    expect(mocks.deviceProvidersFor).toBeUndefined();
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({ agentDeviceId: null })));
  });

  it.each([
    { pick: 'pick-remote-codex', location: 'agent-pc', provider: 'openai', nextLead: null, host: undefined },
    { pick: 'pick-shared-codex', location: 'share:s1', provider: 'openai', nextLead: null, host: 'controlled-pc' },
    { pick: 'pick-home-codex', location: null, provider: 'xd', nextLead: 'agent-pc', host: undefined },
  ])('remembers the submitted Worker selection independently of the Lead: $pick', async ({ pick, location, provider, nextLead, host }) => {
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: [], supportsOrcaWorkerAgentDevice: true } as never;
    window.localStorage.setItem('workerCreationPrefs', JSON.stringify({
      lastAgent: 'codex', codex: { model: 'gpt-main', effort: 'high', fast: false },
    }));
    mocks.modelsByAgent.codex = [model('gpt-main'), model('codex/gpt-5.5')];
    mocks.localProviders = [{
      id: 'xd', name: 'XD', connected: true, agents: ['codex'],
      models: { codex: mocks.modelsByAgent.codex },
    }];
    mocks.remoteProviders = [{
      id: 'openai', name: 'OpenAI', connected: true, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [model('codex/gpt-5.5')] },
    }];
    const remote = host ? installRemoteHost('memoryHost') : null;
    const onCreate = vi.fn();
    const view = render(
      <CreateWorkerPopover open deviceId={host} onClose={vi.fn()} onCreate={onCreate} remoteAgentDevices={devices} />,
    );
    fireEvent.click(screen.getByTestId(pick));
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    if (remote) {
      await waitFor(() => expect(remote.invoke).toHaveBeenCalledWith(host, 'maker:worker-roles:apply', expect.anything()));
    }
    view.unmount();
    setProviderModelChoice('codex', 'xd', 'gpt-main', 'high');

    render(
      <CreateWorkerPopover open deviceId={host} onClose={vi.fn()} onCreate={onCreate} leadAgentDeviceId={nextLead} remoteAgentDevices={devices} />,
    );
    await waitFor(() => expect(screen.getByTestId('model-selector').dataset.remoteSelected).toBe(String(location)));
    expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe(provider);
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      agentDeviceId: location, providerId: provider, model: 'codex/gpt-5.5',
    })));
  });

  it.each(['provider', 'model', 'old-host', 'account'])('keeps a restored route isolated when %s changes', async (change) => {
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true,
      remoteInvocationEnabled: true, agents: ['codex'], models: { codex: [model('codex/gpt-5.5')] } }];
    const onCreate = vi.fn();
    const view = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} remoteAgentDevices={devices} />);
    fireEvent.click(screen.getByTestId('pick-remote-codex'));
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    view.unmount();
    if (change === 'provider') {
      mocks.remoteProviders[0]!.connected = false;
      mocks.remoteProviders.push({ id: 'fallback', name: 'Fallback', connected: true, remoteInvocationEnabled: true,
        agents: ['codex'], models: { codex: [{ ...model('codex/gpt-5.5'), efforts: ['low'], defaultEffort: 'low' }] } });
    }
    if (change === 'model') mocks.remoteProviders[0]!.models.codex = [model('other-model')];
    if (change === 'account') setDataOwnerGeneration('another-owner');
    try {
      render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate}
        remoteAgentDevices={change === 'old-host' ? undefined : devices} />);
      if (change === 'account') {
        expect(screen.getByTestId('model-selector').dataset.agentDevice).toBe('');
        expect(screen.queryByText('orca.createWorker.savedModelUnavailable')).toBeNull();
      } else {
        expect((await screen.findByRole('status')).textContent).toContain('orca.createWorker.savedModelUnavailable');
        expect(screen.getByTestId('model-selector').dataset.agentDevice).toBe('agent-pc');
        expect(screen.getByTestId('model-selector').dataset.effort).toBe('high');
        expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(true);
        submit();
        expect(onCreate).toHaveBeenCalledTimes(1);
      }
    } finally { setDataOwnerGeneration(null); }
  });

  it('keeps following the Lead after default submission or an unsubmitted model change', async () => {
    const onCreate = vi.fn();
    const view = render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} leadAgentDeviceId="agent-pc" remoteAgentDevices={devices} />,
    );
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('pick-home-codex'));
    view.unmount();
    render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} leadAgentDeviceId="other-pc" remoteAgentDevices={devices} />,
    );
    expect(screen.getByTestId('model-selector').dataset.agentDevice).toBe('other-pc');
  });

  it('does not reuse a submitted local Worker selection on another task host or SSH', async () => {
    const onCreate = vi.fn();
    const view = render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} remoteAgentDevices={devices} />,
    );
    fireEvent.click(screen.getByTestId('pick-remote-codex'));
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    view.unmount();

    const remote = render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} deviceId="other-host" remoteAgentDevices={devices} />,
    );
    expect(screen.getByTestId('model-selector').dataset.agentDevice).toBe('');
    expect(mocks.deviceProvidersFor).toBe('other-host');
    remote.unmount();
    render(<CreateWorkerPopover open sshRemote onClose={vi.fn()} onCreate={onCreate} />);
    expect(screen.getByTestId('model-selector').dataset.agentDevice).toBe('');
  });

  it("keeps following the Lead's location until the user picks one, without wiping the form", async () => {
    const onCreate = vi.fn();
    const view = render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} leadAgentDeviceId={null} remoteAgentDevices={devices} />,
    );
    fireEvent.change(screen.getByPlaceholderText('orca.createWorker.initialTaskPlaceholder'), {
      target: { value: 'review the diff' },
    });
    view.rerender(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} leadAgentDeviceId="agent-pc" remoteAgentDevices={devices} />,
    );
    expect(screen.getByTestId('model-selector').dataset.remoteSelected).toBe('agent-pc');
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      agentDeviceId: 'agent-pc', initialTask: 'review the diff',
    })));
    fireEvent.click(screen.getByTestId('pick-home-codex'));
    view.rerender(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} leadAgentDeviceId="other-pc" remoteAgentDevices={devices} />,
    );
    expect(screen.getByTestId('model-selector').dataset.remoteSelected).toBe('null');
  });

  it('blocks creation instead of dropping a chosen location the computer can no longer accept', () => {
    const view = render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} remoteAgentDevices={devices} />,
    );
    fireEvent.click(screen.getByTestId('pick-remote-codex'));
    view.rerender(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it('does not offer Worker locations on a controlled computer that cannot honor them', async () => {
    const onCreate = vi.fn();
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'codex/gpt-5.5' }],
      supportsOrcaWorkerPermissionMode: true,
    };
    render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} deviceId="dev-1" remoteAgentDevices={devices} />,
    );
    expect(screen.getByTestId('model-selector').dataset.remoteSelected).toBe('none');
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('agentDeviceId');
  });

  it('lists the controlled computer as home when it supports Worker locations', () => {
    mocks.capabilitiesByAgent.codex = {
      availableModels: [{ id: 'codex/gpt-5.5' }],
      supportsOrcaWorkerPermissionMode: true,
    } as typeof mocks.capabilitiesByAgent.codex;
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }],
      supportsOrcaWorkerPermissionMode: true,
      supportsOrcaWorkerAgentDevice: true,
    } as typeof mocks.capabilitiesByAgent['claude-code'];
    render(
      <CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} deviceId="dev-1" remoteAgentDevices={devices} />,
    );
    const selector = screen.getByTestId('model-selector');
    expect(selector.dataset.remoteSelected).toBe('null');
    expect(selector.dataset.remoteHome).toBe('dev-1');
  });
});

describe('execution device helpers', () => {
  it('parses the device list defensively', () => {
    expect(parseExecutionDevices(null)).toEqual([]);
    expect(
      parseExecutionDevices({
        devices: [{ deviceId: 'a', name: '', platform: 1, supported: 'yes' }, { name: 'no id' }],
      }),
    ).toEqual([{ deviceId: 'a', name: 'a', platform: null, supported: false }]);
  });

  it('accepts absolute paths for any operating system', () => {
    expect(isAbsoluteRemoteDir('/Users/demo')).toBe(true);
    expect(isAbsoluteRemoteDir('D:\\work')).toBe(true);
    expect(isAbsoluteRemoteDir('C:/work')).toBe(true);
    expect(isAbsoluteRemoteDir('\\\\nas\\share')).toBe(true);
    expect(isAbsoluteRemoteDir('~/work')).toBe(false);
    expect(isAbsoluteRemoteDir('work')).toBe(false);
  });
});

describe('local Worker project selection', () => {
  const project = {directory: '/repo', baseRepo: '/repo', branch: 'main', exists: true, dirty: false, isWorktree: false};
  const context: WorkerProjectContext = {recordedDirectory: '/repo', inherited: project, selected: project, dialogue: false, projects: []};
  const projectContext = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    projectContext.mockReset().mockResolvedValue(context);
    (window as unknown as {electronAPI: unknown}).electronAPI = {workerPrefsOwnerScopeKey, localDb: {orcaWorkflows: {projectContext}}, worktreeListBranches: vi.fn().mockResolvedValue({branches: ['main']})};
  });
  afterEach(() => {cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'); delete (window as unknown as {electronAPI?: unknown}).electronAPI;});
  it('selects an independent dialogue from a local Git project and clears worktree intent', async () => {
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const current = await screen.findByRole('button', { name: 'orca.workerProject.current' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'orca.workerProject.newWorktree' }));
    fireEvent.click(current);
    fireEvent.click(await screen.findByRole('button', { name: 'newChat.folderPicker.dialogue' }));
    await waitFor(() => expect(screen.getByText('orca.createWorker.remoteDirChatHint')).toBeTruthy());
    expect(screen.queryByRole('checkbox', { name: 'orca.workerProject.newWorktree' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ workerDialogue: true });
    for (const field of ['workingDir', 'projectPath', 'worktree']) expect(onCreate.mock.calls[0]![0]).not.toHaveProperty(field);
    expect(projectContext).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('keeps the Lead dialogue path private and distinguishes follow Lead from an independent dialogue (%s)', async returnToLead => {
    const directory = '/dialogues/631c3bed-a97a-4cdf-81bd-a519e06a1cda';
    const dialogue = { ...project, directory, baseRepo: null, branch: null, headState: undefined };
    projectContext.mockResolvedValue({
      ...context, recordedDirectory: directory, dialogue: true, inherited: dialogue, selected: dialogue,
      projects: [{ path: directory, name: 'lead-dir', description: directory, missing: false }],
    });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="lead" onClose={vi.fn()} onCreate={onCreate} />);
    await openMoreSettings();
    const current = await screen.findByRole('button', { name: 'orca.workerProject.current' });
    expect(screen.getByText('orca.workerProject.dialogue')).toBeTruthy();
    expect(screen.queryByText(/631c3bed/)).toBeNull();
    fireEvent.click(current);
    expect(screen.queryByRole('button', { name: /lead-dir|631c3bed/ })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'newChat.folderPicker.dialogue' }));
    await waitFor(() => expect(screen.getByText('orca.createWorker.remoteDirChatHint')).toBeTruthy());
    if (returnToLead) {
      fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.followLeadProject' }));
      expect(screen.getByRole('button', { name: 'orca.workerProject.current' })).toBeTruthy();
    }
    expect(screen.queryByText('orca.workerProject.newWorktree')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    if (returnToLead) expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workerDialogue');
    else expect(onCreate.mock.calls[0]![0]).toMatchObject({ workerDialogue: true });
    for (const field of ['workingDir', 'projectPath', 'worktree']) expect(onCreate.mock.calls[0]![0]).not.toHaveProperty(field);
    expect(projectContext).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'error'] as const)('keeps the selected project ready, closable and submittable after native picker %s', async (outcome) => {
    const user = userEvent.setup();
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    mocks.modelsByAgent.codex = [model('codex/gpt-5.5')];
    mocks.capabilitiesByAgent.codex = {availableModels: [{id: 'codex/gpt-5.5'}]};
    mocks.localProviders = [];
    mocks.remoteProviders = [];
    mocks.remoteUnsupported = false;
    const dialog = vi.fn();
    if (outcome === 'cancel') dialog.mockResolvedValue({canceled: true});
    else dialog.mockRejectedValueOnce(new Error('native dialog unavailable'));
    window.electronAPI.showOpenDirectoryDialog = dialog;
    const onClose = vi.fn();
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open leadSessionId="lead" onClose={onClose} onCreate={onCreate} />);
    await openMoreSettings();
    const current = await screen.findByRole('button', {name: 'orca.workerProject.current'});
    await user.click(current);
    await user.click(screen.getByRole('button', {name: 'newChat.folderPicker.browseProjectFolder'}));
    expect(dialog).toHaveBeenCalledTimes(1);
    if (outcome === 'error') expect(screen.getByRole('alert').textContent).toContain('newChat.folderPicker.browseFailed');
    expect(screen.queryByText('ccAgent.common.loading')).toBeNull();
    expect(screen.getByRole('button', {name: 'orca.workerProject.current'})).toBe(current);
    expect(projectContext).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', {name: 'orca.createWorker.closeAria'}));
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', {name: 'orca.createWorker.submit'}));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('projectPath');
  });

  it('keeps the current project when the native directory picker returns after an account generation change', async () => {
    setDataOwnerGeneration('project-owner');
    onTestFinished(() => setDataOwnerGeneration(null));
    localStorage.clear();
    mocks.modelsByAgent.codex = [model('codex/gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'codex/gpt-5.5' }] };
    mocks.localProviders = [];
    const folder = Promise.withResolvers<{ canceled: false; path: string }>();
    const dialog = vi.fn(() => folder.promise);
    window.electronAPI.showOpenDirectoryDialog = dialog;
    const onCreate = vi.fn();
    const props = { open: true, leadSessionId: 'lead', onClose: vi.fn(), onCreate };
    const view = render(<CreateWorkerPopover {...props} />);
    await openMoreSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'orca.workerProject.current' }));
    fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.browseProjectFolder' }));
    expect(dialog).toHaveBeenCalledOnce();

    const currentProject = { ...project, directory: '/current-checkout', baseRepo: '/current-checkout' };
    projectContext.mockResolvedValueOnce({ ...context, inherited: currentProject, selected: currentProject });
    act(() => {
      setDataOwnerGeneration('project-owner');
      view.rerender(<CreateWorkerPopover {...props} />);
    });
    await screen.findByText(/current-checkout/);
    await act(async () => folder.resolve({ canceled: false, path: '/old-selection' }));

    expect(projectContext.mock.calls).toEqual([['lead'], ['lead']]);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ workingDir: '/current-checkout' });
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('projectPath');
  });

  function ProjectForm({ onCreate, panel }: { onCreate: (fields: unknown) => void; panel?: boolean }) {
    const selection = useWorkerProjectSelection(true, 'lead', true);
    return <>
      <WorkerProjectField selection={selection} disabled={false} panel={panel} />
      <button disabled={!selection.ready} onClick={() => onCreate(selection.fields)}>Create</button>
    </>;
  }
  describe('after a repository is trusted', () => {
    const shared = { ...project, directory: '/shared', baseRepo: null, branch: null };
    const trustedShared = { ...shared, baseRepo: '/shared', branch: 'main' };
    const selectionFor = (open = true) => renderHook(
      ({ open }) => useWorkerProjectSelection(open, 'lead', true), { initialProps: { open } },
    );

    it('offers a worktree when the same folder is declined first and accepted later', async () => {
      let trusted = false;
      projectContext.mockImplementation(async (_lead: string, directory?: string) =>
        directory ? trusted ? trustedShared : shared : context);
      const confirmTrust = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      onTestFinished(installRepositoryTrustPrompt({ confirm: confirmTrust, reportFailure: vi.fn() }));
      Object.assign(window.electronAPI, {
        showOpenDirectoryDialog: vi.fn().mockResolvedValue({ canceled: false, path: '/shared' }),
        worktreeRepositoryTrust: vi.fn(async ({ confirmedRepository }: { confirmedRepository?: string }) => {
          trusted = confirmedRepository === '/shared';
          return trusted ? { status: 'trusted' } : { status: 'confirm', repository: '/shared' };
        }),
      });
      render(<Tooltip.Provider><ProjectForm onCreate={vi.fn()} /></Tooltip.Provider>);
      const choose = async (current: RegExp) => {
        fireEvent.click(await screen.findByRole('button', { name: current }));
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.browseProjectFolder' })));
      };
      await choose(/orca.workerProject.current/);
      await screen.findByText('orca.workerProject.notGit /shared');
      expect(screen.queryByRole('checkbox', { name: 'orca.workerProject.newWorktree' })).toBeNull();
      await choose(/shared/);
      expect(confirmTrust).toHaveBeenCalledTimes(2);
      expect(await screen.findByRole('checkbox', { name: 'orca.workerProject.newWorktree' })).toBeTruthy();
    });

    it('keeps the chosen branch and the visible project while reading again', async () => {
      const { result } = selectionFor();
      await waitFor(() => expect(result.current.context).toBeTruthy());
      act(() => result.current.setChecked(true));
      act(() => result.current.setSourceBranch('refs/heads/release'));
      const refreshed = Promise.withResolvers<WorkerProjectContext>();
      projectContext.mockReturnValueOnce(refreshed.promise);
      await act(() => trustRepository());
      expect(projectContext).toHaveBeenCalledTimes(2);
      expect(result.current).toMatchObject({ checked: true, branch: 'refs/heads/release', canWorktree: true, ready: true });
      await act(async () => refreshed.reject(new Error('temporary')));
      expect(result.current).toMatchObject({ checked: true, branch: 'refs/heads/release', canWorktree: true, ready: true });
    });

    it('ignores an earlier read that finishes last', async () => {
      const early = Promise.withResolvers<typeof shared>();
      const { result } = selectionFor();
      await waitFor(() => expect(result.current.context).toBeTruthy());
      projectContext.mockImplementation(async (_lead: string, directory?: string) => directory ? trustedShared : context);
      projectContext.mockReturnValueOnce(early.promise);
      act(() => result.current.select('/shared', 'browse'));
      await act(() => trustRepository());
      await waitFor(() => expect(result.current.canWorktree).toBe(true));
      await act(async () => early.resolve(shared));
      expect(result.current.context?.selected).toEqual(trustedShared);
    });

    it('does not read again once the form is closed', async () => {
      const { result, rerender } = selectionFor();
      await waitFor(() => expect(result.current.context).toBeTruthy());
      rerender({ open: false });
      await act(() => trustRepository());
      expect(projectContext).toHaveBeenCalledOnce();
    });

    it('reads shared team project details once more for all members', async () => {
      const load = vi.fn(async () => context);
      const read = shareWorkerProjectContext(load);
      await Promise.all([read(), read()]);
      expect(load).toHaveBeenCalledOnce();
      await trustRepository();
      await Promise.all([read(), read()]);
      expect(load).toHaveBeenCalledTimes(2);
    });
  });

  it.each([true, false])('shares the directory notice and two-step worktree picker (panel %s)', async (panel) => {
    render(<Tooltip.Provider><ProjectForm onCreate={vi.fn()} panel={panel} /></Tooltip.Provider>);
    await screen.findByText(/orca.workerProject.shared/);
    const createWorktree = screen.getByRole('checkbox', { name: 'orca.workerProject.newWorktree' });
    expect(screen.queryByRole('button', { name: 'newChat.branchChip.label' })).toBeNull();
    fireEvent.click(createWorktree);
    expect(screen.getByRole('button', { name: 'newChat.branchChip.label' })).toBeTruthy();
    expect(screen.queryByText(/orca.workerProject.shared/)).toBeNull();
    fireEvent.click(createWorktree);
    expect(screen.getByText(/orca.workerProject.shared/)).toBeTruthy();
  });

  it.each([true, false])('warns about uncommitted changes when sharing another project (panel %s)', async (panel) => {
    const dirtyProject = { ...project, directory: '/other', baseRepo: '/other', dirty: true };
    projectContext.mockResolvedValue({ ...context, selected: dirtyProject });
    render(<Tooltip.Provider><ProjectForm onCreate={vi.fn()} panel={panel} /></Tooltip.Provider>);
    await screen.findByText(/orca.workerProject.direct other main/);
    expect(screen.getByText('orca.workerProject.dirty')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'orca.workerProject.newWorktree' }));
    expect(screen.queryByText('orca.workerProject.dirty')).toBeNull();
  });

  it('explains a missing directory before non-Git details and keeps creation disabled', async () => {
    const missing = {...project, directory: '/gone', baseRepo: null, branch: null, exists: false};
    projectContext.mockResolvedValue({...context, selected: missing});
    const onCreate = vi.fn();
    render(<Tooltip.Provider><ProjectForm onCreate={onCreate} /></Tooltip.Provider>);
    await screen.findByText('orca.workerProject.missingDirectory');
    expect(screen.queryByText('orca.workerProject.notGit /gone')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    const create = screen.getByRole('button', {name: 'Create'}) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(onCreate).not.toHaveBeenCalled();
  });
  it('explains an empty repository, hides worktree creation and still allows direct creation', async () => {
    const empty = {...project, branch: null, headState: 'unborn'};
    projectContext.mockResolvedValue({...context, inherited: empty, selected: empty});
    const onCreate = vi.fn();
    render(<Tooltip.Provider><ProjectForm onCreate={onCreate} /></Tooltip.Provider>);
    await screen.findByText('orca.workerProject.emptyRepo /repo');
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', {name: 'Create'}));
    expect(onCreate).toHaveBeenCalledWith({});
  });
  it('shows a shortened detached HEAD while submitting its full SHA or a picked real branch', async () => {
    const sha = 'abcdef0123456789abcdef0123456789abcdef0123';
    const detached = {...project, directory: '/other', baseRepo: '/other', branch: sha, headState: 'detached'};
    projectContext.mockResolvedValue({...context, selected: detached});
    window.electronAPI.worktreeListBranches = vi.fn().mockResolvedValue({branches: ['main']});
    const onCreate = vi.fn();
    render(<Tooltip.Provider><ProjectForm onCreate={onCreate} /></Tooltip.Provider>);
    await screen.findByText('orca.workerProject.directDetached other orca.workerProject.detachedHead abcdef01');
    fireEvent.click(screen.getByRole('checkbox'));
    const branchButton = screen.getByRole('button', {name: 'newChat.branchChip.label'});
    expect(branchButton.textContent).toContain('orca.workerProject.detachedHead abcdef01');
    expect(branchButton.textContent).not.toContain(sha);
    fireEvent.click(screen.getByRole('button', {name: 'Create'}));
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({worktree: {sourceBranch: sha}}));
    fireEvent.click(branchButton);
    fireEvent.click(await screen.findByRole('option', {name: 'main'}));
    fireEvent.click(screen.getByRole('button', {name: 'Create'}));
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({worktree: {sourceBranch: 'main'}}));
    expect(screen.getByRole('button', {name: 'newChat.branchChip.label'}).textContent).toContain('main');
  });
  it.each(['local', 'remote'] as const)('submits the full ref for the selected %s origin/main', async (group) => {
    window.electronAPI.worktreeListBranches = vi.fn().mockResolvedValue({branches: ['main', 'origin/main'], remoteDefaultBranch: 'refs/remotes/origin/main'});
    window.electronAPI.worktreeBranchSyncStatus = vi.fn().mockResolvedValue({branch: 'main', remote: 'origin', remoteBranch: 'main', remoteOnly: false, ahead: 0, behind: 0, dirtyFiles: 0});
    window.electronAPI.worktreeSyncBranch = vi.fn();
    const onCreate = vi.fn();
    render(<Tooltip.Provider><ProjectForm onCreate={onCreate} /></Tooltip.Provider>);
    await screen.findByRole('checkbox');
    fireEvent.click(screen.getByRole('checkbox'));
    const branchButton = screen.getByRole('button', {name: 'newChat.branchChip.label'});
    expect(window.electronAPI.worktreeListBranches).not.toHaveBeenCalled();
    fireEvent.click(branchButton);
    const branchGroup = await screen.findByRole('group', {name: `newChat.branchSync.${group}Group`});
    fireEvent.click(within(branchGroup).getByRole('option', {name: /origin\/main/}));
    expect(screen.getByRole('button', {name: 'newChat.branchChip.label'}).textContent).toContain('origin/main');
    expect(screen.getByText('orca.workerProject.splitWarning origin/main')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Create'}));
    const sourceBranch = group === 'local' ? 'refs/heads/origin/main' : 'refs/remotes/origin/main';
    expect(onCreate).toHaveBeenLastCalledWith({worktree: {sourceBranch}});
    expect(window.electronAPI.worktreeSyncBranch).not.toHaveBeenCalled();
  });
  it('omits workingDir for unchanged inheritance and resets worktree choice on reopening', async () => {
    const {result, rerender} = renderHook(({open}) => useWorkerProjectSelection(open, 'lead', true), {initialProps: {open: true}});
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.fields).not.toHaveProperty('workingDir');
    expect(result.current.fields).not.toHaveProperty('projectPath');
    act(() => result.current.setChecked(true));
    expect(result.current.fields.worktree).toEqual({sourceBranch: 'main'});
    rerender({open: false}); rerender({open: true});
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.fields).not.toHaveProperty('worktree');
  });
  it.each([
    {branch: 'feature', sourceBranch: 'feature'},
    {branch: 'origin/main', sourceBranch: 'refs/heads/origin/main'},
  ])('keeps the detected checkout on its own branch $branch', async ({branch, sourceBranch}) => {
    const inherited = {...project, directory: '/checkout', branch, headState: 'branch' as const, isWorktree: true};
    projectContext.mockResolvedValue({...context, inherited, selected: inherited});
    const {result} = renderHook(() => useWorkerProjectSelection(true, 'lead', true));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.fields.workingDir).toBe('/checkout');
    expect(result.current.branch).toBe(branch);
    expect(result.current.fields).not.toHaveProperty('projectPath');
    act(() => result.current.setChecked(true));
    expect(result.current.fields.worktree).toEqual({sourceBranch});
  });
  it('ignores an old project response and resets checkbox and source on each selection', async () => {
    let resolveOld!: (value: WorkerProjectContext['selected']) => void;
    const old = new Promise<WorkerProjectContext['selected']>(resolve => {resolveOld = resolve;});
    projectContext.mockImplementation(async (_id, dir) => dir === '/old' ? old : dir ? {...project, directory: dir, baseRepo: dir, branch: 'other'} : context);
    const {result} = renderHook(() => useWorkerProjectSelection(true, 'lead', true));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => {result.current.setChecked(true); result.current.setSourceBranch('chosen');});
    act(() => result.current.select('/old'));
    act(() => result.current.select('/new'));
    await waitFor(() => expect(result.current.fields.workingDir).toBe('/new'));
    await act(async () => resolveOld({...project, directory: '/old'}));
    expect(result.current.fields.workingDir).toBe('/new');
    expect(result.current.checked).toBe(false);
    expect(result.current.branch).toBe('other');
    expect(result.current.fields.projectPath).toBe('/new');
    act(() => result.current.select('/repo'));
    await waitFor(() => expect(result.current.context?.selected.directory).toBe('/repo'));
    expect(result.current.fields).not.toHaveProperty('projectPath');
    expect(result.current.fields).not.toHaveProperty('workingDir');
    expect(projectContext.mock.calls.filter((call) => call.length === 1)).toHaveLength(1);
    expect(projectContext.mock.calls.map((call) => call[1])).toEqual([undefined, '/old', '/new']);
  });
  it('retains explicitly browsed directories even when their repository matches the Lead', async () => {
    projectContext.mockImplementation(async (_id, dir) => dir === '/browsed' ? {...project, directory: '/browsed', baseRepo: '/browsed'} : dir ? {...project, directory: dir} : context);
    const {result} = renderHook(() => useWorkerProjectSelection(true, 'lead', true));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.select('/browsed'));
    await waitFor(() => expect(result.current.fields.projectPath).toBe('/browsed'));
    act(() => result.current.select('/repo-alias', 'browse'));
    await waitFor(() => expect(result.current.fields.workingDir).toBe('/repo-alias'));
    expect(result.current.fields.projectPath).toBe('/repo');
  });
  it.each(['/repo/apps/api', '/repo/.cindy-worktrees/other', '/repo'])(
    'submits the explicitly browsed same-repository directory %s', async (directory) => {
      const inherited = {...project, directory: '/repo/apps/web', baseRepo: '/repo/'};
      window.electronAPI.getNewMakerWorktreeBranchPreference = vi.fn().mockResolvedValue({baseRepo: '/repo', sourceBranch: 'release', revision: 1});
      window.electronAPI.worktreeListBranches = vi.fn().mockResolvedValue({branches: ['selected-branch', 'release']});
      const opening = {...context, recordedDirectory: inherited.directory, inherited, selected: inherited};
      projectContext.mockImplementation(async (_id, dir) => dir
        ? {...project, directory: dir, branch: 'selected-branch'} : opening);
      window.electronAPI.showOpenDirectoryDialog = vi.fn().mockResolvedValue({canceled: false, path: directory});
      const onCreate = vi.fn();
      render(<Tooltip.Provider><ProjectForm onCreate={onCreate} /></Tooltip.Provider>);
      fireEvent.click(await screen.findByRole('button', {name: 'orca.workerProject.current'}));
      fireEvent.click(screen.getByRole('button', {name: 'newChat.folderPicker.browseProjectFolder'}));
      await waitFor(() => expect(projectContext).toHaveBeenLastCalledWith('lead', directory));
      await waitFor(() => expect((screen.getByRole('button', {name: 'Create'}) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole('button', {name: 'Create'}));
      expect(onCreate).toHaveBeenCalledWith({workingDir: directory, projectPath: '/repo'});
      expect(window.electronAPI.getNewMakerWorktreeBranchPreference).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText('orca.workerProject.newWorktree'));
      fireEvent.click(screen.getByRole('button', {name: 'Create'}));
      expect(onCreate).toHaveBeenLastCalledWith({workingDir: directory, projectPath: '/repo', worktree: {sourceBranch: 'selected-branch'}});
    },
  );
  it.each(['remembered', 'local-origin-name', 'remote-default', 'missing', 'read-failed'])('uses actual default branch for another project: %s', async scenario => {
    window.electronAPI.getNewMakerWorktreeBranchPreference = vi.fn().mockImplementation(async () => {
      if (scenario === 'read-failed') throw new Error('old host');
      return { baseRepo: '/other', sourceBranch: scenario === 'remote-default' ? 'refs/remotes/origin/main' : scenario === 'local-origin-name' ? 'origin/main' : 'release', revision: 1 };
    });
    window.electronAPI.worktreeListBranches = vi.fn().mockResolvedValue({ branches: scenario === 'missing' ? ['main'] : ['main', 'release', 'origin/main'], remoteDefaultBranch: 'refs/remotes/origin/main' });
    projectContext.mockImplementation(async (_id, dir) => dir ? { ...project, directory: '/other', baseRepo: '/other' } : context);
    const { result } = renderHook(() => useWorkerProjectSelection(true, 'lead', true));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(window.electronAPI.getNewMakerWorktreeBranchPreference).not.toHaveBeenCalled();
    act(() => result.current.select('/other'));
    await waitFor(() => expect(result.current.context?.selected.directory).toBe('/other'));
    const expected = scenario === 'remote-default' ? 'refs/remotes/origin/main' : scenario === 'remembered' ? 'release' : scenario === 'local-origin-name' ? 'origin/main' : project.branch;
    expect(result.current.branch).toBe(expected);
    act(() => result.current.setChecked(true));
    expect(result.current.fields.worktree?.sourceBranch).toBe(scenario === 'local-origin-name' ? 'refs/heads/origin/main' : expected);
    act(() => result.current.setSourceBranch('manual'));
    expect(result.current.fields.worktree?.sourceBranch).toBe('manual');
  });
  it('allows a Git project selected from a dialogue Lead and never probes a disabled remote form', async () => {
    projectContext.mockResolvedValue({...context, dialogue: true, selected: {...project, directory: '/other', baseRepo: '/other'}});
    const {result} = renderHook(() => useWorkerProjectSelection(true, 'lead', true));
    await waitFor(() => expect(result.current.canWorktree).toBe(true));
    projectContext.mockClear();
    renderHook(() => useWorkerProjectSelection(true, 'remote', false));
    expect(projectContext).not.toHaveBeenCalled();
  });
});

it('exports only the current owner local route for tool defaults', () => {
  (window as unknown as {electronAPI: unknown}).electronAPI = {workerPrefsOwnerScopeKey};
  onTestFinished(() => { delete (window as unknown as {electronAPI?: unknown}).electronAPI; });
  const route = { agent: 'pi', model: 'test-model', providerId: 'provider', agentDeviceId: null, effort: '', fast: false };
  localStorage.setItem('workerCreationPrefs', JSON.stringify({ lastAgent: 'pi', pi: route }));
  expect(readLocalWorkerCreationSelection('owner')).toBeNull();
  localStorage.setItem('workerCreationPrefs', JSON.stringify({ modelSelectionByHost: {
    [JSON.stringify(['owner', 'device'])]: route,
    [JSON.stringify(['other', 'local'])]: route,
  } }));
  expect(readLocalWorkerCreationSelection('owner')).toBeNull();
  localStorage.setItem('workerCreationPrefs', JSON.stringify({ modelSelectionByHost: { [JSON.stringify(['owner', 'local'])]: route } }));
  expect(readLocalWorkerCreationSelection('owner')).toEqual(route);
});

describe('controlled Lead Worker project selection', () => {
  const inherited = { directory: '/repo', baseRepo: '/repo', branch: 'main', headState: 'branch' as const, exists: true, dirty: false, isWorktree: false };
  const context: WorkerProjectContext = {
    recordedDirectory: '/repo', inherited, selected: inherited, dialogue: false,
    projects: [{ path: '/repo', name: 'repo', description: '/repo', missing: false },
      { path: '/other', name: 'other', description: '/other', missing: false }],
  };
  const projectContext = vi.fn();
  const localProjectContext = vi.fn();
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    if (channel === 'maker:worker:project-context') return projectContext(...args);
    if (channel === 'worktree:list-branches') return { branches: ['feature', 'main'], current: 'main' };
    if (channel === 'maker:orca:execution-devices') return { devices: [{ deviceId: 'work-pc', name: 'Work PC', supported: true }] };
    return undefined;
  });
  const props = { open: true, leadSessionId: 'lead-1', deviceId: 'host-b', onClose: vi.fn() };
  const enableHostProject = (value: boolean | undefined) => {
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [{ id: 'claude-opus-4-7' }], supportsOrcaWorkerPermissionMode: true,
      ...(value !== undefined ? { supportsOrcaWorkerProject: value } : {}),
    };
  };
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    mocks.sidebarWindow = false;
    mocks.capabilitiesLoading = false;
    mocks.capabilitiesError = null;
    mocks.modelsByAgent.codex = [model('codex/gpt-5.5')];
    mocks.capabilitiesByAgent.codex = { availableModels: [{ id: 'codex/gpt-5.5' }] };
    mocks.localProviders = [];
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [model('codex/gpt-5.5')] } }];
    mocks.remoteUnsupported = false;
    mocks.linkedDevices = [{ deviceId: 'host-b', name: 'Host B', platform: 'darwin' }];
    enableHostProject(true);
    invoke.mockClear();
    localProjectContext.mockReset();
    projectContext.mockReset().mockImplementation(async (_id, directory) =>
      directory ? { ...inherited, directory, baseRepo: directory, branch: 'feature' } : context);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey, deviceLink: { invoke }, localDb: { orcaWorkflows: { projectContext: localProjectContext } },
    };
  });
  afterEach(() => {
    cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    mocks.linkedDevices = []; mocks.sidebarWindow = false; mocks.capabilitiesLoading = false; mocks.capabilitiesError = null;
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });
  const projectTeamDraft: WorkerTeamDraft = {
    members: [{ id: 'reviewer', values: { ...createWorkerDraft(false), selectedRole: 'reviewer' } }],
    pinnedDevices: [],
    customRoles: [],
  };

  it.each([
    { name: 'remote', deviceId: 'host-b' },
    { name: 'local', deviceId: undefined },
  ])('reads the shared project context from the $name Lead when appending a team member', async ({ deviceId }) => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    localProjectContext.mockResolvedValue(context);
    const user = userEvent.setup();
    render(<CreateWorkerPopover {...props} deviceId={deviceId} forceInitialTeamMode
      onCreate={vi.fn()} appendTeam={{ id: 'append-project', existingMembers: [] }}
      teamEnable={{ leadName: 'Lead', editDraft: projectTeamDraft, onSubmit: vi.fn() }} />);
    await user.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect(await screen.findByRole('button', { name: 'orca.workerProject.label' })).toBeTruthy();
    if (deviceId) {
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:project-context'))
        .toEqual([[deviceId, 'maker:worker:project-context', ['lead-1']]]);
      expect(localProjectContext).not.toHaveBeenCalled();
    } else {
      expect(localProjectContext).toHaveBeenCalledExactlyOnceWith('lead-1');
      expect(projectContext).not.toHaveBeenCalled();
    }
    expect(screen.getByRole('checkbox', { name: 'orca.workerProject.newWorktree' })).toBeTruthy();
  });

  it('shows the resolved worktree branch on the member card before any manual selection', async () => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    localProjectContext.mockResolvedValue(context);
    window.electronAPI.worktreeListBranches = vi.fn().mockResolvedValue({ branches: ['main', 'release'] });
    const onSubmit = vi.fn(() => true);
    const user = userEvent.setup();
    render(<CreateWorkerPopover {...props} deviceId={undefined} forceInitialTeamMode
      onCreate={vi.fn()} appendTeam={{ id: 'append-project', existingMembers: [] }}
      appendTeamLimits={{ activeCount: 0, hardLimit: 5 }}
      teamEnable={{ leadName: 'Lead', editDraft: projectTeamDraft, onSubmit }} />);

    const card = within(screen.getByTestId('worker-team-canvas'))
      .getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    await user.click(card);
    const createWorktree = await screen.findByRole('checkbox', { name: 'orca.workerProject.newWorktree' });
    await user.click(createWorktree);
    const branchButton = screen.getByRole('button', { name: 'newChat.branchChip.label' });
    expect(branchButton.textContent).toContain('main');
    expect(within(card).getByText('repo')).toBeTruthy();
    expect(within(card).getByTitle('main').textContent).toBe('· main');
    expect(window.electronAPI.worktreeListBranches).not.toHaveBeenCalled();

    await user.click(branchButton);
    await user.click(await screen.findByRole('option', { name: /release/ }));
    expect(within(card).getByTitle('release').textContent).toBe('· release');
    expect(within(card).queryByTitle('main')).toBeNull();
    const append = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
    await waitFor(() => expect(append.disabled).toBe(false));
    await user.click(append);
    expect(onSubmit).toHaveBeenCalledWith([
      expect.objectContaining({ form: expect.objectContaining({ worktree: { sourceBranch: 'release' } }) }),
    ], expect.anything(), expect.objectContaining({
      members: { reviewer: expect.objectContaining({ projectName: 'repo', worktreeBranch: 'release' }) },
    }));
  });

  it.each([true, false])('allows a third execution computer in an append only when the controller can read it (%s)', async (canRead) => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const leadSessionId = 'remote-append-lead';
    remoteProjectsStore.pinSessionOrigin('host-b', leadSessionId);
    mocks.controllerDevices = canRead ? [{ deviceId: 'work-pc', name: 'Work PC', platform: 'darwin', online: true }] : [];
    onTestFinished(() => {
      vi.unstubAllEnvs();
      mocks.controllerDevices = [];
      remoteProjectsStore.__resetPinnedOriginsForTest();
      __resetStickySessionOriginForTest();
      clearWorkerProjectionStore(leadSessionId);
    });
    const deviceInvoke = vi.fn(async (device: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:collaboration-settings:get') return { workerHardLimit: 5, workerSoftLimit: 3 };
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') return [];
      if (channel === 'local-db:recent-workdirs:list') return [{ path: '/work/repo', exists: true }];
      return invoke(device, channel, args);
    });
    window.electronAPI.deviceLink.invoke = deviceInvoke;
    const editDraft: WorkerTeamDraft = {
      ...projectTeamDraft,
      members: projectTeamDraft.members.map(member => ({
        ...member,
        values: { ...member.values, model: 'codex/gpt-5.5', executionDeviceId: 'work-pc' },
      })),
    };
    const onSubmit = vi.fn<NonNullable<CreateWorkerPopoverProps['teamEnable']>['onSubmit']>(() => true);
    const user = userEvent.setup();
    render(<CreateWorkerPopover {...props} leadSessionId={leadSessionId} executionDevicesEnabled
      forceInitialTeamMode onCreate={vi.fn()} appendTeam={{ id: 'execution-append', existingMembers: [] }}
      teamEnable={{ leadName: 'Lead', editDraft, onSubmit }} />);
    await user.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    await screen.findByRole('region', { name: 'Work PC' });
    expect(deviceInvoke).toHaveBeenCalledWith('host-b', 'maker:orca:execution-devices', []);
    const append = await screen.findByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers' });
    if (canRead) {
      await waitFor(() => expect(deviceInvoke).toHaveBeenCalledWith('work-pc', 'local-db:recent-workdirs:list', []));
      await waitFor(() => expect(append.disabled).toBe(false));
      await user.click(append);
      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0]![0]).toEqual([expect.objectContaining({
        form: expect.objectContaining({ executionDeviceId: 'work-pc' }),
      })]);
    } else {
      expect(append.disabled).toBe(true);
      expect(deviceInvoke.mock.calls.some(([device]) => device === 'work-pc')).toBe(false);
      await user.click(append);
      expect(onSubmit).not.toHaveBeenCalled();
    }
  });

  it('reads the draft Lead project when planning members for a new task', async () => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const statPath = vi.fn().mockResolvedValue({ kind: 'dir' });
    const worktreeDetectCwd = vi.fn().mockResolvedValue({
      isGitRepo: true, repoRoot: '/draft-repo', currentBranch: 'main', isInsideWorktree: false,
    });
    Object.assign(window.electronAPI, { fsBrowse: { statPath }, worktreeDetectCwd });
    const user = userEvent.setup();
    render(<CreateWorkerPopover open forceInitialTeamMode onClose={vi.fn()} onCreate={vi.fn()}
      teamEnable={{ leadName: 'Lead', editDraft: projectTeamDraft, onSubmit: vi.fn(),
        newTask: { leadProject: { workingDir: '/draft-repo', projects: [] } } }} />);
    await user.click(await screen.findByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect(await screen.findByRole('button', { name: 'orca.workerProject.label' })).toBeTruthy();
    expect(statPath).toHaveBeenCalledExactlyOnceWith('/draft-repo');
    expect(worktreeDetectCwd).toHaveBeenCalledExactlyOnceWith({ cwd: '/draft-repo' });
    expect(localProjectContext).not.toHaveBeenCalled();
    expect(projectContext).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'missing', capability: undefined }, { name: 'false', capability: false },
    { name: 'malformed', capability: 'true' as unknown as boolean },
    { name: 'loading', capability: true, loading: true },
    { name: 'failed', capability: true, error: 'read failed' },
    { name: 'ssh', capability: true, sshRemote: true },
    { name: 'unresolved', capability: true, projectSelectionEnabled: false },
    { name: 'detached', capability: true, detached: true },
    { name: 'shared', capability: true, deviceId: sharedTaskHostPeer('shared', 'host-b') },
    { name: 'draft', capability: true, leadSessionId: undefined },
  ])('does not read or offer projects for $name', async scenario => {
    enableHostProject(scenario.capability);
    mocks.capabilitiesLoading = scenario.loading ?? false;
    mocks.capabilitiesError = scenario.error ?? null;
    mocks.sidebarWindow = scenario.detached ?? false;
    const onCreate = vi.fn();
    render(<CreateWorkerPopover {...props} {...scenario} onCreate={onCreate} />);
    expect(screen.queryByText('orca.workerProject.label')).toBeNull();
    expect(projectContext).not.toHaveBeenCalled();
    expect(localProjectContext).not.toHaveBeenCalled();
    if (['missing', 'false', 'malformed'].includes(scenario.name)) {
      const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
      expect(submit.disabled).toBe(false);
      fireEvent.click(submit);
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
      expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('projectPath');
      expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('worktree');
    }
  });
  it.each([undefined, false, 'true', true])('shows the independent dialogue only on a capable controlled Lead: %s', async capability => {
    mocks.capabilitiesByAgent['claude-code'] = {
      ...mocks.capabilitiesByAgent['claude-code']!,
      supportsOrcaWorkerDialogue: capability as boolean | undefined,
    };
    const onCreate = vi.fn();
    render(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    await openMoreSettings();
    const picker = await screen.findByRole('button', { name: 'orca.workerProject.current' });
    fireEvent.click(picker);
    const dialogue = screen.queryByRole('button', { name: 'newChat.folderPicker.dialogue' });
    if (capability === true) {
      expect(dialogue).toBeTruthy();
      fireEvent.click(dialogue!);
      await waitFor(() => expect(screen.getByText('orca.createWorker.remoteDirChatHint')).toBeTruthy());
      expect(screen.queryByText('orca.workerProject.newWorktree')).toBeNull();
    } else {
      expect(dialogue).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: /repo/ }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    const payload = onCreate.mock.calls[0]![0];
    if (capability === true) expect(payload).toMatchObject({ workerDialogue: true });
    else expect(payload).not.toHaveProperty('workerDialogue');
    for (const field of ['workingDir', 'projectPath', 'worktree']) expect(payload).not.toHaveProperty(field);
    expect(projectContext.mock.calls).toEqual([['lead-1']]);
  });
  it('clears independent dialogue intent when switching execution away and back', async () => {
    const { result, rerender } = renderHook(({ active }) =>
      useWorkerProjectSelection(true, 'lead-1', active, { deviceId: 'host-b', active }),
      { initialProps: { active: true } });
    await waitFor(() => expect(result.current.context).toBeTruthy());
    act(() => result.current.select('', 'dialogue'));
    expect(result.current.fields).toEqual({ workerDialogue: true });
    rerender({ active: false });
    expect(result.current.fields).toEqual({});
    rerender({ active: true });
    await waitFor(() => expect(result.current.context).toBeTruthy());
    expect(result.current.fields).toEqual({});
    expect(result.current.sameProject).toBe(true);
    expect(projectContext).toHaveBeenCalledTimes(1);
  });

  it('does not silently revert an explicit dialogue when the remote capability disappears', async () => {
    mocks.capabilitiesByAgent['claude-code'] = { ...mocks.capabilitiesByAgent['claude-code']!, supportsOrcaWorkerDialogue: true };
    const onCreate = vi.fn();
    const view = render(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    await openMoreSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'orca.workerProject.current' }));
    fireEvent.click(await screen.findByRole('button', { name: 'newChat.folderPicker.dialogue' }));
    await waitFor(() => expect(screen.getByText('orca.createWorker.remoteDirChatHint')).toBeTruthy());
    mocks.capabilitiesByAgent['claude-code'] = { ...mocks.capabilitiesByAgent['claude-code']!, supportsOrcaWorkerDialogue: false };
    view.rerender(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(true);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('reads one opening context, uses the selected B project and chooses a B branch without local reads', async () => {
    const onCreate = vi.fn();
    const view = render(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    await openMoreSettings();
    const current = await screen.findByRole('button', { name: 'orca.workerProject.current' });
    view.rerender(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    expect(projectContext.mock.calls).toEqual([['lead-1']]);
    fireEvent.click(current);
    fireEvent.click(await screen.findByText('other', { exact: true }));
    await screen.findByRole('button', { name: 'other' });
    expect(projectContext.mock.calls).toEqual([['lead-1'], ['lead-1', '/other']]);
    expect(screen.getByText('orca.workerProject.direct other feature')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'newChat.branchChip.label' }));
    fireEvent.click(await screen.findByRole('option', { name: 'main' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ workingDir: '/other', projectPath: '/other', worktree: { sourceBranch: 'main' } });
    expect(invoke).toHaveBeenCalledWith('host-b', 'worktree:list-branches', [{ baseRepo: '/other' }]);
    expect(localProjectContext).not.toHaveBeenCalled();
  });
  it.each([
    { hasDeviceName: true, expectedName: 'Host B' },
    { hasDeviceName: false, expectedName: 'orca.createWorker.leadComputer' },
  ])('re-probes a rejected directory once, names the Lead computer ($expectedName), and allows explicit default recovery', async ({ hasDeviceName, expectedName }) => {
    if (!hasDeviceName) mocks.linkedDevices = [];
    const toastError = vi.spyOn(toast, 'error').mockReturnValue('test-toast');
    onTestFinished(() => toastError.mockRestore());
    const onCreate = vi.fn().mockRejectedValueOnce(new Error(`[INVALID_PARAMS] ${ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable}`)).mockResolvedValue(undefined);
    render(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    await openMoreSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'orca.workerProject.current' }));
    fireEvent.click(await screen.findByText('other', { exact: true }));
    await screen.findByRole('button', { name: 'other' });
    projectContext.mockResolvedValueOnce({ ...inherited, directory: '/other', baseRepo: null, exists: false });
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    fireEvent.click(submit);
    await screen.findByText('orca.workerProject.missingDirectory');
    expect(toastError).toHaveBeenCalledExactlyOnceWith(`orca.createWorker.errors.dirRejected ${expectedName}`);
    expect(onCreate).toHaveBeenCalledOnce();
    expect(projectContext.mock.calls).toEqual([['lead-1'], ['lead-1', '/other'], ['lead-1', '/other']]);
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'orca.workerProject.useDefault' }));
    await screen.findByRole('button', { name: 'orca.workerProject.current' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    expect(onCreate.mock.calls[1]![0]).not.toHaveProperty('workingDir');
    expect(onCreate.mock.calls[1]![0]).not.toHaveProperty('projectPath');
    expect(projectContext).toHaveBeenCalledTimes(3);
  });
  it('reports a deleted worktree source branch without probing or retrying creation', async () => {
    const toastError = vi.spyOn(toast, 'error').mockReturnValue('test-toast');
    onTestFinished(() => toastError.mockRestore());
    const onCreate = vi.fn().mockRejectedValueOnce(new Error(`[INVALID_PARAMS] ${ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing}`));
    render(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    await openMoreSettings();
    await screen.findByRole('button', { name: 'orca.workerProject.current' });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledExactlyOnceWith('newChat.checkout.errors.missing'));
    expect(onCreate).toHaveBeenCalledOnce();
    expect(projectContext).toHaveBeenCalledExactlyOnceWith('lead-1');
    expect(screen.queryByText('orca.workerProject.missingDirectory')).toBeNull();
  });
  it('uses B’s fixed existing-directory browser without registering a project and resets fields when another execution device is selected', async () => {
    const onCreate = vi.fn();
    mocks.controllerDevices = [{ deviceId: 'work-pc', name: 'Work PC', platform: 'darwin', online: true }];
    onTestFinished(() => { mocks.controllerDevices = []; });
    mocks.directoryPath = '/browsed';
    render(<CreateWorkerPopover {...props} executionDevicesEnabled onCreate={onCreate} />);
    await openMoreSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'orca.workerProject.current' }));
    fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.browseProjectFolder' }));
    const browser = await screen.findByTestId('choose-worker-folder');
    expect(browser.dataset.device).toBe('host-b');
    expect(browser.dataset.existingOnly).toBe('true');
    fireEvent.click(browser);
    await screen.findByRole('button', { name: 'browsed' });
    expect(projectContext.mock.calls).toEqual([['lead-1'], ['lead-1', '/browsed']]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'orca.workerProject.newWorktree' }));
    fireEvent.click(screen.getByRole('button', { name: 'newChat.branchChip.label' }));
    fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
    const device = screen.getByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(device, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Work PC/ }));
    expect(screen.queryByRole('button', { name: 'orca.workerProject.current' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.keyDown(device, {key: 'ArrowDown'});
    fireEvent.click(await screen.findByRole('option', {name: 'orca.createWorker.leadComputer'}));
    await screen.findByRole('button', { name: 'orca.workerProject.current' });
    const worktree = screen.getByRole<HTMLInputElement>('checkbox', { name: 'orca.workerProject.newWorktree' });
    expect(worktree.checked).toBe(false);
    fireEvent.click(worktree);
    expect(screen.getByRole('button', { name: 'newChat.branchChip.label' }).textContent).toContain('main');
    fireEvent.click(worktree);
    expect(projectContext.mock.calls).toEqual([['lead-1'], ['lead-1', '/browsed']]);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('projectPath');
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('worktree');
  });
  it('allows the remote default while loading without synthesizing project fields', async () => {
    const pending = Promise.withResolvers<WorkerProjectContext>();
    projectContext.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useWorkerProjectSelection(true, 'lead-1', true, { deviceId: 'host-b' }));
    expect(result.current.ready).toBe(true);
    expect(result.current.fields).toEqual({});
    await act(async () => pending.resolve({ ...context, selected: { ...context.selected, exists: false } }));
    expect(result.current.ready).toBe(false);
  });

  it('keeps an explicit remote directory blocked while loading and after failure', async () => {
    const pending = Promise.withResolvers<WorkerProjectContext['selected']>();
    const { result } = renderHook(() => useWorkerProjectSelection(true, 'lead-1', true, { deviceId: 'host-b' }));
    await waitFor(() => expect(result.current.context).toBeTruthy());
    projectContext.mockReturnValueOnce(pending.promise);
    act(() => result.current.select('/other'));
    expect(result.current.ready).toBe(false);
    await act(async () => pending.reject(new Error('offline')));
    expect(result.current.failed).toBe(true);
    expect(result.current.ready).toBe(false);
    expect(result.current.fields).toEqual({});
  });

  it('shares a failed Lead project read across single and team modes until an explicit retry', async () => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    projectContext.mockRejectedValueOnce(new Error('offline'));
    render(<CreateWorkerPopover {...props} onCreate={vi.fn()}
      appendTeam={{ id: 'retry-project', existingMembers: [] }}
      appendTeamLimits={{ activeCount: 0, hardLimit: 5 }}
      teamEnable={{ leadName: 'Lead', onSubmit: vi.fn() }} />);
    await screen.findByText('orca.workerProject.fallbackDefault');
    fireEvent.click(screen.getByRole('radio', { name: 'orca.teamMode.team' }));
    const canvas = within(await screen.findByTestId('worker-team-canvas'));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    const editor = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await editor.findByText('orca.workerProject.fallbackDefault');
    expect(projectContext.mock.calls).toEqual([['lead-1']]);

    fireEvent.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    await editor.findByText('orca.workerProject.fallbackDefault');

    const pending = Promise.withResolvers<WorkerProjectContext>();
    projectContext.mockReturnValueOnce(pending.promise);
    fireEvent.click(editor.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(projectContext).toHaveBeenCalledTimes(2));

    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.click(await editor.findByRole('button', { name: 'commonUi.retry' }));
    await act(async () => pending.resolve(context));
    await editor.findByRole('button', { name: 'orca.workerProject.label' });
    expect(projectContext.mock.calls).toEqual([['lead-1'], ['lead-1']]);
  });

  it('allows default creation when the initial remote context read fails', async () => {
    projectContext.mockRejectedValue(new Error('offline'));
    const onCreate = vi.fn();
    render(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    await screen.findByText('orca.workerProject.fallbackDefault');
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('worktree');
    expect(projectContext).toHaveBeenCalledOnce();
  });
  it('does not silently discard a selected project on a read or capability failure', async () => {
    const onCreate = vi.fn();
    projectContext.mockImplementation(async (_id, directory) => {
      if (directory) throw new Error('offline');
      return context;
    });
    const view = render(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    await openMoreSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'orca.workerProject.current' }));
    fireEvent.click(await screen.findByText('other', { exact: true }));
    await screen.findByText('orca.workerProject.loadFailed');
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    enableHostProject(false);
    view.rerender(<CreateWorkerPopover {...props} onCreate={onCreate} />);
    expect(screen.queryByText('orca.workerProject.label')).toBeNull();
    expect(screen.getByText('orca.workerProject.remoteUnsupported')).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'orca.workerProject.useDefault' }));
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('workingDir');
    expect(onCreate.mock.calls[0]![0]).not.toHaveProperty('projectPath');
  });
  it('re-reads the selected project after host capability returns instead of replacing it with the default', async () => {
    const { result, rerender } = renderHook(({ enabled }) => useWorkerProjectSelection(true, 'lead-1', enabled, { deviceId: 'host-b', active: true }), { initialProps: { enabled: true } });
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.select('/other'));
    await waitFor(() => expect(result.current.fields.workingDir).toBe('/other'));
    rerender({ enabled: false });
    expect(result.current.fields).toEqual({});
    expect(result.current.explicitSelection).toBe(true);
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.fields.workingDir).toBe('/other'));
    expect(projectContext.mock.calls).toEqual([['lead-1'], ['lead-1', '/other'], ['lead-1'], ['lead-1', '/other']]);
  });
  it('does not retry the directory probe when the post-rejection read itself fails', async () => {
    const { result } = renderHook(() => useWorkerProjectSelection(true, 'lead-1', true, { deviceId: 'host-b' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.select('/other'));
    await waitFor(() => expect(result.current.fields.workingDir).toBe('/other'));
    projectContext.mockRejectedValueOnce(new Error('offline'));
    await act(async () => result.current.refreshRejectedDirectory());
    expect(result.current.failed).toBe(true);
    expect(result.current.ready).toBe(false);
    expect(projectContext.mock.calls).toEqual([['lead-1'], ['lead-1', '/other'], ['lead-1', '/other']]);
  });
  it('does not apply a post-rejection directory probe to a different Lead', async () => {
    const { result, rerender } = renderHook(({ deviceId }) => useWorkerProjectSelection(true, 'lead-1', true, { deviceId }), { initialProps: { deviceId: 'host-b' } });
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.select('/other'));
    await waitFor(() => expect(result.current.fields.workingDir).toBe('/other'));
    let resolve!: (value: WorkerProjectContext['selected']) => void;
    projectContext.mockReturnValueOnce(new Promise<WorkerProjectContext['selected']>(done => { resolve = done; }));
    let pending!: Promise<void>;
    act(() => { pending = result.current.refreshRejectedDirectory(); });
    rerender({ deviceId: 'host-c' });
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => { resolve({ ...inherited, directory: '/other', baseRepo: null, exists: false }); await pending; });
    expect(result.current.fields).toEqual({});
    expect(result.current.context?.selected.exists).toBe(true);
    expect(projectContext.mock.calls).toEqual([['lead-1'], ['lead-1', '/other'], ['lead-1', '/other'], ['lead-1']]);
  });
  it('ignores late context and selection replies after changing the controlled Lead', async () => {
    let resolveOld!: (value: WorkerProjectContext['selected']) => void;
    const old = new Promise<WorkerProjectContext['selected']>(resolve => { resolveOld = resolve; });
    projectContext.mockImplementation(async (_id, directory) => directory ? old : context);
    const { result, rerender } = renderHook(({ deviceId }) => useWorkerProjectSelection(true, 'lead-1', true, { deviceId }), { initialProps: { deviceId: 'host-b' } });
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.select('/old'));
    rerender({ deviceId: 'host-c' });
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => resolveOld({ ...inherited, directory: '/old', baseRepo: '/old' }));
    expect(result.current.fields).toEqual({});
    expect(invoke).toHaveBeenCalledWith('host-c', 'maker:worker:project-context', ['lead-1']);
  });
});

describe('CreateWorkerPopover Lead default & full-route memory', () => {
  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = { workerPrefsOwnerScopeKey };
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    mocks.modelsByAgent.codex = [
      model('xai/grok-4.7'),
      { ...model('gpt-5.4'), newSessionDefault: ['codex'] } as ReturnType<typeof model>,
    ];
    mocks.modelsByAgent['claude-code'] = [model('claude-opus-5-5'), model('claude-sonnet-4-6')];
    mocks.capabilitiesByAgent.codex = { availableModels: mocks.modelsByAgent.codex };
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: mocks.modelsByAgent['claude-code'] };
    mocks.capabilitiesLoading = false;
    mocks.providersLoading = false;
    mocks.localProviders = [
      {
        id: 'anthropic',
        name: 'Anthropic',
        connected: true,
        agents: ['claude-code'],
        models: { 'claude-code': [model('claude-opus-5-5'), model('claude-sonnet-4-6')] },
      },
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [model('gpt-5.4')] },
      },
      {
        id: 'xai',
        name: 'xAI',
        connected: true,
        agents: ['codex'],
        models: { codex: [model('xai/grok-4.7')] },
      },
    ];
    mocks.remoteProviders = [];
    mocks.remoteUnsupported = false;
    mocks.hiddenModels = [];
    mocks.pluginEngines = null;
    mocks.pluginEnginesSettled = true;
    mocks.modelGroupsConfig = {
      routes: [
        {
          id: 'route-aesthetic',
          name: '顶级审美',
          strategy: 'priority',
          candidates: [{ agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-5' }],
        },
        {
          id: 'src:merged-dsh:dsh-pro',
          name: 'DSH Pro',
          strategy: 'priority',
          parent: { id: 'merged-dsh', name: 'DSH' },
          candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'dsh-pro' }],
        },
      ],
      sourceRoutes: [{ id: 'merged-dsh', name: 'DSH', sources: [{ providerId: 'acp-plugin:dsh-acp:dsh' }] }],
    };
    mocks.modelGroupsLoaded = true;
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('audit single: uses remote companion defaults even when the Worker role remembers a model on that computer', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const remembered = model('codex/gpt-5.5');
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [remembered] } }];
    writeWorkerCreationPrefs(rememberWorkerRoleSubmission(DEFAULT_WORKER_CREATION_PREFS, null, {
      role: 'reviewer', model: { scope: workerModelSelectionScope(null, 'dev-win'), selection: {
        agent: 'codex', model: remembered.id, agentDeviceId: null, providerId: 'openai', effort: 'high', fast: false,
      } },
    }));
    onTestFinished(() => setRemoteBotsSnapshot([]));
    setRemoteBotsSnapshot([
      {
        id: 'bot_win_qa',
        deviceId: 'dev-win',
        deviceName: 'Win Studio',
        name: 'Win 测试搭子',
        avatar: '🧪',
        avatarColor: '#2563eb',
        description: '负责 Windows 测试',
        preview: '',
        activityAt: 1,
        sessionId: 's_win',
        online: true,
        followingSessionIds: [],
      },
      {
        id: 'bot_old_pc',
        deviceId: 'dev-old',
        deviceName: 'Old PC',
        name: '旧机搭子',
        avatar: '🖥️',
        avatarColor: '#64748b',
        description: '',
        preview: '',
        activityAt: 1,
        sessionId: 's_old',
        online: true,
        followingSessionIds: [],
      },
    ]);
    const prevElectronApi = window.electronAPI;
    onTestFinished(() => {
      window.electronAPI = prevElectronApi;
    });
    window.electronAPI = {
      ...(prevElectronApi ?? {}),
      localDb: {
        ...(prevElectronApi?.localDb ?? {}),
        orcaWorkflows: {
          ...(prevElectronApi?.localDb?.orcaWorkflows ?? {}),
          listExecutionDevices: vi.fn().mockResolvedValue({
            devices: [
              { deviceId: 'dev-win', name: 'Win Studio', platform: 'win32', supported: true, supportsCompanionWorker: true },
              { deviceId: 'dev-old', name: 'Old PC', platform: 'win32', supported: true },
            ],
          }),
        },
      },
    } as typeof window.electronAPI;
    const onCreate = vi.fn();
    render(
      <Tooltip.Provider>
        <CreateWorkerPopover
          open
          leadSessionId="local-lead"
          executionDevicesEnabled
          onClose={vi.fn()}
          onCreate={onCreate}
        />
      </Tooltip.Provider>,
    );

    const winChip = await screen.findByRole('radio', { name: /Win 测试搭子/ });
    const oldChip = screen.getByRole('radio', { name: /旧机搭子/ }) as HTMLButtonElement;
    expect(oldChip.disabled).toBe(true);
    expect(oldChip.textContent).toContain('orca.createWorker.companionNeedsUpdate');

    fireEvent.click(winChip);
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          botId: 'bot_win_qa',
          executionDeviceId: 'dev-win',
          executionDeviceName: 'Win Studio',
          model: '',
        }),
      );
    });
  });

  it('follows the Lead model (built-in, plugin engine, or custom route) when no Worker model was saved, ignoring stale legacy codex fallback', () => {
    writeWorkerCreationPrefs({
      ...DEFAULT_WORKER_CREATION_PREFS,
      lastAgent: 'codex',
      codex: { model: 'xai/grok-4.7', effort: 'high', fast: false, providerId: null },
      modelSelectionByHost: {},
    });

    const builtInView = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={vi.fn()}
        leadModel={{ agent: 'claude-code', model: 'claude-opus-5-5', effort: 'high', fast: false, providerId: 'anthropic' }}
      />,
    );
    expect(screen.getByTestId('model-selector').textContent).toBe('claude-opus-5-5');
    expect(screen.getByTestId('model-selector').dataset.vendor).toBe('cc');
    expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('anthropic');
    builtInView.unmount();

    const pluginView = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={vi.fn()}
        leadModel={{ agent: 'acp', model: 'dsh-pro', providerId: 'acp-plugin:dsh-acp:dsh' }}
      />,
    );
    expect(screen.getByTestId('model-selector').dataset.pluginEngineActive).toBe('acp-plugin:dsh-acp:dsh');
    expect(screen.getByTestId('model-selector').dataset.pluginEngineModel).toBe('dsh-pro');
    pluginView.unmount();

    const routeView = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={vi.fn()}
        leadModel={{ agent: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic', modelGroup: 'route-aesthetic' }}
      />,
    );
    expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('route-aesthetic');
    routeView.unmount();

    window.localStorage.clear();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    expect(screen.getByTestId('model-selector').textContent).toBe('gpt-5.4');
  });

  it.each(['engine removed', 'model removed'])('remembers a submitted plugin engine with merged source and blocks fallback: %s', async (removed) => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    const first = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{ agent: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }}
      />,
    );
    await user.click(screen.getByTestId('pick-plugin-engine-merged'));
    expect(screen.getByTestId('model-selector').dataset.pluginEngineActive).toBe('acp-plugin:dsh-acp:dsh');
    expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('src:merged-dsh:dsh-pro');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      agent: 'acp',
      providerId: 'acp-plugin:dsh-acp:dsh',
      model: 'dsh-pro',
      modelGroup: 'src:merged-dsh:dsh-pro',
    }));
    first.unmount();

    const second = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{ agent: 'claude-code', model: 'claude-sonnet-4-6', providerId: 'anthropic' }}
      />,
    );
    expect(screen.getByTestId('model-selector').dataset.pluginEngineActive).toBe('acp-plugin:dsh-acp:dsh');
    expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('src:merged-dsh:dsh-pro');
    second.unmount();

    mocks.pluginEngines = removed === 'engine removed' ? [] : [{
      key: 'dsh-acp:dsh', providerId: 'acp-plugin:dsh-acp:dsh', ghostId: 'dsh-acp', harnessId: 'dsh', name: 'DSH',
      availability: { state: 'available' }, models: [{ id: 'dsh-basic', displayName: 'DSH Basic' }],
      permissionModes: [{ id: 'ask' }], defaultPermissionMode: 'ask',
    }];
    const unavailable = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{ agent: 'claude-code', model: 'claude-sonnet-4-6', providerId: 'anthropic' }}
      />,
    );
    expect(screen.getByRole('status').textContent).toContain('orca.createWorker.savedModelUnavailable');
    expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(true);
    unavailable.unmount();

    window.localStorage.clear();
    writeWorkerCreationPrefs({
      ...DEFAULT_WORKER_CREATION_PREFS,
      lastAgent: 'codex',
      codex: { model: 'xai/grok-4.7', effort: 'high', fast: false, providerId: 'xai' },
      modelSelectionByHost: {},
    });
    render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{
          agent: 'acp',
          model: 'dsh-pro',
          providerId: 'acp-plugin:dsh-acp:dsh',
          modelGroup: 'src:merged-dsh:dsh-pro',
        }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('model-selector').dataset.pluginEngineActive).toBe('');
      expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('');
    });
    expect(screen.getByTestId('model-selector').textContent).toBe('gpt-5.4');
    expect(screen.queryByRole('status')).toBeNull();
  });

  describe('plugin engine with an empty model list', () => {
    const engineWith = (models: Array<{ id: string; displayName: string }>, extra: object = {}) => ({
      key: 'dsh-acp:dsh', providerId: 'acp-plugin:dsh-acp:dsh', ghostId: 'dsh-acp', harnessId: 'dsh', name: 'DSH',
      availability: { state: 'available' as const }, models,
      permissionModes: [{ id: 'ask' }, { id: 'default' }, { id: 'bypassPermissions' }], defaultPermissionMode: 'ask', ...extra,
    });
    const listed = [{ id: 'dsh-pro', displayName: 'DSH Pro' }];
    const panel = (onCreate = vi.fn(), leadModel?: { agent: 'acp'; model: string; providerId: string }) => (
      <CreateWorkerPopover open pluginEnginesEnabled onClose={vi.fn()} onCreate={onCreate} leadModel={leadModel} />
    );
    const selector = () => screen.getByTestId('model-selector').dataset;
    const submit = () => screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;

    it('shows and submits the engine default that Main admits after a picked model loses its list', async () => {
      const onCreate = vi.fn();
      const user = userEvent.setup();
      const view = render(panel(onCreate));
      await user.click(screen.getByTestId('pick-plugin-engine'));
      expect(selector().pluginEngineModel).toBe('dsh-pro');
      mocks.pluginEngines = [engineWith([])];
      view.rerender(panel(onCreate));
      expect(selector().pluginEngineModel).toBe('default');
      await user.click(submit());
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      const request = onCreate.mock.calls[0]![0] as { providerId: string; model: string };
      expect(admitDispatchedPluginEngineTarget(request, mocks.pluginEngines as never)).toMatchObject({ model: 'default', effort: '' });
    });

    it('returns to the picked model when the list comes back before submitting', async () => {
      const onCreate = vi.fn();
      const user = userEvent.setup();
      const view = render(panel(onCreate));
      await user.click(screen.getByTestId('pick-plugin-engine'));
      mocks.pluginEngines = [engineWith([])];
      view.rerender(panel(onCreate));
      mocks.pluginEngines = [engineWith(listed)];
      view.rerender(panel(onCreate));
      expect(selector().pluginEngineModel).toBe('dsh-pro');
      await user.click(submit());
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(onCreate.mock.calls[0]![0]).toMatchObject({ agent: 'acp', model: 'dsh-pro' });
    });

    it('does not offer a restricted engine default for a picked model', async () => {
      const onCreate = vi.fn();
      const user = userEvent.setup();
      const view = render(panel(onCreate));
      await user.click(screen.getByTestId('pick-plugin-engine'));
      mocks.pluginEngines = [engineWith([], { defaultModelAllowed: false })];
      view.rerender(panel(onCreate));
      expect(selector().pluginEngineActive).toBe('');
      expect(submit().disabled).toBe(true);
      expect(onCreate).not.toHaveBeenCalled();
    });

    it('keeps a remembered model unavailable instead of replacing it', async () => {
      const user = userEvent.setup();
      const onCreate = vi.fn();
      const first = render(panel(onCreate));
      await user.click(screen.getByTestId('pick-plugin-engine'));
      await user.click(submit());
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      first.unmount();
      mocks.pluginEngines = [engineWith([])];
      const view = render(panel(onCreate));
      expect(screen.getByRole('status').textContent).toContain('orca.createWorker.savedModelUnavailable');
      expect(submit().disabled).toBe(true);
      mocks.pluginEngines = [engineWith(listed)];
      view.rerender(panel(onCreate));
      expect(selector().pluginEngineModel).toBe('dsh-pro');
      expect(submit().disabled).toBe(false);
    });

    it('uses a built-in model when the Lead model cannot be followed', async () => {
      mocks.pluginEngines = [engineWith([])];
      const onCreate = vi.fn();
      const user = userEvent.setup();
      render(panel(onCreate, { agent: 'acp', model: 'dsh-pro', providerId: 'acp-plugin:dsh-acp:dsh' }));
      await waitFor(() => expect(selector().pluginEngineActive).toBe(''));
      await user.click(submit());
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(onCreate.mock.calls[0]![0]).toMatchObject({ agent: 'codex', model: 'gpt-5.4' });
    });

    it.each([
      { list: 'an empty list', models: [] },
      { list: 'other models only', models: [{ id: 'dsh-basic', displayName: 'DSH Basic' }] },
    ])('asks for a choice instead of switching provider when the Lead default is restricted with $list', async ({ models }) => {
      mocks.pluginEngines = [engineWith(models, { defaultModelAllowed: false })];
      const onCreate = vi.fn();
      const user = userEvent.setup();
      render(panel(onCreate, { agent: 'acp', model: 'default', providerId: 'acp-plugin:dsh-acp:dsh' }));
      await waitFor(() => expect(screen.getByRole('status').textContent).toContain('orca.createWorker.savedModelUnavailable'));
      expect(submit().disabled).toBe(true);
      await user.click(screen.getByTestId('pick-plugin-engine'));
      expect(submit().disabled).toBe(true);
      expect(onCreate).not.toHaveBeenCalled();
    });

    it('follows the Lead again when a restricted list arrives with its model', async () => {
      const onCreate = vi.fn();
      const user = userEvent.setup();
      const lead = (model: string) => ({ agent: 'acp' as const, model, providerId: 'acp-plugin:dsh-acp:dsh' });
      mocks.pluginEngines = [engineWith([], { defaultModelAllowed: false })];
      const view = render(panel(onCreate, lead('default')));
      expect(submit().disabled).toBe(true);
      mocks.pluginEngines = [engineWith(listed, { defaultModelAllowed: false })];
      view.rerender(panel(onCreate, lead('dsh-pro')));
      await waitFor(() => expect(selector().pluginEngineModel).toBe('dsh-pro'));
      expect(screen.queryByRole('status')).toBeNull();
      await user.click(submit());
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(onCreate.mock.calls[0]![0]).toMatchObject({ agent: 'acp', model: 'dsh-pro' });
    });

    it('stops following a Lead default that becomes restricted and accepts a manual choice', async () => {
      const onCreate = vi.fn();
      const user = userEvent.setup();
      const lead = { agent: 'acp' as const, model: 'default', providerId: 'acp-plugin:dsh-acp:dsh' };
      mocks.pluginEngines = [engineWith(listed)];
      const view = render(panel(onCreate, lead));
      await waitFor(() => expect(selector().pluginEngineModel).toBe('default'));
      mocks.pluginEngines = [engineWith(listed, { defaultModelAllowed: false })];
      view.rerender(panel(onCreate, lead));
      expect(submit().disabled).toBe(true);
      await user.click(screen.getByTestId('pick-plugin-engine'));
      expect(submit().disabled).toBe(false);
      await user.click(submit());
      await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
      expect(onCreate.mock.calls[0]![0]).toMatchObject({ agent: 'acp', model: 'dsh-pro' });
    });

    it('keeps a host-routed model that never appears in the engine list', () => {
      mocks.pluginEngines = [engineWith([], { hostModelRouting: { protocols: ['openai-responses'] } })];
      render(panel(vi.fn(), { agent: 'acp', model: 'grok-4.7', providerId: 'acp-plugin:dsh-acp:dsh@xai' }));
      expect(selector().pluginEngineModel).toBe('grok-4.7');
    });
  });

  it('marks speed as inherited only when the role and computer remembered it explicitly', () => {
    const selected = { ...createWorkerDraft(false), selectedRole: 'reviewer', modelSelectionChosen: true, fast: false };
    const modelOnly = rememberTeamRoleEdit(undefined, selected, 'local', 'model');
    expect(teamRoleDraftDefaults(modelOnly, 'reviewer', 'local', true)).toMatchObject({
      fast: false, teamRoleSources: ['model', 'effort'],
    });

    const explicitOff = rememberTeamRoleEdit(modelOnly, { ...selected, modelSettingsEdited: true }, 'local', 'fast');
    const nextModel = rememberTeamRoleEdit(explicitOff, { ...selected, model: 'replacement' }, 'local', 'model');
    const remoteModel = rememberTeamRoleEdit(nextModel, selected, 'remote', 'model');
    expect(teamRoleDraftDefaults(remoteModel, 'reviewer', 'local', true)).toMatchObject({
      model: 'replacement', fast: false, teamRoleSources: ['model', 'effort', 'fast'],
    });
    expect(teamRoleDraftDefaults(remoteModel, 'reviewer', 'remote', true).teamRoleSources).not.toContain('fast');

    const activeFast = rememberTeamRoleEdit(undefined, { ...selected, fast: true }, 'local', 'model');
    expect(teamRoleDraftDefaults(activeFast, 'reviewer', 'local', true)).toMatchObject({
      fast: true, teamRoleSources: ['model', 'effort', 'fast'],
    });
  });

  it('marks ultrafast model presets as inherited speed', () => {
    const selected = {
      ...createWorkerDraft(false), selectedRole: 'reviewer', modelSelectionChosen: true, fast: 'ultrafast' as const,
    };
    const memory = rememberTeamRoleEdit(undefined, selected, 'local', 'model');
    expect(teamRoleDraftDefaults(memory, 'reviewer', 'local', true)).toMatchObject({
      fast: 'ultrafast', teamRoleSources: ['model', 'effort', 'fast'],
    });
  });

  it('keeps provenance only for role settings still applied to the current draft', () => {
    const defaults = createWorkerDraft(false);
    const selected = { ...defaults, selectedRole: 'reviewer', modelSelectionChosen: true, effort: 'high' as const,
      permissionChosen: true, selectedWorkerPermissionMode: 'auto' as const };
    const models = rememberTeamRoleEdit(undefined, selected, 'local', 'model');
    const speeds = rememberTeamRoleEdit(models, { ...selected, modelSettingsEdited: true }, 'local', 'fast');
    const memory = rememberTeamRoleEdit(speeds, selected, 'local', 'permission');
    const inherited = { ...defaults, ...teamRoleDraftDefaults(memory, 'reviewer', 'local', true) };
    expect(inherited.teamRoleSources).toEqual(['model', 'effort', 'fast', 'permission']);
    expect(teamRoleDraftDefaults(memory, 'reviewer', 'remote', true).teamRoleSources).toEqual(['permission']);
    expect(teamRoleDraftDefaults(memory, 'tester', 'local', true).teamRoleSources).toBeUndefined();
    expect(reconcileTeamRoleSources(inherited, { ...inherited, executionDeviceId: 'remote' }).teamRoleSources).toEqual(['permission']);
    expect(reconcileTeamRoleSources(inherited, { ...inherited, selectedBotKey: 'local:bot' }).teamRoleSources).toBeUndefined();
    const fallback = reconcileTeamRoleSources(inherited, { ...inherited, effort: 'medium' });
    expect(fallback.teamRoleSources).toEqual(['model', 'fast', 'permission']);
    expect(reconcileTeamRoleSources(fallback, { ...fallback, model: 'replacement', fast: true }).teamRoleSources).toEqual(['permission']);
    expect(reconcileTeamRoleSources(inherited, { ...inherited, permissionChosen: false }).teamRoleSources).toEqual(['model', 'effort', 'fast']);
  });

  it('uses the saved team and role route effort for a member on the same computer', () => {
    const favorite = { role: 'reviewer', agent: 'codex' as const, providerId: 'openai',
      model: 'gpt-5.4', modelGroup: 'src:luna', effort: 'low' };
    const restored = restoreWorkerTeamFavoriteMember(favorite);
    expect(restored).toMatchObject({ modelGroup: 'src:luna', routeTaskEffort: 'low' });
    const edited = { ...restored, routeTaskEffort: 'medium', modelSettingsEdited: true as const };
    const roles = rememberTeamRoleEdit(undefined, edited, 'local', 'effort');
    const inherited = teamRoleDraftDefaults(roles, 'reviewer', 'local', true);
    expect(inherited).toMatchObject({ modelGroup: 'src:luna', model: 'gpt-5.4', routeTaskEffort: 'medium' });
    expect(teamRoleDraftDefaults(roles, 'reviewer', 'remote', true)).not.toHaveProperty('routeTaskEffort');
    const saved = snapshotWorkerTeamMember({ ...restored, ...inherited });
    expect(restoreWorkerTeamFavoriteMember(saved).routeTaskEffort).toBe('medium');
    const useDefault = snapshotWorkerTeamMember({ ...restored, routeTaskEffort: null });
    expect(useDefault).not.toHaveProperty('effort');
    expect(restoreWorkerTeamFavoriteMember(useDefault).routeTaskEffort).toBeNull();
  });

  it('sends the explicit merged-route effort even when its concrete fallback has a different default', async () => {
    mocks.modelGroupsConfig.routes.push({
      id: 'src:luna', name: 'Luna', strategy: 'priority', parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' }],
    });
    const onCreate = vi.fn();
    const props = { open: true, onClose: vi.fn(), onCreate };
    const user = userEvent.setup();
    const first = render(<CreateWorkerPopover {...props} />);
    await user.click(screen.getByTestId('pick-merged-luna'));
    expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('src:luna');
    await user.click(screen.getByTestId('edit-active-effort'));
    expect(screen.getByTestId('model-selector').dataset.effort).toBe('low');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      modelGroup: 'src:luna', model: 'gpt-5.4', providerId: 'openai', effort: 'high', routeTaskEffort: 'low',
    }));
    first.unmount();

    render(<CreateWorkerPopover {...props} />);
    expect(screen.getByTestId('model-selector').dataset.effort).toBe('low');
    await user.click(screen.getByTestId('pick-route-default'));
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenCalledTimes(2);
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      modelGroup: 'src:luna', effort: 'high', routeTaskEffort: null,
    }));
  });

  it('does not use the representative computer’s remembered effort when picking a route on this computer', async () => {
    const sourceDevice = { deviceId: 'route-source-pc', name: 'Route source' };
    const sourceMemory = agentDeviceModelMemoryAccessors(sourceDevice.deviceId);
    sourceMemory.setEffort('codex', 'sroute:auto:openai', 'gpt-5.4', 'high');
    onTestFinished(() => sourceMemory.clearEffort?.('codex', 'sroute:auto:openai', 'gpt-5.4'));
    expect(sourceMemory.getEffort('codex', 'sroute:auto:openai', 'gpt-5.4')).toBe('high');
    expect(getProviderModelEffort('codex', 'sroute:auto:openai', 'gpt-5.4')).toBeUndefined();
    mocks.modelGroupsConfig.routes.push({
      id: 'src:luna', name: 'Luna', strategy: 'priority', parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' }],
    });
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<CreateWorkerPopover open remoteAgentDevices={[sourceDevice]} onClose={vi.fn()} onCreate={onCreate} />);

    await user.click(screen.getByTestId('pick-merged-luna-with-remote-source'));
    expect(screen.getByTestId('model-selector').dataset.agentDevice).toBe(sourceDevice.deviceId);
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    expect(onCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      modelGroup: 'src:luna', routeTaskEffort: null,
    }));
  });

  it('shows the merged route on the worker model field only while the member carries that route', async () => {
    mocks.modelGroupsConfig.routes.push({
      id: 'src:luna', name: 'Luna', strategy: 'priority', parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' }],
    });
    const routing: ModelGroupsConfig = { routes: [{ id: 'src:luna', name: 'Luna', strategy: 'order', parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' }] }] };
    const field = () => screen.getByTestId('model-selector');
    const shownRoute = () => {
      const { modelGroup, memberPinned, currentProvider, agentDevice } = field().dataset;
      return resolveModelSelectorRoutingMode({
        modelGroups: {
          config: routing,
          active: modelGroup ? { type: 'route', id: modelGroup } : null,
          memberPinned: memberPinned === 'true', onSelect: vi.fn(), onAttach: vi.fn(),
        },
        hasUnifiedSelect: true, providersOverride: false, sshCatalog: false,
        currentProviderId: currentProvider, modelId: field().textContent ?? '', remoteAgentDeviceId: agentDevice || null,
      }).effectiveActive?.id ?? null;
    };
    const user = userEvent.setup();
    const first = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()} />);
    await user.click(screen.getByTestId('pick-merged-luna'));
    expect(field().dataset).toMatchObject({ modelGroup: 'src:luna', memberPinned: 'false' });
    expect(shownRoute()).toBe('src:luna');
    await user.click(screen.getByRole('button', { name: 'pick-openai-source' }));
    expect(field().dataset).toMatchObject({ modelGroup: '', memberPinned: 'true', currentProvider: 'openai' });
    expect(field().textContent).toBe('gpt-5.4');
    expect(shownRoute()).toBeNull();
    await user.click(screen.getByTestId('pick-merged-luna-with-remote-source'));
    expect(field().dataset).toMatchObject({ modelGroup: 'src:luna', memberPinned: 'false' });
    expect(shownRoute()).toBe('src:luna');
    await user.click(screen.getByTestId('pick-shared-codex'));
    expect(field().dataset).toMatchObject({ modelGroup: '', memberPinned: 'true' });
    expect(shownRoute()).toBeNull();
    await user.click(screen.getByTestId('pick-codex-config'));
    expect(field().dataset).toMatchObject({ modelGroup: '', memberPinned: 'true' });
    expect(shownRoute()).toBeNull();
    first.unmount();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={vi.fn()}
      leadModel={{ agent: 'codex', model: 'gpt-5.4', providerId: 'openai', modelGroup: 'src:luna' }} />);
    await waitFor(() => expect(field().dataset).toMatchObject({ modelGroup: 'src:luna', memberPinned: 'false' }));
    expect(shownRoute()).toBe('src:luna');
  });

  it('submits an explicit effort from a merged route row without a remembered effort', async () => {
    mocks.modelGroupsConfig.routes.push({
      id: 'src:luna', name: 'Luna', strategy: 'priority', parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' }],
    });
    expect(getProviderModelEffort('codex', 'sroute:auto:openai', 'gpt-5.4')).toBeUndefined();
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    await user.click(screen.getByTestId('configure-merged-luna-low'));
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    expect(onCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      modelGroup: 'src:luna', routeTaskEffort: 'low',
    }));
  });

  it('discards an unsubmitted route effort when reopening on the same Lead route', async () => {
    const onCreate = vi.fn();
    const props = {
      onClose: vi.fn(), onCreate,
      leadModel: { agent: 'claude-code' as const, model: 'claude-sonnet-4-6', providerId: 'anthropic', modelGroup: 'route-aesthetic' },
    };
    const user = userEvent.setup();
    const view = render(<CreateWorkerPopover {...props} open />);
    expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('route-aesthetic');
    await user.click(screen.getByTestId('pick-route-low'));
    expect(screen.getByTestId('model-selector').dataset.effort).toBe('low');

    view.rerender(<CreateWorkerPopover {...props} open={false} />);
    view.rerender(<CreateWorkerPopover {...props} open />);
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    expect(onCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      modelGroup: 'route-aesthetic', routeTaskEffort: null,
    }));
  });

  it.each([
    { host: 'this computer', sshRemote: false, modelGroup: 'src:merged-anthropic' },
    { host: 'an SSH host', sshRemote: true, modelGroup: undefined },
  ])('creates a member that follows the Lead through its merged source route on $host', async ({ sshRemote, modelGroup }) => {
    mocks.modelGroupsConfig.routes.push({
      id: 'src:merged-anthropic', name: 'Anthropic', strategy: 'priority', parent: { id: 'merged-anthropic', name: 'Anthropic' },
      candidates: [{ agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-5' }],
    });
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<CreateWorkerPopover open sshRemote={sshRemote} onClose={vi.fn()} onCreate={onCreate}
      leadModel={{ agent: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic', modelGroup: 'src:merged-anthropic' }} />);
    await waitFor(() => expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe(modelGroup ?? ''));
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.lastCall?.[0]).toMatchObject({ agent: 'claude-code', model: 'claude-opus-5-5' });
    expect(onCreate.mock.lastCall?.[0]?.modelGroup).toBe(modelGroup);
  });
  it('keeps an explicit route effort through long-term memory and clears it when selecting a direct model', async () => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    const props = { open: true, onClose: vi.fn(), onCreate,
      leadModel: { agent: 'claude-code' as const, model: 'claude-opus-5-5', providerId: 'anthropic' } };
    const first = render(<CreateWorkerPopover {...props} />);
    await user.click(screen.getByTestId('pick-model-group'));
    await user.click(screen.getByTestId('pick-route-low'));
    expect(screen.getByTestId('model-selector').dataset.effort).toBe('low');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({ modelGroup: 'route-aesthetic', effort: 'high', routeTaskEffort: 'low' }));
    first.unmount();

    const restored = render(<CreateWorkerPopover {...props} />);
    expect(screen.getByTestId('model-selector').dataset.effort).toBe('low');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({ modelGroup: 'route-aesthetic', routeTaskEffort: 'low' }));
    restored.unmount();

    render(<CreateWorkerPopover {...props} />);
    await user.click(screen.getByTestId('pick-claude-model'));
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    expect(onCreate).toHaveBeenCalledTimes(3);
    expect(onCreate.mock.lastCall?.[0]).toMatchObject({ model: 'claude-sonnet-4-6', effort: 'high' });
    expect(onCreate.mock.lastCall?.[0]).not.toHaveProperty('routeTaskEffort');
    expect(onCreate.mock.lastCall?.[0]).not.toHaveProperty('modelGroup');
  });

  it('remembers a submitted custom smart route without polluting built-in slots, and handles deleted routes safely', async () => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    const first = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{ agent: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }}
      />,
    );
    await user.click(screen.getByTestId('pick-model-group'));
    expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('route-aesthetic');
    await user.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      modelGroup: 'route-aesthetic', routeTaskEffort: null,
    }));
    expect(readWorkerCreationPrefs().codex.model).toBe(DEFAULT_WORKER_CREATION_PREFS.codex.model);
    first.unmount();

    const second = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{ agent: 'claude-code', model: 'claude-sonnet-4-6', providerId: 'anthropic' }}
      />,
    );
    expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('route-aesthetic');
    second.unmount();

    mocks.modelGroupsConfig = { routes: [], sourceRoutes: [] };
    const unavailable = render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );
    expect(screen.getByRole('status').textContent).toContain('orca.createWorker.savedModelUnavailable');
    expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(true);
    unavailable.unmount();

    window.localStorage.clear();
    render(
      <CreateWorkerPopover
        open
        pluginEnginesEnabled
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{ agent: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic', modelGroup: 'route-deleted' }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('model-selector').dataset.modelGroup).toBe('');
    });
    expect(screen.getByTestId('model-selector').textContent).toBe('claude-opus-5-5');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('lists online remote companions, blocks outdated peers, and submits supported remote companion defaults', async () => {
    onTestFinished(() => setRemoteBotsSnapshot([]));
    setRemoteBotsSnapshot([
      {
        id: 'bot_win_qa',
        deviceId: 'dev-win',
        deviceName: 'Win Studio',
        name: 'Win 测试搭子',
        avatar: '🧪',
        avatarColor: '#2563eb',
        description: '负责 Windows 测试',
        preview: '',
        activityAt: 1,
        sessionId: 's_win',
        online: true,
        followingSessionIds: [],
      },
      {
        id: 'bot_old_pc',
        deviceId: 'dev-old',
        deviceName: 'Old PC',
        name: '旧机搭子',
        avatar: '🖥️',
        avatarColor: '#64748b',
        description: '',
        preview: '',
        activityAt: 1,
        sessionId: 's_old',
        online: true,
        followingSessionIds: [],
      },
    ]);
    const prevElectronApi = window.electronAPI;
    onTestFinished(() => {
      window.electronAPI = prevElectronApi;
    });
    window.electronAPI = {
      ...(prevElectronApi ?? {}),
      localDb: {
        ...(prevElectronApi?.localDb ?? {}),
        orcaWorkflows: {
          ...(prevElectronApi?.localDb?.orcaWorkflows ?? {}),
          getCollaborationSettings: async () => ({
            workerHardLimit: 5,
            remoteWorkerModel: { agent: 'codex', model: 'gpt-5.5', effort: 'low' },
          }),
          listWorkersByLeads: async () => ({ 'local-lead': [] }),
          listExecutionDevices: vi.fn().mockResolvedValue({
            devices: [
              { deviceId: 'dev-win', name: 'Win Studio', platform: 'win32', supported: true, supportsCompanionWorker: true },
              { deviceId: 'dev-old', name: 'Old PC', platform: 'win32', supported: true },
            ],
          }),
        },
      },
    } as typeof window.electronAPI;
    const onCreate = vi.fn();
    const single = render(
      <Tooltip.Provider>
        <CreateWorkerPopover
          open
          leadSessionId="local-lead"
          executionDevicesEnabled
          onClose={vi.fn()}
          onCreate={onCreate}
        />
      </Tooltip.Provider>,
    );

    const winChip = await screen.findByRole('radio', { name: /Win 测试搭子/ });
    const oldChip = screen.getByRole('radio', { name: /旧机搭子/ }) as HTMLButtonElement;
    expect(oldChip.disabled).toBe(true);
    expect(oldChip.textContent).toContain('orca.createWorker.companionNeedsUpdate');

    fireEvent.click(winChip);
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          botId: 'bot_win_qa',
          executionDeviceId: 'dev-win',
          executionDeviceName: 'Win Studio',
          model: '',
        }),
      );
    });
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.plainWorker' }));
    await waitFor(() => expect(screen.getByTestId('model-selector').dataset.effort).toBe('low'));
    expect(screen.getByTestId('model-selector').textContent).toContain('gpt-5.5');
    single.unmount();

    const owner = getDataOwnerGeneration().dataOwnerId;
    const remembered = model('gpt-5.4');
    mocks.remoteProviders = [{ id: 'openai', name: 'OpenAI', connected: true, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [remembered] } }];
    writeWorkerCreationPrefs(rememberWorkerRoleSubmission(readWorkerCreationPrefs(), owner, {
      role: 'reviewer', model: { scope: workerModelSelectionScope(owner, 'dev-win'), selection: {
        agent: 'codex', model: remembered.id, agentDeviceId: null, providerId: 'openai', effort: 'high', fast: false,
      } },
    }));
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const user = userEvent.setup();
    render(<CreateWorkerPopover open forceInitialTeamMode leadSessionId="local-lead" executionDevicesEnabled
      onClose={vi.fn()} onCreate={onCreate} teamEnable={{ leadName: 'Lead', onSubmit: vi.fn() }} />);
    const canvas = within(await screen.findByTestId('worker-team-canvas'));
    const oldComputer = await canvas.findByRole<HTMLButtonElement>('button', { name: /^Old PC / });
    await waitFor(() => expect(oldComputer.disabled).toBe(false));
    await user.click(oldComputer);
    const oldDevice = within(await screen.findByRole('dialog', { name: 'orca.teamView.addToComputer' }));
    expect(oldDevice.getByRole<HTMLButtonElement>('radio', { name: /旧机搭子/ }).disabled).toBe(true);
    expect(oldDevice.queryByRole('radio', { name: /Win 测试搭子/ })).toBeNull();
    await user.click(oldDevice.getByRole('button', { name: 'orca.teamView.closeAddMember' }));

    await user.click(canvas.getByRole('button', { name: /^Win Studio / }));
    const winDevice = within(await screen.findByRole('dialog', { name: 'orca.teamView.addToComputer' }));
    expect(winDevice.queryByRole('radio', { name: /旧机搭子/ })).toBeNull();
    await user.click(winDevice.getByRole('radio', { name: /Win 测试搭子/ }));
    expect(winDevice.getByText('负责 Windows 测试')).toBeTruthy();
    expect(winDevice.getByText(/orca.createWorker.remoteCompanionHint/)).toBeTruthy();
    await user.click(winDevice.getByRole('button', { name: 'orca.teamView.addMember' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    expect(settings.getByRole('radio', { name: /Win 测试搭子/, checked: true })).toBeTruthy();
    expect(settings.queryByRole('radio', { name: /旧机搭子/ })).toBeNull();
    await user.click(settings.getByRole('radio', { name: 'orca.createWorker.plainWorker' }));
    expect(settings.getByRole('button', { name: 'orca.teamView.changeRole' }).textContent).toBe('orca.createWorker.templates.reviewer.name');
    await waitFor(() => {
      const selector = settings.getByTestId('model-selector');
      expect(selector.firstChild?.textContent).toBe(remembered.id);
      expect(selector.dataset.effort).toBe('high');
    });
  });

  it('defers remote provider, capability, and plugin engine reads while closed until opened', () => {
    mocks.deviceProviderReads.length = 0;
    mocks.capabilityReads.length = 0;
    mocks.pluginEngineCalls.length = 0;

    const view = render(
      <Tooltip.Provider>
        <CreateWorkerPopover
          open={false}
          deviceId="remote-studio"
          leadSessionId="remote-lead"
          pluginEnginesEnabled
          onClose={vi.fn()}
          onCreate={vi.fn()}
        />
      </Tooltip.Provider>,
    );

    expect(mocks.deviceProviderReads.every((id) => id === undefined)).toBe(true);
    expect(mocks.capabilityReads.every((entry) => entry.deviceId === undefined)).toBe(true);
    expect(mocks.pluginEngineCalls.every((entry) => entry.enabled === false)).toBe(true);

    view.rerender(
      <Tooltip.Provider>
        <CreateWorkerPopover
          open
          deviceId="remote-studio"
          leadSessionId="remote-lead"
          pluginEnginesEnabled
          onClose={vi.fn()}
          onCreate={vi.fn()}
        />
      </Tooltip.Provider>,
    );

    expect(mocks.deviceProviderReads).toContain('remote-studio');
    expect(mocks.capabilityReads.some((entry) => entry.deviceId === 'remote-studio')).toBe(true);
    expect(mocks.pluginEngineCalls.some((entry) => entry.enabled && entry.hostDeviceId === 'remote-studio')).toBe(true);
  });

  it('cancels an emptied new-task team when navigating to providers from single mode', async () => {
    setDataOwnerGeneration('navigate-after-empty-team');
    const draftKey = 'new-task-navigate-providers';
    const scope = newTaskWorkerTeamDraftScope(getDataOwnerGeneration(), draftKey, null)!;
    const onCancel = vi.fn();
    const onClose = vi.fn();
    const editDraft: WorkerTeamDraft = {
      members: [{ id: 'dev', values: { ...createWorkerDraft(false), selectedRole: 'developer' } }],
      pinnedDevices: [],
      customRoles: [],
    };
    const user = userEvent.setup();
    render(
      <Tooltip.Provider>
        <CreateWorkerPopover
          open
          onClose={onClose}
          onCreate={vi.fn()}
          projectSelectionEnabled={false}
          teamEnable={{
            leadName: 'Lead',
            newTask: { draftKey, onCancel },
            editDraft,
            onSubmit: vi.fn(),
          }}
        />
      </Tooltip.Provider>,
    );

    const canvas = within(await screen.findByTestId('worker-team-canvas'));
    await user.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await user.click(settings.getByRole('button', { name: 'orca.teamView.removeMember' }));
    await user.click(screen.getByRole('radio', { name: 'orca.teamMode.single' }));
    expect(onCancel).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId('navigate-to-providers'));

    expect(onCancel).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(mocks.navigate).toHaveBeenCalledOnce();
    expect(readWorkerTeamDraftMemory(scope).draft).toBeUndefined();
    expect(readWorkerTeamDraftMemory(scope).confirmedDraft).toBeUndefined();
  });

  it('passes sshRemote from CreateWorkerPopover to WorkerTeamView so a local SSH Lead shows the SSH hint instead of remote-Lead hint', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    const getBoardSnapshot = vi.fn();
    const prevElectronApi = window.electronAPI;
    window.electronAPI = {
      ...prevElectronApi,
      orcaPeerCollab: {
        getSettings: vi.fn(async () => ({
          envMode: 'on',
          enabled: true,
          effectiveEnabled: true,
          isCustomized: true,
          defaults: { enabled: false },
        })),
        onBoardChanged: vi.fn(() => () => undefined),
        getBoardSnapshot,
      },
    } as unknown as typeof window.electronAPI;
    try {
      render(
        <Tooltip.Provider>
          <CreateWorkerPopover
            open
            sshRemote
            leadSessionId="lead-ssh-local"
            forceInitialTeamMode
            onClose={vi.fn()}
            onCreate={vi.fn()}
            appendTeam={{
              id: 'team-ssh-1',
              occupiedLabels: ['reviewer'],
              existingMembers: [
                {
                  id: 'w-1',
                  sessionId: 'sess-w1',
                  name: 'reviewer',
                  executionDeviceId: null,
                  isRemoteExecution: false,
                },
              ],
            }}
            teamEnable={{
              leadName: 'SSH Lead',
              onSubmit: vi.fn(() => true),
            }}
          />
        </Tooltip.Provider>,
      );

      expect(await screen.findByTestId('worker-team-peer-orchestration-ssh-hint')).toBeTruthy();
      expect(screen.queryByTestId('worker-team-peer-orchestration-remote-hint')).toBeNull();
      expect(screen.queryByTestId('worker-team-peer-orchestration-button')).toBeNull();
      expect(getBoardSnapshot).not.toHaveBeenCalled();
      expect(screen.getByTestId('worker-team-canvas')).toBeTruthy();
    } finally {
      window.electronAPI = prevElectronApi;
    }
  });
});
