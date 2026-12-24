import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { AgentKind } from '@cindy/model-providers/types';
import {
  isOrcaWorkerPrefsWindowUnavailable,
  isScopedPeer,
  parseOrcaWorkerPermissionPreference,
  type OrcaExecutionDeviceView,
  type OrcaWorkerPermissionPreference,
} from '@cindy/device-link';
import { classifySyncErrorCode } from '@/debug/syncErrorCode';
import type { MobileModelOption } from '@/session/agentCapabilities';
import {
  archiveOrcaWorker,
  buildOrcaEnableOptions,
  buildOrcaWorkerUpdatePatch,
  convergeOrcaWorkerModel,
  createOrcaWorker,
  describeOrcaError,
  dispatchOrcaWorkerTask,
  idleOrcaWorker,
  isOrcaAmbiguousTimeout,
  isOrcaDispatchOutcomeUnconfirmed,
  isOrcaSettingsDeterministicallyDenied,
  isOrcaUnsupportedError,
  parseOrcaExecutionDevices,
  narrowOrcaWorkerProvider,
  enableOrcaTeam,
  isOrcaCollabEligible,
  orcaAgentKindForSession,
  orcaCollabEntryHint,
  orcaWorkerAgentElsewhere,
  orcaWorkerFormFromPrefs,
  orcaWorkerDisplayName,
  orcaWorkerStatusLabel,
  readOrcaCollabEntryStatus,
  resolveOrcaDispatchSnapshotBeforeMs,
  updateOrcaWorker,
  type OrcaCollabEntryStatus,
  type OrcaTeamWorker,
  type OrcaWorkerAgentKind,
  type OrcaWorkerFormValue,
  type OrcaWorkerPermissionMode,
} from '@/session/orcaTeam';
import {
  isFullAccessLeadPermissionMode,
  normalizeOrcaWorkerLabel,
  normalizeOrcaWorkerRole,
  orcaWorkerTaskAfterRoleChange,
  parseOrcaCollaborationSettings,
  parseOrcaTeamWorkers,
  readOrcaTeamLeadSessionId,
  type OrcaCollaborationSettings,
} from '@cindy/maker-shared/orca-team';
import { subscribeRemoteOrcaWorkerChanged } from '@/device-link/DeviceLinkContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { canSubmitOrcaWorkerForm } from '@/session/ContextSheetCollabView';
import {
  BUILTIN_ORCA_ROLE_ENTRIES,
  listedOrcaRoles,
  orcaRoleDefaultTask,
  orcaRoleDisplayName,
  orcaRoleRememberMutation,
  parseOrcaHostMemory,
  resolveOrcaRoleInput,
  withRememberedOrcaRole,
  type OrcaWorkerRoleEntry,
} from '@/session/orcaWorkerRoles';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  buildAgentCapabilitiesCacheKey,
  getCachedAgentCapabilities,
  subscribeAgentCapabilities,
} from '@/session/agentCapabilitiesCache';
import { loadMobileAgentCapabilities } from '@/session/loadMobileAgentCapabilities';
import {
  defaultOrcaWorkerCreationPrefs,
  hasLoadedOrcaWorkerCreationPrefs,
  isMobileWorkerBuiltInSelection,
  isMobileWorkerModelGroupSelection,
  isMobileWorkerPluginEngineSelection,
  mergeOrcaWorkerChoice,
  readOrcaWorkerCreationPrefs,
  rememberOrcaWorkerChoice,
  type OrcaWorkerCreationPrefs,
  type OrcaWorkerModelSelection,
} from '@/session/orcaWorkerPrefs';
import {
  remoteSessionStore,
  resolveSessionWriteDevices,
  sessionMetaWriteGuard,
  sessionPendingWrites,
} from '@/session/remoteSessionStore';
import { writeGuardFields } from '@/session/swipeRowRegistry';
import { i18n } from '@/i18n';
import { useTranslation } from 'react-i18next';
import {
  buildDraftModelGroupQuickEffort,
  hostModelGroupRowEffort,
  useHostModelGroupPickerOptions,
  useHostModelGroupsState,
} from '@/session/hostModelGroups';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineEffort,
  isPluginEngineSessionKind,
  useControlledRemotePluginEngines,
  usePluginEngines,
  type MobilePluginEngineSelection,
} from '@/session/pluginEngines';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { MobileModelConfiguration } from '@/session/unifiedMobileModels';
import type { RemoteSession } from '@/session/types';
import { useOrcaWorkerDirectoryPicker } from './useOrcaWorkerDirectoryPicker';
import { confirmFullAccessChange } from './fullAccessConfirmation';

export type CollabSheetView =
  | 'collab'
  | 'collab-create'
  | 'collab-worker'
  | 'collab-dispatch'
  | 'collab-edit';

export interface OrcaWorkerEditDraft {
  role: string;
  customRoleMode: boolean;
  label: string;
  baseline: { role: string; label: string };
}

const ALL_AGENTS: readonly OrcaWorkerAgentKind[] = ['claude-code', 'codex', 'pi'];
const EMPTY_MODEL_OPTIONS: readonly MobileModelOption[] = [];

function seedOrcaModelsByAgent(
  deviceId: string,
): Partial<Record<OrcaWorkerAgentKind, readonly MobileModelOption[]>> {
  if (!deviceId) return {};
  const seeded: Partial<Record<OrcaWorkerAgentKind, readonly MobileModelOption[]>> = {};
  for (const agent of ALL_AGENTS) {
    const cached = getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, agent));
    if (cached) seeded[agent] = cached.availableModels;
  }
  return seeded;
}

export interface OrcaTeamSnapshot {
  workers: OrcaTeamWorker[];
  settings: OrcaCollaborationSettings | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_TEAM: OrcaTeamSnapshot = {
  workers: [],
  settings: null,
  loading: false,
  error: null,
};

function isWorkerArchivePending(worker: OrcaTeamWorker): boolean {
  return sessionPendingWrites.pendingFields(worker.sessionId).includes('status');
}

export function beginOptimisticWorkerArchive(
  workerSessionId: string,
  routeDeviceId: string | null,
): (ok: boolean) => void {
  const session = remoteSessionStore.getSessions().find((item) => item.id === workerSessionId) ?? null;
  const devices = resolveSessionWriteDevices(workerSessionId, session, routeDeviceId);
  const patch = { status: 'archived' } as const;
  const write = sessionMetaWriteGuard.begin(workerSessionId, writeGuardFields(patch));
  const releasePending = sessionPendingWrites.track(workerSessionId, ['status']);
  if (devices) remoteSessionStore.applySessionPatch(devices.shardId, workerSessionId, patch);
  return (ok) => {
    releasePending();
    if (!devices) return;
    const { shardId } = devices;
    if (ok) {
      remoteSessionStore.requestReseed(shardId);
      return;
    }
    if (write.isLatest() && session) {
      const shardName = remoteSessionStore.getSessions()
        .find((item) => item.deviceLinkDeviceId === shardId)?.deviceLinkDeviceName
        ?? session.deviceLinkDeviceName
        ?? shardId;
      remoteSessionStore.upsertDeviceSession(shardId, shardName, session);
    }
    remoteSessionStore.requestReseed(shardId);
  };
}

export function useOrcaTeam(params: {
  maker: MobileMakerTransport;
  deviceId: string | null;
  leadSessionId: string | null;
  includeSettings?: boolean;
  connectionEpoch?: number;
}): OrcaTeamSnapshot & {
  refresh(): Promise<void>;
  dropWorker(worker: OrcaTeamWorker): () => void;
} {
  const { maker, deviceId, leadSessionId, connectionEpoch, includeSettings = true } = params;
  const [snapshot, setSnapshot] = useState<OrcaTeamSnapshot>(EMPTY_TEAM);
  const generationRef = useRef(0);
  const makerRef = useRef(maker);
  makerRef.current = maker;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const teamKeyRef = useRef(`${deviceId ?? ''}\n${leadSessionId ?? ''}`);
  teamKeyRef.current = `${deviceId ?? ''}\n${leadSessionId ?? ''}`;
  const settingsScopeRef = useRef<{
    maker: MobileMakerTransport;
    deviceId: string | null;
    connectionEpoch: number | undefined;
  }>({ maker, deviceId, connectionEpoch });
  const deniedSettingsRef = useRef<{
    maker: MobileMakerTransport;
    deviceId: string | null;
    connectionEpoch: number | undefined;
  } | null>(null);
  const lastSettingsWarnTagRef = useRef<string | null>(null);
  const settingsClearSeqRef = useRef(0);
  if (
    settingsScopeRef.current.maker !== maker
    || settingsScopeRef.current.deviceId !== deviceId
    || settingsScopeRef.current.connectionEpoch !== connectionEpoch
  ) {
    settingsScopeRef.current = { maker, deviceId, connectionEpoch };
    deniedSettingsRef.current = null;
    lastSettingsWarnTagRef.current = null;
    settingsClearSeqRef.current += 1;
  }

  const refresh = useCallback(async () => {
    const generation = ++generationRef.current;
    const attemptMaker = settingsScopeRef.current.maker;
    const attemptDeviceId = settingsScopeRef.current.deviceId;
    if (!leadSessionId || isScopedPeer(attemptDeviceId)) {
      setSnapshot(EMPTY_TEAM);
      return;
    }
    setSnapshot((current) => ({ ...current, loading: true }));
    const attemptEpoch = settingsScopeRef.current.connectionEpoch;
    const attemptClearSeq = settingsClearSeqRef.current;
    const isSameSettingsScope = () =>
      settingsScopeRef.current.maker === attemptMaker
      && settingsScopeRef.current.deviceId === attemptDeviceId
      && settingsScopeRef.current.connectionEpoch === attemptEpoch;
    const settingsDenied = deniedSettingsRef.current !== null
      && deniedSettingsRef.current.maker === attemptMaker
      && deniedSettingsRef.current.deviceId === attemptDeviceId
      && deniedSettingsRef.current.connectionEpoch === attemptEpoch;
    const readSettings = () => attemptMaker.orca.getCollaborationSettings()
      .then((value) => {
        if (isSameSettingsScope()) {
          deniedSettingsRef.current = null;
          lastSettingsWarnTagRef.current = null;
          settingsClearSeqRef.current += 1;
        }
        return value;
      })
      .catch((error) => {
        if (isSameSettingsScope()) {
          const denied = isOrcaSettingsDeterministicallyDenied(error);
          const code = classifySyncErrorCode(error);
          const warnTag = `${denied ? 'denied' : 'transient'}:${code}`;
          if (denied && settingsClearSeqRef.current === attemptClearSeq) {
            deniedSettingsRef.current = {
              maker: attemptMaker,
              deviceId: attemptDeviceId,
              connectionEpoch: attemptEpoch,
            };
          }
          if (lastSettingsWarnTagRef.current !== warnTag) {
            lastSettingsWarnTagRef.current = warnTag;
            console.warn('[orca-collab] collaboration settings read failed', {
              source: 'team',
              code,
              denied,
            });
          }
        }
        return null;
      });
    try {
      const [workers, settings] = await Promise.all([
        attemptMaker.orca.listWorkers(leadSessionId),
        includeSettings && !settingsDenied ? readSettings() : null,
      ]);
      if (generation !== generationRef.current) return;
      setSnapshot((current) => ({
        workers: parseOrcaTeamWorkers(workers),
        settings: settings === null ? current.settings : parseOrcaCollaborationSettings(settings),
        loading: false,
        error: null,
      }));
    } catch (error) {
      if (generation !== generationRef.current) return;
      setSnapshot((current) => ({
        ...current,
        loading: false,
        error: describeOrcaError(error, 'session.collab.errors.loadFailed'),
      }));
    }
  }, [includeSettings, leadSessionId]);

  useEffect(() => {
    setSnapshot(EMPTY_TEAM);
    void refresh();
    return () => { generationRef.current += 1; };
  }, [deviceId, refresh]);

  const seenEpochRef = useRef(connectionEpoch);
  useEffect(() => {
    if (seenEpochRef.current === connectionEpoch) return;
    seenEpochRef.current = connectionEpoch;
    void refresh();
  }, [connectionEpoch, refresh]);

  useEffect(() => {
    if (!deviceId || !leadSessionId || isScopedPeer(deviceId)) return undefined;
    return subscribeRemoteOrcaWorkerChanged((pushDeviceId, pushLeadSessionId) => {
      if (pushDeviceId === deviceId && pushLeadSessionId === leadSessionId) void refresh();
    });
  }, [deviceId, leadSessionId, refresh]);

  const dropWorker = useCallback((worker: OrcaTeamWorker) => {
    const teamKey = teamKeyRef.current;
    const index = snapshotRef.current.workers.findIndex((item) => item.workerId === worker.workerId);
    setSnapshot((current) => (current.workers.some((item) => item.workerId === worker.workerId)
      ? { ...current, workers: current.workers.filter((item) => item.workerId !== worker.workerId) }
      : current));
    return () => {
      if (index < 0 || teamKeyRef.current !== teamKey) return;
      setSnapshot((current) => {
        if (current.workers.some((item) => item.workerId === worker.workerId)) return current;
        const workers = [...current.workers];
        workers.splice(Math.min(index, workers.length), 0, worker);
        return { ...current, workers };
      });
    };
  }, []);

  const workers = snapshot.workers.some(isWorkerArchivePending)
    ? snapshot.workers.filter((worker) => !isWorkerArchivePending(worker))
    : snapshot.workers;
  return { ...snapshot, workers, refresh, dropWorker };
}

export function useOrcaWorkerLeadSessionId(params: {
  maker: MobileMakerTransport;
  workerSessionId: string | null;
  connectionEpoch?: number;
}): string | null {
  const { maker, workerSessionId, connectionEpoch } = params;
  const [leadSessionId, setLeadSessionId] = useState<string | null>(null);
  const makerRef = useRef(maker);
  makerRef.current = maker;
  useEffect(() => {
    setLeadSessionId(null);
  }, [workerSessionId]);
  useEffect(() => {
    if (!workerSessionId) return undefined;
    let cancelled = false;
    makerRef.current.orca.getTeamByWorkerSession(workerSessionId)
      .then((team) => { if (!cancelled) setLeadSessionId(readOrcaTeamLeadSessionId(team)); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [workerSessionId, connectionEpoch]);
  return leadSessionId;
}


export interface OrcaWorkerLeadModelDefault {
  agent: OrcaWorkerFormValue['agent'];
  model: string;
  effort?: string | null;
  fast?: boolean | 'ultrafast';
  providerId?: string | null;
  modelGroup?: { id: string; name?: string; isSourceRoute?: boolean } | null;
}

function canFollowBuiltInLeadAgent(
  agent: OrcaWorkerAgentKind,
  hostAgents: readonly OrcaWorkerAgentKind[],
  leadAgentDeviceId: string | null,
): boolean {
  return !!leadAgentDeviceId || hostAgents.length === 0 || hostAgents.includes(agent);
}

export function orcaLeadModelDefaultFromSession(
  session: RemoteSession | null | undefined,
): OrcaWorkerLeadModelDefault | null {
  if (!session) return null;
  const agent: OrcaWorkerFormValue['agent'] =
    session.agentKind === 'codex' ? 'codex'
    : session.agentKind === 'pi' ? 'pi'
    : session.agentKind === 'acp' ? 'acp'
    : 'claude-code';
  const model = typeof session.model === 'string' ? session.model.trim() : '';
  const binding = session.modelGroupBinding;
  const modelGroup = binding?.selection?.type === 'route' && !binding.selection.deviceId && binding.selection.id.trim()
    ? {
        id: binding.selection.id.trim(),
        name: binding.routeName?.trim() || binding.selection.id.trim(),
        ...(binding.isSourceRoute ? { isSourceRoute: true } : {}),
      }
    : null;
  if (!model && !modelGroup) return null;
  return {
    agent,
    model,
    effort: typeof session.effort === 'string' && session.effort ? session.effort : null,
    fast: session.fastMode === 'ultrafast' ? 'ultrafast' : session.fastMode === true,
    providerId: typeof session.providerId === 'string' && session.providerId.trim() ? session.providerId.trim() : null,
    ...(modelGroup ? { modelGroup } : {}),
  };
}

export function useOrcaWorkerForm(params: {
  maker: MobileMakerTransport;
  executionDevicesEnabled?: boolean;
  executionMakerForDevice?: (deviceId: string) => MobileMakerTransport;
  prefsScope: string | null;
  taskHostDeviceId?: string | null;
  sshRemote?: boolean;
  active: boolean;
  setSheetOpen(open: boolean): void;
  connectionEpoch?: number;
  leadAgentDeviceId?: string | null;
  leadPermissionMode?: string | null;
  leadModel?: OrcaWorkerLeadModelDefault | null;
  agentLocationSelectable?: boolean;
  modelGroupSelectable?: boolean;
  leadHasWork?: boolean;
  screenFocused?: boolean;
}) {
  const { maker, prefsScope, active, setSheetOpen, connectionEpoch, taskHostDeviceId, sshRemote } = params;
  const { t } = useTranslation();
  const leadAgentDeviceIdRef = useRef(params.leadAgentDeviceId ?? null);
  leadAgentDeviceIdRef.current = params.leadAgentDeviceId ?? null;
  const leadModelRef = useRef(params.leadModel ?? null);
  leadModelRef.current = params.leadModel ?? null;
  const leadModelActiveRef = useRef(false);
  const agentLocationSelectableRef = useRef(params.agentLocationSelectable === true);
  const leadLocationSelectableRef = useRef(params.agentLocationSelectable === true);
  leadLocationSelectableRef.current = params.agentLocationSelectable === true;
  const modelGroupSelectableRef = useRef(params.modelGroupSelectable === true);
  modelGroupSelectableRef.current = params.modelGroupSelectable === true;
  const withLeadLocation = useCallback((value: OrcaWorkerFormValue): OrcaWorkerFormValue => {
    const lead = leadAgentDeviceIdRef.current;
    const selectable = leadLocationSelectableRef.current;
    return {
      ...value,
      ...(lead ? { model: null } : {}),
      agentDeviceId: selectable ? lead : undefined,
    };
  }, []);
  const [form, setForm] = useState<OrcaWorkerFormValue>(() => {
    const defaults = defaultOrcaWorkerCreationPrefs();
    return orcaWorkerFormFromPrefs(defaults, defaults.lastAgent);
  });
  const executionMaker = useMemo(() => form.executionDeviceId && params.executionMakerForDevice
    ? params.executionMakerForDevice(form.executionDeviceId)
    : maker, [form.executionDeviceId, maker, params.executionMakerForDevice]);
  const [executionDevices, setExecutionDevices] = useState<OrcaExecutionDeviceView[]>([]);
  const [remoteWorkerModel, setRemoteWorkerModel] = useState<OrcaCollaborationSettings['remoteWorkerModel']>();
  const beforeRemoteModel = useRef<Pick<OrcaWorkerFormValue,
    'agent' | 'model' | 'modelGroup' | 'modelSelectionExplicit' | 'agentDeviceId'> | undefined>(undefined);
  const workerAgentLocationSelectable = params.agentLocationSelectable === true
    && (!form.executionDeviceId || executionDevices.some(device => device.deviceId === form.executionDeviceId && device.supportsAgentDevice === true));
  agentLocationSelectableRef.current = workerAgentLocationSelectable;
  const [executionDevicesLoading, setExecutionDevicesLoading] = useState(false);
  const [executionDevicesError, setExecutionDevicesError] = useState<string | null>(null);
  const [customRoleMode, setCustomRoleMode] = useState(false);
  const customRoleModeRef = useRef(customRoleMode);
  customRoleModeRef.current = customRoleMode;
  const [rolesState, setRolesState] = useState<{
    source: MobileMakerTransport;
    entries: readonly OrcaWorkerRoleEntry[];
  } | null>(null);
  const roleEntries = rolesState?.source === maker ? rolesState.entries : null;
  const roleEntriesRef = useRef(roleEntries);
  roleEntriesRef.current = roleEntries;
  const rolesMakerRef = useRef(maker);
  rolesMakerRef.current = maker;
  const memoryHomeRef = useRef<
    | { source: MobileMakerTransport; home: 'host'; prefs: OrcaWorkerCreationPrefs }
    | { source: MobileMakerTransport; home: 'phone' }
    | null
  >(null);
  const memoryHome = useCallback(
    () => (memoryHomeRef.current?.source === rolesMakerRef.current ? memoryHomeRef.current : null),
    [],
  );
  const currentPrefs = useCallback((): OrcaWorkerCreationPrefs => {
    const home = memoryHome();
    if (home?.home === 'host') return home.prefs;
    return home?.home === 'phone' ? prefsRef.current : defaultOrcaWorkerCreationPrefs();
  }, [memoryHome]);
  const [agents, setAgents] = useState<readonly OrcaWorkerAgentKind[]>(ALL_AGENTS);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const executionDeviceId = form.executionDeviceId && params.executionMakerForDevice
    ? form.executionDeviceId
    : (taskHostDeviceId ?? '');
  const executionDeviceIdRef = useRef(executionDeviceId);
  executionDeviceIdRef.current = executionDeviceId;
  const [modelsByAgent, setModelsByAgent] = useState<Partial<Record<OrcaWorkerAgentKind, readonly MobileModelOption[]>>>(
    () => seedOrcaModelsByAgent(executionDeviceId),
  );
  const makerRef = useRef(executionMaker);
  makerRef.current = executionMaker;
  const formRef = useRef(form);
  formRef.current = form;
  const prefsRef = useRef<OrcaWorkerCreationPrefs>(defaultOrcaWorkerCreationPrefs());
  const prefsLoadedRef = useRef(false);
  const touchedRef = useRef(false);
  const agentChosenRef = useRef(false);
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const formEpochRef = useRef(0);
  const convergeGenRef = useRef(0);
  const permissionScope = useMemo(() => ({ maker, prefsScope, taskHostDeviceId, connectionEpoch }),
    [maker, prefsScope, taskHostDeviceId, connectionEpoch]);
  const currentPermissionScope = useRef(permissionScope);
  currentPermissionScope.current = permissionScope;
  const permissionFormActive = useRef(active);
  permissionFormActive.current = active;
  const permissionReadRevision = useRef(0);
  const [permissionPreference, setPermissionPreference] = useState<{
    scope: typeof permissionScope;
    value: OrcaWorkerPermissionPreference;
  } | null>(null);
  const [permissionChosen, setPermissionChosen] = useState(false);
  const [restoringPermission, setRestoringPermission] = useState(false);
  const resettingPermission = useRef(false);
  const permissionState = permissionPreference?.scope === permissionScope ? permissionPreference.value : null;
  const leadFullAccess = isFullAccessLeadPermissionMode(params.leadPermissionMode)
    && permissionState?.followsLeadPermissionDefault === true;
  const leadFullAccessRef = useRef(leadFullAccess);
  leadFullAccessRef.current = leadFullAccess;
  const displayedForm = useMemo(() => {
    if (permissionChosen) return form;
    if (leadFullAccess) {
      return {
        ...form,
        permissionMode: 'bypassPermissions' as const,
        followPermissionDefault: true,
      };
    }
    if (!permissionState) return form;
    const rememberedRoleMode = roleEntries?.find(entry => entry.role === form.role)?.permission;
    const override = permissionState.override;
    return {
      ...form,
      permissionMode: override === null ? permissionState.defaultMode : rememberedRoleMode ?? override,
      followPermissionDefault: override === null,
    };
  }, [form, leadFullAccess, permissionChosen, permissionState, roleEntries]);

  useEffect(() => {
    if (!active || sshRemote || !prefsScope || !maker.orca?.workerPermissionPreference) return;
    let mounted = true;
    const revision = permissionReadRevision.current;
    void maker.orca.workerPermissionPreference().then(raw => {
      const value = parseOrcaWorkerPermissionPreference(raw);
      if (!value || !mounted || currentPermissionScope.current !== permissionScope || permissionReadRevision.current !== revision) return;
      setPermissionPreference({ scope: permissionScope, value });
    }).catch(() => {});
    return () => { mounted = false; };
  }, [active, maker, permissionScope, prefsScope, sshRemote]);

  const hostRef = useRef(taskHostDeviceId);
  hostRef.current = taskHostDeviceId;
  const prefsScopeRef = useRef(prefsScope);
  prefsScopeRef.current = prefsScope;

  const leadMakerRef = useRef(maker);
  useEffect(() => {
    if (leadMakerRef.current !== maker || !params.executionDevicesEnabled) {
      const local = leadMakerRef.current === maker ? beforeRemoteModel.current : undefined;
      beforeRemoteModel.current = undefined;
      setRemoteWorkerModel(undefined);
      leadMakerRef.current = maker;
      setExecutionDevices([]);
      setExecutionDevicesError(null);
      setForm((current) => current.executionDeviceId
        ? { ...current, executionDeviceId: undefined, remoteDirMode: undefined, remoteDir: undefined,
          model: null, modelSelectionExplicit: false, ...local }
        : current);
    }
  }, [maker, params.executionDevicesEnabled]);
  const executionSettingsScopeRef = useRef<{
    maker: MobileMakerTransport;
    deviceId: string | null | undefined;
    connectionEpoch: number | undefined;
  }>({ maker, deviceId: taskHostDeviceId, connectionEpoch });
  const deniedExecutionSettingsRef = useRef<{
    maker: MobileMakerTransport;
    deviceId: string | null | undefined;
    connectionEpoch: number | undefined;
  } | null>(null);
  const lastExecutionSettingsWarnTagRef = useRef<string | null>(null);
  const executionSettingsClearSeqRef = useRef(0);
  if (
    executionSettingsScopeRef.current.maker !== maker
    || executionSettingsScopeRef.current.deviceId !== taskHostDeviceId
    || executionSettingsScopeRef.current.connectionEpoch !== connectionEpoch
  ) {
    executionSettingsScopeRef.current = { maker, deviceId: taskHostDeviceId, connectionEpoch };
    deniedExecutionSettingsRef.current = null;
    lastExecutionSettingsWarnTagRef.current = null;
    executionSettingsClearSeqRef.current += 1;
  }
  useEffect(() => {
    if (!active || !params.executionDevicesEnabled || isScopedPeer(taskHostDeviceId)) {
      setExecutionDevicesLoading(false);
      return undefined;
    }
    let cancelled = false;
    setExecutionDevicesLoading(true);
    setExecutionDevicesError(null);
    const attemptMaker = maker;
    const attemptDeviceId = taskHostDeviceId;
    const attemptEpoch = connectionEpoch;
    const attemptClearSeq = executionSettingsClearSeqRef.current;
    const isSameExecutionSettingsScope = () =>
      executionSettingsScopeRef.current.maker === attemptMaker
      && executionSettingsScopeRef.current.deviceId === attemptDeviceId
      && executionSettingsScopeRef.current.connectionEpoch === attemptEpoch;
    const settingsDenied = deniedExecutionSettingsRef.current !== null
      && deniedExecutionSettingsRef.current.maker === attemptMaker
      && deniedExecutionSettingsRef.current.deviceId === attemptDeviceId
      && deniedExecutionSettingsRef.current.connectionEpoch === attemptEpoch;
    const readSettings = () => Promise.resolve()
      .then(() => attemptMaker.orca.getCollaborationSettings?.())
      .then((value) => {
        if (isSameExecutionSettingsScope()) {
          deniedExecutionSettingsRef.current = null;
          lastExecutionSettingsWarnTagRef.current = null;
          executionSettingsClearSeqRef.current += 1;
        }
        return value;
      })
      .catch((error) => {
        if (isSameExecutionSettingsScope()) {
          const denied = isOrcaSettingsDeterministicallyDenied(error);
          const code = classifySyncErrorCode(error);
          const warnTag = `${denied ? 'denied' : 'transient'}:${code}`;
          if (denied && executionSettingsClearSeqRef.current === attemptClearSeq) {
            deniedExecutionSettingsRef.current = {
              maker: attemptMaker,
              deviceId: attemptDeviceId,
              connectionEpoch: attemptEpoch,
            };
          }
          if (lastExecutionSettingsWarnTagRef.current !== warnTag) {
            lastExecutionSettingsWarnTagRef.current = warnTag;
            console.warn('[orca-collab] collaboration settings read failed', {
              source: 'worker-form',
              code,
              denied,
            });
          }
        }
        return null;
      });
    void Promise.all([
      attemptMaker.orca.listExecutionDevices(),
      settingsDenied ? Promise.resolve(null) : readSettings(),
    ])
      .then(([value, settings]) => {
        if (cancelled) return;
        setRemoteWorkerModel(parseOrcaCollaborationSettings(settings).remoteWorkerModel);
        setExecutionDevices(parseOrcaExecutionDevices(value));
      })
      .catch((error) => {
        if (cancelled) return;
        setExecutionDevices([]);
        if (!isOrcaUnsupportedError(error)) {
          setExecutionDevicesError(describeOrcaError(error, 'session.collab.errors.loadExecutionDevices'));
        }
      })
      .finally(() => { if (!cancelled) setExecutionDevicesLoading(false); });
    return () => { cancelled = true; };
  }, [active, connectionEpoch, maker, params.executionDevicesEnabled, taskHostDeviceId]);

  useEffect(() => {
    formEpochRef.current += 1;
    convergeGenRef.current += 1;
    prefsLoadedRef.current = false;
    prefsRef.current = defaultOrcaWorkerCreationPrefs();
    memoryHomeRef.current = null;
    setRolesState(null);
    setForm(withLeadLocation(orcaWorkerFormFromPrefs(prefsRef.current, prefsRef.current.lastAgent)));
    if (!prefsScope) {
      prefsLoadedRef.current = true;
      return undefined;
    }
    let cancelled = false;
    const scope = prefsScope;
    void readOrcaWorkerCreationPrefs(scope).then((prefs) => {
      if (cancelled) return;
      prefsRef.current = prefs;
      prefsLoadedRef.current = hasLoadedOrcaWorkerCreationPrefs(scope);
    });
    return () => { cancelled = true; };
  }, [prefsScope, taskHostDeviceId, withLeadLocation]);


  const converge = useCallback((agent: OrcaWorkerAgentKind) => {
    const generation = ++convergeGenRef.current;
    const source = makerRef.current;
    const targetDeviceId = executionDeviceIdRef.current;
    const applyCapabilities = (capabilities: ReturnType<typeof normalizeMobileAgentCapabilities>) => {
      if (capabilities && makerRef.current === source) {
        setModelsByAgent((current) => ({ ...current, [agent]: capabilities.availableModels }));
      }
      if (generation !== convergeGenRef.current || makerRef.current !== source) return;
      setForm((current) => (current.agent === agent && !current.modelSelectionExplicit
        && !orcaWorkerAgentElsewhere(current, leadAgentDeviceIdRef.current)
        ? { ...current, model: convergeOrcaWorkerModel(current.model, capabilities) }
        : current));
    };
    loadMobileAgentCapabilities({
      deviceId: targetDeviceId,
      agentKind: agent,
      getCapabilities: () => source.getCapabilities(agent),
    })
      .then((capabilities) => applyCapabilities(capabilities))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!active || !executionDeviceId) return;
    const unsubs = ALL_AGENTS.map((agent) =>
      subscribeAgentCapabilities(executionDeviceId, agent, (next) => {
        if (!next || executionDeviceIdRef.current !== executionDeviceId) return;
        setModelsByAgent((current) =>
          current[agent] === next.availableModels ? current : { ...current, [agent]: next.availableModels },
        );
      }),
    );
    return () => {
      for (const off of unsubs) off();
    };
  }, [active, executionDeviceId]);

  const leadHasWorkRef = useRef(params.leadHasWork !== false);
  leadHasWorkRef.current = params.leadHasWork !== false;
  const defaultRoleTask = useCallback(
    (role: string, entries: readonly OrcaWorkerRoleEntry[]) => orcaRoleDefaultTask(role, entries, leadHasWorkRef.current),
    [],
  );

  const roleRouteApplies = useCallback((
    value: Pick<OrcaWorkerFormValue, 'executionDeviceId'>,
    entry: OrcaWorkerRoleEntry | undefined,
  ): boolean => {
    if (!entry || sshRemote || value.executionDeviceId) return false;
    if (entry.pluginEngine) {
      return !!taskHostDeviceId
        && (leadLocationSelectableRef.current || entry.pluginEngine.agentDeviceId === leadAgentDeviceIdRef.current);
    }
    if (entry.model) {
      return leadLocationSelectableRef.current || entry.model.agentDeviceId === leadAgentDeviceIdRef.current;
    }
    if (entry.modelGroup) {
      return modelGroupSelectableRef.current;
    }
    return false;
  }, [sshRemote, taskHostDeviceId]);

  const withRole = useCallback((
    value: OrcaWorkerFormValue,
    role: string | null,
    entries: readonly OrcaWorkerRoleEntry[],
    initialTask: string,
  ): OrcaWorkerFormValue => {
    if (role === null) return { ...value, role: '', initialTask };
    const entry = entries.find((item) => item.role === role);
    const next = {
      ...value,
      role,
      initialTask,
      ...(entry?.permission && !leadFullAccessRef.current ? { permissionMode: entry.permission } : {}),
    };
    if (!entry || !roleRouteApplies(next, entry)) return next;
    if (entry.pluginEngine) {
      const pe = entry.pluginEngine;
      return {
        ...next,
        agent: 'acp',
        modelSelectionExplicit: true,
        model: { id: pe.model, providerId: pe.providerId, effort: pe.effort ?? null, fast: false },
        modelGroup: pe.modelGroup && modelGroupSelectableRef.current
          ? { id: pe.modelGroup, name: pe.modelGroup }
          : undefined,
        agentDeviceId: leadLocationSelectableRef.current ? pe.agentDeviceId : undefined,
      };
    }
    if (entry.model) {
      const route = entry.model;
      return {
        ...next,
        agent: route.agent,
        modelSelectionExplicit: true,
        model: { id: route.model, providerId: route.providerId, effort: route.effort || null, fast: route.fast },
        modelGroup: route.modelGroup && modelGroupSelectableRef.current
          ? { id: route.modelGroup, name: route.modelGroup }
          : undefined,
        agentDeviceId: leadLocationSelectableRef.current ? route.agentDeviceId : undefined,
      };
    }
    if (entry.modelGroup) {
      return {
        ...next,
        agent: next.agent === 'acp' ? (agentsRef.current[0] ?? 'claude-code') : next.agent,
        model: null,
        modelSelectionExplicit: true,
        modelGroup: { id: entry.modelGroup, name: entry.modelGroup },
      };
    }
    return next;
  }, [roleRouteApplies]);

  const settleRoleRoute = useCallback((
    value: Pick<OrcaWorkerFormValue, 'executionDeviceId'>,
    role: string | null,
    entries: readonly OrcaWorkerRoleEntry[],
  ) => {
    if (role === null || !roleRouteApplies(value, entries.find((item) => item.role === role))) return;
    agentChosenRef.current = true;
    leadModelActiveRef.current = false;
    convergeGenRef.current += 1;
  }, [roleRouteApplies]);

  const applyPrefs = useCallback((prefs: OrcaWorkerCreationPrefs) => {
    const selection = !sshRemote && taskHostDeviceId ? prefs.modelSelectionByHost?.[taskHostDeviceId] : undefined;
    const available = agentsRef.current;
    const fallbackAgent = available.includes(prefs.lastAgent) ? prefs.lastAgent : available[0] ?? prefs.lastAgent;
    const entries = roleEntriesRef.current ?? BUILTIN_ORCA_ROLE_ENTRIES;
    const role = entries[0]?.role ?? null;
    setCustomRoleMode(role === null);
    let base: OrcaWorkerFormValue;
    leadModelActiveRef.current = false;
    const savedAgentDeviceId = (deviceId: string | null): string | null | undefined =>
      leadLocationSelectableRef.current
        ? deviceId
        : deviceId === leadAgentDeviceIdRef.current
          ? undefined
          : deviceId;
    if (selection && isMobileWorkerPluginEngineSelection(selection)) {
      agentChosenRef.current = true;
      base = {
        ...orcaWorkerFormFromPrefs(prefs, fallbackAgent),
        agent: 'acp',
        model: selection.model,
        modelGroup: selection.modelGroup && modelGroupSelectableRef.current
          ? { id: selection.modelGroup, name: selection.modelGroup }
          : undefined,
        modelSelectionExplicit: true,
        agentDeviceId: savedAgentDeviceId(selection.agentDeviceId),
      };
    } else if (selection && isMobileWorkerModelGroupSelection(selection) && modelGroupSelectableRef.current) {
      agentChosenRef.current = true;
      base = {
        ...orcaWorkerFormFromPrefs(prefs, fallbackAgent),
        model: null,
        modelGroup: { id: selection.modelGroup, name: selection.modelGroup },
        modelSelectionExplicit: true,
      };
    } else if (selection && isMobileWorkerBuiltInSelection(selection)) {
      agentChosenRef.current = true;
      base = {
        ...orcaWorkerFormFromPrefs(prefs, selection.agent),
        agent: selection.agent,
        agentDeviceId: savedAgentDeviceId(selection.agentDeviceId),
        model: selection.model,
        modelGroup: selection.modelGroup && modelGroupSelectableRef.current
          ? { id: selection.modelGroup, name: selection.modelGroup }
          : undefined,
        modelSelectionExplicit: true,
      };
    } else if (leadModelRef.current) {
      const lead = leadModelRef.current;
      const leadLocation = leadAgentDeviceIdRef.current;
      agentChosenRef.current = false;
      if (lead.modelGroup && !lead.modelGroup.isSourceRoute && !sshRemote && modelGroupSelectableRef.current) {
        leadModelActiveRef.current = true;
        base = {
          ...withLeadLocation(orcaWorkerFormFromPrefs(prefs, fallbackAgent)),
          model: null,
          modelGroup: { id: lead.modelGroup.id, name: lead.modelGroup.name ?? lead.modelGroup.id },
          modelSelectionExplicit: false,
        };
      } else if (lead.agent === 'acp' && !sshRemote && !!taskHostDeviceId && lead.providerId && lead.model) {
        leadModelActiveRef.current = true;
        base = {
          ...orcaWorkerFormFromPrefs(prefs, fallbackAgent),
          agent: 'acp',
          model: { id: lead.model, providerId: lead.providerId, effort: lead.effort ?? null, fast: false },
          modelGroup: lead.modelGroup?.isSourceRoute && !sshRemote && modelGroupSelectableRef.current
            ? { id: lead.modelGroup.id, name: lead.modelGroup.name ?? lead.modelGroup.id }
            : undefined,
          modelSelectionExplicit: false,
          agentDeviceId: leadLocationSelectableRef.current ? leadLocation : undefined,
        };
      } else if (lead.agent !== 'acp' && lead.model && canFollowBuiltInLeadAgent(lead.agent, available, leadLocation)) {
        leadModelActiveRef.current = true;
        base = {
          ...orcaWorkerFormFromPrefs(prefs, lead.agent),
          agent: lead.agent,
          model: {
            id: lead.model,
            providerId: lead.providerId ?? null,
            effort: lead.effort ?? null,
            fast: lead.fast ?? false,
          },
          modelGroup: lead.modelGroup?.isSourceRoute && !sshRemote && modelGroupSelectableRef.current
            ? { id: lead.modelGroup.id, name: lead.modelGroup.name ?? lead.modelGroup.id }
            : undefined,
          modelSelectionExplicit: false,
          agentDeviceId: leadLocationSelectableRef.current ? leadLocation : undefined,
        };
      } else {
        base = withLeadLocation(orcaWorkerFormFromPrefs(prefs, fallbackAgent));
      }
    } else {
      agentChosenRef.current = false;
      base = withLeadLocation(orcaWorkerFormFromPrefs(prefs, fallbackAgent));
    }
    settleRoleRoute({}, role, entries);
    const nextForm = withRole(base, role, entries, role === null ? '' : defaultRoleTask(role, entries));
    setForm(nextForm);
    if (nextForm.agent !== 'acp' && !(nextForm.modelGroup && !nextForm.model)) {
      converge(nextForm.agent);
    }
  }, [converge, defaultRoleTask, settleRoleRoute, sshRemote, taskHostDeviceId, withLeadLocation, withRole]);

  const applyPhonePrefs = useCallback((epoch: number) => {
    applyPrefs(prefsRef.current);
    if (prefsLoadedRef.current || !prefsScope) return;
    const scope = prefsScope;
    void readOrcaWorkerCreationPrefs(scope).then((prefs) => {
      if (prefsScopeRef.current !== scope || hostRef.current !== taskHostDeviceId) return;
      prefsRef.current = prefs;
      prefsLoadedRef.current = hasLoadedOrcaWorkerCreationPrefs(scope);
      if (epoch !== formEpochRef.current || touchedRef.current) return;
      applyPrefs(prefs);
    });
  }, [applyPrefs, prefsScope, taskHostDeviceId]);

  const loadRoles = useCallback((epoch: number) => {
    const source = maker;
    void Promise.resolve()
      .then(() => source.orca.getWorkerRoles())
      .then((value) => parseOrcaHostMemory(value, taskHostDeviceId))
      .then(({ entries, prefs }) => {
        if (rolesMakerRef.current !== source) return;
        const previous = memoryHome();
        const unchanged = previous?.home === 'host'
          && JSON.stringify([previous.prefs, roleEntriesRef.current]) === JSON.stringify([prefs, entries]);
        memoryHomeRef.current = { source, home: 'host', prefs };
        roleEntriesRef.current = entries;
        setRolesState({ source, entries });
        if (unchanged || epoch !== formEpochRef.current || touchedRef.current) return;
        applyPrefs(prefs);
      })
      .catch((error) => {
        if (rolesMakerRef.current !== source || !isOrcaUnsupportedError(error)) return;
        const known = memoryHome()?.home === 'phone';
        memoryHomeRef.current = { source, home: 'phone' };
        roleEntriesRef.current = null;
        setRolesState(null);
        if (known || epoch !== formEpochRef.current || touchedRef.current) return;
        applyPhonePrefs(epoch);
      });
  }, [applyPhonePrefs, applyPrefs, maker, memoryHome, taskHostDeviceId]);

  const rolesEpochRef = useRef(connectionEpoch);
  useEffect(() => {
    if (rolesEpochRef.current === connectionEpoch) return;
    rolesEpochRef.current = connectionEpoch;
    if (active) loadRoles(formEpochRef.current);
  }, [active, connectionEpoch, loadRoles]);

  const selectRole = useCallback((next: string | null) => {
    const adding = customRoleModeRef.current;
    if (next === null ? adding : !adding && next === formRef.current.role) return;
    touchedRef.current = true;
    const entries = roleEntriesRef.current ?? BUILTIN_ORCA_ROLE_ENTRIES;
    if (!leadFullAccessRef.current && entries.some(entry => entry.role === next && entry.permission)) setPermissionChosen(true);
    const previousDefault = adding ? '' : defaultRoleTask(formRef.current.role, entries);
    const nextDefault = next === null ? '' : defaultRoleTask(next, entries);
    setCustomRoleMode(next === null);
    settleRoleRoute(formRef.current, next, entries);
    setForm((current) => withRole(
      current,
      next,
      entries,
      orcaWorkerTaskAfterRoleChange(current.initialTask, previousDefault, nextDefault),
    ));
  }, [defaultRoleTask, settleRoleRoute, withRole]);

  const removeRole = useCallback((role: string) => {
    if (!roleEntriesRef.current?.some((entry) => entry.role === role)) return;
    Alert.alert(
      i18n.t('session.collab.removeRoleConfirmTitle', { role: orcaRoleDisplayName(role) }),
      i18n.t('session.collab.removeRoleConfirmDesc'),
      [
        { text: i18n.t('session.collab.cancel'), style: 'cancel' },
        {
          text: i18n.t('session.collab.removeRoleConfirm'),
          onPress: () => {
            const current = roleEntriesRef.current;
            if (!current) return;
            const entries = current.filter((entry) => entry.role !== role);
            if (!customRoleModeRef.current && formRef.current.role === role) selectRole(entries[0]?.role ?? null);
            touchedRef.current = true;
            const source = rolesMakerRef.current;
            roleEntriesRef.current = entries;
            setRolesState({ source, entries });
            const epoch = formEpochRef.current;
            void Promise.resolve()
              .then(() => source.orca.applyWorkerRoles({ kind: 'forget', role }))
              .catch(() => { if (rolesMakerRef.current === source) loadRoles(epoch); });
          },
        },
      ],
    );
  }, [loadRoles, selectRole]);

  const rosterMakerRef = useRef(executionMaker);
  useEffect(() => {
    if (rosterMakerRef.current === executionMaker) return;
    rosterMakerRef.current = executionMaker;
    convergeGenRef.current += 1;
    agentsRef.current = ALL_AGENTS;
    setAgents(ALL_AGENTS);
    setModelsByAgent(seedOrcaModelsByAgent(executionDeviceId));
  }, [executionDeviceId, executionMaker]);

  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    makerRef.current.listAvailableAgents()
      .then((available) => {
        if (cancelled) return;
        const next = ALL_AGENTS.filter((agent) => available.includes(agent));
        if (next.length === 0) return;
        agentsRef.current = next;
        setAgents(next);
        if (
          formRef.current.modelSelectionExplicit
          || formRef.current.agent === 'acp'
          || (formRef.current.modelGroup && !formRef.current.model)
          || orcaWorkerAgentElsewhere(formRef.current, leadAgentDeviceIdRef.current)
        ) return;
        const current = formRef.current.agent;
        const remembered = currentPrefs().lastAgent;
        const wanted = !agentChosenRef.current && !leadModelActiveRef.current && next.includes(remembered)
          ? remembered
          : current;
        if (wanted === current && next.includes(current)) {
          converge(current);
          return;
        }
        const switched = next.includes(wanted) ? wanted : next[0]!;
        const agentPrefs = currentPrefs().agents[switched];
        setForm((value) => ({
          ...value,
          agent: switched,
          modelGroup: undefined,
          model: orcaWorkerAgentElsewhere(value)
            ? null
            : { id: agentPrefs.model, providerId: agentPrefs.providerId ?? null, effort: agentPrefs.effort, fast: agentPrefs.fast },
        }));
        converge(switched);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [active, connectionEpoch, converge, currentPrefs, executionMaker]);

  const restore = useCallback((value: OrcaWorkerFormValue) => {
    beforeRemoteModel.current = undefined;
    formEpochRef.current += 1;
    agentChosenRef.current = true;
    convergeGenRef.current += 1;
    touchedRef.current = true;
    setPermissionChosen(!value.followPermissionDefault);
    setCustomRoleMode(false);
    setForm(value);
    loadRoles(formEpochRef.current);
  }, [loadRoles]);

  const reset = useCallback(() => {
    beforeRemoteModel.current = undefined;
    const epoch = ++formEpochRef.current;
    touchedRef.current = false;
    setPermissionChosen(false);
    agentChosenRef.current = false;
    setCustomRoleMode(false);
    if (memoryHome()?.home === 'phone') applyPhonePrefs(epoch);
    else applyPrefs(currentPrefs());
    loadRoles(epoch);
  }, [applyPhonePrefs, applyPrefs, currentPrefs, loadRoles, memoryHome]);

  const changeAgent = useCallback((agent: OrcaWorkerAgentKind) => {
    if (formRef.current.agent === agent) return;
    touchedRef.current = true;
    agentChosenRef.current = true;
    leadModelActiveRef.current = false;
    const remembered = currentPrefs().agents[agent];
    setForm((current) => ({
      ...current,
      agent,
      modelGroup: undefined,
      modelSelectionExplicit: false,
      model: orcaWorkerAgentElsewhere(current)
        ? null
        : { id: remembered.model, providerId: remembered.providerId ?? null, effort: remembered.effort, fast: remembered.fast },
    }));
    converge(agent);
  }, [converge, currentPrefs]);

  const remember = useCallback((choice: OrcaWorkerFormValue) => {
    if (prefsScopeRef.current !== prefsScope || hostRef.current !== taskHostDeviceId) return;
    const hostCatalog = !sshRemote && !choice.executionDeviceId;
    const explicit = choice.modelSelectionExplicit === true;
    const fallbackBuiltInAgent: OrcaWorkerAgentKind =
      choice.agent === 'acp' ? currentPrefs().lastAgent : choice.agent;
    const agentDeviceId = choice.agentDeviceId === undefined ? leadAgentDeviceIdRef.current : choice.agentDeviceId;
    const isCustomModelGroup = choice.agent !== 'acp' && !!choice.modelGroup && !choice.model;
    const selection: OrcaWorkerModelSelection | null | undefined = !hostCatalog || !taskHostDeviceId
      ? undefined
      : choice.agent === 'acp'
        ? (explicit && choice.model?.providerId
            ? {
                agent: 'acp' as const,
                agentDeviceId,
                model: {
                  id: choice.model.id,
                  providerId: choice.model.providerId,
                  effort: choice.model.effort ?? null,
                  fast: false as const,
                },
                ...(choice.modelGroup ? { modelGroup: choice.modelGroup.id } : {}),
              }
            : undefined)
        : isCustomModelGroup
          ? (explicit && choice.modelGroup ? { kind: 'model-group' as const, modelGroup: choice.modelGroup.id } : undefined)
          : (explicit && choice.model
              ? {
                  agent: choice.agent,
                  agentDeviceId,
                  model: choice.model,
                  ...(choice.modelGroup ? { modelGroup: choice.modelGroup.id } : {}),
                }
              : null);
    const submitted = {
      ...choice,
      agent: fallbackBuiltInAgent,
      keepBuiltInPrefs: choice.agent === 'acp' || isCustomModelGroup || !!choice.model?.fromRemoteDefault,
      model: choice.agent === 'acp' || isCustomModelGroup || agentDeviceId !== null || choice.executionDeviceId
        ? null
        : choice.model,
      ...(hostCatalog && taskHostDeviceId && selection !== undefined ? { taskHostDeviceId, selection } : {}),
    };
    const rememberOnPhone = () => {
      prefsRef.current = mergeOrcaWorkerChoice(prefsRef.current, submitted);
      if (!prefsScope) return;
      const scope = prefsScope;
      void rememberOrcaWorkerChoice(scope, submitted).then((next) => {
        if (prefsScopeRef.current !== scope) return;
        prefsRef.current = next;
        prefsLoadedRef.current = hasLoadedOrcaWorkerCreationPrefs(scope);
      });
    };
    const home = memoryHome();
    if (home?.home === 'phone') {
      rememberOnPhone();
      return;
    }
    const role = choice.role.trim();
    if (!role) return;
    const mutation = orcaRoleRememberMutation({ ...choice, role }, {
      agentDeviceId,
      explicit,
      hostCatalog,
      fallbackEffort: currentPrefs().agents[fallbackBuiltInAgent].effort,
      fallbackAgent: fallbackBuiltInAgent,
    });
    const source = rolesMakerRef.current;
    if (home) {
      const merged = mergeOrcaWorkerChoice(home.prefs, submitted);
      if (choice.agent !== 'acp' && !isCustomModelGroup && submitted.model) {
        merged.agents[fallbackBuiltInAgent] = {
          ...merged.agents[fallbackBuiltInAgent],
          providerId: choice.model?.providerId ?? null,
        };
      }
      memoryHomeRef.current = { ...home, prefs: merged };
      const entries = withRememberedOrcaRole(roleEntriesRef.current ?? [], mutation);
      roleEntriesRef.current = entries;
      setRolesState({ source, entries });
    }
    void Promise.resolve().then(() => source.orca.applyWorkerRoles(mutation)).catch((error) => {
      if (!home && isOrcaUnsupportedError(error)) rememberOnPhone();
    });
  }, [currentPrefs, memoryHome, prefsScope, sshRemote, taskHostDeviceId]);

  const patch = useCallback((next: Partial<OrcaWorkerFormValue>) => {
    touchedRef.current = true;
    if ('executionDeviceId' in next && next.executionDeviceId !== formRef.current.executionDeviceId) {
      convergeGenRef.current += 1;
      const preset = next.executionDeviceId ? remoteWorkerModel : undefined;
      if (!formRef.current.executionDeviceId) {
        const { agent, model, modelGroup, modelSelectionExplicit, agentDeviceId } = formRef.current;
        beforeRemoteModel.current = preset ? { agent, model, modelGroup, modelSelectionExplicit, agentDeviceId } : undefined;
      }
      const local = next.executionDeviceId ? undefined : beforeRemoteModel.current;
      if (!next.executionDeviceId) beforeRemoteModel.current = undefined;
      setForm((current) => ({
        ...current,
        ...next,
        agent: preset?.agent ?? (current.model?.fromRemoteDefault ? currentPrefs().lastAgent
          : next.executionDeviceId && current.agent === 'acp' ? (agentsRef.current[0] ?? 'claude-code') : current.agent),
        model: preset ? {
          id: preset.model, effort: preset.effort ?? null, fast: false,
          providerId: preset.providerId ?? null, fromRemoteDefault: true,
        } : null,
        modelGroup: undefined,
        modelSelectionExplicit: !!preset,
        remoteDirMode: 'dialogue',
        remoteDir: '',
        agentDeviceId: next.executionDeviceId
          ? executionDevices.some(device => device.deviceId === next.executionDeviceId && device.supportsAgentDevice === true) ? null : undefined
          : params.agentLocationSelectable ? leadAgentDeviceIdRef.current : undefined,
        ...local,
      }));
    } else {
      setForm((current) => ({ ...current, ...next,
        ...('agentDeviceId' in next && !agentLocationSelectableRef.current ? { agentDeviceId: undefined } : {}),
      }));
    }
  }, [currentPrefs, executionDevices, params.agentLocationSelectable, remoteWorkerModel]);

  const changePermission = useCallback((mode: OrcaWorkerPermissionMode) => {
    touchedRef.current = true;
    setPermissionChosen(true);
    setForm((current) => ({
      ...current,
      permissionMode: mode,
      followPermissionDefault: false,
    }));
  }, []);
  const restoreDefaultPermission = async () => {
    if (!permissionState || displayedForm.followPermissionDefault || resettingPermission.current) return;
    const epoch = formEpochRef.current;
    const sameScope = () => currentPermissionScope.current === permissionScope;
    const isCurrent = () => sameScope() && permissionFormActive.current && formEpochRef.current === epoch;
    resettingPermission.current = true;
    setRestoringPermission(true);
    try {
      const alreadyFull = permissionState.canSkipFullAccessConfirmation === true &&
        permissionState.override === 'bypassPermissions';
      const confirmed = await confirmFullAccessChange(alreadyFull ? permissionState.override : 'auto', permissionState.defaultMode);
      if (!confirmed || !isCurrent()) return;
      permissionReadRevision.current += 1;
      const value = permissionState.override === null ? permissionState : parseOrcaWorkerPermissionPreference(await maker.orca.workerPermissionPreference({
        kind: 'reset', confirmedFullAccess: !alreadyFull && permissionState.defaultMode === 'bypassPermissions',
      }));
      if (!sameScope()) return;
      if (value?.override !== null) throw new Error('Worker permission reset was not confirmed');
      permissionReadRevision.current += 1;
      setPermissionPreference({ scope: permissionScope, value });
      if (formEpochRef.current !== epoch) return;
      touchedRef.current = true;
      setForm(current => ({ ...current, permissionMode: value.defaultMode, followPermissionDefault: true }));
      setPermissionChosen(false);
    } catch (error) {
      if (isCurrent()) {
        Alert.alert(t(isOrcaWorkerPrefsWindowUnavailable(error)
          ? 'session.collab.permissionRestoreWindowUnavailable'
          : 'session.collab.permissionRestoreFailed'));
      }
    } finally {
      resettingPermission.current = false;
      setRestoringPermission(false);
    }
  };

  const openPicker = useCallback(() => {
    setSheetOpen(false);
    setModelPickerOpen(true);
  }, [setSheetOpen]);
  const close = useCallback(() => setModelPickerOpen(false), []);
  const closed = useCallback(() => setSheetOpen(true), [setSheetOpen]);
  const select = useCallback(async (
    config: MobileModelConfiguration,
    source?: { deviceId: string | null },
  ): Promise<boolean> => {
    if (!ALL_AGENTS.includes(config.agent as OrcaWorkerAgentKind)) return false;
    if (source !== undefined && formRef.current.executionDeviceId && !agentLocationSelectableRef.current) return false;
    touchedRef.current = true;
    agentChosenRef.current = true;
    leadModelActiveRef.current = false;
    convergeGenRef.current += 1;
    setForm((current) => ({
      ...current,
      agent: config.agent as OrcaWorkerAgentKind,
      modelGroup: undefined,
      modelSelectionExplicit: true,
      model: {
        id: config.modelId,
        providerId: config.providerId || null,
        effort: config.effort || null,
        fast: config.fast ?? false,
      },
      ...(source !== undefined && agentLocationSelectableRef.current
        ? { agentDeviceId: source.deviceId }
        : {}),
    }));
    return true;
  }, []);

  const modelGroupsAllowed = params.modelGroupSelectable === true && !sshRemote
    && (!form.executionDeviceId || executionDevices.some(device => device.deviceId === form.executionDeviceId && device.supportsModelGroup === true));
  const { payload: rawHostGroupsPayload, unsupported: rawHostGroupsUnsupported } = useHostModelGroupsState(
    form.executionDeviceId ?? taskHostDeviceId,
    executionMaker,
    modelGroupsAllowed && (modelPickerOpen || (active && !!form.modelGroup)),
  );
  const hostGroupsPayload = modelGroupsAllowed ? rawHostGroupsPayload : null;
  const hostGroupsUnsupported = modelGroupsAllowed ? rawHostGroupsUnsupported : false;
  const hostGroups = hostGroupsPayload?.groups ?? null;
  useEffect(() => {
    const activeGroup = form.modelGroup;
    if (!activeGroup || !hostGroupsPayload) return;
    const matched = hostGroupsPayload.groups.find((item) => item.id === activeGroup.id)
      ?? hostGroupsPayload.expandedRoutes.find((item) => item.id === activeGroup.id);
    if (matched) {
      if (matched.name && matched.name !== activeGroup.name) {
        setForm((current) => (current.modelGroup?.id === activeGroup.id
          ? { ...current, modelGroup: { ...current.modelGroup, name: matched.name } }
          : current));
      }
      return;
    }
    if (form.model) {
      setForm((current) => (current.modelGroup?.id === activeGroup.id
        ? { ...current, modelGroup: undefined }
        : current));
      return;
    }
    if (leadModelActiveRef.current) {
      const lead = leadModelRef.current;
      const available = agentsRef.current;
      if (lead?.agent === 'acp' && !sshRemote && !!taskHostDeviceId && lead.providerId && lead.model) {
        setForm((current) => ({
          ...current,
          agent: 'acp',
          model: { id: lead.model, providerId: lead.providerId!, effort: lead.effort ?? null, fast: false },
          modelGroup: undefined,
        }));
      } else if (lead && lead.agent !== 'acp' && lead.model && canFollowBuiltInLeadAgent(lead.agent, available, leadAgentDeviceIdRef.current)) {
        setForm((current) => ({
          ...current,
          agent: lead.agent,
          model: {
            id: lead.model,
            providerId: lead.providerId ?? null,
            effort: lead.effort ?? null,
            fast: lead.fast ?? false,
          },
          modelGroup: undefined,
        }));
        converge(lead.agent);
      } else {
        const prefs = currentPrefs();
        const fallbackAgent = available.includes(prefs.lastAgent) ? prefs.lastAgent : available[0] ?? prefs.lastAgent;
        const fallback = withLeadLocation(orcaWorkerFormFromPrefs(prefs, fallbackAgent));
        setForm((current) => ({
          ...current,
          agent: fallback.agent,
          model: fallback.model,
          modelGroup: undefined,
        }));
        converge(fallbackAgent);
      }
    }
  }, [converge, currentPrefs, form.model, form.modelGroup, hostGroupsPayload, sshRemote, taskHostDeviceId, withLeadLocation]);
  useEffect(() => {
    if (!active || touchedRef.current || agentChosenRef.current || formRef.current.modelSelectionExplicit) return;
    if (!params.leadModel) return;
    const prefs = currentPrefs();
    const hasSavedSelection = !sshRemote && !!taskHostDeviceId && !!prefs.modelSelectionByHost?.[taskHostDeviceId];
    if (hasSavedSelection) return;
    const entries = roleEntriesRef.current ?? BUILTIN_ORCA_ROLE_ENTRIES;
    const currentRoleEntry = entries.find((item) => item.role === formRef.current.role);
    if (roleRouteApplies(formRef.current, currentRoleEntry)) return;
    applyPrefs(prefs);
  }, [
    active,
    applyPrefs,
    currentPrefs,
    params.leadModel?.agent,
    params.leadModel?.effort,
    params.leadModel?.fast,
    params.leadModel?.model,
    params.leadModel?.modelGroup?.id,
    params.leadModel?.modelGroup?.isSourceRoute,
    params.leadModel?.modelGroup?.name,
    params.leadModel?.providerId,
    roleRouteApplies,
    sshRemote,
    taskHostDeviceId,
  ]);
  const prevModelGroupSelectableRef = useRef(params.modelGroupSelectable === true);
  useEffect(() => {
    const enabled = params.modelGroupSelectable === true;
    const becameEnabled = !prevModelGroupSelectableRef.current && enabled;
    prevModelGroupSelectableRef.current = enabled;
    if (!becameEnabled || !active || touchedRef.current) return;
    applyPrefs(currentPrefs());
  }, [active, applyPrefs, currentPrefs, params.modelGroupSelectable]);
  const selectGroup = useCallback((id: string, effort?: string) => {
    const group = hostGroups?.find((item) => item.id === id);
    if (!group) return false;
    touchedRef.current = true;
    agentChosenRef.current = true;
    leadModelActiveRef.current = false;
    convergeGenRef.current += 1;
    setForm((current) => ({
      ...current,
      agent: current.agent === 'acp' ? (agentsRef.current[0] ?? 'claude-code') : current.agent,
      model: null,
      modelSelectionExplicit: true,
      modelGroup: { id, name: group.name, ...(effort ? { effort } : {}) },
    }));
    return true;
  }, [hostGroups]);
  const attachSourceRoute = useCallback((routeId: string | null) => {
    if (!routeId) {
      setForm((current) => (current.modelGroup ? { ...current, modelGroup: undefined } : current));
      return;
    }
    const expanded = hostGroupsPayload?.expandedRoutes.find((item) => item.id === routeId);
    touchedRef.current = true;
    leadModelActiveRef.current = false;
    setForm((current) => ({
      ...current,
      modelSelectionExplicit: true,
      modelGroup: { id: routeId, name: expanded?.name ?? routeId },
    }));
  }, [hostGroupsPayload]);
  const activeCustomModelGroup = useMemo(
    () => (form.modelGroup ? (hostGroups?.find((item) => item.id === form.modelGroup!.id) ?? null) : null),
    [form.modelGroup, hostGroups],
  );
  const activeCustomModelGroupId = activeCustomModelGroup?.id ?? null;
  const workerModelGroupQuickEffort = useMemo(() => {
    if (!activeCustomModelGroup) return null;
    return buildDraftModelGroupQuickEffort(activeCustomModelGroup, form.modelGroup?.effort ?? null, t, (effort) => {
      touchedRef.current = true;
      convergeGenRef.current += 1;
      setForm((current) => (
        current.modelGroup
          ? { ...current, modelGroup: { id: current.modelGroup.id, name: current.modelGroup.name, ...(effort ? { effort } : {}) } }
          : current
      ));
    });
  }, [activeCustomModelGroup, form.modelGroup?.effort, t]);
  const workerModelGroupRowEffort = useMemo(
    () => hostModelGroupRowEffort(hostGroups, t('models.modelGroups.picker.draftEffortHint'), (id, effort) => selectGroup(id, effort)),
    [hostGroups, selectGroup, t],
  );
  const modelGroupsExtra = useMemo(() => (modelGroupsAllowed
    ? {
        quickEffort: workerModelGroupQuickEffort,
        rowEffort: workerModelGroupRowEffort,
        sourceRoutesPayload: hostGroupsPayload,
        unsupported: hostGroupsUnsupported,
        activeRouteId: form.modelGroup?.id ?? null,
        memberPinned: !form.modelGroup,
        onAttach: attachSourceRoute,
      }
    : undefined), [attachSourceRoute, form.modelGroup, hostGroupsPayload, hostGroupsUnsupported, modelGroupsAllowed, workerModelGroupQuickEffort, workerModelGroupRowEffort]);
  const modelGroups = useHostModelGroupPickerOptions(
    hostGroups,
    activeCustomModelGroupId,
    selectGroup,
    t,
    modelGroupsExtra,
  );
  const pluginEnginesAllowed = !sshRemote && !form.executionDeviceId && !!taskHostDeviceId;
  const localPluginEngines = usePluginEngines(
    maker,
    taskHostDeviceId,
    pluginEnginesAllowed && (active || modelPickerOpen),
    params.screenFocused !== false,
  );
  const { invoke } = useDeviceLinkActions();
  const remoteAllowed = pluginEnginesAllowed && workerAgentLocationSelectable;
  const selectedDeviceId = form.agent === 'acp' ? form.agentDeviceId : null;
  const remotePluginEngines = useControlledRemotePluginEngines({
    controlledDeviceId: taskHostDeviceId,
    enabled: remoteAllowed && (modelPickerOpen || (active && !!selectedDeviceId)),
    discoverAll: modelPickerOpen,
    pushRefreshActive: params.screenFocused !== false,
    keepDeviceIds: selectedDeviceId ? [selectedDeviceId] : [],
    invoke,
    connectionEpoch,
  });
  const engines = useMemo(() => remoteAllowed
    ? [...localPluginEngines.engines, ...remotePluginEngines.engines]
    : localPluginEngines.engines, [localPluginEngines.engines, remoteAllowed, remotePluginEngines.engines]);
  const selectPluginEngine = useCallback((selection: MobilePluginEngineSelection): boolean => {
    if (sshRemote || formRef.current.executionDeviceId || (selection.deviceId && !agentLocationSelectableRef.current)) return false;
    touchedRef.current = true;
    agentChosenRef.current = true;
    leadModelActiveRef.current = false;
    convergeGenRef.current += 1;
    setForm((current) => ({
      ...current,
      agent: 'acp',
      modelGroup: undefined,
      modelSelectionExplicit: true,
      model: {
        id: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
        providerId: selection.providerId,
        effort: selection.effort ?? null,
        fast: false,
      },
      ...(agentLocationSelectableRef.current ? { agentDeviceId: selection.deviceId ?? null } : {}),
    }));
    return true;
  }, [sshRemote]);
  const refreshPluginEngines = useCallback(() => {
    localPluginEngines.refresh();
    remotePluginEngines.refresh();
  }, [localPluginEngines.refresh, remotePluginEngines.refresh]);
  const pickerPluginEngines = useMemo(() => (
    pluginEnginesAllowed && engines.length > 0
      ? {
          engines,
          active: form.agent === 'acp' && form.model?.providerId
            ? {
                providerId: form.model.providerId,
                deviceId: selectedDeviceId,
                modelId: form.model.id || PLUGIN_ENGINE_DEFAULT_MODEL,
                ...(isPluginEngineEffort(form.model.effort) ? { effort: form.model.effort } : {}),
              }
            : null,
          onSelect: selectPluginEngine,
          onOpen: refreshPluginEngines,
        }
      : undefined
  ), [engines, form.agent, form.model, pluginEnginesAllowed, refreshPluginEngines, selectedDeviceId, selectPluginEngine]);
  const pickerAgents = useMemo<AgentKind[]>(() => [...agents], [agents]);
  const roles = useMemo(
    () => listedOrcaRoles(roleEntries ?? BUILTIN_ORCA_ROLE_ENTRIES, customRoleMode ? null : form.role),
    [customRoleMode, form.role, roleEntries],
  );
  const submission = useMemo(
    () => (customRoleMode ? { ...displayedForm, role: resolveOrcaRoleInput(displayedForm.role) } : displayedForm),
    [customRoleMode, displayedForm],
  );

  const directoryPicker = useOrcaWorkerDirectoryPicker({
    deviceId: form.executionDeviceId, maker: executionMaker, scope: prefsScope,
    formEpoch: formEpochRef.current, workingDir: form.remoteDir ?? '', setSheetOpen,
    onChoose: (path) => patch({ remoteDirMode: path === null ? 'dialogue' : 'path', remoteDir: path ?? '' }),
  });

  const flatModelOptions = form.agent === 'acp' ? EMPTY_MODEL_OPTIONS : (modelsByAgent[form.agent] ?? EMPTY_MODEL_OPTIONS);
  const selectFlatModel = useCallback((option: MobileModelOption) => {
    setModelPickerOpen(false);
    const currentAgent = formRef.current.agent;
    if (currentAgent === 'acp') return;
    void select({
      agent: currentAgent,
      modelId: option.id,
      providerId: '',
      effort: option.defaultEffort ?? '',
      fast: false,
    });
  }, [select]);

  return {
    maker: executionMaker,
    executionDevices,
    executionDevicesLoading,
    executionDevicesError,
    form: displayedForm,
    permissionPreference: permissionState,
    restoreDefaultPermission,
    submission,
    restore,
    customRoleMode,
    roles,
    rolesEditable: roleEntries !== null,
    selectRole,
    removeRole,
    patch,
    changeAgent,
    changePermission,
    agents,
    pickerAgents,
    valid: !restoringPermission && canSubmitOrcaWorkerForm(submission)
      && (form.agent !== 'acp' || ((pluginEnginesAllowed || (form.executionDeviceId && form.model?.fromRemoteDefault))
        && !!form.model?.providerId && !activeCustomModelGroupId))
      && (!form.modelGroup || (modelGroupsAllowed && (
        !!form.model
        || !hostGroupsPayload
        || hostGroupsPayload.groups.some((item) => item.id === form.modelGroup!.id)
      )))
      && (!form.modelSelectionExplicit || workerAgentLocationSelectable
        || form.agentDeviceId === undefined || form.agentDeviceId === (form.executionDeviceId ? null : params.leadAgentDeviceId ?? null))
      && (!form.executionDeviceId || executionDevices.some((device) => device.deviceId === form.executionDeviceId && device.supported)),
    agentLocationSelectable: workerAgentLocationSelectable,
    reset,
    remember,
    directoryPicker,
    modelPicker: {
      open: modelPickerOpen,
      openPicker,
      close,
      closed,
      select,
      flatModelOptions,
      selectFlatModel,
      modelGroups,
      pluginEngines: pickerPluginEngines,
    },
  };
}

const MAX_DISPATCH_SNAPSHOT_BUCKETS = 128;
const MAX_DISPATCH_SNAPSHOTS_PER_BUCKET = 256;
const usedDispatchSnapshotMsByWorker = new Map<string, Set<number>>();

function getUsedDispatchSnapshotSet(bucketKey: string): Set<number> {
  let used = usedDispatchSnapshotMsByWorker.get(bucketKey);
  if (!used) {
    if (usedDispatchSnapshotMsByWorker.size >= MAX_DISPATCH_SNAPSHOT_BUCKETS) {
      const oldestKey = usedDispatchSnapshotMsByWorker.keys().next().value;
      if (oldestKey !== undefined) usedDispatchSnapshotMsByWorker.delete(oldestKey);
    }
    used = new Set<number>();
    usedDispatchSnapshotMsByWorker.set(bucketKey, used);
  }
  return used;
}

function recordUsedDispatchSnapshotMs(used: Set<number>, snapshotBeforeMs: number): void {
  if (used.size >= MAX_DISPATCH_SNAPSHOTS_PER_BUCKET) {
    const oldest = used.values().next().value;
    if (oldest !== undefined) used.delete(oldest);
  }
  used.add(snapshotBeforeMs);
}

export function useSessionOrcaCollab(params: {
  maker: MobileMakerTransport;
  executionMakerForDevice?: (deviceId: string) => MobileMakerTransport;
  deviceId: string | null;
  sessionId: string;
  session: RemoteSession | null;
  prefsScope: string | null;
  connectionEpoch?: number;
  getProviders?: () => readonly ProviderView[] | null;
  enabled: boolean;
  browseCompanionTeam?: boolean;
  sheetView: CollabSheetView | null;
  sheetOpen: boolean;
  setSheetView(view: 'main' | CollabSheetView): void;
  setSheetOpen(open: boolean): void;
  openSession(sessionId: string, target?: { deviceId: string; deviceName?: string | null }): void;
  workerAgentLocationSelectable?: boolean;
  workerModelGroupSelectable?: boolean;
  screenFocused?: boolean;
  canUpdateWorker?: boolean;
  hasOlderMessages?: boolean;
}) {
  const { maker, deviceId, sessionId, session, prefsScope, connectionEpoch, getProviders, enabled, sheetView, sheetOpen, setSheetView, setSheetOpen, openSession } = params;
  const hasOlderMessagesRef = useRef(params.hasOlderMessages === true);
  hasOlderMessagesRef.current = params.hasOlderMessages === true;
  const remoteLead = enabled ? session?.orcaRemoteLead ?? null : null;
  const isRemoteWorker = !!remoteLead;
  const role = enabled && !remoteLead ? session?.orcaRole ?? null : null;
  const companionLead = params.browseCompanionTeam && session?.id === sessionId && session.source === 'bot'
    && session.orcaRole === 'lead' && !session.orcaRemoteLead;
  const isLead = role === 'lead' || !!companionLead;
  const isWorker = role === 'worker';
  const canUpdateWorker = params.canUpdateWorker === true;
  const eligible = enabled && (isLead || isOrcaCollabEligible(session));
  const team = useOrcaTeam({ maker, deviceId, leadSessionId: isLead ? sessionId : null, includeSettings: enabled, connectionEpoch });
  const workerLeadSessionId = useOrcaWorkerLeadSessionId({
    maker,
    workerSessionId: isWorker ? sessionId : null,
    connectionEpoch,
  });
  const workerTeam = useOrcaTeam({
    maker,
    deviceId,
    leadSessionId: isWorker ? workerLeadSessionId : null,
    connectionEpoch,
  });
  const workerSelf = isWorker
    ? workerTeam.workers.find((worker) => worker.sessionId === sessionId) ?? null
    : null;
  const workerForm = useOrcaWorkerForm({
    maker,
    executionMakerForDevice: params.executionMakerForDevice,
    executionDevicesEnabled: eligible && !session?.remoteHostId,
    prefsScope,
    taskHostDeviceId: deviceId,
    sshRemote: !!session?.remoteHostId,
    active: eligible && sheetOpen && sheetView !== null,
    setSheetOpen,
    connectionEpoch,
    leadAgentDeviceId: session?.remoteHostId ? null : (session?.agentDeviceId ?? null),
    leadPermissionMode: session?.permissionMode ?? null,
    leadModel: orcaLeadModelDefaultFromSession(session),
    agentLocationSelectable: eligible && !session?.remoteHostId && params.workerAgentLocationSelectable === true,
    modelGroupSelectable: eligible && params.workerModelGroupSelectable === true,
    screenFocused: params.screenFocused,
  });

  const [entryStatus, setEntryStatus] = useState<OrcaCollabEntryStatus>('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const [dispatchTask, setDispatchTask] = useState('');
  const [editDraft, setEditDraft] = useState<OrcaWorkerEditDraft | null>(null);
  const makerRef = useRef(maker);
  makerRef.current = maker;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const selectedWorkerIdRef = useRef(selectedWorkerId);
  selectedWorkerIdRef.current = selectedWorkerId;
  const sheetViewRef = useRef(sheetView);
  sheetViewRef.current = sheetView;
  const busyRef = useRef(false);
  const sessionGenerationRef = useRef(0);
  const pendingDispatchAttemptRef = useRef<{
    deviceId: string | null;
    leadSessionId: string;
    workerSessionId: string;
    task: string;
    snapshotBeforeMs: number;
  } | null>(null);

  const selectedWorker = useMemo(
    () => (selectedWorkerId ? team.workers.find((worker) => worker.workerId === selectedWorkerId) ?? null : null),
    [selectedWorkerId, team.workers],
  );

  const prevSheetViewRef = useRef(sheetView);
  useEffect(() => {
    if (prevSheetViewRef.current !== sheetView) {
      prevSheetViewRef.current = sheetView;
      setError(null);
    }
  }, [sheetView]);

  useEffect(() => {
    if (!eligible && sheetView !== null && !(sheetView === 'collab' && isLead)) setSheetView('main');
  }, [eligible, isLead, sheetView, setSheetView]);

  useEffect(() => {
    if (
      (sheetView === 'collab-worker' || sheetView === 'collab-dispatch' || sheetView === 'collab-edit')
      && !selectedWorker
    ) {
      setSheetView('collab');
    }
  }, [selectedWorker, setSheetView, sheetView]);

  useEffect(() => {
    sessionGenerationRef.current += 1;
    busyRef.current = false;
    pendingDispatchAttemptRef.current = null;
    setEntryStatus('loading');
    setError(null);
    setBusy(false);
    setSelectedWorkerId(null);
    setDispatchTask('');
    setEditDraft(null);
  }, [sessionId, deviceId]);

  useEffect(() => {
    const current = sessionRef.current;
    if (!sheetOpen || !eligible || !current) return undefined;
    let cancelled = false;
    setEntryStatus('loading');
    void readOrcaCollabEntryStatus(
      makerRef.current,
      current,
      isPluginEngineSessionKind(current.agentKind) ? 'acp' : orcaAgentKindForSession(current),
    )
      .then((status) => { if (!cancelled) setEntryStatus(status); });
    return () => { cancelled = true; };
  }, [sheetOpen, eligible, sessionId, role, connectionEpoch]);

  const refreshTeam = team.refresh;
  const dropTeamWorker = team.dropWorker;
  useEffect(() => {
    if (sheetOpen && sheetView === 'collab' && isLead) void refreshTeam();
  }, [sheetOpen, sheetView, isLead, refreshTeam]);

  const resetWorkerForm = workerForm.reset;
  const rememberWorkerForm = workerForm.remember;
  const openFromMain = useCallback(() => {
    if (!companionLead && (!eligible || !isOrcaCollabEligible(sessionRef.current))) return;
    setError(null);
    if (!isLead) resetWorkerForm();
    setSheetView('collab');
  }, [companionLead, eligible, isLead, resetWorkerForm, setSheetView]);

  const openCreateWorker = useCallback(() => {
    if (!eligible || !isOrcaCollabEligible(sessionRef.current)) return;
    setError(null);
    resetWorkerForm();
    setSheetView('collab-create');
  }, [eligible, resetWorkerForm, setSheetView]);

  const form = workerForm.submission;
  const formValid = workerForm.valid;
  const getProvidersRef = useRef(getProviders);
  getProvidersRef.current = getProviders;

  const submitEnable = useCallback(async () => {
    if (!eligible || !isOrcaCollabEligible(sessionRef.current) || !deviceId || !formValid || busyRef.current) return;
    const gen = sessionGenerationRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const currentSession = sessionRef.current;
      const submitted = narrowOrcaWorkerProvider(form, getProvidersRef.current?.() ?? null,
        currentSession?.remoteHostId ? null : currentSession?.agentDeviceId);
      await enableOrcaTeam(makerRef.current, sessionId, buildOrcaEnableOptions(submitted, submitted.initialTask));
      rememberWorkerForm(submitted);
      remoteSessionStore.applySessionPatch(deviceId, sessionId, { orcaRole: 'lead' });
      if (sessionGenerationRef.current !== gen) return;
      if (sheetViewRef.current === 'collab') setSheetView('collab');
      void refreshTeam();
    } catch (err) {
      if (sessionGenerationRef.current !== gen) return;
      setError(describeOrcaError(err, 'session.collab.errors.startFailed'));
    } finally {
      if (sessionGenerationRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [deviceId, eligible, form, formValid, refreshTeam, rememberWorkerForm, sessionId, setSheetView]);

  const submitCreate = useCallback(async () => {
    if (!eligible || !isOrcaCollabEligible(sessionRef.current) || !formValid || busyRef.current) return;
    const gen = sessionGenerationRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const currentSession = sessionRef.current;
      const submitted = narrowOrcaWorkerProvider(form, getProvidersRef.current?.() ?? null,
        currentSession?.remoteHostId ? null : currentSession?.agentDeviceId);
      await createOrcaWorker(makerRef.current, sessionId, submitted, team.workers);
      rememberWorkerForm(submitted);
      if (sessionGenerationRef.current !== gen) return;
      if (sheetViewRef.current === 'collab-create') setSheetView('collab');
      void refreshTeam();
    } catch (err) {
      if (sessionGenerationRef.current !== gen) return;
      setError(describeOrcaError(err, 'session.collab.errors.createFailed'));
    } finally {
      if (sessionGenerationRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [eligible, form, formValid, refreshTeam, rememberWorkerForm, sessionId, setSheetView, team.workers]);

  const runTeamAction = useCallback(async (action: () => Promise<unknown>, fallbackKey: string) => {
    if (busyRef.current) return false;
    const gen = sessionGenerationRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
      if (sessionGenerationRef.current !== gen) return false;
      void refreshTeam();
      return true;
    } catch (err) {
      if (sessionGenerationRef.current !== gen) return false;
      setError(describeOrcaError(
        isOrcaAmbiguousTimeout(err) ? new Error('[ORCA_ACTION_UNCONFIRMED] timed out') : err,
        fallbackKey,
      ));
      void refreshTeam();
      return false;
    } finally {
      if (sessionGenerationRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [refreshTeam]);

  const runWorkerArchive = useCallback(async (
    leadId: string,
    worker: OrcaTeamWorker,
    view: { dropWorker(worker: OrcaTeamWorker): () => void; refresh(): Promise<void> },
  ): Promise<unknown> => {
    const restoreView = view.dropWorker(worker);
    const settle = beginOptimisticWorkerArchive(worker.sessionId, deviceId);
    try {
      await archiveOrcaWorker(makerRef.current, leadId, worker.workerId);
      settle(true);
      view.dropWorker(worker);
      void view.refresh();
      return null;
    } catch (err) {
      settle(false);
      restoreView();
      void view.refresh();
      return err;
    }
  }, [deviceId]);

  const openWorker = useCallback((worker: OrcaTeamWorker) => {
    setSheetOpen(false);
    if (eligible && worker.status === 'done') {
      void makerRef.current.orca.acknowledgeDone(sessionId, worker.workerId).catch(() => undefined);
    }
    const remote = worker.executionDevice;
    if (remote) {
      openSession(remote.remoteSessionId, {
        deviceId: remote.deviceId,
        deviceName: remote.deviceName,
      });
      return;
    }
    openSession(worker.sessionId);
  }, [eligible, openSession, sessionId, setSheetOpen]);

  const confirmArchive = useCallback((worker: OrcaTeamWorker) => {
    Alert.alert(
      i18n.t('session.collab.archiveConfirmTitle', { name: orcaWorkerDisplayName(worker) }),
      worker.executionDevice
        ? i18n.t('session.collab.archiveRemoteConfirmDesc', {
            device: worker.executionDevice.deviceName ?? i18n.t('session.collab.otherComputer'),
          })
        : i18n.t('session.collab.archiveConfirmDesc'),
      [
        { text: i18n.t('session.collab.cancel'), style: 'cancel' },
        {
          text: i18n.t('session.collab.archiveConfirm'),
          style: 'destructive',
          onPress: () => {
            const gen = sessionGenerationRef.current;
            setError(null);
            if (selectedWorkerId === worker.workerId) {
              setSelectedWorkerId(null);
              setSheetView('collab');
            }
            void runWorkerArchive(sessionId, worker, { dropWorker: dropTeamWorker, refresh: refreshTeam })
              .then((err) => {
                if (err && sessionGenerationRef.current === gen) {
                  setError(describeOrcaError(err, 'session.collab.errors.archiveFailed'));
                }
              });
          },
        },
      ],
    );
  }, [dropTeamWorker, refreshTeam, runWorkerArchive, selectedWorkerId, sessionId, setSheetView]);

  const showWorkerActions = useCallback((worker: OrcaTeamWorker) => {
    if (!eligible) return;
    setError(null);
    setSelectedWorkerId(worker.workerId);
    setSheetView('collab-worker');
  }, [eligible, setSheetView]);

  const openDispatchWorker = useCallback((worker: OrcaTeamWorker) => {
    if (!eligible) return;
    setError(null);
    setSelectedWorkerId(worker.workerId);
    pendingDispatchAttemptRef.current = null;
    setDispatchTask('');
    setSheetView('collab-dispatch');
  }, [eligible, setSheetView]);

  const submitDispatchWorker = useCallback(async () => {
    const trimmedTask = dispatchTask.trim();
    if (!eligible || !selectedWorker || !trimmedTask || busyRef.current) return;
    const workerSessionId = selectedWorker.sessionId;
    const attempt = pendingDispatchAttemptRef.current;
    let snapshotBeforeMs: number;
    if (
      attempt
      && attempt.deviceId === deviceId
      && attempt.leadSessionId === sessionId
      && attempt.workerSessionId === workerSessionId
      && attempt.task === trimmedTask
    ) {
      snapshotBeforeMs = attempt.snapshotBeforeMs;
    } else {
      const bucketKey = `${deviceId ?? ''}::${sessionId}::${workerSessionId}`;
      const used = getUsedDispatchSnapshotSet(bucketKey);
      snapshotBeforeMs = resolveOrcaDispatchSnapshotBeforeMs({
        messages: remoteSessionStore.getMessages(sessionId),
        session: sessionRef.current,
        hasOlderMessages: hasOlderMessagesRef.current,
        usedSnapshotMs: used,
        salt: Math.floor(Math.random() * 0x7fffffff),
      });
      recordUsedDispatchSnapshotMs(used, snapshotBeforeMs);
      pendingDispatchAttemptRef.current = {
        deviceId,
        leadSessionId: sessionId,
        workerSessionId,
        task: trimmedTask,
        snapshotBeforeMs,
      };
    }
    const ok = await runTeamAction(
      async () => {
        try {
          await dispatchOrcaWorkerTask(makerRef.current, sessionId, workerSessionId, trimmedTask, snapshotBeforeMs);
        } catch (err) {
          if (!isOrcaDispatchOutcomeUnconfirmed(err) && pendingDispatchAttemptRef.current?.snapshotBeforeMs === snapshotBeforeMs) {
            pendingDispatchAttemptRef.current = null;
          }
          throw err;
        }
      },
      'session.collab.errors.dispatchFailed',
    );
    if (!ok) return;
    if (pendingDispatchAttemptRef.current?.snapshotBeforeMs === snapshotBeforeMs) {
      pendingDispatchAttemptRef.current = null;
    }
    setDispatchTask('');
    if (sheetViewRef.current === 'collab-dispatch') setSheetView('collab');
  }, [deviceId, dispatchTask, eligible, runTeamAction, selectedWorker, sessionId, setSheetView]);

  const openEditWorker = useCallback((worker: OrcaTeamWorker) => {
    if (!eligible || !canUpdateWorker) return;
    setError(null);
    setSelectedWorkerId(worker.workerId);
    const inListedRoles = workerForm.roles.includes(worker.role);
    setEditDraft({
      role: worker.role,
      customRoleMode: !inListedRoles,
      label: worker.label ?? '',
      baseline: { role: worker.role.trim(), label: (worker.label ?? '').trim() },
    });
    setSheetView('collab-edit');
  }, [canUpdateWorker, eligible, setSheetView, workerForm.roles]);

  const updateEditDraft = useCallback((patch: Partial<Pick<OrcaWorkerEditDraft, 'role' | 'customRoleMode' | 'label'>>) => {
    setError(null);
    setEditDraft((current) => (current ? { ...current, ...patch } : current));
  }, []);

  const editValidation = useMemo(() => {
    if (!editDraft || !selectedWorker) {
      return { valid: false, roleError: null as string | null, labelError: null as string | null, patch: null as { role?: string; label?: string } | null };
    }
    const resolvedRole = editDraft.customRoleMode ? resolveOrcaRoleInput(editDraft.role) : editDraft.role;
    const roleCheck = normalizeOrcaWorkerRole(resolvedRole);
    const trimmedLabel = editDraft.label.trim();
    const labelCheck = trimmedLabel ? normalizeOrcaWorkerLabel(trimmedLabel) : null;
    const labelError = labelCheck?.ok === false ? i18n.t('session.collab.editLabelInvalid') : null;
    const roleError = !roleCheck.ok && editDraft.role.length > 0 ? i18n.t('session.collab.editRoleInvalid') : null;
    const patch = roleCheck.ok && !labelError
      ? buildOrcaWorkerUpdatePatch(editDraft.baseline, { role: roleCheck.value, label: trimmedLabel })
      : null;
    return {
      valid: roleCheck.ok && !labelError && patch !== null,
      roleError,
      labelError,
      patch,
    };
  }, [editDraft, selectedWorker]);

  const submitEditWorker = useCallback(async () => {
    if (!eligible || !selectedWorker || !editValidation.valid || !editValidation.patch || busyRef.current) return;
    const ok = await runTeamAction(
      () => updateOrcaWorker(makerRef.current, {
        leadSessionId: sessionId,
        workerId: selectedWorker.workerId,
        ...editValidation.patch,
      }),
      'session.collab.errors.updateFailed',
    );
    if (!ok) return;
    setEditDraft(null);
    if (sheetViewRef.current === 'collab-edit') setSheetView('collab');
  }, [editValidation, eligible, runTeamAction, selectedWorker, sessionId, setSheetView]);

  const runIdleWorker = useCallback(async (worker: OrcaTeamWorker) => {
    if (!eligible || busyRef.current) return;
    const ok = await runTeamAction(
      () => idleOrcaWorker(makerRef.current, sessionId, worker.workerId),
      'session.collab.errors.idleFailed',
    );
    if (ok && selectedWorkerIdRef.current === worker.workerId && sheetViewRef.current === 'collab-worker') {
      setSheetView('collab');
    }
  }, [eligible, runTeamAction, sessionId, setSheetView]);

  const confirmIdleWorker = useCallback((worker: OrcaTeamWorker) => {
    if (!eligible || worker.status === 'idle' || busyRef.current) return;
    if (worker.status === 'running') {
      Alert.alert(
        i18n.t('session.collab.idleConfirmTitle', { name: orcaWorkerDisplayName(worker) }),
        i18n.t('session.collab.idleConfirmDesc'),
        [
          { text: i18n.t('session.collab.cancel'), style: 'cancel' },
          {
            text: i18n.t('session.collab.idleConfirm'),
            onPress: () => { void runIdleWorker(worker); },
          },
        ],
      );
      return;
    }
    void runIdleWorker(worker);
  }, [eligible, runIdleWorker]);

  const confirmEndTeam = useCallback(() => {
    if (!eligible) return;
    Alert.alert(
      i18n.t('session.collab.stopConfirmTitle'),
      i18n.t('session.collab.stopConfirmDesc'),
      [
        { text: i18n.t('session.collab.cancel'), style: 'cancel' },
        {
          text: i18n.t('session.collab.stop'),
          style: 'destructive',
          onPress: () => {
            void (async () => {
              const ok = await runTeamAction(
                () => makerRef.current.orca.disable(sessionId),
                'session.collab.errors.stopFailed',
              );
              if (!ok || !deviceId) return;
              remoteSessionStore.applySessionPatch(deviceId, sessionId, { orcaRole: null });
              setSheetView('main');
              setSheetOpen(false);
            })();
          },
        },
      ],
    );
  }, [deviceId, eligible, runTeamAction, sessionId, setSheetOpen, setSheetView]);

  const openLead = useCallback(() => {
    if (workerLeadSessionId) openSession(workerLeadSessionId);
  }, [openSession, workerLeadSessionId]);

  const openRemoteLead = useCallback(() => {
    if (!remoteLead?.leadDeviceId || !remoteLead.leadSessionId) return;
    openSession(remoteLead.leadSessionId, {
      deviceId: remoteLead.leadDeviceId,
      deviceName: remoteLead.leadDeviceName || undefined,
    });
  }, [openSession, remoteLead]);

  const refreshWorkerTeam = workerTeam.refresh;
  const dropWorkerTeamWorker = workerTeam.dropWorker;

  const confirmIdleSelf = useCallback((onConfirmed?: () => void) => {
    if (!workerLeadSessionId || !workerSelf || workerSelf.status === 'idle') return;
    const leadId = workerLeadSessionId;
    const worker = workerSelf;
    const execute = () => {
      onConfirmed?.();
      void idleOrcaWorker(makerRef.current, leadId, worker.workerId)
        .then(() => refreshWorkerTeam())
        .catch((err) => {
          void refreshWorkerTeam();
          Alert.alert(describeOrcaError(err, 'session.collab.errors.idleFailed'));
        });
    };
    if (worker.status === 'running') {
      Alert.alert(
        i18n.t('session.collab.idleConfirmTitle', { name: orcaWorkerDisplayName(worker) }),
        i18n.t('session.collab.idleConfirmDesc'),
        [
          { text: i18n.t('session.collab.cancel'), style: 'cancel' },
          { text: i18n.t('session.collab.idleConfirm'), onPress: execute },
        ],
      );
      return;
    }
    execute();
  }, [refreshWorkerTeam, workerLeadSessionId, workerSelf]);

  const confirmArchiveSelf = useCallback((onConfirmed?: () => void) => {
    if (!workerLeadSessionId || !workerSelf) return;
    const leadId = workerLeadSessionId;
    const worker = workerSelf;
    Alert.alert(
      i18n.t('session.collab.archiveConfirmTitle', { name: orcaWorkerDisplayName(worker) }),
      i18n.t('session.collab.archiveConfirmDesc'),
      [
        { text: i18n.t('session.collab.cancel'), style: 'cancel' },
        {
          text: i18n.t('session.collab.archiveConfirm'),
          style: 'destructive',
          onPress: () => {
            onConfirmed?.();
            openSession(leadId);
            void runWorkerArchive(leadId, worker, { dropWorker: dropWorkerTeamWorker, refresh: refreshWorkerTeam })
              .then((err) => {
                if (err) Alert.alert(describeOrcaError(err, 'session.collab.errors.archiveFailed'));
              });
          },
        },
      ],
    );
  }, [dropWorkerTeamWorker, openSession, refreshWorkerTeam, runWorkerArchive, workerLeadSessionId, workerSelf]);

  return {
    eligible,
    isLead,
    isWorker,
    isRemoteWorker,
    remoteLead,
    canUpdateWorker,
    entryHint: !eligible || isLead ? null : orcaCollabEntryHint(entryStatus),
    entryBlocked: !eligible || (!isLead && entryStatus !== 'ready'),
    team,
    workerLeadSessionId,
    openLead,
    openRemoteLead,
    workerSelf,
    refreshWorkerSelf: refreshWorkerTeam,
    confirmIdleSelf,
    confirmArchiveSelf,
    workerForm,
    busy,
    error,
    canSubmit: eligible && workerForm.valid && !busy,
    selectedWorker,
    dispatchTask,
    setDispatchTask,
    canSubmitDispatch: !!selectedWorker && dispatchTask.trim().length > 0 && !busy,
    editDraft,
    updateEditDraft,
    editValidation,
    canSubmitEdit: !!selectedWorker && editValidation.valid && !busy,
    openFromMain,
    openCreateWorker,
    openDispatchWorker,
    openEditWorker,
    submitEnable,
    submitCreate,
    submitDispatchWorker,
    submitEditWorker,
    openWorker,
    showWorkerActions,
    confirmIdleWorker,
    confirmArchive,
    confirmEndTeam,
  };
}
