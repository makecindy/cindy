import {
  WorkerProjectField,
  useWorkerProjectSelection,
  workerProjectName,
} from './WorkerProjectField';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import {
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  ORCA_WORKER_PERMISSION_PREFERENCE,
  ORCA_WORKER_ROLES_APPLY,
  ORCA_WORKER_ROLES_GET,
  isOrcaWorkerPrefsWindowUnavailable,
  isSharedTaskPeer,
  parseOrcaWorkerRoles,
  parseOrcaWorkerPermissionPreference,
  type OrcaWorkerChoice,
  type OrcaWorkerPermissionPreference,
  type OrcaWorkerRolesMutation,
} from '@cindy/device-link';
import { orcaWorkflowsForDevice } from '@/lib/makerTransport';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { toast } from '@/lib/toast';
import { remoteWorkerProjectFailure } from './collaborationErrors';
import type { WorkerWorktreeRequest } from '../../../shared/orca-worker-project';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import * as Dialog from '@radix-ui/react-dialog';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Select } from '@/components/ui/select';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { usePickerPluginEngines } from '@/hooks/usePickerPluginEngines';
import { useModelRouteDevices, type ModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { useSelectableDevices, type SelectableDevice } from '@/hooks/useControllableDevices';
import { resolveActivePluginEngine, type PluginEngineSelection } from '@/lib/pluginEngineSelection';
import type { PluginEngineEffort } from '../../../shared/pluginEngines';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Bot, Check, ChevronDown, CircleAlert, Folder, MessageCircle, Plus, TriangleAlert, X } from 'lucide-react';
import { AddRemoteProjectDialog } from '@/components/new-chat/AddRemoteProjectDialog';
import { FolderPickerPopover, type FolderPickerOption, type FolderPickerDeviceScope } from '@/components/new-chat/FolderPickerPopover';
import { useDeviceLinkProjects } from '@/hooks/useDeviceLinkProjects';
import { getProjectPickerDisplayName, useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import {
  connectedProvidersForAgent,
  effectiveSourceIdForModel,
  getModel,
  isModelSelectableForNewRoute,
  modelSupportsFastMode,
  providerOffersModel,
} from '@cindy/model-providers';

import { FastModeToggle } from '@/components/new-chat/FastModeToggle';
import { ModelSelector, type RemoteAgentSelectorOptions } from '@/components/new-chat/ModelSelector';
import { useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { useDeviceModelGroups } from '@/features/model-groups/remoteModelGroups';
import type { ModelGroupsPickerProps } from '@/components/new-chat/ModelGroupsPickerSection';
import { remoteAgentProviders } from '@/components/new-chat/unifiedModelSelection';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { FullAccessConfirmContent } from '@/components/new-chat/FullAccessConfirmContent';
import { VendorSegmentedSwitcher } from '@/components/new-chat/VendorSegmentedSwitcher';
import { agentKindToVendor } from '@/components/sidebar/VendorIcon';
import { providersSettingsPath } from '@/features/provider-share/providerShareNavigation';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useProviders } from '@/hooks/useProviders';
import { filterChatBridgedCodexProviders } from '@/lib/providerModels';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { cn } from '@/lib/utils';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
import {
  agentDeviceModelMemoryAccessors,
  useAgentDeviceModelMemoryVersion,
} from '@/state/agentDeviceModelMemory';
import {
  getProviderModelEffort,
  getProviderModelFast,
  setProviderModelChoice,
  setProviderModelEffort,
  setProviderModelFast,
} from '@/state/providerModelMemory';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  EMPTY_WORKER_ROLE_PREFS,
  forgetWorkerRole,
  fromRemoteWorkerDefaults,
  fromRemoteWorkerRoles,
  isWorkerBuiltInModelSelection,
  isWorkerModelGroupSelection,
  isWorkerPluginEngineSelection,
  leadModelDefaultFromSession,
  listedWorkerRoles,
  readWorkerCreationPrefs,
  workerModelSelectionScope,
  readWorkerRolePrefs,
  rememberWorkerRoleSubmission,
  workerRoleMemory,
  workerPermissionOverride,
  withWorkerPermissionOverride,
  writeWorkerCreationPrefs,
  type WorkerCreationPrefs,
  type WorkerLeadModelDefault,
  type WorkerModelGroupSelection,
  type WorkerModelSelection,
  type WorkerPluginEngineSelection,
  type WorkerRoleMemory,
  type WorkerRolePrefs,
  type WorkerSavedModelRoute,
} from '@/state/workerCreationPrefs';
import { findModelGroupRoute, isExpandedModelGroupId } from '../../../shared/modelGroups';
import type { Effort } from '@/lib/userPreferences.types';
import { extractIpcError } from '@/utils/ipcError';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import {
  DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  ORCA_WORKER_PERMISSION_MODES,
  isFullAccessLeadPermissionMode,
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../../shared/orca-worker-permission-mode';
import { selectWorkerModels } from './workerModelAvailability';
import { BotAvatar } from '@/features/bots/BotAvatar';
import {
  ensureBotProfilesLoaded,
  hasLoadedBotProfiles,
  useBotProfiles,
  type BotProfile,
} from '@/features/bots/botStore';
import { useRemoteBotsSnapshot } from '@/features/bots/remoteBotsSnapshot';
import type { RemoteBot } from '@/features/bots/remoteBotRoster';
import {
  BUILTIN_WORKER_ROLES,
  resolveCustomWorkerRole,
  taskAfterTemplateChange,
  workerStarterTaskKey,
} from './workerTemplates';

type PermissionResetErrorKey =
  | 'orca.createWorker.permissionRestoreFailed'
  | 'orca.createWorker.permissionRestoreWindowUnavailable';

const AUTO_ONLY_WORKER_PERMISSION_MODES = ['auto'] as const;

const LOCAL_WORKER_MODEL_MEMORY = {
  getEffort: getProviderModelEffort,
  setEffort: setProviderModelEffort,
  setChoice: setProviderModelChoice,
  getFast: getProviderModelFast,
  setFast: setProviderModelFast,
};

export interface CreateWorkerForm {
  role: string;
  botId?: string;
  carrySourceContext?: boolean;
  agent: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  modelGroup?: string;
  effort?: Effort | PluginEngineEffort;
  fast?: boolean | 'ultrafast';
  providerId: string | null;
  initialTask: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followsWorkerPermissionDefault?: true;
  executionDeviceId?: string;
  executionDeviceName?: string;
  workingDir?: string;
  worktree?: WorkerWorktreeRequest;
  projectPath?: string;
  workerDialogue?: true;
  agentDeviceId?: string | null;
}

export interface ExecutionDeviceOption {
  deviceId: string;
  name: string;
  platform: string | null;
  supported: boolean;
  supportsAgentDevice?: boolean;
  supportsModelGroup?: boolean;
  supportsCompanionWorker?: boolean;
}

export function parseExecutionDevices(value: unknown): ExecutionDeviceOption[] {
  const devices = (value as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(devices)) return [];
  return devices.flatMap((item) => {
    const row = item as Record<string, unknown> | null;
    if (!row || typeof row.deviceId !== 'string' || !row.deviceId) return [];
    return [
      {
        deviceId: row.deviceId,
        name: typeof row.name === 'string' && row.name ? row.name : row.deviceId,
        platform: typeof row.platform === 'string' ? row.platform : null,
        supported: row.supported === true,
        ...(row.supportsAgentDevice === true ? { supportsAgentDevice: true } : {}),
        ...(row.supportsModelGroup === true ? { supportsModelGroup: true } : {}),
        ...(row.supportsCompanionWorker === true ? { supportsCompanionWorker: true } : {}),
      },
    ];
  });
}

export function isAbsoluteRemoteDir(value: string): boolean {
  return /^(\/|[a-zA-Z]:[\\/]|\\\\)/.test(value);
}

export { leadModelDefaultFromSession, type WorkerLeadModelDefault };

export interface CreateWorkerPopoverProps {
  leadSessionId?: string;
  open: boolean;
  onClose: () => void;
  onCreate: (form: CreateWorkerForm) => void | Promise<void>;
  title?: string;
  description?: string;
  submitLabel?: string;
  className?: string;
  deviceId?: string;
  sshRemote?: boolean;
  requireWorkerPermissionModeSupport?: boolean;
  executionDevicesEnabled?: boolean;
  projectSelectionEnabled?: boolean;
  leadAgentDeviceId?: string | null;
  actualLeadAgentDeviceId?: string | null | 'unknown';
  remoteAgentDevices?: readonly { deviceId: string; name: string }[];
  catalogHostDeviceId?: string;
  pluginEnginesEnabled?: boolean;
  leadPermissionMode?: string | null;
  leadModel?: WorkerLeadModelDefault | null;
  excludeBotId?: string | null;
  excludeBotIds?: readonly string[] | null;
  companionLaunchContext?: {
    companionName: string;
    messageCount: number;
    latestTopic?: string | null;
    initialDraft?: string;
  } | null;
}

export function CreateWorkerPopover(props: CreateWorkerPopoverProps) {
  const key = JSON.stringify([props.deviceId ?? null, props.leadSessionId ?? null]);
  return props.deviceId
    ? <ControlledLeadWorkerForm key={key} {...props} />
    : <CreateWorkerPopoverForm key={key} {...props} />;
}

function ControlledLeadWorkerForm(props: CreateWorkerPopoverProps) {
  const { devices } = useSelectableDevices();
  return <CreateWorkerPopoverForm {...props} controllerDevices={devices} />;
}

function CreateWorkerPopoverForm({
  leadSessionId,
  open,
  onClose,
  onCreate,
  title,
  description,
  submitLabel,
  className,
  deviceId: leadDeviceId,
  sshRemote,
  requireWorkerPermissionModeSupport = false,
  executionDevicesEnabled = false,
  projectSelectionEnabled = true,
  leadAgentDeviceId,
  actualLeadAgentDeviceId,
  remoteAgentDevices,
  catalogHostDeviceId,
  pluginEnginesEnabled = false,
  leadPermissionMode,
  leadModel,
  excludeBotId,
  excludeBotIds,
  companionLaunchContext,
  controllerDevices,
}: CreateWorkerPopoverProps & { controllerDevices?: readonly SelectableDevice[] }) {
  const { t } = useTranslation();
  const { confirm: confirmDialog } = useConfirmDialog();
  const navigate = useNavigate();
  const [selectedRole, setSelectedRole] = useState<string | null>(BUILTIN_WORKER_ROLES[0] ?? null);
  const [customRole, setCustomRole] = useState('');
  const [selectedBotKey, setSelectedBotKey] = useState<string | null>(null);
  const [carrySourceContext, setCarrySourceContext] = useState<boolean>(
    Boolean(companionLaunchContext && companionLaunchContext.messageCount > 0),
  );
  const companionLaunchRef = useRef(companionLaunchContext);
  companionLaunchRef.current = companionLaunchContext;
  const allBotProfiles = useBotProfiles();
  const allRemoteBots = useRemoteBotsSnapshot();
  const [moreSettingsOpen, setMoreSettingsOpen] = useState(false);
  const [remoteRoles, setRemoteRoles] = useState<{
    deviceId: string;
    prefs: WorkerRolePrefs | null;
    memory: 'host' | 'controller' | 'none';
  } | null>(null);
  const [remoteRolesRequest, setRemoteRolesRequest] = useState(0);
  const [agent, setAgent] = useState<'claude-code' | 'codex' | 'pi'>('codex');
  const [model, setModel] = useState(DEFAULT_WORKER_CREATION_PREFS.codex.model);
  const [modelPickerOpenRequest, setModelPickerOpenRequest] = useState(0);
  const modelPickerRequestSequence = useRef(0);
  const [effort, setEffort] = useState<Effort>(DEFAULT_WORKER_CREATION_PREFS.codex.effort);
  const [fast, setFast] = useState(DEFAULT_WORKER_CREATION_PREFS.codex.fast);
  const [providerSource, setProviderSource] = useState<string | null>(null);
  const [modelGroup, setModelGroup] = useState<string | null>(null);
  const [modelGroupOrigin, setModelGroupOrigin] = useState<'restored' | 'lead' | 'picked' | null>(null);
  const [initialTask, setInitialTask] = useState('');
  const [selectedWorkerPermissionMode, setSelectedWorkerPermissionMode] =
    useState<OrcaWorkerPermissionMode>(DEFAULT_ORCA_WORKER_PERMISSION_MODE);
  const owner = getDataOwnerGeneration();
  const permissionScope = useMemo(() => ({ leadDeviceId, owner }), [leadDeviceId, owner]);
  const currentPermissionScope = useRef(permissionScope);
  currentPermissionScope.current = permissionScope;
  const permissionFormOpen = useRef(open);
  permissionFormOpen.current = open;
  const permissionReadRevision = useRef(0);
  const [permissionPreference, setPermissionPreference] = useState<{
    scope: typeof permissionScope;
    value: OrcaWorkerPermissionPreference;
  } | null>(null);
  const [permissionChosen, setPermissionChosen] = useState(false);
  const [permissionResetError, setPermissionResetError] = useState<PermissionResetErrorKey | null>(null);
  const [resettingPermission, setResettingPermission] = useState(false);
  const [prefs, setPrefs] = useState<WorkerCreationPrefs>(DEFAULT_WORKER_CREATION_PREFS);
  const permissionState = permissionPreference?.scope === permissionScope ? permissionPreference.value : null;
  const permissionRoles = leadDeviceId && remoteRoles?.deviceId === leadDeviceId
    ? remoteRoles.prefs : readWorkerRolePrefs(prefs, owner.dataOwnerId);
  const rememberedRoleMode = selectedRole !== null && permissionRoles
    ? workerRoleMemory(permissionRoles, selectedRole)?.permission : undefined;
  const leadFullAccess = isFullAccessLeadPermissionMode(leadPermissionMode);
  const [prefsRestored, setPrefsRestored] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [animateDismissal, setAnimateDismissal] = useState(false);
  const [submittingVoice, setSubmittingVoice] = useState(false);
  const submittingRef = useRef(false);
  const roleInputRef = useRef<HTMLInputElement>(null);
  const taskInputRef = useRef<HTMLTextAreaElement>(null);
  const [executionDevices, setExecutionDevices] = useState<ExecutionDeviceOption[]>([]);
  const [executionDeviceId, setExecutionDeviceId] = useState<string | null>(null);
  const [executionAgentDevices, setExecutionAgentDevices] = useState<{
    deviceId: string; devices: Array<{ deviceId: string; name: string }>;
  } | null>(null);
  const [localExecutionAgentDevices, setLocalExecutionAgentDevices] = useState<ModelRouteDevices['devices']>();
  const [requestedRemoteDirMode, setRemoteDirMode] = useState<'dialogue' | 'path'>('dialogue');
  const [remoteDir, setRemoteDir] = useState('');
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const [directoryPickerInitialMode, setDirectoryPickerInitialMode] = useState<'existing' | 'browse'>('existing');
  const [executionProjectSnapshot, setExecutionProjectSnapshot] = useState<ExecutionProjectSnapshot>();
  const directoryTargetRef = useRef<{ deviceId: string | null; open: boolean; pickerOpen: boolean }>({ deviceId: null, open, pickerOpen: false });
  const [agentDeviceId, setAgentDeviceId] = useState<string | null>(null);
  const dataOwnerId = getDataOwnerGeneration().dataOwnerId;
  const modelSelectionScope = workerModelSelectionScope(dataOwnerId, leadDeviceId ?? 'local');
  const controllerDeviceId = useCurrentAuthDeviceId();
  const executionRunsHere = !!leadDeviceId && !!executionDeviceId && executionDeviceId === controllerDeviceId;
  const executionDirectoryPathAllowed = !executionRunsHere || !isSidebarWindow();
  const remoteDirMode = executionDirectoryPathAllowed ? requestedRemoteDirMode : 'dialogue';
  const workerHostDeviceId = executionRunsHere ? undefined : (executionDeviceId ?? leadDeviceId);
  const deviceId = agentDeviceId ?? workerHostDeviceId ?? undefined;
  const catalogDeviceId = modelCatalogKey(deviceId, executionDeviceId ? undefined : catalogHostDeviceId);
  const executionDevice = executionDevices.find((d) => d.deviceId === executionDeviceId) ?? null;
  const canReadExecutionDevice = (id: string) =>
    !leadDeviceId || id === controllerDeviceId || controllerDevices?.some((device) => device.deviceId === id && device.online) === true;
  const executionDeviceUnavailable = !!executionDeviceId
    && (!executionDevice?.supported || !canReadExecutionDevice(executionDeviceId));
  directoryTargetRef.current = { deviceId: executionDeviceId, open: open && !executionDeviceUnavailable, pickerOpen: directoryPickerOpen && !executionDeviceUnavailable };
  const executionProjectScope = JSON.stringify([owner, executionDeviceId]);
  const readExecutionProjects = open && !!executionDeviceId && !executionRunsHere && !executionDeviceUnavailable;
  const executionProjects = readExecutionProjects && executionProjectSnapshot?.scope === executionProjectScope
    ? executionProjectSnapshot
    : { projects: [], status: readExecutionProjects ? 'loading' as const : 'idle' as const, loading: readExecutionProjects };
  const executionProjectRows = useMemo(() => executionProjects.status === 'error' ? [] : executionProjects.projects.map(project => ({
    path: project.path,
    name: project.name,
    exists: !project.missing,
  })), [executionProjects.projects, executionProjects.status]);
  useEffect(() => { setDirectoryPickerOpen(false); }, [executionDeviceId, executionDeviceUnavailable, open]);
  const agentDevices = executionRunsHere
    ? localExecutionAgentDevices ?? []
    : executionDeviceId
      ? executionAgentDevices?.deviceId === executionDeviceId ? executionAgentDevices.devices : []
      : remoteAgentDevices;
  const companionPickerEnabled = !leadDeviceId && !sshRemote;
  useEffect(() => {
    if (!open || !companionPickerEnabled || hasLoadedBotProfiles()) return;
    void ensureBotProfilesLoaded().catch(() => {});
  }, [companionPickerEnabled, open]);
  useEffect(() => {
    if (!open || !companionPickerEnabled) {
      setSelectedBotKey(null);
    }
  }, [companionPickerEnabled, open]);
  const excludedBotKeySet = useMemo(() => {
    const set = new Set<string>();
    const addKey = (raw: string | null | undefined) => {
      if (!raw) return;
      if (raw.includes(':')) {
        set.add(raw);
      } else {
        set.add(`local:${raw}`);
      }
    };
    addKey(excludeBotId);
    for (const id of excludeBotIds ?? []) addKey(id);
    return set;
  }, [excludeBotId, excludeBotIds]);
  const executionDevicesById = useMemo(
    () => new Map(executionDevices.map((d) => [d.deviceId, d])),
    [executionDevices],
  );
  type SelectableCompanion =
    | {
        key: string;
        kind: 'local';
        id: string;
        name: string;
        description: string;
        deviceId: null;
        deviceName: null;
        supported: true;
        bot: BotProfile;
      }
    | {
        key: string;
        kind: 'remote';
        id: string;
        name: string;
        description: string;
        deviceId: string;
        deviceName: string;
        supported: boolean;
        bot: RemoteBot;
      };
  const eligibleCompanions = useMemo<SelectableCompanion[]>(() => {
    if (!companionPickerEnabled) return [];
    const list: SelectableCompanion[] = [];
    for (const bot of allBotProfiles) {
      const key = `local:${bot.id}`;
      if ((bot.status === undefined || bot.status === 'active') && !bot.hiddenAt && !excludedBotKeySet.has(key)) {
        list.push({
          key,
          kind: 'local',
          id: bot.id,
          name: bot.name,
          description: bot.description,
          deviceId: null,
          deviceName: null,
          supported: true,
          bot,
        });
      }
    }
    if (executionDevicesEnabled) {
      for (const bot of allRemoteBots) {
        if (!bot.online) continue;
        const execDev = executionDevicesById.get(bot.deviceId);
        if (!execDev) continue;
        const key = `${bot.deviceId}:${bot.id}`;
        if (excludedBotKeySet.has(key)) continue;
        list.push({
          key,
          kind: 'remote',
          id: bot.id,
          name: bot.name,
          description: bot.description,
          deviceId: bot.deviceId,
          deviceName: execDev.name || bot.deviceName,
          supported: execDev.supported && execDev.supportsCompanionWorker === true,
          bot,
        });
      }
    }
    return list;
  }, [
    allBotProfiles,
    allRemoteBots,
    companionPickerEnabled,
    excludedBotKeySet,
    executionDevicesById,
    executionDevicesEnabled,
  ]);
  const selectedCompanion = useMemo(
    () => (selectedBotKey ? eligibleCompanions.find((item) => item.key === selectedBotKey && item.supported) ?? null : null),
    [eligibleCompanions, selectedBotKey],
  );
  const [pluginEngine, setPluginEngine] = useState<PluginEngineSelection | null>(null);
  const [pluginEngineOrigin, setPluginEngineOrigin] = useState<'restored' | 'lead' | 'picked' | null>(null);
  useEffect(() => {
    if (!open) {
      setPluginEngine(null);
      setPluginEngineOrigin(null);
      setModelGroup(null);
      setModelGroupOrigin(null);
    }
  }, [open]);
  const pluginEnginesAllowed = pluginEnginesEnabled && !sshRemote && !isSharedTaskPeer(workerHostDeviceId ?? '');
  const rememberedPluginDeviceIds = useMemo(
    () => (pluginEngine?.deviceId ? [pluginEngine.deviceId] : []),
    [pluginEngine?.deviceId],
  );
  const pickerPluginEngines = usePickerPluginEngines({
    enabled: open && pluginEnginesAllowed && !executionDeviceUnavailable,
    hostDeviceId: workerHostDeviceId,
    rememberedDeviceIds: rememberedPluginDeviceIds,
  });
  const trimmedRemoteDir = remoteDir.trim();
  const remoteDirInvalid =
    !!executionDevice && remoteDirMode === 'path' && !isAbsoluteRemoteDir(trimmedRemoteDir);

  const ccCaps = useAgentCapabilities(executionDeviceUnavailable ? null : 'claude-code', catalogDeviceId);
  const codexCaps = useAgentCapabilities(executionDeviceUnavailable ? null : 'codex', catalogDeviceId);
  const piCaps = useAgentCapabilities(executionDeviceUnavailable ? null : 'pi', catalogDeviceId);
  const pickerAgents = useModelPickerAgents(agent, catalogDeviceId, !executionDeviceUnavailable);
  const localProviders = useProviders();
  const remoteProviders = useDeviceProviders(executionDeviceUnavailable ? undefined : catalogDeviceId);
  const providers = useMemo(
    () =>
      deviceId
        ? agentDeviceId
          ? remoteAgentProviders(remoteProviders.providers)
          : remoteProviders.providers
        : localProviders.providers,
    [agentDeviceId, deviceId, localProviders.providers, remoteProviders.providers],
  );
  const providersLoading = deviceId ? remoteProviders.loading : localProviders.loading;
  const providersError = deviceId ? remoteProviders.error : null;
  const visibilityVersion = useModelVisibilityVersion();
  useAgentDeviceModelMemoryVersion();
  const activeCapabilitiesState = agent === 'codex' ? codexCaps : agent === 'pi' ? piCaps : ccCaps;
  const activeCaps = activeCapabilitiesState.capabilities;
  const hostCaps = useAgentCapabilities(leadDeviceId ? 'claude-code' : null, leadDeviceId);
  const leadComputer = useDeviceLinkDeviceList()?.find(device => device.deviceId === leadDeviceId);
  const projectTargetEnabled = projectSelectionEnabled && !!leadSessionId
    && !sshRemote && !executionDeviceId && !isSidebarWindow() && !isSharedTaskPeer(leadDeviceId ?? '');
  const projectEnabled = projectTargetEnabled && (!leadDeviceId
    || (!hostCaps.loading && !hostCaps.error && hostCaps.capabilities?.supportsOrcaWorkerProject === true));
  const dialogueAllowed = projectEnabled && (!leadDeviceId || hostCaps.capabilities?.supportsOrcaWorkerDialogue === true);
  const project = useWorkerProjectSelection(open, leadSessionId, projectEnabled, {
    deviceId: leadDeviceId,
    active: projectTargetEnabled,
    windows: leadComputer?.platform === 'win32',
  });
  const projectCapabilityBlocked = !!leadDeviceId && projectTargetEnabled && ((!projectEnabled && project.explicitSelection) || (project.dialogueSelected && !dialogueAllowed));
  const taskHostCaps = leadDeviceId ? hostCaps.capabilities : activeCaps;
  const supportsWorkerPermissionModeSelection =
    !leadDeviceId || taskHostCaps?.supportsOrcaWorkerPermissionMode === true;
  const leadDefaultsFullAccess = leadFullAccess && supportsWorkerPermissionModeSelection
    && (!leadDeviceId || permissionState?.followsLeadPermissionDefault === true);
  const followingPermission = !permissionChosen && (
    leadDefaultsFullAccess ||
    permissionState?.override === null ||
    (!leadDeviceId && !permissionState && !rememberedRoleMode && workerPermissionOverride(prefs, owner.dataOwnerId) === null)
  );
  const effectivePermission: OrcaWorkerPermissionMode = followingPermission
    ? (leadDefaultsFullAccess
      ? 'bypassPermissions'
      : permissionState?.defaultMode ?? DEFAULT_ORCA_WORKER_PERMISSION_MODE)
    : permissionChosen ? selectedWorkerPermissionMode
      : rememberedRoleMode ?? permissionState?.override ?? selectedWorkerPermissionMode;
  const remoteWorkerPermissionModeUnsupported =
    !!leadDeviceId
    && taskHostCaps !== null
    && taskHostCaps?.supportsOrcaWorkerPermissionMode !== true;
  const agentLocationSelectable =
    !executionDeviceUnavailable
    && agentDevices !== undefined
    && sshRemote !== true
    && (!executionDeviceId || executionDevice?.supportsAgentDevice === true)
    && (!leadDeviceId || hostCaps.capabilities?.supportsOrcaWorkerAgentDevice === true);
  const inheritedLeadAgentDeviceId =
    actualLeadAgentDeviceId !== undefined
      ? actualLeadAgentDeviceId
      : (leadAgentDeviceId ?? null);
  const hostPluginEnginesAllowed =
    agentLocationSelectable || !!executionDeviceId || inheritedLeadAgentDeviceId === null;
  const visiblePluginEngines = useMemo(
    () => (agentLocationSelectable
      ? pickerPluginEngines.engines
      : pickerPluginEngines.engines.filter((engine) => {
          const matchesSelected = pluginEngine !== null
            && (engine.deviceId ?? null) === (pluginEngine.deviceId ?? null)
            && engine.providerId === pluginEngine.providerId;
          return matchesSelected || (!engine.deviceId && hostPluginEnginesAllowed);
        })),
    [agentLocationSelectable, hostPluginEnginesAllowed, pickerPluginEngines.engines, pluginEngine],
  );
  const activePluginEngine = useMemo(
    () => {
      if (!pluginEnginesAllowed) return null;
      const resolved = resolveActivePluginEngine(visiblePluginEngines, pluginEngine, undefined, providers);
      if (pluginEngineOrigin !== 'picked' && resolved?.modelId !== pluginEngine?.modelId) return null;
      return resolved;
    },
    [pluginEnginesAllowed, visiblePluginEngines, pluginEngine, pluginEngineOrigin, providers],
  );
  const pluginEnginePicker = useMemo(
    () => pluginEnginesAllowed && (visiblePluginEngines.length > 0 || (agentLocationSelectable && pickerPluginEngines.hasSources) || !!activePluginEngine)
      ? {
          engines: visiblePluginEngines,
          active: activePluginEngine
            ? {
                providerId: activePluginEngine.engine.providerId,
                modelId: activePluginEngine.modelId,
                ...(activePluginEngine.engine.deviceId ? { deviceId: activePluginEngine.engine.deviceId } : {}),
                ...(activePluginEngine.effort ? { effort: activePluginEngine.effort } : {}),
              }
            : null,
          readCatalogue: pickerPluginEngines.readCatalogue,
          onSelect: (selection: PluginEngineSelection) => {
            interactedRef.current = true;
            modelSelectionChosenRef.current = true;
            restoredModelSelectionRef.current = false;
            setModelGroup(null);
            setModelGroupOrigin(null);
            setPluginEngineOrigin('picked');
            setAgentDeviceId(selection.deviceId ?? null);
            setPluginEngine((previous) => {
              const sameChoice = previous?.providerId === selection.providerId
                && (previous?.deviceId ?? null) === (selection.deviceId ?? null);
              const effort = selection.effort ?? (sameChoice ? previous?.effort : undefined);
              return {
                providerId: selection.providerId,
                modelId: selection.modelId,
                ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
                ...(effort ? { effort } : {}),
              };
            });
          },
        }
      : undefined,
    [pluginEnginesAllowed, visiblePluginEngines, agentLocationSelectable, pickerPluginEngines.hasSources, pickerPluginEngines.readCatalogue, activePluginEngine],
  );
  const modelGroupsAllowed = open && !executionDeviceUnavailable
    && (!leadDeviceId || taskHostCaps?.supportsOrcaWorkerModelGroup === true)
    && (!executionDeviceId || executionDevice?.supportsModelGroup === true);
  const localModelGroups = useModelGroups(modelGroupsAllowed && !workerHostDeviceId);
  const remoteModelGroups = useDeviceModelGroups(modelGroupsAllowed ? workerHostDeviceId : null, true);
  const modelGroupsConfig = workerHostDeviceId ? remoteModelGroups.config : localModelGroups.config;
  const workerModelGroups: ModelGroupsPickerProps | undefined = modelGroupsAllowed && modelGroupsConfig
    ? {
        config: modelGroupsConfig,
        active: modelGroup ? { type: 'route', id: modelGroup } : null,
        onSelect: (selection) => {
          interactedRef.current = true;
          modelSelectionChosenRef.current = true;
          restoredModelSelectionRef.current = false;
          setPluginEngine(null);
          setPluginEngineOrigin(null);
          setAgentDeviceId(null);
          setModelGroup(selection.id);
          setModelGroupOrigin('picked');
        },
        ...(sshRemote ? {} : {
          onAttach: (selection) => {
            interactedRef.current = true;
            modelSelectionChosenRef.current = true;
            restoredModelSelectionRef.current = false;
            if (!isExpandedModelGroupId(selection.id)) {
              setPluginEngine(null);
              setPluginEngineOrigin(null);
            }
            setModelGroup(selection.id);
            setModelGroupOrigin('picked');
          },
        }),
      }
    : undefined;
  const activeModels = useMemo(() => {
    return selectWorkerModels({
      agent,
      capabilities: activeCaps,
      deviceId,
      providers,
      providersLoading,
      providersError,
      providersUnsupported: deviceId ? remoteProviders.unsupported : false,
      excludeSubscriptionDirect: sshRemote === true,
      excludeChatBridgedCodex: sshRemote === true,
      isVisible: deviceId
        ? undefined
        : (providerId, catalogModel) => isModelEnabled(agent, providerId, catalogModel),
    });
  }, [
    activeCaps,
    agent,
    deviceId,
    providers,
    providersError,
    providersLoading,
    remoteProviders.unsupported,
    sshRemote,
    visibilityVersion,
  ]);
  const currentModel = activeModels.find((m) => m.id === model);
  const modelCatalogLoading = executionDeviceUnavailable || activeCapabilitiesState.loading || providersLoading;
  const remoteModelListBlocked =
    !!deviceId &&
    (activeCapabilitiesState.loading ||
      activeCapabilitiesState.error !== null ||
      providersLoading ||
      (!!providersError && !remoteProviders.unsupported));

  const routableProviders = useMemo(
    () =>
      filterChatBridgedCodexProviders(
        connectedProvidersForAgent(providers, agent),
        agent,
        sshRemote === true && !deviceId,
      ),
    [agent, deviceId, providers, sshRemote],
  );
  const narrowProviderSource = useCallback(
    (candidate: string | null, modelId: string): string | null => {
      if (!candidate || (deviceId && remoteProviders.unsupported)) return null;
      const provider = routableProviders.find((p) => p.id === candidate);
      if (!provider || !providerOffersModel(provider, modelId, agent)) return null;
      const catalogModel = getModel(provider, modelId, agent);
      return catalogModel &&
        isModelSelectableForNewRoute(catalogModel, { userProvider: provider.source === 'user' })
        ? candidate
        : null;
    },
    [agent, deviceId, remoteProviders.unsupported, routableProviders],
  );

  const providerFastSupported = useCallback(
    (candidate: string | null, modelId: string): boolean => {
      const sourceId =
        candidate ?? effectiveSourceIdForModel(routableProviders, null, modelId, agent);
      if (!sourceId) {
        return deviceId
          ? !!activeModels.find((m) => m.id === modelId)?.supportsFastMode
          : false;
      }
      const provider = routableProviders.find((p) => p.id === sourceId);
      return modelSupportsFastMode(provider, modelId, agent);
    },
    [activeModels, agent, deviceId, routableProviders],
  );
  const currentModelSupportsFast = Boolean(
    (agent === 'codex' || agent === 'pi') &&
      activeCaps?.hasFastMode &&
      providerFastSupported(narrowProviderSource(providerSource, model), model),
  );
  const routeEffortMetaFor = useCallback(
    (modelId: string): { efforts: readonly string[]; defaultEffort: string | null } | undefined => {
      const flat = activeModels.find((m) => m.id === modelId);
      const sourceId = narrowProviderSource(providerSource, modelId)
        ?? effectiveSourceIdForModel(routableProviders, null, modelId, agent);
      const provider = sourceId
        ? (deviceId ? connectedProvidersForAgent(providers, agent) : routableProviders).find(
            (p) => p.id === sourceId,
          )
        : undefined;
      const entry = provider ? getModel(provider, modelId, agent) : undefined;
      return entry?.efforts ? entry : flat;
    },
    [
      activeModels,
      agent,
      deviceId,
      narrowProviderSource,
      providerSource,
      providers,
      routableProviders,
    ],
  );
  const noAvailableLocalModels =
    prefsRestored &&
    !deviceId &&
    !modelCatalogLoading &&
    (activeCaps !== null || activeCapabilitiesState.error !== null) &&
    activeModels.length === 0;

  const leadHasWork = !!leadSessionId;
  const defaultTaskFor = useCallback(
    (role: string | null, roles: WorkerRolePrefs) => {
      if (role === null) return '';
      const remembered = workerRoleMemory(roles, role)?.task;
      if (remembered !== undefined) return remembered;
      const key = leadHasWork ? workerStarterTaskKey(role) : null;
      return key ? t(key) : '';
    },
    [leadHasWork, t],
  );
  const defaultTaskForRef = useRef(defaultTaskFor);
  defaultTaskForRef.current = defaultTaskFor;
  const focusCustomRoleRef = useRef(false);

  const leadAgentDeviceIdRef = useRef(leadAgentDeviceId ?? null);
  leadAgentDeviceIdRef.current = leadAgentDeviceId ?? null;
  const leadModelRef = useRef(leadModel ?? null);
  leadModelRef.current = leadModel ?? null;
  const leadModelKey = leadModel
    ? JSON.stringify([
        leadModel.agent,
        leadModel.model,
        leadModel.effort ?? '',
        leadModel.fast ?? false,
        leadModel.providerId ?? null,
        leadModel.modelGroup ?? null,
        pluginEnginesAllowed,
      ])
    : null;
  const leadModelKeyRef = useRef<string | null>(leadModelKey);
  leadModelKeyRef.current = leadModelKey;
  const modelSelectionChosenRef = useRef(false);
  const restoredModelSelectionRef = useRef(false);
  const appliedLeadModelKeyRef = useRef<string | null>(null);
  const interactedRef = useRef(false);

  const applySavedModelRoute = useCallback((selection: WorkerSavedModelRoute) => {
    modelSelectionChosenRef.current = true;
    restoredModelSelectionRef.current = true;
    appliedLeadModelKeyRef.current = null;
    if (isWorkerPluginEngineSelection(selection)) {
      setPluginEngine({
        providerId: selection.providerId,
        modelId: selection.model,
        ...(selection.agentDeviceId ? { deviceId: selection.agentDeviceId } : {}),
        ...(selection.effort ? { effort: selection.effort as PluginEngineEffort } : {}),
      });
      setPluginEngineOrigin('restored');
      setAgentDeviceId(selection.agentDeviceId);
      setModelGroup(selection.modelGroup ?? null);
      setModelGroupOrigin(selection.modelGroup ? 'restored' : null);
      return;
    }
    if (isWorkerModelGroupSelection(selection)) {
      setPluginEngine(null);
      setPluginEngineOrigin(null);
      setAgentDeviceId(null);
      setModelGroup(selection.modelGroup);
      setModelGroupOrigin('restored');
      return;
    }
    setPluginEngine(null);
    setPluginEngineOrigin(null);
    setModelGroup(selection.modelGroup ?? null);
    setModelGroupOrigin(selection.modelGroup ? 'restored' : null);
    setAgent(selection.agent);
    setModel(selection.model);
    setEffort(selection.effort);
    setFast(selection.fast);
    setAgentDeviceId(selection.agentDeviceId);
    setProviderSource(selection.providerId);
  }, []);

  const applyLeadModelDefault = (
    lead: WorkerLeadModelDefault,
    leadLocation: string | null,
  ): void => {
    modelSelectionChosenRef.current = false;
    restoredModelSelectionRef.current = false;
    const leadRouteId = lead.modelGroup?.trim() || null;
    const leadCustomRoute = leadRouteId && !isExpandedModelGroupId(leadRouteId) ? leadRouteId : null;
    const leadSourceRoute = leadRouteId && isExpandedModelGroupId(leadRouteId) ? leadRouteId : null;
    const canUseLeadModelGroup = !sshRemote && (!leadDeviceId || taskHostCaps?.supportsOrcaWorkerModelGroup !== false);
    if (lead.agent !== 'acp') {
      setAgent(lead.agent);
      setModel(lead.model);
      setEffort((lead.effort ?? '') as Effort);
      setFast(lead.fast ?? false);
      setProviderSource(lead.providerId ?? null);
    } else {
      setAgent(DEFAULT_WORKER_CREATION_PREFS.lastAgent);
      setModel('');
      setEffort('');
      setFast(false);
      setProviderSource(null);
    }
    if (leadCustomRoute && canUseLeadModelGroup) {
      setAgentDeviceId(null);
      setPluginEngine(null);
      setPluginEngineOrigin(null);
      setModelGroup(leadCustomRoute);
      setModelGroupOrigin('lead');
      return;
    }
    setAgentDeviceId(leadLocation);
    if (lead.agent === 'acp') {
      if (pluginEnginesAllowed && lead.providerId && lead.model) {
        setPluginEngine({
          providerId: lead.providerId,
          modelId: lead.model,
          ...(leadLocation ? { deviceId: leadLocation } : {}),
          ...(lead.effort ? { effort: lead.effort as PluginEngineEffort } : {}),
        });
        setPluginEngineOrigin('lead');
        setModelGroup(leadSourceRoute && canUseLeadModelGroup ? leadSourceRoute : null);
        setModelGroupOrigin(leadSourceRoute && canUseLeadModelGroup ? 'lead' : null);
        return;
      }
      setPluginEngine(null);
      setPluginEngineOrigin(null);
      setModelGroup(null);
      setModelGroupOrigin(null);
      return;
    }
    setPluginEngine(null);
    setPluginEngineOrigin(null);
    setModelGroup(leadSourceRoute && canUseLeadModelGroup ? leadSourceRoute : null);
    setModelGroupOrigin(leadSourceRoute && canUseLeadModelGroup ? 'lead' : null);
  };
  const applyLeadModelDefaultRef = useRef(applyLeadModelDefault);
  applyLeadModelDefaultRef.current = applyLeadModelDefault;

  const restoreForm = (stored: WorkerCreationPrefs, roles: WorkerRolePrefs, prefsFromHost: boolean) => {
    const role = listedWorkerRoles(roles)[0] ?? null;
    const roleMemory = role === null ? undefined : workerRoleMemory(roles, role);
    const selection = sshRemote
      ? undefined
      : roleMemory?.modelSelectionByHost?.[modelSelectionScope]
        ?? stored.modelSelectionByHost?.[modelSelectionScope];
    const leadLocation = leadAgentDeviceIdRef.current;
    const currentLeadModel = leadModelRef.current;
    setPrefs(stored);
    if (selection) {
      applySavedModelRoute(selection);
    } else if (currentLeadModel) {
      applyLeadModelDefault(currentLeadModel, leadLocation);
      appliedLeadModelKeyRef.current = leadModelKeyRef.current;
    } else {
      const rememberedAgent = stored.lastAgent;
      const agentPrefs = stored[rememberedAgent];
      modelSelectionChosenRef.current = false;
      restoredModelSelectionRef.current = false;
      appliedLeadModelKeyRef.current = null;
      setPluginEngine(null);
      setPluginEngineOrigin(null);
      setModelGroup(null);
      setModelGroupOrigin(null);
      setAgent(rememberedAgent);
      setModel(agentPrefs.model);
      setEffort(agentPrefs.effort);
      setFast(agentPrefs.fast);
      setAgentDeviceId(leadLocation);
      setProviderSource((leadDeviceId && !prefsFromHost) || leadLocation ? null : agentPrefs.providerId);
    }
    setSelectedRole(role);
    setCustomRole('');
    const launchCtx = companionLaunchRef.current;
    if (launchCtx) {
      setCarrySourceContext(launchCtx.messageCount > 0);
      setInitialTask(launchCtx.initialDraft?.trim() ?? '');
    } else {
      setCarrySourceContext(false);
      setInitialTask(defaultTaskForRef.current(role, roles));
    }
    const rememberedMode = leadDeviceId && prefsFromHost
      ? stored.workerPermissionMode : workerPermissionOverride(stored, dataOwnerId);
    setSelectedWorkerPermissionMode(
      leadDefaultsFullAccess
        ? 'bypassPermissions'
        : (roleMemory?.permission ?? resolveOrcaWorkerPermissionMode(rememberedMode)),
    );
  };
  const restoreFormRef = useRef(restoreForm);
  restoreFormRef.current = restoreForm;
  useEffect(() => {
    if (!open) {
      setPrefsRestored(false);
      appliedLeadModelKeyRef.current = null;
      return;
    }
    setAnimateDismissal(false);
    interactedRef.current = false;
    setPermissionChosen(false);
    setPermissionResetError(null);
    if (leadDeviceId) restoreFormRef.current(DEFAULT_WORKER_CREATION_PREFS, EMPTY_WORKER_ROLE_PREFS, false);
    else {
      const stored = readWorkerCreationPrefs();
      restoreFormRef.current(stored, readWorkerRolePrefs(stored, getDataOwnerGeneration().dataOwnerId), true);
    }
    setMoreSettingsOpen(false);
    setExecutionDeviceId(null);
    setExecutionProjectSnapshot(undefined);
    setRemoteDirMode('dialogue');
    setRemoteDir('');
    setPrefsRestored(true);
  }, [leadDeviceId, modelSelectionScope, open, sshRemote]);

  useEffect(() => {
    if (
      !open
      || !prefsRestored
      || executionDeviceId
      || interactedRef.current
      || modelSelectionChosenRef.current
      || !leadModelKey
      || appliedLeadModelKeyRef.current === leadModelKey
    ) return;
    const currentLead = leadModelRef.current;
    if (!currentLead) return;
    appliedLeadModelKeyRef.current = leadModelKey;
    applyLeadModelDefaultRef.current(currentLead, leadAgentDeviceIdRef.current);
  }, [executionDeviceId, leadModelKey, open, prefsRestored]);

  const permissionRequest = useCallback(async (request?: { kind: 'reset'; confirmedFullAccess: boolean }) => {
    const api = window.electronAPI;
    const value = leadDeviceId
      ? await api.deviceLink.invoke(leadDeviceId, ORCA_WORKER_PERMISSION_PREFERENCE, request ? [request] : [])
      : await api.workerPermissionPreference?.(request);
    return parseOrcaWorkerPermissionPreference(value);
  }, [leadDeviceId]);
  useEffect(() => {
    if (!open || sshRemote || !owner.dataOwnerId) return;
    let active = true;
    const revision = permissionReadRevision.current;
    void permissionRequest().then(value => {
      if (!value || !active || currentPermissionScope.current !== permissionScope ||
          !isDataOwnerGenerationCurrent(owner) || permissionReadRevision.current !== revision) return;
      setPermissionPreference({ scope: permissionScope, value });
    }).catch(() => {});
    return () => { active = false; };
  }, [open, sshRemote, owner, permissionScope, permissionRequest]);
  useEffect(() => {
    if (!open || executionDeviceId || modelSelectionChosenRef.current) return;
    if (!pluginEngine && !modelGroup) {
      setAgentDeviceId(leadAgentDeviceId ?? null);
    } else if (!pluginEngine && modelGroup && isExpandedModelGroupId(modelGroup)) {
      setAgentDeviceId(leadAgentDeviceId ?? null);
    } else if (pluginEngine && pluginEngineOrigin === 'lead') {
      const nextDeviceId = leadAgentDeviceId ?? undefined;
      if (pluginEngine.deviceId !== nextDeviceId) {
        setPluginEngine((current) => {
          if (!current) return current;
          const { deviceId: _prev, ...rest } = current;
          return nextDeviceId ? { ...rest, deviceId: nextDeviceId } : rest;
        });
      }
      setAgentDeviceId(leadAgentDeviceId ?? null);
    }
  }, [leadAgentDeviceId, executionDeviceId, modelGroup, open, pluginEngine, pluginEngineOrigin]);

  useEffect(() => {
    if (!open || !executionDevicesEnabled) {
      setExecutionDevices([]);
      return;
    }
    let disposed = false;
    const workflows = leadDeviceId ? orcaWorkflowsForDevice(leadDeviceId) : window.electronAPI?.localDb?.orcaWorkflows;
    void Promise.resolve(workflows?.listExecutionDevices?.())
      .then((value) => {
        if (!disposed) setExecutionDevices(parseExecutionDevices(value));
      })
      .catch(() => {
        if (!disposed) setExecutionDevices([]);
      });
    return () => {
      disposed = true;
    };
  }, [executionDevicesEnabled, leadDeviceId, open]);

  useEffect(() => {
    if (!open || !executionDeviceId || executionDeviceUnavailable || executionRunsHere || !executionDevice?.supportsAgentDevice) return;
    let disposed = false;
    void window.electronAPI.deviceLink.invoke(executionDeviceId, ORCA_REMOTE_WORKER_MODELS_CHANNEL, [{}])
      .then((value) => {
        const locations = (value as { locations?: Array<{ agentDeviceId: string; name: string }> }).locations ?? [];
        if (!disposed) setExecutionAgentDevices({ deviceId: executionDeviceId,
          devices: locations.filter(location => remoteAgentDevices?.some(device => device.deviceId === location.agentDeviceId))
            .map(location => ({ deviceId: location.agentDeviceId, name: location.name })) });
      })
      .catch(() => { if (!disposed) setExecutionAgentDevices({ deviceId: executionDeviceId, devices: [] }); });
    return () => { disposed = true; };
  }, [executionDevice?.supportsAgentDevice, executionDeviceId, executionDeviceUnavailable, executionRunsHere, open, remoteAgentDevices]);

  const hostPrefs =
    !leadDeviceId || (remoteRoles?.deviceId === leadDeviceId && remoteRoles.memory === 'host');
  const selectExecutionDevice = useCallback(
    (next: string | null) => {
      if (next === executionDeviceId) return;
      restoredModelSelectionRef.current = false;
      modelSelectionChosenRef.current = false;
      setPluginEngine(null);
      setPluginEngineOrigin(null);
      setModelGroup(null);
      setModelGroupOrigin(null);
      setExecutionDeviceId(next);
      setExecutionProjectSnapshot(undefined);
      setSelectedBotKey((prev) => {
        if (!prev) return null;
        const expectedPrefix = next ? `${next}:` : 'local:';
        return prev.startsWith(expectedPrefix) ? prev : null;
      });
      setAgentDeviceId(next ? null : leadAgentDeviceIdRef.current);
      setRemoteDirMode('dialogue');
      setRemoteDir('');
      setProviderSource(next || (leadDeviceId && !hostPrefs) ? null : prefs[agent].providerId);
    },
    [agent, executionDeviceId, hostPrefs, leadDeviceId, prefs],
  );

  useEffect(() => {
    if (
      !supportsWorkerPermissionModeSelection
      && selectedWorkerPermissionMode !== 'auto'
    ) {
      setSelectedWorkerPermissionMode('auto');
    }
  }, [selectedWorkerPermissionMode, supportsWorkerPermissionModeSelection]);

  const customModelGroup = modelGroup && !isExpandedModelGroupId(modelGroup) ? modelGroup : null;
  const attachedSourceRoute = modelGroup && isExpandedModelGroupId(modelGroup) ? modelGroup : null;
  const hostCapsPending = Boolean(leadDeviceId && taskHostCaps === null && !hostCaps.error);
  const modelGroupsLoaded = !executionDeviceUnavailable && !hostCapsPending && (
    !modelGroupsAllowed
    || (workerHostDeviceId
      ? (remoteModelGroups.config !== null || remoteModelGroups.unsupported)
      : (localModelGroups.loaded || localModelGroups.loadFailed))
  );
  const modelGroupResolved = !!modelGroup && !!modelGroupsConfig
    && !!findModelGroupRoute(modelGroupsConfig, { type: 'route', id: modelGroup });
  const pluginEngineLoading = Boolean(
    pluginEngine && !activePluginEngine && pluginEnginesAllowed
    && (executionDeviceUnavailable || (pickerPluginEngines.isDeviceSettled
      && !pickerPluginEngines.isDeviceSettled(pluginEngine.deviceId ?? null))),
  );
  const restoredPluginEngineUnavailable =
    pluginEngineOrigin === 'restored'
    && pluginEngine !== null
    && !activePluginEngine
    && !pluginEngineLoading;
  const restoredModelGroupUnavailable =
    modelGroupOrigin === 'restored'
    && customModelGroup !== null
    && modelGroupsLoaded
    && (!modelGroupsAllowed || !modelGroupResolved);
  const customModelGroupLoading =
    modelGroupOrigin === 'restored'
    && customModelGroup !== null
    && (hostCapsPending || (modelGroupsAllowed && !modelGroupsLoaded));

  useEffect(() => {
    if (!open || !prefsRestored || !modelGroup || !modelGroupsLoaded) return;
    if (modelGroupsAllowed && modelGroupResolved) return;
    if (attachedSourceRoute && (modelGroupOrigin === 'lead' || modelGroupOrigin === 'restored')) {
      setModelGroup(null);
      setModelGroupOrigin(null);
      return;
    }
    if (customModelGroup && modelGroupOrigin === 'lead') {
      setModelGroup(null);
      setModelGroupOrigin(null);
      const currentLead = leadModelRef.current;
      if (currentLead?.agent === 'acp' && pluginEnginesAllowed && currentLead.providerId && currentLead.model) {
        setPluginEngine({
          providerId: currentLead.providerId,
          modelId: currentLead.model,
          ...(leadAgentDeviceIdRef.current ? { deviceId: leadAgentDeviceIdRef.current } : {}),
          ...(currentLead.effort ? { effort: currentLead.effort as PluginEngineEffort } : {}),
        });
        setPluginEngineOrigin('lead');
      }
    }
  }, [
    attachedSourceRoute,
    customModelGroup,
    modelGroup,
    modelGroupOrigin,
    modelGroupResolved,
    modelGroupsAllowed,
    modelGroupsLoaded,
    open,
    pluginEnginesAllowed,
    prefsRestored,
  ]);

  useEffect(() => {
    if (!open || !prefsRestored || !pluginEngine || pluginEngineOrigin !== 'lead') return;
    if (activePluginEngine || pluginEngineLoading) return;
    setPluginEngine(null);
    setPluginEngineOrigin(null);
    if (modelGroupOrigin === 'lead') {
      setModelGroup(null);
      setModelGroupOrigin(null);
    }
  }, [activePluginEngine, modelGroupOrigin, open, pluginEngine, pluginEngineLoading, pluginEngineOrigin, prefsRestored]);

  const rememberedSourceUnavailable = restoredModelSelectionRef.current
    && !pluginEngine && !customModelGroup
    && providerSource !== null && narrowProviderSource(providerSource, model) !== providerSource;

  useEffect(() => {
    if (!open || !prefsRestored || modelCatalogLoading || rememberedSourceUnavailable || pluginEngine || customModelGroup) return;
    const models = activeModels;
    if (models.length === 0) return;
    let selected = models.find((m) => m.id === model);
    if (!selected) {
      if (restoredModelSelectionRef.current) return;
      selected = models.find((m) => m.newSessionDefault?.includes(agent)) ?? models[0];
      setModel(selected.id);
    }
    const effortMeta = routeEffortMetaFor(selected.id) ?? selected;
    const metaEfforts: readonly string[] = effortMeta.efforts;
    if (metaEfforts.length > 0 && !metaEfforts.includes(effort)) {
      setEffort(effortMeta.defaultEffort ?? metaEfforts[metaEfforts.length - 1]);
    }
    if (providerSource !== null) {
      const narrowed = narrowProviderSource(providerSource, selected.id);
      if (narrowed !== providerSource && !restoredModelSelectionRef.current) setProviderSource(narrowed);
    }
  }, [
    activeModels,
    agent,
    customModelGroup,
    effort,
    model,
    modelCatalogLoading,
    narrowProviderSource,
    open,
    pluginEngine,
    prefsRestored,
    rememberedSourceUnavailable,
    providerSource,
    routeEffortMetaFor,
  ]);

  useEffect(() => {
    if (!modelCatalogLoading && !rememberedSourceUnavailable && currentModel && !currentModelSupportsFast && fast) {
      setFast(false);
    }
  }, [currentModel, currentModelSupportsFast, fast, modelCatalogLoading, rememberedSourceUnavailable]);

  const vendorKey = agentKindToVendor(agent);
  const updateAgent = useCallback(
    (nextAgent: 'claude-code' | 'codex' | 'pi') => {
      if (nextAgent === agent) return;
      interactedRef.current = true;
      modelSelectionChosenRef.current = true;
      restoredModelSelectionRef.current = false;
      const snapshot: WorkerCreationPrefs = {
        ...prefs,
        [agent]: deviceId
          ? prefs[agent]
          : {
              model,
              effort,
              fast,
              providerId: providerSource,
            },
      };
      setPrefs(snapshot);
      setPluginEngine(null);
      setPluginEngineOrigin(null);
      setModelGroup(null);
      setModelGroupOrigin(null);
      setAgent(nextAgent);
      const remembered = snapshot[nextAgent];
      setModel(remembered.model);
      setEffort(remembered.effort);
      setFast(remembered.fast);
      setProviderSource(!agentDeviceId && !executionDeviceId && hostPrefs ? remembered.providerId : null);
    },
    [agent, agentDeviceId, deviceId, effort, executionDeviceId, fast, hostPrefs, model, prefs, providerSource],
  );

  const updateModel = useCallback(
    (nextModel: string) => {
      interactedRef.current = true;
      modelSelectionChosenRef.current = true;
      restoredModelSelectionRef.current = false;
      setModel(nextModel);
      const effortMeta = routeEffortMetaFor(nextModel);
      const metaEfforts: readonly string[] = effortMeta?.efforts ?? [];
      if (effortMeta && metaEfforts.length > 0 && !metaEfforts.includes(effort)) {
        setEffort(effortMeta.defaultEffort ?? metaEfforts[metaEfforts.length - 1]);
      }
      const narrowed = narrowProviderSource(providerSource, nextModel);
      setProviderSource(narrowed);
      if (!providerFastSupported(narrowed, nextModel)) {
        setFast(false);
      }
    },
    [effort, narrowProviderSource, providerFastSupported, providerSource, routeEffortMetaFor],
  );

  const handleProviderChange = useCallback(
    (providerId: string | null, modelId?: string, reconciledEffort?: Effort, reconciledFast?: boolean | 'ultrafast') => {
      interactedRef.current = true;
      modelSelectionChosenRef.current = true;
      restoredModelSelectionRef.current = false;
      const nextModel = modelId ?? model;
      const narrowed = narrowProviderSource(providerId, nextModel);
      const effectiveBefore = providerSource ?? effectiveSourceIdForModel(routableProviders, null, model, agent);
      setProviderSource(narrowed);
      if (!modelId) return;
      if (modelId === model && narrowed !== null && narrowed === effectiveBefore && reconciledEffort === undefined && reconciledFast === undefined) {
        if (!deviceId && currentModel && currentModel.efforts.length > 0) {
          setProviderModelChoice(agent, narrowed, modelId, effort);
        }
        return;
      }
      setModel(modelId);
      const available = activeModels.find((m) => m.id === modelId);
      if (!available) return;
      const effortSourceId =
        narrowed ?? effectiveSourceIdForModel(routableProviders, null, modelId, agent);
      const effortSourceProvider = effortSourceId
        ? routableProviders.find((p) => p.id === effortSourceId)
        : undefined;
      const sourceEntry = effortSourceProvider
        ? getModel(effortSourceProvider, modelId, agent)
        : undefined;
      const effortMeta = sourceEntry?.efforts ? sourceEntry : available;
      const validEfforts: readonly string[] = effortMeta.efforts;
      const remembered =
        reconciledEffort ??
        (!deviceId && providerId ? getProviderModelEffort(agent, providerId, modelId) : undefined);
      let nextEffort: Effort | null = null;
      if (remembered && validEfforts.includes(remembered)) {
        nextEffort = remembered;
      } else if (validEfforts.length > 0) {
        nextEffort = effortMeta.defaultEffort ?? effortMeta.efforts[effortMeta.efforts.length - 1];
      }
      if (nextEffort) setEffort(nextEffort);
      if (!deviceId && effortSourceId && nextEffort) {
        setProviderModelChoice(agent, effortSourceId, modelId, nextEffort);
      }
      if (!providerFastSupported(narrowed, modelId)) {
        setFast(false);
      } else {
        const rememberedFast = !deviceId && providerId
          ? getProviderModelFast(agent, providerId, modelId)
          : undefined;
        setFast((reconciledFast ?? rememberedFast) === true);
      }
    },
    [
      activeModels,
      agent,
      currentModel,
      deviceId,
      effort,
      model,
      narrowProviderSource,
      providerFastSupported,
      providerSource,
      routableProviders,
    ],
  );

  const modelMemory = useMemo(
    () =>
      agentDeviceId
        ? agentDeviceModelMemoryAccessors(agentDeviceId)
        : deviceId
          ? undefined
          : LOCAL_WORKER_MODEL_MEMORY,
    [agentDeviceId, deviceId],
  );
  const activeMemorySourceId = !modelMemory
    ? null
    : narrowProviderSource(providerSource, model)
      ?? effectiveSourceIdForModel(routableProviders, null, model, agent);
  const updateEffort = useCallback(
    (next: Effort) => {
      setEffort(next);
      if (modelMemory && activeMemorySourceId && model) {
        modelMemory.setEffort(agent, activeMemorySourceId, model, next);
      }
    },
    [activeMemorySourceId, agent, model, modelMemory],
  );
  const updateFast = useCallback(
    (enabled: boolean | 'ultrafast') => {
      setFast(enabled);
      if (modelMemory && activeMemorySourceId && model) {
        modelMemory.setFast(agent, activeMemorySourceId, model, enabled);
      }
    },
    [activeMemorySourceId, agent, model, modelMemory],
  );

  const remoteAgentOptions = useMemo<RemoteAgentSelectorOptions | undefined>(
    () =>
      agentLocationSelectable && agentDevices && (agentDevices.length > 0 || !!executionDeviceId)
        ? {
            devices: agentDevices,
            catalogHostDeviceId: executionDeviceId ? undefined : catalogHostDeviceId,
            selectedDeviceId: agentDeviceId,
            ...(workerHostDeviceId ? { homeDeviceId: workerHostDeviceId } : { localModelMemory: LOCAL_WORKER_MODEL_MEMORY }),
            deviceModelMemory: agentDeviceModelMemoryAccessors,
          }
        : undefined,
    [agentDeviceId, agentLocationSelectable, workerHostDeviceId, agentDevices, executionDeviceId, catalogHostDeviceId],
  );
  const agentDeviceName = agentDeviceId
    ? (agentDevices?.find((device) => device.deviceId === agentDeviceId)?.name ?? null)
    : null;

  const remoteRolePrefs =
    leadDeviceId && remoteRoles?.deviceId === leadDeviceId ? remoteRoles.prefs : null;
  const localRolePrefs = useMemo(() => readWorkerRolePrefs(prefs, dataOwnerId), [dataOwnerId, prefs]);
  const rolePrefs = leadDeviceId ? (remoteRolePrefs ?? EMPTY_WORKER_ROLE_PREFS) : localRolePrefs;
  const rolesEditable = !leadDeviceId || remoteRolePrefs !== null;
  const listedRoles = useMemo(() => listedWorkerRoles(rolePrefs), [rolePrefs]);
  const builtinRoleName = useCallback(
    (role: string) => t(`orca.createWorker.templates.${role}.name`),
    [t],
  );
  const roleDisplayName = (role: string) =>
    BUILTIN_WORKER_ROLES.includes(role) ? builtinRoleName(role) : role;
  const customTemplate = selectedRole === null;
  const activeRole = selectedCompanion
    ? (selectedCompanion.name.trim().slice(0, 32) || 'teammate')
    : (selectedRole ?? resolveCustomWorkerRole(customRole, builtinRoleName));
  const selectCompanion = useCallback(
    (choice: SelectableCompanion | null) => {
      interactedRef.current = true;
      if (!choice) {
        setSelectedBotKey(null);
        return;
      }
      if (!choice.supported) return;
      if (choice.kind === 'remote') {
        if (executionDeviceId !== choice.deviceId) {
          selectExecutionDevice(choice.deviceId);
        } else {
          modelSelectionChosenRef.current = false;
          restoredModelSelectionRef.current = false;
          setPluginEngine(null);
          setPluginEngineOrigin(null);
          setModelGroup(null);
          setModelGroupOrigin(null);
        }
        setSelectedBotKey(choice.key);
        return;
      }
      if (executionDeviceId !== null) {
        selectExecutionDevice(null);
      }
      setSelectedBotKey(choice.key);
      modelSelectionChosenRef.current = false;
      restoredModelSelectionRef.current = false;
      setPluginEngine(null);
      setPluginEngineOrigin(null);
      setModelGroup(null);
      setModelGroupOrigin(null);
      const bot = choice.bot;
      const primaryRoute = bot.capabilities?.modelChain?.[0];
      const rawHarness = primaryRoute?.harness ?? bot.capabilities?.harness;
      const nextAgent: 'claude-code' | 'codex' | 'pi' | null =
        rawHarness === 'claude' ? 'claude-code'
          : rawHarness === 'codex' ? 'codex'
            : rawHarness === 'pi' ? 'pi'
              : null;
      const nextModel = (primaryRoute?.model ?? bot.capabilities?.model ?? '').trim();
      const nextProvider = primaryRoute?.providerId ?? bot.capabilities?.providerId ?? null;
      const nextEffort = (primaryRoute?.effort ?? bot.capabilities?.effort ?? '') as Effort;
      const nextFast = primaryRoute?.fastMode ?? bot.capabilities?.fastMode ?? false;
      const nextLocation = primaryRoute?.agentDeviceId ?? bot.capabilities?.agentDeviceId ?? null;
      if (rawHarness === 'acp' && nextProvider && nextModel) {
        modelSelectionChosenRef.current = true;
        restoredModelSelectionRef.current = false;
        setAgentDeviceId(nextLocation);
        setPluginEngine({
          providerId: nextProvider,
          modelId: nextModel,
          ...(nextLocation ? { deviceId: nextLocation } : {}),
          ...(nextEffort ? { effort: nextEffort as PluginEngineEffort } : {}),
        });
        setPluginEngineOrigin('restored');
        setModelGroup(primaryRoute?.modelGroup ?? null);
        setModelGroupOrigin(primaryRoute?.modelGroup ? 'restored' : null);
        return;
      }
      if (nextAgent && nextModel) {
        modelSelectionChosenRef.current = true;
        restoredModelSelectionRef.current = false;
        setPluginEngine(null);
        setPluginEngineOrigin(null);
        setModelGroup(primaryRoute?.modelGroup ?? null);
        setModelGroupOrigin(primaryRoute?.modelGroup ? 'restored' : null);
        setAgentDeviceId(nextLocation);
        setAgent(nextAgent);
        setModel(nextModel);
        setProviderSource(nextProvider);
        if (nextEffort) setEffort(nextEffort);
        setFast(nextFast);
      }
    },
    [executionDeviceId, selectExecutionDevice],
  );
  const applyRoleMemory = useCallback(
    (memory: WorkerRoleMemory | undefined) => {
      const selection =
        sshRemote || executionDeviceId
          ? undefined
          : memory?.modelSelectionByHost?.[modelSelectionScope];
      if (selection) {
        applySavedModelRoute(selection);
      }
      if (memory?.permission && supportsWorkerPermissionModeSelection && !leadDefaultsFullAccess) {
        setPermissionChosen(true);
        setSelectedWorkerPermissionMode(memory.permission);
      }
    },
    [applySavedModelRoute, executionDeviceId, leadDefaultsFullAccess, modelSelectionScope, sshRemote, supportsWorkerPermissionModeSelection],
  );
  useEffect(() => {
    if (!open || !leadDeviceId) {
      setRemoteRoles(null);
      return;
    }
    let disposed = false;
    setRemoteRoles(null);
    void Promise.resolve()
      .then(() => window.electronAPI.deviceLink.invoke(leadDeviceId, ORCA_WORKER_ROLES_GET, []))
      .then((value) => {
        if (disposed) return;
        const remote = parseOrcaWorkerRoles(value);
        const roles = fromRemoteWorkerRoles(remote, modelSelectionScope);
        setRemoteRoles({ deviceId: leadDeviceId, prefs: roles, memory: 'host' });
        const stored = fromRemoteWorkerDefaults(remote, modelSelectionScope) ?? DEFAULT_WORKER_CREATION_PREFS;
        if (interactedRef.current) {
          setPrefs(stored);
          return;
        }
        restoreFormRef.current(stored, roles, true);
      })
      .catch((error) => {
        if (disposed) return;
        const unsupported = extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
        setRemoteRoles({ deviceId: leadDeviceId, prefs: null, memory: unsupported ? 'controller' : 'none' });
        if (unsupported) {
          if (interactedRef.current) setPrefs(readWorkerCreationPrefs());
          else restoreFormRef.current(readWorkerCreationPrefs(), EMPTY_WORKER_ROLE_PREFS, false);
        }
      });
    return () => {
      disposed = true;
    };
  }, [leadDeviceId, modelSelectionScope, open, remoteRolesRequest]);
  const selectRole = useCallback(
    (next: string | null) => {
      if (next === selectedRole) return;
      setInitialTask((current) =>
        taskAfterTemplateChange(
          current,
          defaultTaskFor(selectedRole, rolePrefs),
          defaultTaskFor(next, rolePrefs),
        ),
      );
      setSelectedRole(next);
      focusCustomRoleRef.current = next === null;
      applyRoleMemory(next === null ? undefined : workerRoleMemory(rolePrefs, next));
    },
    [applyRoleMemory, defaultTaskFor, rolePrefs, selectedRole],
  );
  const removeRole = useCallback(
    async (role: string) => {
      const confirmed = await confirmDialog({
        title: t('orca.createWorker.removePresetConfirm.title', {
          role: BUILTIN_WORKER_ROLES.includes(role) ? builtinRoleName(role) : role,
        }),
        description: t('orca.createWorker.removePresetConfirm.description'),
        confirmText: t('orca.createWorker.removePresetConfirm.confirm'),
        cancelText: t('orca.createWorker.removePresetConfirm.cancel'),
      });
      if (!confirmed) return;
      if (selectedRole === role) selectRole(listedRoles.find((item) => item !== role) ?? null);
      if (leadDeviceId) {
        setRemoteRoles((current) =>
          current?.deviceId === leadDeviceId && current.prefs
            ? {
                ...current,
                prefs: {
                  ...current.prefs,
                  recentRoles: current.prefs.recentRoles.filter((item) => item !== role),
                  removedBuiltinRoles: [...current.prefs.removedBuiltinRoles, role],
                },
              }
            : current,
        );
        const mutation: OrcaWorkerRolesMutation = { kind: 'forget', role };
        void Promise.resolve()
          .then(() => window.electronAPI.deviceLink.invoke(leadDeviceId, ORCA_WORKER_ROLES_APPLY, [mutation]))
          .catch(() => setRemoteRolesRequest((value) => value + 1));
        return;
      }
      const ownerId = getDataOwnerGeneration().dataOwnerId;
      writeWorkerCreationPrefs(forgetWorkerRole(readWorkerCreationPrefs(), ownerId, role));
      setPrefs((current) => forgetWorkerRole(current, ownerId, role));
    },
    [builtinRoleName, confirmDialog, leadDeviceId, listedRoles, selectRole, selectedRole, t],
  );
  const selectedAgentDeviceId = activePluginEngine
    ? (activePluginEngine.engine.deviceId ?? null)
    : agentDeviceId;
  const inheritedAgentDeviceId = executionDeviceId
    ? null
    : activePluginEngine
      ? inheritedLeadAgentDeviceId
      : (leadAgentDeviceId ?? null);
  const agentLocationUnsendable = !agentLocationSelectable && (
    activePluginEngine
      ? selectedAgentDeviceId !== null || inheritedAgentDeviceId !== null
      : selectedAgentDeviceId !== inheritedAgentDeviceId
  );
  const restoredPluginLocationBlocked =
    pluginEngineOrigin === 'restored' && !!activePluginEngine && agentLocationUnsendable;
  const savedModelUnavailable = prefsRestored && (
    restoredPluginEngineUnavailable
    || restoredPluginLocationBlocked
    || restoredModelGroupUnavailable
    || (
      !customModelGroup
      && !pluginEngine
      && !modelCatalogLoading
      && (activeCaps !== null || activeCapabilitiesState.error !== null)
      && restoredModelSelectionRef.current
      && (rememberedSourceUnavailable || !currentModel || agentLocationUnsendable)
    )
  );
  const companionHasContext = Boolean(companionLaunchContext && companionLaunchContext.messageCount > 0);
  const companionGoalSatisfied =
    !companionLaunchContext
    || initialTask.trim().length > 0
    || (companionHasContext && carrySourceContext);
  const usingCompanionDefaults = Boolean(
    selectedCompanion && !modelSelectionChosenRef.current && !pluginEngine && !modelGroup,
  );
  const canCreate =
    !resettingPermission &&
    (!selectedBotKey || !!selectedCompanion) &&
    (!projectEnabled || project.ready) && !projectCapabilityBlocked &&
    !isSubmitting &&
    companionGoalSatisfied &&
    activeRole.length >= 1 &&
    activeRole.length <= 32 &&
    !remoteDirInvalid &&
    !executionDeviceUnavailable &&
    (!requireWorkerPermissionModeSupport || !remoteWorkerPermissionModeUnsupported) &&
    (usingCompanionDefaults
      ? selectedCompanion?.kind === 'local' || executionDevice?.supportsCompanionWorker === true
      : pluginEngine
        ? !!activePluginEngine && !agentLocationUnsendable
        : customModelGroup
          ? modelGroupsAllowed && !restoredModelGroupUnavailable && !customModelGroupLoading
          : !remoteModelListBlocked && !agentLocationUnsendable && !rememberedSourceUnavailable && !!currentModel);
  const resolvedTitle = title ?? t('orca.createWorker.title');
  const resolvedSubmitLabel = submitLabel ?? t('orca.createWorker.submit');

  const updateWorkerPermissionMode = useCallback(
    (nextMode: OrcaWorkerPermissionMode) => {
      interactedRef.current = true;
      setPermissionChosen(true);
      setSelectedWorkerPermissionMode(nextMode);
    },
    [],
  );
  const restoreDefaultPermission = async () => {
    if (!permissionState || followingPermission || resettingPermission) return;
    const isCurrent = () => currentPermissionScope.current === permissionScope && isDataOwnerGenerationCurrent(owner);
    setPermissionResetError(null);
    setResettingPermission(true);
    try {
      const full = permissionState.defaultMode === 'bypassPermissions';
      if (full && !await confirmDialog({
        title: t('newChat.chatInput.fullAccessConfirmation.title'),
        description: t('newChat.chatInput.fullAccessConfirmation.description'),
        content: <FullAccessConfirmContent />,
        describeContent: true,
        maxWidth: 440,
        confirmText: t('newChat.chatInput.fullAccessConfirmation.confirm'),
        cancelText: t('newChat.chatInput.fullAccessConfirmation.cancel'),
        confirmIcon: <TriangleAlert size={14} />,
      })) return;
      if (!isCurrent() || !permissionFormOpen.current) return;
      permissionReadRevision.current += 1;
      const value = permissionState.override === null ? permissionState
        : await permissionRequest({ kind: 'reset', confirmedFullAccess: full });
      if (!isCurrent()) return;
      if (value?.override !== null) throw new Error('Worker permission reset was not confirmed');
      permissionReadRevision.current += 1;
      interactedRef.current = true;
      setPermissionPreference({ scope: permissionScope, value });
      setPermissionChosen(false);
    } catch (error) {
      if (isCurrent()) {
        setPermissionResetError(isOrcaWorkerPrefsWindowUnavailable(error)
          ? 'orca.createWorker.permissionRestoreWindowUnavailable'
          : 'orca.createWorker.permissionRestoreFailed');
      }
    } finally {
      setResettingPermission(false);
    }
  };

  const taskVoice = useFieldVoiceInput({
    draftKey: `${open ? 'open' : 'closed'}:${selectedRole ?? 'custom'}`,
    inputRef: taskInputRef,
    value: initialTask,
    onChange: (next) => {
      interactedRef.current = true;
      setInitialTask(next);
    },
    disabled: isSubmitting,
    active: open,
  });
  const taskVoiceRef = useRef(taskVoice);
  taskVoiceRef.current = taskVoice;

  const handleCreate = useCallback(async () => {
    if (!canCreate || submittingRef.current) return;
    submittingRef.current = true;
    let submittedTask = initialTask;
    if (taskVoiceRef.current.isBusy) {
      setSubmittingVoice(true);
      try {
        const stoppedTask = await taskVoiceRef.current.stop();
        if (stoppedTask === null) {
          submittingRef.current = false;
          return;
        }
        submittedTask = stoppedTask;
      } finally {
        setSubmittingVoice(false);
      }
    }
    setIsSubmitting(true);
    const submitWorker = async (form: CreateWorkerForm) => {
      try {
        await onCreate(form);
      } catch (error) {
        const failure = leadDeviceId && projectEnabled && remoteWorkerProjectFailure(error, form);
        if (!failure) throw error;
        if (failure === 'directory') {
          toast.error(t('orca.createWorker.errors.dirRejected', { device: leadComputer?.name || t('orca.createWorker.leadComputer') }));
          await project.refreshRejectedDirectory();
        } else {
          toast.error(t('newChat.checkout.errors.missing'));
        }
      }
    };
    const starterTaskKey = workerStarterTaskKey(activeRole);
    const rememberedTask =
      starterTaskKey && submittedTask === t(starterTaskKey) ? undefined : submittedTask;
    const rememberedPermission = supportsWorkerPermissionModeSelection && !followingPermission
      ? effectivePermission
      : undefined;
    const persistSubmittedMemory = (
      rememberedRoute: WorkerSavedModelRoute | undefined,
      builtInLegacy?: { submitProviderId: string | null },
    ) => {
      if (selectedCompanion || companionLaunchContext) return;
      const withSubmission = (base: WorkerCreationPrefs): WorkerCreationPrefs => ({
        ...base,
        ...(rememberedRoute ? {
          modelSelectionByHost: {
            ...base.modelSelectionByHost,
            [modelSelectionScope]: rememberedRoute,
          },
        } : {}),
        ...(builtInLegacy ? {
          lastAgent: agent,
          [agent]: deviceId
            ? base[agent]
            : {
                model,
                effort,
                fast,
                providerId: builtInLegacy.submitProviderId,
              },
        } : {}),
      });
      const latestWithSubmission = () => {
        const updated = withSubmission(readWorkerCreationPrefs());
        return supportsWorkerPermissionModeSelection && !followingPermission
          ? withWorkerPermissionOverride(updated, dataOwnerId, effectivePermission)
          : updated;
      };
      if (leadDeviceId) {
        const memoryHome = remoteRoles?.deviceId === leadDeviceId ? remoteRoles.memory : 'none';
        const rememberHere = () => {
          const merged = latestWithSubmission();
          setPrefs(merged);
          writeWorkerCreationPrefs(merged);
        };
        if (memoryHome === 'controller') rememberHere();
        else {
          const wirePluginEngine = rememberedRoute && isWorkerPluginEngineSelection(rememberedRoute)
            ? {
                providerId: rememberedRoute.providerId,
                model: rememberedRoute.model,
                agentDeviceId: rememberedRoute.agentDeviceId,
                ...(rememberedRoute.effort ? { effort: rememberedRoute.effort } : {}),
                ...(rememberedRoute.modelGroup ? { modelGroup: rememberedRoute.modelGroup } : {}),
              }
            : undefined;
          const wireBuiltInModel = rememberedRoute && isWorkerBuiltInModelSelection(rememberedRoute)
            ? rememberedRoute
            : undefined;
          const wireModelGroup = rememberedRoute && isWorkerModelGroupSelection(rememberedRoute)
            ? rememberedRoute.modelGroup
            : undefined;
          const choice: OrcaWorkerChoice | undefined = builtInLegacy
            ? {
                agent,
                ...(agentDeviceId === null && !executionDevice
                  ? { agentModel: { model, effort, fast, providerId: builtInLegacy.submitProviderId } }
                  : {}),
                ...(wireBuiltInModel ? { route: wireBuiltInModel } : {}),
              }
            : wirePluginEngine
              ? { agent: prefs.lastAgent, route: null, pluginEngine: wirePluginEngine, modelGroup: null }
              : wireModelGroup
                ? { agent: prefs.lastAgent, route: null, pluginEngine: null, modelGroup: wireModelGroup }
                : rememberedPermission
                  ? { agent: prefs.lastAgent }
                  : undefined;
          const mutation: OrcaWorkerRolesMutation = {
            kind: 'remember',
            role: activeRole,
            ...(rememberedTask !== undefined && rememberedTask.trim() !== '' ? { task: rememberedTask } : {}),
            ...(rememberedPermission ? { permission: rememberedPermission } : {}),
            ...(wirePluginEngine ? { pluginEngine: wirePluginEngine } : {}),
            ...(wireBuiltInModel ? { model: wireBuiltInModel } : {}),
            ...(wireModelGroup ? { modelGroup: wireModelGroup } : {}),
            ...(choice ? { choice } : {}),
          };
          void Promise.resolve()
            .then(() => window.electronAPI.deviceLink.invoke(leadDeviceId, ORCA_WORKER_ROLES_APPLY, [mutation]))
            .catch((error) => {
              if (memoryHome === 'none' && extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
                rememberHere();
              }
            });
        }
      } else {
        const nextPrefsWithRole = rememberWorkerRoleSubmission(latestWithSubmission(), dataOwnerId, {
          role: activeRole,
          ...(rememberedTask !== undefined ? { task: rememberedTask } : {}),
          ...(rememberedPermission ? { permission: rememberedPermission } : {}),
          ...(rememberedRoute
            ? { model: { scope: modelSelectionScope, selection: rememberedRoute } }
            : {}),
        });
        setPrefs(nextPrefsWithRole);
        writeWorkerCreationPrefs(nextPrefsWithRole);
      }
    };
    const effectiveCarrySourceContext = companionHasContext && carrySourceContext;
    const effectiveInitialTask =
      companionLaunchContext && submittedTask.trim().length === 0 && effectiveCarrySourceContext
        ? t('orca.createWorker.companionDefaultContinueTask', {
            name: companionLaunchContext.companionName,
          })
        : submittedTask;
    if (activePluginEngine) {
      const rememberedPluginRoute: WorkerPluginEngineSelection | undefined =
        !sshRemote && !executionDevice && modelSelectionChosenRef.current
          ? {
              agent: 'acp',
              providerId: activePluginEngine.engine.providerId,
              model: activePluginEngine.modelId,
              ...(activePluginEngine.effort ? { effort: activePluginEngine.effort } : {}),
              agentDeviceId: activePluginEngine.engine.deviceId ?? null,
              ...(attachedSourceRoute && modelGroupsAllowed ? { modelGroup: attachedSourceRoute } : {}),
            }
          : undefined;
      persistSubmittedMemory(rememberedPluginRoute);
      try {
        await submitWorker({
          ...(projectEnabled ? project.fields : {}),
          role: activeRole,
          ...(selectedCompanion ? { botId: selectedCompanion.id } : {}),
          ...(companionLaunchContext ? { carrySourceContext: effectiveCarrySourceContext } : {}),
          agent: 'acp',
          model: activePluginEngine.modelId,
          ...(attachedSourceRoute && modelGroupsAllowed ? { modelGroup: attachedSourceRoute } : {}),
          ...(activePluginEngine.effort ? { effort: activePluginEngine.effort } : {}),
          providerId: activePluginEngine.engine.providerId,
          initialTask: effectiveInitialTask,
          ...(supportsWorkerPermissionModeSelection && !followingPermission
            ? { workerPermissionMode: effectivePermission }
            : {}),
          ...(followingPermission ? { followsWorkerPermissionDefault: true as const } : {}),
          ...(executionDevice
            ? {
                executionDeviceId: executionDevice.deviceId,
                executionDeviceName: executionDevice.name,
                ...(remoteDirMode === 'path' ? { workingDir: trimmedRemoteDir } : {}),
              }
            : {}),
          ...(agentLocationSelectable ? { agentDeviceId: activePluginEngine.engine.deviceId ?? null } : {}),
        });
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
      return;
    }
    const submitProviderId = narrowProviderSource(providerSource, model);
    if (customModelGroup) {
      const rememberedGroupRoute: WorkerModelGroupSelection | undefined =
        !sshRemote && !executionDevice && modelSelectionChosenRef.current
          ? { kind: 'model-group', modelGroup: customModelGroup }
          : undefined;
      persistSubmittedMemory(rememberedGroupRoute);
    } else {
      const rememberedBuiltInRoute: WorkerModelSelection | undefined =
        !sshRemote && !executionDevice && modelSelectionChosenRef.current
          ? {
              agent,
              agentDeviceId,
              model,
              effort,
              fast,
              providerId: submitProviderId,
              ...(attachedSourceRoute && modelGroupsAllowed ? { modelGroup: attachedSourceRoute } : {}),
            }
          : undefined;
      persistSubmittedMemory(rememberedBuiltInRoute, { submitProviderId });
    }
    const submitEffortMeta = routeEffortMetaFor(model) ?? currentModel;
    const submitEfforts: readonly string[] = submitEffortMeta?.efforts ?? [];
    const submitEffort = submitEfforts.length === 0
      ? undefined
      : submitEfforts.includes(effort)
        ? effort
        : (submitEffortMeta?.defaultEffort ?? undefined);
    try {
      const deferModelToCompanion = usingCompanionDefaults;
      await submitWorker({
        ...(projectEnabled ? project.fields : {}),
        role: activeRole,
        ...(selectedCompanion ? { botId: selectedCompanion.id } : {}),
        agent,
        model: deferModelToCompanion ? '' : model,
        ...(modelGroup ? { modelGroup } : {}),
        effort: deferModelToCompanion ? undefined : submitEffort,
        fast: deferModelToCompanion ? undefined : (currentModelSupportsFast ? fast : undefined),
        providerId: deferModelToCompanion ? null : submitProviderId,
        ...(companionLaunchContext ? { carrySourceContext: effectiveCarrySourceContext } : {}),
        initialTask: effectiveInitialTask,
        ...(supportsWorkerPermissionModeSelection && !followingPermission
          ? { workerPermissionMode: effectivePermission }
          : {}),
        ...(followingPermission ? { followsWorkerPermissionDefault: true as const } : {}),
        ...(executionDevice
          ? {
              executionDeviceId: executionDevice.deviceId,
              executionDeviceName: executionDevice.name,
              ...(remoteDirMode === 'path' ? { workingDir: trimmedRemoteDir } : {}),
            }
          : {}),
        ...(agentLocationSelectable && !deferModelToCompanion ? { agentDeviceId } : {}),
      });
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  }, [
    activePluginEngine,
    attachedSourceRoute,
    customModelGroup,
    projectEnabled,
    modelGroupsAllowed,
    project.fields,
    project.refreshRejectedDirectory,
    canCreate,
    prefs,
    modelSelectionScope,
    sshRemote,
    activeRole,
    agent,
    agentDeviceId,
    agentLocationSelectable,
    deviceId,
    model,
    modelGroup,
    effort,
    fast,
    providerSource,
    narrowProviderSource,
    currentModel,
    currentModelSupportsFast,
    initialTask,
    onCreate,
    routeEffortMetaFor,
    effectivePermission,
    followingPermission,
    supportsWorkerPermissionModeSelection,
    executionDevice,
    remoteDirMode,
    trimmedRemoteDir,
    dataOwnerId,
    t,
    leadDeviceId,
    leadComputer?.name,
    remoteRoles,
    selectedCompanion,
    usingCompanionDefaults,
    companionLaunchContext,
    companionHasContext,
    carrySourceContext,
  ]);

  const openerRef = useRef<HTMLElement | null>(null);
  const memberLabelId = useId();
  const templateLabelId = useId();
  const moreSettingsId = useId();
  useEffect(() => {
    if (!customTemplate || !focusCustomRoleRef.current) return;
    focusCustomRoleRef.current = false;
    roleInputRef.current?.focus();
  }, [customTemplate]);

  const leadComputerLabel = leadDeviceId ? t('orca.createWorker.leadComputer') : t('orca.createWorker.thisComputer');
  const thisComputerLabel = t('settings.remoteControl.v2.node.thisComputer');
  const executionDeviceLabel = (device: ExecutionDeviceOption) =>
    leadDeviceId && device.deviceId === controllerDeviceId ? `${device.name} · ${thisComputerLabel}` : device.name;
  const pickExecutionDirectory = async (initialMode: 'existing' | 'browse' = 'existing') => {
    if (executionDeviceUnavailable) return;
    if (!executionRunsHere) {
      setDirectoryPickerInitialMode(initialMode);
      setDirectoryPickerOpen(true);
      return;
    }
    const owner = getDataOwnerGeneration();
    try {
      const result = await window.electronAPI.showOpenDirectoryDialog();
      const current = directoryTargetRef.current;
      if (!isDataOwnerGenerationCurrent(owner) || !current.open || current.deviceId !== executionDeviceId) return;
      if (!result.canceled && result.path) {
        setRemoteDir(result.path);
        setRemoteDirMode('path');
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner) && directoryTargetRef.current.open
        && directoryTargetRef.current.deviceId === executionDeviceId) {
        toast.error(t('ccAgent.sidebar.selectFolderFailed'));
      }
    }
  };
  const selectExecutionProject = (path: string, option?: FolderPickerOption) => {
    const current = directoryTargetRef.current;
    if (!isDataOwnerGenerationCurrent(owner) || !current.open || current.deviceId !== executionDeviceId) return;
    if (option && (executionRunsHere ? option.remoteDevice !== undefined : option.remoteDevice?.deviceId !== executionDeviceId)) return;
    setRemoteDir(path);
    setRemoteDirMode(path ? 'path' : 'dialogue');
  };

  const hasMoreSettings = projectEnabled || executionDevices.length > 0;
  const moreSettingsNeedsAttention =
    (projectEnabled
      && (project.failed === true || (!!project.context && !project.context.selected.exists)))
    || remoteDirInvalid || executionDeviceUnavailable;
  const moreSettingsExpanded = moreSettingsOpen || moreSettingsNeedsAttention;
  const moreSettingsSummary = [
    projectEnabled && project.context
      ? project.dialogueSelected
        ? t('newChat.folderPicker.dialogue')
        : project.sameProject
          ? t('orca.workerProject.current')
          : workerProjectName(project.context)
      : executionDevice
        ? remoteDirMode === 'dialogue'
          ? t('newChat.folderPicker.dialogue')
          : getProjectPickerDisplayName(remoteDir, executionProjects.projects, executionDevice.deviceId)
        : null,
    executionDevices.length > 0
      ? (executionDevice ? executionDeviceLabel(executionDevice) : leadComputerLabel)
      : null,
  ]
    .filter((part): part is string => !!part)
    .join(' · ');
  const handleClose = useCallback(() => {
    if (submittingRef.current) return;
    if (taskVoiceRef.current.isBusy) void taskVoiceRef.current.cancel();
    setAnimateDismissal(true);
    onClose();
  }, [onClose]);

  return (
    <><Dialog.Root open={open} onOpenChange={(next) => { if (!next) handleClose(); }}>
      {(open || animateDismissal) && <Dialog.Portal>
      <Dialog.Overlay
        className={cn('modal-scrim fixed inset-0 z-modal flex items-center justify-center', className)}
        style={WINDOW_NO_DRAG_STYLE}
      >
      <Dialog.Content
        className="modal-panel relative z-raised max-h-[calc(100dvh-48px)] w-[500px] overflow-y-auto p-6 outline-none"
        {...(description ? {} : { 'aria-describedby': undefined })}
        onPointerDownOutside={(event) => event.preventDefault()}
        onPointerDownCapture={() => { interactedRef.current = true; }}
        onKeyDownCapture={() => { interactedRef.current = true; }}
        onClickCapture={() => { interactedRef.current = true; }}
        onInputCapture={() => { interactedRef.current = true; }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          taskInputRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => {
          if (submittingRef.current || taskVoiceRef.current.isBusy || event.isComposing || event.keyCode === 229) event.preventDefault();
        }}
        style={WINDOW_NO_DRAG_STYLE}
      >
        <div className="mb-5 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <Dialog.Title asChild>
              <span className="block text-16 font-medium text-[var(--text-primary)]">{resolvedTitle}</span>
            </Dialog.Title>
            {description ? (
              <Dialog.Description className="mt-1.5 text-12 leading-snug text-[var(--text-secondary)]">
                {description}
              </Dialog.Description>
            ) : null}
          </div>
          <Tip text={t('orca.createWorker.closeAria')}>
            <Button
              size="sm"
              variant="secondary"
              tone="quiet"
              aria-label={t('orca.createWorker.closeAria')}
              className="-m-0.5 w-7 px-0"
              disabled={isSubmitting}
              onClick={handleClose}
            >
              <X size={15} aria-hidden />
            </Button>
          </Tip>
        </div>

        {eligibleCompanions.length > 0 && (
          <div className="mb-4">
            <div
              id={memberLabelId}
              className="mb-2 text-12 font-medium text-[var(--text-tertiary)]"
            >
              {t('orca.createWorker.memberLabel')}
            </div>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-labelledby={memberLabelId}>
              <button
                type="button"
                role="radio"
                aria-checked={selectedCompanion === null}
                className={cn(
                  choiceChipClass(selectedCompanion === null),
                  'inline-flex max-w-full items-center gap-1.5 pl-1.5 pr-3',
                )}
                onClick={() => selectCompanion(null)}
              >
                <span
                  aria-hidden
                  className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)]"
                >
                  <Bot size={12} />
                </span>
                <span className="min-w-0 truncate">{t('orca.createWorker.plainWorker')}</span>
              </button>
              {eligibleCompanions.map((item) => {
                const active = selectedCompanion?.key === item.key;
                const button = (
                  <button
                    key={item.key}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={!item.supported}
                    className={cn(
                      choiceChipClass(active),
                      'inline-flex max-w-full items-center gap-1.5 pl-1.5 pr-3',
                      !item.supported && 'cursor-not-allowed opacity-55',
                    )}
                    onClick={() => selectCompanion(item)}
                  >
                    <BotAvatar bot={item.bot} size="xs" className="h-[18px] w-[18px] text-10" />
                    <span className="min-w-0 truncate">{item.name}</span>
                    {item.kind === 'remote' ? (
                      <span className="shrink-0 truncate text-10 font-normal opacity-70">
                        · {item.deviceName}
                        {!item.supported ? ` (${t('orca.createWorker.companionNeedsUpdate')})` : ''}
                      </span>
                    ) : null}
                  </button>
                );
                if (!item.supported && item.kind === 'remote') {
                  return (
                    <Tip
                      key={item.key}
                      text={t('orca.createWorker.companionNeedsUpdateTip', { device: item.deviceName })}
                    >
                      <span className="inline-flex max-w-full">{button}</span>
                    </Tip>
                  );
                }
                return button;
              })}
            </div>
            {selectedCompanion ? (
              <p className="mt-2 text-12 leading-snug text-[var(--text-secondary)]">
                {selectedCompanion.kind === 'remote'
                  ? t('orca.createWorker.remoteCompanionHint', { device: selectedCompanion.deviceName })
                  : (selectedCompanion.description.trim() || t('orca.createWorker.companionHint'))}
              </p>
            ) : null}
          </div>
        )}

        {!selectedCompanion && (
        <div className="mb-4">
          <div
            id={templateLabelId}
            className="mb-2 text-12 font-medium text-[var(--text-tertiary)]"
          >
            {t('orca.createWorker.templateLabel')}
          </div>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-labelledby={templateLabelId}>
            {listedRoles.map((role) => {
              const name = roleDisplayName(role);
              const removeLabel = t('orca.createWorker.removePreset', { role: name });
              return (
                <span key={role} className="group relative inline-flex max-w-full">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selectedRole === role}
                    className={cn(choiceChipClass(selectedRole === role), 'max-w-full truncate')}
                    onClick={() => selectRole(role)}
                  >
                    {name}
                  </button>
                  {rolesEditable ? <Tip text={removeLabel} side="top">
                    <button
                      type="button"
                      aria-label={removeLabel}
                      disabled={isSubmitting}
                      className={cn(
                        'absolute -right-1.5 -top-1.5 inline-flex h-[18px] w-[18px] items-center justify-center rounded-full p-0',
                        'border border-[var(--border-default)] bg-[var(--confirm-bg)] text-[var(--text-secondary)] outline-none',
                        'pointer-events-none opacity-0 transition-opacity duration-[var(--motion-fast)]',
                        'group-hover:pointer-events-auto group-hover:opacity-100',
                        'group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100',
                        'hover:border-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                        'focus-visible:border-[var(--text-secondary)] focus-visible:text-[var(--text-primary)]',
                      )}
                      onClick={() => void removeRole(role)}
                    >
                      <X size={10} strokeWidth={2.25} aria-hidden />
                    </button>
                  </Tip> : null}
                </span>
              );
            })}
            {customTemplate ? (
              <input
                ref={roleInputRef}
                type="text"
                aria-label={t('orca.createWorker.roleLabel')}
                className="h-8 w-[168px] max-w-full rounded-full border border-[var(--text-secondary)] bg-transparent px-3 text-13 leading-none text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] outline-none"
                placeholder={t('orca.createWorker.roleLabel')}
                value={customRole}
                maxLength={32}
                onChange={(e) => setCustomRole(e.target.value)}
              />
            ) : (
              <Tip text={t('orca.createWorker.addRole')} side="top">
                <button
                  type="button"
                  aria-label={t('orca.createWorker.addRole')}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-default)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-chip)]"
                  onClick={() => selectRole(null)}
                >
                  <Plus size={14} aria-hidden />
                </button>
              </Tip>
            )}
          </div>
        </div>
        )}

        {deviceId && remoteProviders.unsupported && (
          <div className="mb-3">
            <VendorSegmentedSwitcher
              value={vendorKey}
              width={220}
              ariaLabel={t('orca.createWorker.agentLabel')}
              onChange={(next) => updateAgent(next === 'codex' ? 'codex' : next === 'pi' ? 'pi' : 'claude-code')}
            />
          </div>
        )}

        {companionLaunchContext && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-12 font-medium text-[var(--text-tertiary)]">
              {t('orca.createWorker.companionGoalLabel')}
            </span>
            {companionHasContext ? (
              <button
                type="button"
                role="checkbox"
                aria-checked={carrySourceContext}
                onClick={() => setCarrySourceContext((v) => !v)}
                className={cn(
                  'inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-11 leading-none transition-colors outline-none',
                  carrySourceContext
                    ? 'border-[var(--text-secondary)] bg-[var(--surface-chip)] text-[var(--text-primary)]'
                    : 'border-[var(--border-default)] bg-transparent text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]',
                )}
              >
                <span
                  className={cn(
                    'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
                    carrySourceContext
                      ? 'border-[var(--text-primary)] bg-[var(--text-primary)] text-[var(--confirm-bg)]'
                      : 'border-[var(--border-default)] bg-transparent',
                  )}
                  aria-hidden
                >
                  {carrySourceContext ? <Check size={10} strokeWidth={2.75} /> : null}
                </span>
                <span className="truncate">
                  {t('orca.createWorker.carrySourceContext', {
                    name: companionLaunchContext.companionName,
                    count: companionLaunchContext.messageCount,
                  })}
                </span>
              </button>
            ) : null}
          </div>
        )}
        <div className="mb-4 rounded-xl border border-[var(--border-default)] transition-colors has-[textarea:focus]:border-[var(--text-secondary)]">
          <textarea
            ref={taskInputRef}
            aria-label={
              companionLaunchContext
                ? t('orca.createWorker.companionGoalLabel')
                : t('orca.createWorker.initialTaskLabel')
            }
            className="block h-[96px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-13 leading-snug text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] outline-none"
            placeholder={
              companionLaunchContext
                ? (companionHasContext && carrySourceContext
                  ? t('orca.createWorker.companionGoalPlaceholderWithContext', {
                      name: companionLaunchContext.companionName,
                    })
                  : t('orca.createWorker.companionGoalPlaceholderNoContext'))
                : t('orca.createWorker.initialTaskPlaceholder')
            }
            value={taskVoice.displayText}
            readOnly={taskVoice.isBusy || submittingVoice}
            onChange={(e) => setInitialTask(e.target.value)}
          />
          <div className="flex min-w-0 items-center gap-1 px-1.5 pb-1.5">
            {remoteWorkerPermissionModeUnsupported ? null : (
              <div data-testid="worker-permission-mode" className="flex min-w-0 shrink-0 items-center">
                <PermissionSelector
                  permissionMode={effectivePermission}
                  disabled={resettingPermission}
                  footer={permissionState ? (close) => (
                    followingPermission ? (
                      <p className="px-3 py-2 text-12 text-[var(--text-secondary-mid)]">
                        {t('orca.createWorker.permissionFollowingDefault', {
                          mode: t(`newChat.permissionSelector.modes.codex.${permissionState.defaultMode}.label`),
                        })}
                      </p>
                    ) : (
                      <Button type="button" variant="secondary" tone="quiet" size="sm" onClick={() => {
                        close();
                        void restoreDefaultPermission();
                      }}>
                        {t('orca.createWorker.permissionRestoreDefault', {
                          mode: t(`newChat.permissionSelector.modes.codex.${permissionState.defaultMode}.label`),
                        })}
                      </Button>
                    )
                  ) : undefined}
                  onPermissionModeChange={(mode) =>
                    void updateWorkerPermissionMode(mode as OrcaWorkerPermissionMode)
                  }
                  vendorKey={vendorKey}
                  deviceId={leadDeviceId}
                  useMorphPopover={false}
                  dense
                  ariaContext={t('orca.createWorker.permissionLabel')}
                  allowedModes={
                    supportsWorkerPermissionModeSelection
                      ? ORCA_WORKER_PERMISSION_MODES
                      : AUTO_ONLY_WORKER_PERMISSION_MODES
                  }
                  pluginEngineModes={activePluginEngine?.engine.permissionModes}
                />
              </div>
            )}
            <div className="ml-auto flex min-w-0 items-center justify-end gap-1.5">
              {deviceId && remoteProviders.unsupported && currentModelSupportsFast && (
                <FastModeToggle enabled={!!fast} onToggle={() => setFast((v) => !v)} />
              )}
              {savedModelUnavailable ? (
                <CircleAlert size={14} className="shrink-0 text-[var(--error-fg)]" aria-hidden />
              ) : null}
              {executionDeviceUnavailable ? (
                <Button type="button" size="sm" variant="secondary" disabled>
                  {t('settings.remote.deviceUnavailable')}
                </Button>
              ) : <ModelSelector
                purpose="task-config"
                openRequest={modelPickerOpenRequest}
                onOpenRequestConsumed={(request) => setModelPickerOpenRequest((pending) => pending === request ? 0 : pending)}
                ariaContext={savedModelUnavailable ? t('orca.createWorker.savedModelUnavailable') : undefined}
                fastModeConfigurable={['codex', 'pi']}
                unifiedAgents={pickerAgents}
                modelGroups={workerModelGroups}
                readModelGroupDevices={modelGroupsAllowed && workerHostDeviceId ? remoteModelGroups.read : undefined}
                onUnifiedSelect={deviceId && remoteProviders.unsupported ? undefined : (selection) => {
                  if (selection.agentDevice !== undefined && executionDeviceId && !agentLocationSelectable) return;
                  interactedRef.current = true;
                  setPluginEngine(null);
                  setPluginEngineOrigin(null);
                  setModelGroup(null);
                  setModelGroupOrigin(null);
                  modelSelectionChosenRef.current = true;
                  restoredModelSelectionRef.current = false;
                  const nextAgent = selection.engine === 'cc' ? 'claude-code' : selection.engine;
                  updateAgent(nextAgent);
                  if (selection.agentDevice !== undefined) {
                    setAgentDeviceId(selection.agentDevice?.deviceId ?? null);
                  }
                  setModel(selection.modelId);
                  setProviderSource(selection.providerId);
                  setEffort(selection.effort ?? '');
                  setFast(selection.fast);
                }}
                modelId={model}
                effort={effort}
                onModelChange={(...args: Parameters<typeof updateModel>) => {
                  setPluginEngine(null);
                  setPluginEngineOrigin(null);
                  setModelGroup(null);
                  setModelGroupOrigin(null);
                  updateModel(...args);
                }}
                onEffortChange={updateEffort}
                vendorKey={vendorKey}
                deviceId={catalogDeviceId}
                {...(pluginEnginePicker ? { pluginEngines: pluginEnginePicker } : {})}
                remoteAgent={remoteAgentOptions && !(deviceId && remoteProviders.unsupported)
                  ? remoteAgentOptions
                  : undefined}
                agentDevice={agentDeviceId ? { deviceId: agentDeviceId, name: agentDeviceName } : undefined}
                excludeSubscriptionDirect={sshRemote === true}
                excludeChatBridgedCodex={sshRemote === true}
                popoverSide="bottom"
                currentProviderId={
                  sshRemote === true ? narrowProviderSource(providerSource, model) : providerSource
                }
                onProviderChange={deviceId && remoteProviders.unsupported ? undefined : (...args: Parameters<typeof handleProviderChange>) => {
                  setPluginEngine(null);
                  setPluginEngineOrigin(null);
                  setModelGroup(null);
                  setModelGroupOrigin(null);
                  handleProviderChange(...args);
                }}
                reselectEmitsChange
                onNavigateToProviders={
                  leadDeviceId || executionDeviceId || isSidebarWindow()
                    ? undefined
                    : (target) => {
                        onClose();
                        navigate(providersSettingsPath(target));
                      }
                }
                modelMemory={modelMemory}
                fastMode={!(agent === 'codex' || agent === 'pi') ? undefined : fast}
                onFastModeChange={
                  !(agent === 'codex' || agent === 'pi') ? undefined : updateFast
                }
              />}
              <VoiceInputButton
                {...taskVoice.buttonProps}
                disabled={isSubmitting || submittingVoice}
                testId="collab-task-voice"
              />
            </div>
          </div>
        </div>
        <FieldVoiceInputNotice
          {...taskVoice.noticeProps}
          className="-mt-2 mb-4"
        />
        {permissionResetError && <ErrorNotice message={t(permissionResetError)} />}
        {projectCapabilityBlocked && <ErrorNotice
          role="status"
          message={t('orca.workerProject.remoteUnsupported')}
          actions={<Button size="sm" variant="secondary" tone="quiet" onClick={project.useDefault}>{t('orca.workerProject.useDefault')}</Button>}
        />}
        {!restoredPluginEngineUnavailable && !restoredModelGroupUnavailable && !activePluginEngine && !customModelGroup && !pluginEngineLoading && !customModelGroupLoading && noAvailableLocalModels ? (
          <p className="-mt-2 mb-4 text-12 leading-snug text-[var(--error-fg)]" role="status">
            {t('orca.createWorker.noAvailableModels', {
              agent: agent === 'codex' ? 'Codex' : agent === 'pi' ? 'Pi' : 'Claude Code',
            })}
          </p>
        ) : savedModelUnavailable ? (
          <ErrorNotice
            className="-mt-2 mb-4"
            role="status"
            message={t('orca.createWorker.savedModelUnavailable')}
            actions={(
              <Button type="button" size="sm" onClick={() => setModelPickerOpenRequest(++modelPickerRequestSequence.current)}>
                {t('orca.createWorker.reselectModel')}
              </Button>
            )}
          />
        ) : null}
        {remoteWorkerPermissionModeUnsupported && requireWorkerPermissionModeSupport ? (
          <p
            data-testid="worker-permission-mode"
            className="-mt-2 mb-4 text-12 leading-snug text-[var(--error-fg)]"
            role="status"
          >
            {t('newChat.collaboration.unsupportedRemoteHint')}
          </p>
        ) : null}

        {hasMoreSettings ? (
          <div className={cn('flex flex-col', moreSettingsExpanded ? 'mb-1' : 'mb-4')}>
            <button
              type="button"
              className="flex min-h-8 max-w-full items-center gap-1 self-start rounded-full text-13 font-medium text-[var(--settings-section-title)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              aria-expanded={moreSettingsExpanded}
              aria-controls={moreSettingsId}
              onClick={() => setMoreSettingsOpen(!moreSettingsExpanded)}
            >
              <ChevronDown
                size={14}
                aria-hidden
                className={cn('shrink-0 transition-transform', moreSettingsExpanded && 'rotate-180')}
              />
              <span className="shrink-0">{t('orca.createWorker.moreSettings')}</span>
              {!moreSettingsExpanded && moreSettingsSummary ? (
                <span
                  className="min-w-0 truncate pl-1 font-normal text-[var(--text-tertiary)]"
                  title={moreSettingsSummary}
                >
                  {moreSettingsSummary}
                </span>
              ) : null}
            </button>
            {moreSettingsExpanded ? (
              <div id={moreSettingsId} className="pl-5 pt-2">
                {projectEnabled && <WorkerProjectField
                  selection={project}
                  disabled={isSubmitting}
                  dialogueAllowed={dialogueAllowed}
                  remoteDevice={leadDeviceId ? { deviceId: leadDeviceId, deviceName: leadComputer?.name ?? leadDeviceId } : undefined}
                />}

                {executionDevices.length > 0 ? (
                  <ExecutionDeviceField
                    devices={executionDevices}
                    leadComputerLabel={leadComputerLabel}
                    deviceLabel={executionDeviceLabel}
                    canReadDevice={canReadExecutionDevice}
                    selectedId={executionDevice?.deviceId ?? null}
                    onSelect={selectExecutionDevice}
                    dirMode={remoteDirMode}
                    executionRunsHere={executionRunsHere}
                    allowDirectoryPath={executionDirectoryPathAllowed}
                    onDirModeChange={setRemoteDirMode}
                    dir={remoteDir}
                    onPickDirectory={(initialMode) => void pickExecutionDirectory(initialMode)}
                    onSelectProject={selectExecutionProject}
                    projects={executionProjects}
                    dirInvalid={remoteDirInvalid && trimmedRemoteDir.length > 0}
                  />
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <Button
          variant="cta"
          palette="confirmation"
          size="lg"
          loading={isSubmitting || submittingVoice}
          type="button"
          className="w-full"
          disabled={!canCreate || submittingVoice}
          aria-busy={isSubmitting || submittingVoice}
          onClick={handleCreate}
        >
          {resolvedSubmitLabel}
        </Button>
      </Dialog.Content>
      </Dialog.Overlay>
      </Dialog.Portal>}
    </Dialog.Root>
    {readExecutionProjects && executionDeviceId && (
      <RemoteExecutionProjectReader
        key={executionProjectScope}
        scope={executionProjectScope}
        deviceId={executionDeviceId}
        deviceName={executionDevice?.name ?? null}
        onChange={setExecutionProjectSnapshot}
      />
    )}
    {open && executionRunsHere && agentLocationSelectable
      ? <LocalExecutionAgentDevices onChange={setLocalExecutionAgentDevices} />
      : null}
    {open && directoryPickerOpen && executionDeviceId && !executionRunsHere && !executionDeviceUnavailable ? <AddRemoteProjectDialog
      open={open && directoryPickerOpen}
      onOpenChange={setDirectoryPickerOpen}
      initialDeviceId={executionDeviceId}
      fixedDeviceId={executionDeviceId}
      initialMode={directoryPickerInitialMode}
      existingDeviceProjects={{
        deviceId: executionDeviceId,
        loading: executionProjects.loading,
        rows: executionProjectRows,
      }}
      title={t('orca.createWorker.remoteDirLabel', { device: executionDevice?.name })}
      confirmText={t('newChat.folderPicker.selectFolder')}
      onProjectAdded={(target) => {
        const current = directoryTargetRef.current;
        if (!isDataOwnerGenerationCurrent(owner) || !current.open || !current.pickerOpen || target.kind !== 'device-link' || target.deviceId !== current.deviceId) return;
        setRemoteDir(target.path);
        setRemoteDirMode('path');
      }}
    /> : null}</>
  );
}

const LocalExecutionAgentDevices = memo(function LocalExecutionAgentDevices({
  onChange,
}: {
  onChange: (devices: ModelRouteDevices['devices']) => void;
}) {
  const { devices } = useModelRouteDevices({ controlledDeviceId: null, leadAgentDeviceId: null });
  useEffect(() => { onChange(devices); }, [devices, onChange]);
  useEffect(() => () => onChange(undefined), [onChange]);
  return null;
});

const FIELD_LABEL_CLASS =
  'mb-2 text-12 font-medium uppercase tracking-[0.5px] text-[var(--text-tertiary)]';
const NAMED_FIELD_LABEL_CLASS = 'mb-2 text-12 font-medium text-[var(--text-tertiary)]';

function choiceChipClass(checked: boolean): string {
  return cn(
    'min-h-8 rounded-full border px-3 py-1.5 text-13 leading-none transition-colors',
    checked
      ? 'border-[var(--text-secondary)] bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
      : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--surface-chip)]',
  );
}

function ExecutionDeviceField({
  devices,
  leadComputerLabel,
  deviceLabel,
  canReadDevice,
  selectedId,
  onSelect,
  dirMode,
  executionRunsHere,
  allowDirectoryPath,
  onDirModeChange,
  dir,
  onPickDirectory,
  onSelectProject,
  projects,
  dirInvalid,
}: {
  devices: ExecutionDeviceOption[];
  leadComputerLabel: string;
  deviceLabel: (device: ExecutionDeviceOption) => string;
  canReadDevice: (id: string) => boolean;
  selectedId: string | null;
  onSelect: (deviceId: string | null) => void;
  dirMode: 'dialogue' | 'path';
  executionRunsHere: boolean;
  allowDirectoryPath: boolean;
  onDirModeChange: (mode: 'dialogue' | 'path') => void;
  dir: string;
  onPickDirectory: (initialMode?: 'existing' | 'browse') => void;
  onSelectProject: (path: string, option?: FolderPickerOption) => void;
  projects: ExecutionProjectRead;
  dirInvalid: boolean;
}) {
  const { t } = useTranslation();
  const selected = devices.find((d) => d.deviceId === selectedId) ?? null;
  const pathAllowed = selected?.supported && canReadDevice(selected.deviceId) && allowDirectoryPath;
  const localProjectsAvailable = pathAllowed && executionRunsHere
    && !!window.electronAPI.localDb?.recentWorkdirs?.list
    && !!window.electronAPI.localDb?.projectAliases?.list
    && !!window.electronAPI.localDb?.projectAliases?.onChanged;
  const remoteProjectsAvailable = pathAllowed && !executionRunsHere
    && (projects.status === 'loading' || projects.status === 'ready');
  const pickerProps = { dir, dirMode, dirInvalid, onSelectProject, deviceName: selected?.name ?? '' };
  return (
    <div className="mb-4 grid gap-3" data-testid="worker-execution-device">
      {selected && localProjectsAvailable ? (
        <LocalExecutionProjectPicker key={selected.deviceId} {...pickerProps} />
      ) : selected && remoteProjectsAvailable ? (
        <ExecutionProjectPicker
          key={selected.deviceId}
          {...pickerProps}
          options={projects.projects}
          deviceScope={{
            deviceId: selected.deviceId,
            deviceName: selected.name,
            status: projects.status === 'loading' ? 'loading' : 'ready',
          }}
          onBrowse={() => onPickDirectory('browse')}
        />
      ) : selected ? (
        <div>
          <div className={NAMED_FIELD_LABEL_CLASS}>
            {t('orca.createWorker.remoteDirLabel', { device: selected.name })}
          </div>
          <div
            className="flex flex-wrap gap-2"
            role="radiogroup"
            aria-label={t('orca.createWorker.remoteDirLabel', { device: selected.name })}
          >
            <button
              type="button"
              role="radio"
              disabled={!canReadDevice(selected.deviceId)}
              aria-checked={dirMode === 'dialogue'}
              className={choiceChipClass(dirMode === 'dialogue')}
              onClick={() => onDirModeChange('dialogue')}
            >
              {t('orca.createWorker.remoteDirChat')}
            </button>
            {allowDirectoryPath ? <button
              type="button"
              role="radio"
              disabled={!canReadDevice(selected.deviceId)}
              aria-checked={dirMode === 'path'}
              className={choiceChipClass(dirMode === 'path')}
              onClick={() => onDirModeChange('path')}
            >
              {t('orca.createWorker.remoteDirPath')}
            </button> : null}
          </div>
          {allowDirectoryPath && dirMode === 'path' ? (
            <button
              type="button"
              className={cn(
                'mt-2 flex min-h-9 w-full items-center gap-2 rounded-full border bg-transparent px-3 py-2 text-left text-13 leading-snug text-[var(--text-primary)] outline-none hover:bg-[var(--surface-chip)]',
                dirInvalid
                  ? 'border-[var(--error-fg)]'
                  : 'border-[var(--border-default)] focus:border-[var(--text-secondary)]',
              )}
              aria-label={t('orca.createWorker.remoteDirLabel', { device: selected.name })}
              disabled={!canReadDevice(selected.deviceId)}
              aria-invalid={dirInvalid}
              onClick={() => onPickDirectory()}
            >
              <Folder size={16} className="shrink-0 text-[var(--text-secondary)]" />
              <span className="min-w-0 truncate">{dir || t('newChat.folderPicker.selectFolder')}</span>
            </button>
          ) : null}
          {(!executionRunsHere || dirMode !== 'path' || dirInvalid) && <p
            className={cn(
              'mt-1.5 text-11 leading-snug',
              dirInvalid ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
            )}
            role={dirInvalid ? 'status' : undefined}
          >
            {dirInvalid
              ? t('orca.createWorker.remoteDirInvalid', { device: selected.name })
              : dirMode === 'dialogue'
                ? t('orca.createWorker.remoteDirChatHint', { device: selected.name })
                : t('orca.createWorker.remoteDirPathHint', { device: selected.name })}
          </p>}
        </div>
      ) : null}
      <div>
        <div className={FIELD_LABEL_CLASS}>{t('orca.createWorker.executionDeviceLabel')}</div>
        <Select
          className="w-full"
          label={t('orca.createWorker.executionDeviceLabel')}
          value={selected?.deviceId ?? '__this_computer__'}
          truncateOptions
          options={[
            { value: '__this_computer__', label: leadComputerLabel },
            ...devices.map((device) => ({
              value: device.deviceId,
              label: deviceLabel(device),
              disabled: !device.supported || !canReadDevice(device.deviceId),
              endAdornment: (
                <span className="text-11 font-normal text-[var(--text-secondary)]">
                  {!device.supported
                    ? t('orca.createWorker.deviceNeedsUpdate')
                    : canReadDevice(device.deviceId)
                      ? t('orca.createWorker.deviceOnline')
                      : t('settings.remote.deviceUnavailable')}
                </span>
              ),
            })),
          ]}
          onValueChange={(value) => onSelect(value === '__this_computer__' ? null : value)}
        />
        <p className="mt-1.5 text-11 leading-snug text-[var(--text-secondary)]">
          {selected
            ? !canReadDevice(selected.deviceId)
              ? t('settings.remote.deviceUnavailable')
              : t('orca.createWorker.executionDeviceRemoteHint', { device: selected.name })
            : t('orca.createWorker.executionDeviceHint')}
        </p>
      </div>
    </div>
  );
}

type ExecutionProjectPickerProps = {
  dir: string;
  deviceName: string;
  dirMode: 'dialogue' | 'path';
  dirInvalid: boolean;
  onSelectProject: (path: string, option?: FolderPickerOption) => void;
  options: readonly FolderPickerOption[];
  deviceScope?: FolderPickerDeviceScope;
  onBrowse?: () => void;
};

function LocalExecutionProjectPicker(props: Omit<ExecutionProjectPickerProps, 'options'>) {
  const options = useProjectPickerOptions();
  return <ExecutionProjectPicker {...props} options={options} />;
}

function ExecutionProjectPicker({
  dir, deviceName, dirMode, dirInvalid, onSelectProject, options, deviceScope, onBrowse,
}: ExecutionProjectPickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const Icon = dirMode === 'dialogue' ? MessageCircle : Folder;
  const label = dirMode === 'dialogue'
    ? t('newChat.folderPicker.dialogue')
    : getProjectPickerDisplayName(dir, options, deviceScope?.deviceId) ?? t('newChat.folderPicker.selectFolder');
  return (
    <div>
      <div className={NAMED_FIELD_LABEL_CLASS}>{t('orca.workerProject.label')}</div>
      <FolderPickerPopover
        open={open}
        onOpenChange={setOpen}
        onSelect={(path, _source, option) => onSelectProject(path, option)}
        projectOptions={options}
        deviceScope={deviceScope}
        allowDialogue
        allowRemove={false}
        staticProjectIcons
        alwaysShowProjectSearch
        onAddRemoteProject={onBrowse}
        align="start"
      >
        <button
          type="button"
          aria-label={t('orca.workerProject.label')}
          aria-invalid={dirInvalid}
          className={cn(
            'flex min-h-8 max-w-full items-center gap-2 rounded-full border px-3 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
            dirInvalid ? 'border-[var(--error-fg)]' : 'border-[var(--border-default)]',
          )}
        >
          <Icon size={14} className="shrink-0" />
          <span className="truncate">{label}</span>
          <ChevronDown size={12} className="shrink-0" />
        </button>
      </FolderPickerPopover>
      <p role={dirInvalid ? 'status' : undefined} className={cn('mt-1.5 text-12 leading-snug', dirInvalid ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>
        {dirInvalid
          ? t('orca.createWorker.remoteDirInvalid', { device: deviceName })
          : dirMode === 'dialogue'
            ? t('orca.createWorker.remoteDirChatHint', { device: deviceName })
            : t('orca.createWorker.remoteDirProjectHint', { device: deviceName, project: label })}
      </p>
    </div>
  );
}

type ExecutionProjectRead = Pick<ReturnType<typeof useDeviceLinkProjects>, 'projects' | 'status' | 'loading'>;
type ExecutionProjectSnapshot = ExecutionProjectRead & { scope: string };

function RemoteExecutionProjectReader({
  scope, deviceId, deviceName, onChange,
}: {
  scope: string;
  deviceId: string;
  deviceName: string | null;
  onChange: (snapshot: ExecutionProjectSnapshot) => void;
}) {
  const controlRemoved = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => remoteProjectsStore.wasDeviceExplicitlyRemoved(deviceId),
  );
  const { projects, status, loading } = useDeviceLinkProjects(deviceId, deviceName, !controlRemoved);
  useEffect(() => {
    onChange({ scope, projects, status, loading });
  }, [scope, projects, status, loading, onChange]);
  return null;
}
