import { rememberWorkerSubmission, workerSubmittedTask } from './workerSubmissionMemory';
import { readDraftWorkerProjectContext, type DraftWorkerLeadProject } from './draftWorkerProject';
import {
  type ReadWorkerProjectBaseContext,
  requireWorkerProjectContext,
  useWorkerProjectSelection,
  workerProjectName,
} from './WorkerProjectField';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import {
  ORCA_WORKER_PERMISSION_PREFERENCE,
  ORCA_WORKER_ROLES_APPLY,
  ORCA_WORKER_ROLES_GET,
  isOrcaWorkerPrefsWindowUnavailable,
  isScopedPeer,
  isSharedTaskPeer,
  parseOrcaWorkerRoles,
  parseOrcaWorkerPermissionPreference,
  type OrcaWorkerPermissionPreference,
  type OrcaWorkerRolesMutation,
} from '@cindy/device-link';
import { orcaWorkflowsForDevice } from '@/lib/makerTransport';
import { parseOrcaCollaborationSettings, type OrcaRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { usePeerLinks } from '@/features/remote-connection-v2/usePeerLinks';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { toast } from '@/lib/toast';
import { remoteWorkerProjectFailure } from './collaborationErrors';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import * as Dialog from '@radix-ui/react-dialog';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { usePickerPluginEngines } from '@/hooks/usePickerPluginEngines';
import { useModelRouteDevices, type ModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { useSelectableDevices, type SelectableDevice } from '@/hooks/useControllableDevices';
import { PLUGIN_ENGINE_DEFAULT_MODEL, pluginEngineModelName, resolveActivePluginEngine, restrictedPluginEngine, type PluginEngineSelection } from '@/lib/pluginEngineSelection';
import { listedPluginEngine, type PluginEngineEffort } from '../../../shared/pluginEngines';
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { UNSAFE_LocationContext, useNavigate } from 'react-router-dom';
import type { OrcaTeamRestoreTarget } from './orcaTeamSettingsReturn';
import { TriangleAlert, X } from 'lucide-react';
import { AddRemoteProjectDialog } from '@/components/new-chat/AddRemoteProjectDialog';
import { selfDeviceName } from '@/components/settings/deviceLabels';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { useDeviceLinkProjects } from '@/hooks/useDeviceLinkProjects';
import { getProjectPickerDisplayName } from '@/hooks/useProjectPickerOptions';
import {
  connectedProvidersForAgent,
  displayNameOfStoredModelId,
  effectiveSourceIdForModel,
  getModel,
  isModelSelectableForNewRoute,
  modelSupportsFastMode,
  providerOffersModel,
} from '@cindy/model-providers';

import type { RemoteAgentSelectorOptions } from '@/components/new-chat/ModelSelector';
import { useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { useDeviceModelGroups } from '@/features/model-groups/remoteModelGroups';
import type { ModelGroupsPickerProps } from '@/components/new-chat/ModelGroupsPickerSection';
import { remoteAgentProviders } from '@/components/new-chat/unifiedModelSelection';
import { FullAccessConfirmContent } from '@/components/new-chat/FullAccessConfirmContent';
import { agentKindToVendor } from '@/components/sidebar/VendorIcon';
import { providersSettingsPath } from '@/features/provider-share/providerShareNavigation';
import { useAgentCapabilities, useCachedLocalWorkerHostCapabilities } from '@/hooks/useAgentCapabilities';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useProviders } from '@/hooks/useProviders';
import { filterChatBridgedCodexProviders } from '@/lib/providerModels';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { cn } from '@/lib/utils';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
import {
  useAgentDeviceModelMemoryVersion,
} from '@/state/agentDeviceModelMemory';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  EMPTY_WORKER_ROLE_PREFS,
  forgetWorkerRole,
  fromRemoteWorkerDefaults,
  fromRemoteWorkerRoles,
  leadModelDefaultFromSession,
  listedWorkerRoles,
  readWorkerCreationPrefs,
  workerModelSelectionScope,
  readWorkerRolePrefs,
  workerRoleMemory,
  workerPermissionOverride,
  writeWorkerCreationPrefs,
  type WorkerCreationPrefs,
  type WorkerLeadModelDefault,
  type WorkerRolePrefs,
  type WorkerSavedModelRoute,
} from '@/state/workerCreationPrefs';
import { findModelGroupRoute, isExpandedModelGroupId, isModelGroupTaskEffort } from '../../../shared/modelGroups';
import type { Effort } from '@/lib/userPreferences.types';
import { extractIpcError } from '@/utils/ipcError';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import {
  DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  isFullAccessLeadPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../../shared/orca-worker-permission-mode';
import { selectWorkerModels } from './workerModelAvailability';
import {
  ensureBotProfilesLoaded,
  hasLoadedBotProfiles,
  useBotProfiles,
} from '@/features/bots/botStore';
import { useRemoteBotsSnapshot } from '@/features/bots/remoteBotsSnapshot';
import {
  BUILTIN_WORKER_ROLES,
  taskAfterTemplateChange,
  workerStarterTaskKey,
} from './workerTemplates';
import {
  WorkerFormFields,
  type ExecutionProjectRead,
  type SelectableCompanion,
  type WorkerModelFieldProps,
  type WorkerFormFieldsProps,
} from './WorkerFormFields';
import type { WorkerArchiveConfirm } from './workerArchive';
import { WorkerTeamView, type WorkerTeamViewProps } from './WorkerTeamView';
import type { WorkerTeamCreationProgress } from './OrcaTeamEnableProgress';
import { WorkerTeamMemberFields, type WorkerTeamEditorProps } from './WorkerTeamMemberFields';
import { OrcaTeamModeSwitch } from './OrcaTeamModeSwitch';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import type { TeamEnableMember } from './orcaTeamEnableRun';
import { existingWorkerTeamIdentities, planWorkerTeamNames } from './workerLabel';
import { formatWorkerModelName, selectedWorkerModelId } from './workerModelName';
import {
  getActiveWorkerCount,
  readCollaborationSettingsForDevice,
  refreshWorkerCreationState,
} from './hooks/workerProjectionStore';
import type { WorkerProjectContext } from '../../../shared/orca-worker-project';
import {
  usesCompanionModel,
  type WorkerTeamCanvas,
  type WorkerTeamMemberPermission,
  type WorkerTeamDevice,
  type WorkerTeamDraft,
  type WorkerTeamAppend,
  type WorkerTeamLimits,
  type WorkerTeamMemberSeed,
} from './workerTeamDraft';
import { deferWorkerModelMemory, workerModelMemoryFor, type WorkerModelMemoryEdit } from './workerModelMemory';
import { clearTeamRoleSources, reconcileTeamRoleSources, rememberTeamRoleEdit, teamRoleDraftDefaults, workerModelSnapshot, type TeamRoleSettings } from './workerTeamRoleSettings';
import { clearWorkerTeamDraftMemory, newTaskWorkerTeamDraftScope, readWorkerTeamDraftMemory, useWorkerTeamDraftMemory, workerTeamAppendDraftScope, workerTeamDraftScope } from './workerTeamDraftMemory';
import { parkWorkerTeamDraft, workerTeamDraftSignature } from './workerTeamFavoriteDraft';
import {
  buildWorkerRequest,
  unsupportedSshWorkerModel,
  workerCreationIssue,
  clearRemovedWorkerRole,
  createWorkerDraft,
  EMPTY_WORKER_PROJECT_DRAFT,
  isAbsoluteRemoteDir,
  resolveWorkerDraftRole,
  restoreWorkerDraft,
  workerDraftFromLeadModel,
  workerUsesCompanionDefaults,
  type CreateWorkerForm,
  type ExecutionDeviceOption,
  type TeamRoleEdit,
  type WorkerDraftSeed,
  type WorkerDraftValues,
  type WorkerProjectDraft,
} from './workerFormDraft';

type PermissionResetErrorKey =
  | 'orca.createWorker.permissionRestoreFailed'
  | 'orca.createWorker.permissionRestoreWindowUnavailable';

export { isAbsoluteRemoteDir, type CreateWorkerForm, type ExecutionDeviceOption };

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

export { leadModelDefaultFromSession, type WorkerLeadModelDefault };

export interface CreateWorkerPopoverProps {
  leadSessionId?: string;
  open: boolean;
  openInSingleMode?: boolean;
  forceInitialTeamMode?: boolean;
  teamModeLockReason?: string;
  onClose: () => void;
  onCreate: (form: CreateWorkerForm) => void | Promise<void>;
  onSingleSubmit?: (member: TeamEnableMember, draft: WorkerTeamDraft) => boolean;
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
  favoritesContext?: WorkerTeamViewProps['favoritesContext'];
  teamProgress?: WorkerTeamCreationProgress;
  appendTeam?: WorkerTeamAppend;
  appendTeamLimits?: WorkerTeamLimits | null;
  appendMemberEdit?: WorkerTeamViewProps['onSaveExistingMember'];
  appendMemberRuntime?: WorkerTeamViewProps['existingMemberRuntime'];
  appendMemberIdentityReadOnlyReason?: string;
  appendMemberArchive?: { pending: boolean; request: (workerId: string, confirm: WorkerArchiveConfirm) => Promise<void> };
  appendMemberOpenSession?: WorkerTeamViewProps['onOpenExistingMemberSession'];
  teamEnable?: {
    remoteFirstTeam?: boolean;
    leadName: string;
    editDraft?: WorkerTeamDraft;
    newTask?: {
      draftKey?: string;
      leadProject?: DraftWorkerLeadProject;
      seedDraft?: WorkerTeamDraft;
      recheckMembers?: ReadonlySet<string>;
      recheckProjectMembers?: ReadonlySet<string>;
      recheckPermissionDefaults?: boolean;
      onCancel?: () => void;
    };
    onSubmit: (members: readonly TeamEnableMember[], draft: WorkerTeamDraft, canvas: WorkerTeamCanvas) => boolean;
  };
}

interface PreparedTeamMember {
  values: WorkerDraftValues;
  modelLabel?: string;
  pluginEngineName?: string;
  explicitLocalWorkingDir?: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  sharedDefaultPermission?: OrcaWorkerPermissionMode;
  makeRequest: (initialTask: string) => CreateWorkerForm;
  fingerprint: string;
}

interface TeamMemberPreparation {
  missingCompanionGoal: boolean;
  warning?: string;
  projectName?: string;
  worktreeBranch?: string;
  permission: WorkerTeamMemberPermission;
  prepared: PreparedTeamMember | null;
}

interface RemoteWorkerRoles {
  deviceId: string;
  prefs: WorkerRolePrefs | null;
  memory: 'host' | 'controller' | 'none';
}

type WorkerModelSnapshots = Map<string | null, {
  role: string | null;
  customRole: string;
  devices: Map<string | null, ReturnType<typeof workerModelSnapshot> & Pick<WorkerDraftValues, 'teamRoleSources'>>;
}>;

interface TeamEditorContext {
  modelSnapshots: WorkerModelSnapshots;
  roleSettings?: TeamRoleSettings;
  rememberRoleEdit: (id: string, edit: TeamRoleEdit) => void;
  remoteWorkerModel?: OrcaRemoteWorkerDefault;
  props: Omit<CreateWorkerPopoverProps, 'open' | 'onClose' | 'onCreate' | 'teamEnable' | 'teamProgress'>;
  devices: ExecutionDeviceOption[];
  controllerDevices?: readonly SelectableDevice[];
  companions: SelectableCompanion[];
  prefs: WorkerCreationPrefs;
  remoteRoles: RemoteWorkerRoles | null;
  permission: OrcaWorkerPermissionPreference | null;
  updatePermission: (value: OrcaWorkerPermissionPreference) => void;
  firstMemberId?: string;
  newTaskHostDialogueSupported?: boolean;
  recheckMembers?: ReadonlySet<string>;
  readBaseContext: ReadWorkerProjectBaseContext;
  draftLeadProject?: DraftWorkerLeadProject;
  report: (id: string, preparation: TeamMemberPreparation | null) => void;
}

const TeamEditorContext = createContext<TeamEditorContext | null>(null);
const EMPTY_EXECUTION_DEVICES: ExecutionDeviceOption[] = [];
const EMPTY_TEAM: WorkerTeamDraft = { members: [], pinnedDevices: [], customRoles: [] };
const TEAM_MEMBER_NOOP = () => {};

function TeamWorkerEditor(binding: WorkerTeamEditorProps) {
  const context = useContext(TeamEditorContext);
  if (!context) return null;
  const first = context.firstMemberId === binding.member.id;
  return <CreateWorkerPopoverForm
    {...context.props}
    controllerDevices={context.controllerDevices}
    companionLaunchContext={first ? context.props.companionLaunchContext : null}
    open
    onClose={TEAM_MEMBER_NOOP}
    onCreate={TEAM_MEMBER_NOOP}
    teamMember={{ ...binding, context }}
  />;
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
  openInSingleMode = false,
  forceInitialTeamMode = false,
  teamModeLockReason,
  onClose,
  onCreate,
  onSingleSubmit,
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
  favoritesContext,
  controllerDevices,
  teamEnable,
  teamProgress,
  appendTeam,
  appendTeamLimits,
  appendMemberArchive,
  appendMemberOpenSession,
  appendMemberEdit,
  appendMemberRuntime,
  appendMemberIdentityReadOnlyReason,
  teamMember,
}: CreateWorkerPopoverProps & {
  controllerDevices?: readonly SelectableDevice[];
  teamMember?: WorkerTeamEditorProps & { context: TeamEditorContext };
}) {
  const { t } = useTranslation();
  const { confirm: confirmDialog } = useConfirmDialog();
  const navigate = useNavigate();
  const location = useContext(UNSAFE_LocationContext)?.location;
  const [singleDraft, setSingleDraft] = useState(() => createWorkerDraft(
    Boolean(companionLaunchContext && companionLaunchContext.messageCount > 0),
  ));
  const teamMemberRef = useRef(teamMember);
  teamMemberRef.current = teamMember;
  const draft = teamMember?.member.values ?? singleDraft;
  const setDraft = useCallback((update: SetStateAction<WorkerDraftValues>) => {
    if (teamMemberRef.current) {
      teamMemberRef.current.onChange(current => reconcileTeamRoleSources(current, typeof update === 'function' ? update(current) : update));
    } else setSingleDraft(update);
  }, []);
  const pickerModelMemory = useCallback((deviceId: string | null) => teamMemberRef.current
    ? deferWorkerModelMemory(
      deviceId,
      () => teamMemberRef.current?.member.values.pendingModelMemoryEdits ?? [],
      (edit: WorkerModelMemoryEdit) => setDraft(current => ({
        ...current,
        pendingModelMemoryEdits: [
          ...(current.pendingModelMemoryEdits ?? []).filter(previous =>
            previous.kind !== edit.kind || previous.deviceId !== edit.deviceId
            || edit.args.slice(0, 3).some((value, index) => value !== previous.args[index])),
          edit,
        ],
      })),
    )
    : workerModelMemoryFor(deviceId), [setDraft]);
  const rememberRoleEdit = useCallback((edit: TeamRoleEdit) => {
    const member = teamMemberRef.current;
    if (member) member.context.rememberRoleEdit(member.member.id, edit);
  }, []);
  const [teamSelected, setTeamSelected] = useState(false);
  const [teamLimits, setTeamLimits] = useState<WorkerTeamLimits | null>(null);
  const [memberPreparations, setMemberPreparations] = useState<ReadonlyMap<string, TeamMemberPreparation>>(() => new Map());
  const [showPermissionConflicts, setShowPermissionConflicts] = useState(false);
  const isNewTaskTeam = Boolean(teamEnable?.newTask);
  const teamAvailable = Boolean(teamEnable && (isNewTaskTeam || (leadSessionId && (!leadDeviceId || appendTeam || teamEnable.remoteFirstTeam)))
    && (!sshRemote || !leadDeviceId)
    && !isSharedTaskPeer(leadDeviceId ?? '')
    && typeof window !== 'undefined' && !window.electronAPI?.hostClientMode && isOrcaTeamModeEnabled());
  const showTeam = teamAvailable && teamSelected;
  const chooseTeamMode = (team: boolean) => {
    if (team && teamDraft.members.length === 0 && teamEnable?.newTask?.seedDraft) {
      setTeamDraft(teamEnable.newTask.seedDraft);
    }
    setTeamSelected(team);
  };
  const visibleSingle = open && !showTeam && !teamMember && !teamProgress;
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const newTaskDraftKey = teamEnable?.newTask?.draftKey;
  const appendTeamId = appendTeam?.id;
  const editingAppendMember = Boolean(appendTeamId && teamMember);
  const teamDraftScope = useMemo(() => {
    if (!teamAvailable) return null;
    if (appendTeamId) return workerTeamAppendDraftScope(owner, appendTeamId);
    if (!isNewTaskTeam) return workerTeamDraftScope(owner, leadSessionId, leadDeviceId);
    return newTaskWorkerTeamDraftScope(owner, newTaskDraftKey, leadDeviceId);
  }, [teamAvailable, appendTeamId, isNewTaskTeam, newTaskDraftKey, owner, leadSessionId, leadDeviceId]);
  const [teamMemory, updateTeamMemory] = useWorkerTeamDraftMemory(teamDraftScope);
  const teamDraft = teamMemory.draft ?? EMPTY_TEAM;
  const ownModelSnapshots = useRef<WorkerModelSnapshots>(new Map());
  const modelSnapshots = teamMember?.context.modelSnapshots ?? ownModelSnapshots.current;
  const modelSnapshotFormId = teamMember?.member.id ?? null;
  useLayoutEffect(() => {
    ownModelSnapshots.current.clear();
  }, [open, owner, leadSessionId, leadDeviceId, teamDraftScope]);
  useLayoutEffect(() => {
    if (modelSnapshotFormId !== null) return;
    for (const [id, snapshot] of modelSnapshots) {
      const values = id === null
        ? { selectedRole: singleDraft.selectedRole, customRole: singleDraft.customRole }
        : teamDraft.members.find((member) => member.id === id)?.values;
      if (!values || values.selectedRole !== snapshot.role || values.customRole !== snapshot.customRole) {
        modelSnapshots.delete(id);
      }
    }
  }, [modelSnapshots, singleDraft.selectedRole, singleDraft.customRole, teamDraft.members, modelSnapshotFormId]);

  const setTeamDraft = useCallback((action: SetStateAction<WorkerTeamDraft>) => {
    updateTeamMemory((memory) => {
      const previous = memory.draft ?? EMPTY_TEAM;
      const next = typeof action === 'function' ? action(previous) : action;
      if (previous === next) return memory;
      if (teamDraftScope && !next.members.length && (previous.members.length || !next.pinnedDevices.length)) {
        const { unsavedDraft, favoriteDrafts, selection, roleSettings } = memory;
        if (!selection?.favoriteId) return { confirmedDraft: memory.confirmedDraft, unsavedDraft, roleSettings, favoriteDrafts };
        const remaining = new Map(favoriteDrafts);
        remaining.delete(selection.favoriteId);
        return { confirmedDraft: memory.confirmedDraft, unsavedDraft, roleSettings, favoriteDrafts: remaining.size ? remaining : undefined };
      }
      return { ...memory, draft: next };
    });
  }, [teamDraftScope, updateTeamMemory]);
  const draftLeadProject = teamEnable?.newTask?.leadProject;
  const editingTeamMember = !!teamMember;
  const inactiveTeamMember = teamMember?.inactive === true;
  const readTeamBaseContext = useMemo(() => {
    let request: Promise<WorkerProjectContext> | undefined;
    let failed = false;
    const read = () => {
      request ??= Promise.resolve().then(() => {
        if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Orca team owner changed');
        if (draftLeadProject) return readDraftWorkerProjectContext(draftLeadProject);
        if (!leadSessionId) throw new Error('Orca team Lead session is unavailable');
        const workflows = leadDeviceId ? orcaWorkflowsForDevice(leadDeviceId) : window.electronAPI.localDb.orcaWorkflows;
        return workflows.projectContext(leadSessionId);
      }).then(requireWorkerProjectContext).catch((error: unknown) => {
        failed = true;
        throw error;
      });
      return request;
    };
    return Object.assign(read, {
      reset: () => {
        if (!failed) return;
        request = undefined;
        failed = false;
      },
    });
  }, [draftLeadProject, leadDeviceId, leadSessionId, open, owner]);
  const reportPreparation = useCallback((id: string, next: TeamMemberPreparation | null) => {
    setMemberPreparations(current => {
      const existing = current.get(id);
      if (!next && !existing) return current;
      if (next && existing?.permission.mode === next.permission.mode
        && existing.permission.followingDefault === next.permission.followingDefault
        && existing.missingCompanionGoal === next.missingCompanionGoal
        && existing.warning === next.warning
        && existing.projectName === next.projectName
        && existing.worktreeBranch === next.worktreeBranch
        && existing.prepared?.values === next.prepared?.values
        && existing.prepared?.fingerprint === next.prepared?.fingerprint
        && existing.prepared?.modelLabel === next.prepared?.modelLabel
        && existing.prepared?.pluginEngineName === next.prepared?.pluginEngineName) return current;
      const updated = new Map(current);
      if (next) updated.set(id, next);
      else updated.delete(id);
      return updated;
    });
  }, []);
  const editDraft = teamEnable?.editDraft;
  useEffect(() => {
    if (open && teamAvailable) {
      const restored = teamDraftScope && readWorkerTeamDraftMemory(teamDraftScope);
      if (editDraft) {
        if (isNewTaskTeam && teamDraftScope) {
          updateTeamMemory((memory) => {
            if (memory.confirmedDraft === editDraft && memory.draft) return memory;
            return {
              ...(memory.selection?.favoriteId && memory.draft ? parkWorkerTeamDraft(memory, memory.draft.members) : memory),
              draft: editDraft,
              confirmedDraft: editDraft,
              selection: { favoriteId: null, signature: workerTeamDraftSignature(editDraft.members) },
            };
          });
        } else setTeamDraft(editDraft);
      }
      const hasDraft = restored && Boolean(restored.draft?.members.length || restored.unsavedDraft?.length || restored.favoriteDrafts?.size);
      setTeamSelected(Boolean(forceInitialTeamMode || editDraft || (!openInSingleMode && hasDraft)));
      setShowPermissionConflicts(false);
    } else {
      setTeamSelected(false);
      if (!teamDraftScope) setTeamDraft(EMPTY_TEAM);
      setMemberPreparations(new Map());
      setShowPermissionConflicts(false);
    }
  }, [editDraft, forceInitialTeamMode, open, openInSingleMode, teamAvailable, isNewTaskTeam, appendTeamId, owner, teamDraftScope, setTeamDraft, updateTeamMemory]);
  useEffect(() => {
    if (!open || !teamDraftScope || appendTeamId) return;
    return () => {
      const { draft, unsavedDraft, favoriteDrafts, roleSettings } = readWorkerTeamDraftMemory(teamDraftScope);
      if (!draft?.members.length && !unsavedDraft?.length && !favoriteDrafts?.size && !roleSettings?.size) clearWorkerTeamDraftMemory(teamDraftScope);
    };
  }, [open, teamDraftScope, appendTeamId]);
  useEffect(() => {
    if (!open || !showTeam || appendTeamLimits !== undefined) return;
    let current = true;
    setTeamLimits(null);
    const readLimits = async (): Promise<WorkerTeamLimits | null> => {
      if (leadSessionId) {
        const result = await refreshWorkerCreationState(leadSessionId);
        if (result.status !== 'applied' || result.hardLimit === null || !Number.isSafeInteger(result.hardLimit)) return null;
        return { activeCount: getActiveWorkerCount(result.workers), hardLimit: result.hardLimit, softLimit: result.softLimit };
      }
      if (isScopedPeer(leadDeviceId)) return null;
      const workflows = leadDeviceId ? orcaWorkflowsForDevice(leadDeviceId) : window.electronAPI.localDb.orcaWorkflows;
      const settings = await readCollaborationSettingsForDevice(
        leadDeviceId,
        () => workflows.getCollaborationSettings(),
      ) as {
        workerHardLimit?: unknown;
        workerSoftLimit?: unknown;
      } | null;
      const hardLimit = settings?.workerHardLimit;
      if (typeof hardLimit !== 'number' || !Number.isSafeInteger(hardLimit) || hardLimit < 0) return null;
      const softLimit = settings?.workerSoftLimit;
      return { activeCount: 0, hardLimit, softLimit: typeof softLimit === 'number' ? softLimit : undefined };
    };
    void readLimits().then((result) => {
      if (current && isDataOwnerGenerationCurrent(owner)) setTeamLimits(result);
    }).catch(() => {});
    return () => { current = false; };
  }, [appendTeamLimits, leadDeviceId, leadSessionId, open, owner, showTeam]);
  const {
    selectedRole, selectedBotKey, carrySourceContext, agent, model, effort, fast,
    providerSource, modelGroup, modelGroupOrigin, routeTaskEffort, pluginEngine, pluginEngineOrigin, initialTask,
    selectedWorkerPermissionMode, permissionChosen, executionDeviceId, remoteDirMode: requestedRemoteDirMode,
    remoteDir, agentDeviceId,
  } = draft;
  const patchDraft = useCallback((patch: Partial<WorkerDraftValues>) => {
    const keys = Object.keys(patch) as (keyof WorkerDraftValues)[];
    setDraft((current) => {
      if (!keys.some((key) => current[key] !== patch[key])) return current;
      const changedRoute = 'modelGroup' in patch && patch.modelGroup !== current.modelGroup;
      return { ...current, ...(changedRoute ? { routeTaskEffort: null } : {}), ...patch };
    });
  }, []);
  const setProjectDraft = useCallback((next: SetStateAction<WorkerProjectDraft>) => {
    setDraft((current) => {
      const project = typeof next === 'function' ? next(current.project) : next;
      return project === current.project ? current : { ...current, project };
    });
  }, []);
  const modelSelectionChosenRef = useRef(draft.modelSelectionChosen);
  const restoredModelSelectionRef = useRef(draft.restoredModelSelection);
  modelSelectionChosenRef.current = draft.modelSelectionChosen;
  restoredModelSelectionRef.current = draft.restoredModelSelection;
  const setModelSelectionStatus = useCallback((chosen: boolean, restored: boolean) => {
    modelSelectionChosenRef.current = chosen;
    restoredModelSelectionRef.current = restored;
    patchDraft({ modelSelectionChosen: chosen, restoredModelSelection: restored });
  }, [patchDraft]);
  const companionLaunchRef = useRef(companionLaunchContext);
  companionLaunchRef.current = companionLaunchContext;
  const allBotProfiles = useBotProfiles();
  const allRemoteBots = useRemoteBotsSnapshot();
  const [moreSettingsOpen, setMoreSettingsOpen] = useState(false);
  const [formRemoteRoles, setRemoteRoles] = useState<RemoteWorkerRoles | null>(null);
  const remoteRoles = teamMember ? teamMember.context.remoteRoles : formRemoteRoles;
  const remoteRolesRef = useRef(remoteRoles);
  remoteRolesRef.current = remoteRoles;
  const [remoteRolesRequest, setRemoteRolesRequest] = useState(0);
  const [modelPickerOpenRequest, setModelPickerOpenRequest] = useState(0);
  const modelPickerRequestSequence = useRef(0);
  const permissionScope = useMemo(() => ({ leadDeviceId, owner }), [leadDeviceId, owner]);
  const currentPermissionScope = useRef(permissionScope);
  currentPermissionScope.current = permissionScope;
  const appendPermissionTarget = useMemo(() => ({ selectedRole, executionDeviceId }), [selectedRole, executionDeviceId]);
  const currentAppendPermissionTarget = useRef(appendPermissionTarget);
  currentAppendPermissionTarget.current = appendPermissionTarget;
  const permissionFormOpen = useRef(open);
  permissionFormOpen.current = open;
  const permissionReadRevision = useRef(0);
  const [permissionPreference, setPermissionPreference] = useState<{
    scope: typeof permissionScope;
    value: OrcaWorkerPermissionPreference;
  } | null>(null);
  const [permissionResetError, setPermissionResetError] = useState<PermissionResetErrorKey | null>(null);
  const [resettingPermission, setResettingPermission] = useState(false);
  const [localPrefs, setPrefs] = useState<WorkerCreationPrefs>(DEFAULT_WORKER_CREATION_PREFS);
  const prefs = teamMember?.context.prefs ?? localPrefs;
  const permissionState = teamMember ? teamMember.context.permission
    : permissionPreference?.scope === permissionScope ? permissionPreference.value : null;
  const permissionRoles = leadDeviceId && remoteRoles?.deviceId === leadDeviceId
    ? remoteRoles.prefs : readWorkerRolePrefs(prefs, owner.dataOwnerId);
  const rememberedRoleMode = selectedRole !== null && permissionRoles
    ? workerRoleMemory(permissionRoles, selectedRole)?.permission : undefined;
  const leadFullAccess = isFullAccessLeadPermissionMode(leadPermissionMode);
  const [singlePrefsRestored, setPrefsRestored] = useState(false);
  const prefsRestored = !!teamMember || singlePrefsRestored;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [animateDismissal, setAnimateDismissal] = useState(false);
  const [submittingVoice, setSubmittingVoice] = useState(false);
  const submittingRef = useRef(false);
  const roleInputRef = useRef<HTMLInputElement>(null);
  const taskInputRef = useRef<HTMLTextAreaElement>(null);
  const linkedDevices = useDeviceLinkDeviceList();
  const executionDirectoryKey = linkedDevices?.filter(({ isSelf, online, remoteControlEnabled, controlEnabled }) =>
    !isSelf && online && remoteControlEnabled && controlEnabled).map(({ deviceId }) => deviceId).sort().join(',');
  const executionOptionsSource = JSON.stringify([owner.dataOwnerId, owner.generation, leadDeviceId, executionDirectoryKey]);
  const [loadedExecutionOptions, setExecutionOptions] = useState<{
    source: string;
    devices: ExecutionDeviceOption[];
    remoteWorkerModel?: OrcaRemoteWorkerDefault;
  } | null>(null);
  const executionOptions = loadedExecutionOptions?.source === executionOptionsSource ? loadedExecutionOptions : null;
  const executionDevices = teamMember?.context.devices ?? executionOptions?.devices ?? EMPTY_EXECUTION_DEVICES;
  const remoteWorkerModel = teamMember?.context.remoteWorkerModel ?? executionOptions?.remoteWorkerModel;
  const [localExecutionAgentDevices, setLocalExecutionAgentDevices] = useState<ModelRouteDevices['devices']>();
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const [directoryPickerInitialMode, setDirectoryPickerInitialMode] = useState<'existing' | 'browse'>('existing');
  const [executionProjectSnapshot, setExecutionProjectSnapshot] = useState<ExecutionProjectSnapshot>();
  const directoryTargetRef = useRef<{ deviceId: string | null; open: boolean; pickerOpen: boolean }>({ deviceId: null, open, pickerOpen: false });
  const dataOwnerId = owner.dataOwnerId;
  const controllerDeviceId = useCurrentAuthDeviceId();
  const modelSelectionScope = workerModelSelectionScope(dataOwnerId, leadDeviceId ?? 'local');
  const scopeForExecution = (targetDeviceId: string | null) => targetDeviceId
    ? workerModelSelectionScope(dataOwnerId, targetDeviceId === controllerDeviceId ? 'local' : targetDeviceId)
    : modelSelectionScope;
  const executionRunsHere = !!leadDeviceId && !!executionDeviceId && executionDeviceId === controllerDeviceId;
  const executionDirectoryPathAllowed = !executionRunsHere || !isSidebarWindow();
  const remoteDirMode = executionDirectoryPathAllowed ? requestedRemoteDirMode : 'dialogue';
  const workerHostDeviceId = executionRunsHere ? undefined : (executionDeviceId ?? leadDeviceId);
  const deviceId = open || animateDismissal ? (agentDeviceId ?? workerHostDeviceId ?? undefined) : undefined;
  const executionDevice = executionDevices.find((d) => d.deviceId === executionDeviceId) ?? null;
  const canReadExecutionDevice = (id: string) =>
    !leadDeviceId || id === controllerDeviceId || controllerDevices?.some((device) => device.deviceId === id && device.online) === true;
  const sshAgentDeviceUnsupported = sshRemote === true && agentDeviceId !== null;
  const executionDeviceUnavailable = sshAgentDeviceUnsupported
    || (!!executionDeviceId && (!executionDevice?.supported || !canReadExecutionDevice(executionDeviceId)));
  const executionModelHostId = open && !inactiveTeamMember && executionDeviceId && !executionDeviceUnavailable
    && !executionRunsHere && executionDevice?.supportsAgentDevice ? executionDeviceId : undefined;
  const executionRouteDevices = useModelRouteDevices({
    controlledDeviceId: executionModelHostId,
    leadAgentDeviceId: executionModelHostId ? agentDeviceId : null,
  });
  const executionCatalogHostDeviceId = executionModelHostId ? executionRouteDevices.catalogHostDeviceId : undefined;
  const catalogDeviceId = modelCatalogKey(deviceId, executionDeviceId ? executionCatalogHostDeviceId : catalogHostDeviceId);
  directoryTargetRef.current = { deviceId: executionDeviceId, open: open && !executionDeviceUnavailable, pickerOpen: directoryPickerOpen && !executionDeviceUnavailable };
  const executionProjectScope = JSON.stringify([owner, executionDeviceId]);
  const readExecutionProjects = open && !inactiveTeamMember && !!executionDeviceId && !executionRunsHere && !executionDeviceUnavailable;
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
      ? (executionModelHostId && executionRouteDevices.devices) || []
      : remoteAgentDevices;
  const companionPickerEnabled = !leadDeviceId && !sshRemote;
  useEffect(() => {
    if (!open || !companionPickerEnabled || hasLoadedBotProfiles()) return;
    void ensureBotProfilesLoaded().catch(() => {});
  }, [companionPickerEnabled, open]);
  const recheckingMember = teamMember?.context.recheckMembers?.has(teamMember.member.id) === true;
  useEffect(() => {
    if (!recheckingMember && sshRemote !== true && (!open || !companionPickerEnabled)) {
      patchDraft({ selectedBotKey: null });
    }
  }, [companionPickerEnabled, open, patchDraft, recheckingMember, sshRemote]);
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
  const formCompanions = useMemo<SelectableCompanion[]>(() => {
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
  const eligibleCompanions = teamMember?.context.companions ?? formCompanions;
  const selectedCompanion = useMemo(
    () => (selectedBotKey ? eligibleCompanions.find((item) => item.key === selectedBotKey && item.supported) ?? null : null),
    [eligibleCompanions, selectedBotKey],
  );
  useEffect(() => {
    if (!open) {
      patchDraft({ pluginEngine: null, pluginEngineOrigin: null, modelGroup: null, modelGroupOrigin: null });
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
  const hostCaps = useAgentCapabilities(open && leadDeviceId ? 'claude-code' : null, leadDeviceId);
  const newLocalTeam = Boolean(teamEnable?.newTask && !leadSessionId && !leadDeviceId && !sshRemote && !isSidebarWindow());
  const newLocalTeamCapabilities = useCachedLocalWorkerHostCapabilities(open && showTeam && newLocalTeam);
  const peerLinks = usePeerLinks(open && showTeam && !leadDeviceId, 'push');
  const leadComputer = linkedDevices?.find(device => device.deviceId === leadDeviceId);
  const draftProject = teamMember?.context.draftLeadProject;
  const projectTargetEnabled = projectSelectionEnabled && (!!leadSessionId || !!draftProject)
    && !sshRemote && !executionDeviceId && !isSidebarWindow() && !isSharedTaskPeer(leadDeviceId ?? '');
  const projectEnabled = projectTargetEnabled && (!leadDeviceId
    || (!hostCaps.loading && !hostCaps.error && hostCaps.capabilities?.supportsOrcaWorkerProject === true));
  const dialogueAllowed = projectEnabled && (!leadDeviceId || hostCaps.capabilities?.supportsOrcaWorkerDialogue === true);
  const project = useWorkerProjectSelection(open, leadSessionId, projectEnabled, {
    deviceId: leadDeviceId,
    active: projectTargetEnabled,
    draft: { value: draft.project, onChange: setProjectDraft },
    draftLeadProject: draftProject,
    readBaseContext: teamMember?.context.readBaseContext ?? (teamAvailable ? readTeamBaseContext : undefined),
    keepExplicitCurrentProject: Boolean(teamMember?.context.props.companionLaunchContext),
    windows: leadComputer?.platform === 'win32',
  });
  const projectCapabilityBlocked = !!leadDeviceId && projectTargetEnabled && ((!projectEnabled && project.explicitSelection) || (project.dialogueSelected && !dialogueAllowed));
  const taskHostCaps = leadDeviceId ? hostCaps.capabilities : activeCaps;
  const supportsWorkerPermissionModeSelection =
    !leadDeviceId || taskHostCaps?.supportsOrcaWorkerPermissionMode === true;
  const leadDefaultsFullAccess = leadFullAccess && supportsWorkerPermissionModeSelection
    && (!leadDeviceId || permissionState?.followsLeadPermissionDefault === true);
  const defaultPermission = leadDefaultsFullAccess ? 'bypassPermissions'
    : (editingAppendMember ? permissionState?.override : undefined)
      ?? permissionState?.defaultMode ?? DEFAULT_ORCA_WORKER_PERMISSION_MODE;
  const followingPermission = !permissionChosen && (
    leadDefaultsFullAccess ||
    (editingAppendMember && draft.restorePermissionDefault) ||
    permissionState?.override === null ||
    (!leadDeviceId && !permissionState && !rememberedRoleMode && workerPermissionOverride(prefs, owner.dataOwnerId) === null)
  );
  const effectivePermission: OrcaWorkerPermissionMode = followingPermission
    ? defaultPermission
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
      const resolved = listedPluginEngine(resolveActivePluginEngine(visiblePluginEngines, pluginEngine, undefined, providers));
      if (pluginEngineOrigin !== 'picked' && resolved?.modelId !== pluginEngine?.modelId) return null;
      return resolved;
    },
    [pluginEnginesAllowed, visiblePluginEngines, pluginEngine, pluginEngineOrigin, providers],
  );
  const leadPluginEngineRestricted = pluginEnginesAllowed && pluginEngineOrigin === 'lead'
    && pluginEngine?.modelId === PLUGIN_ENGINE_DEFAULT_MODEL
    && restrictedPluginEngine(visiblePluginEngines, pluginEngine) !== null;
  const pluginEffortFellBack = !modelGroup && Boolean(pluginEngine?.effort && activePluginEngine
    && activePluginEngine.effort !== pluginEngine.effort);
  useEffect(() => {
    if (editingTeamMember && pluginEffortFellBack) setDraft(current => clearTeamRoleSources(current, 'effort'));
  }, [editingTeamMember, pluginEffortFellBack, setDraft]);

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
                ...(activePluginEngine.fastMode ? { fastMode: activePluginEngine.fastMode } : {}),
              }
            : null,
          speedConfigurable: true,
          readCatalogue: pickerPluginEngines.readCatalogue,
          onSelect: (selection: PluginEngineSelection) => {
            interactedRef.current = true;
            setModelSelectionStatus(true, false);
            setDraft((current) => {
              const previous = current.pluginEngine;
              const sameChoice = previous?.providerId === selection.providerId
                && (previous?.deviceId ?? null) === (selection.deviceId ?? null);
              const effort = selection.effort ?? (sameChoice ? previous?.effort : undefined);
              return {
                ...current,
                modelGroup: null,
                modelGroupOrigin: null,
                pluginEngineOrigin: 'picked',
                agentDeviceId: selection.deviceId ?? null,
                pluginEngine: {
                  providerId: selection.providerId,
                  modelId: selection.modelId,
                  ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
                  ...(effort ? { effort } : {}),
                  ...(selection.fastMode ? { fastMode: selection.fastMode } : {}),
                },
              };
            });
            rememberRoleEdit('model');
          },
        }
      : undefined,
    [pluginEnginesAllowed, visiblePluginEngines, agentLocationSelectable, pickerPluginEngines.hasSources, pickerPluginEngines.readCatalogue, activePluginEngine, setModelSelectionStatus, rememberRoleEdit],
  );
  const modelGroupsAllowed = open && !sshRemote && !executionDeviceUnavailable
    && (!leadDeviceId || taskHostCaps?.supportsOrcaWorkerModelGroup === true)
    && (!executionDeviceId || executionDevice?.supportsModelGroup === true);
  const localModelGroups = useModelGroups(modelGroupsAllowed && !workerHostDeviceId);
  const remoteModelGroups = useDeviceModelGroups(modelGroupsAllowed ? workerHostDeviceId : null, true);
  const modelGroupsConfig = workerHostDeviceId ? remoteModelGroups.config : localModelGroups.config;
  const workerModelGroups: ModelGroupsPickerProps | undefined = modelGroupsAllowed && modelGroupsConfig
    ? {
        config: modelGroupsConfig,
        active: modelGroup ? { type: 'route', id: modelGroup } : null,
        memberPinned: !modelGroup,
        taskEffort: {
          value: routeTaskEffort ?? null,
          onChange: (next) => {
            interactedRef.current = true;
            setModelSelectionStatus(true, false);
            patchDraft({ routeTaskEffort: next, modelSettingsEdited: true });
            rememberRoleEdit('effort');
          },
        },
        onSelect: (selection) => {
          interactedRef.current = true;
          setModelSelectionStatus(true, false);
          patchDraft({
            pluginEngine: null,
            pluginEngineOrigin: null,
            agentDeviceId: null,
            modelGroup: selection.id,
            modelGroupOrigin: 'picked',
          });
          rememberRoleEdit('model');
        },
        ...(sshRemote ? {} : {
          onAttach: (selection, taskEffort) => {
            interactedRef.current = true;
            setModelSelectionStatus(true, false);
            if (!isExpandedModelGroupId(selection.id)) {
              patchDraft({ pluginEngine: null, pluginEngineOrigin: null });
            }
            patchDraft({
              modelGroup: selection.id, modelGroupOrigin: 'picked',
              routeTaskEffort: isModelGroupTaskEffort(taskEffort) ? taskEffort : null,
            });
            rememberRoleEdit('model');
          },
          onAttachSourceModel: (selection, picked) => {
            const effort = picked.resetToRecommended ? null
              : isModelGroupTaskEffort(picked.effort) && (picked.effortChosen || picked.favoriteUid)
                ? picked.effort
                : selection.id === modelGroup ? routeTaskEffort ?? null : null;
            setDraft((current) => ({ ...current, modelGroup: selection.id, modelGroupOrigin: 'picked', routeTaskEffort: effort }));
            rememberRoleEdit('model');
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
      selectedSource: !deviceId && !workerHostDeviceId && !sshRemote && providerSource
        ? { providerId: providerSource, modelId: model }
        : undefined,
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
    model,
    providerSource,
    providers,
    providersError,
    providersLoading,
    remoteProviders.unsupported,
    sshRemote,
    visibilityVersion,
    workerHostDeviceId,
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
    (modelId: string): { efforts: readonly string[]; defaultEffort: string | null; effortsUnknown?: boolean } | undefined => {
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
    (role: string | null, roles: WorkerRolePrefs, includeBuiltIn = leadHasWork) => {
      if (role === null) return '';
      const remembered = workerRoleMemory(roles, role)?.task;
      if (remembered !== undefined) return remembered;
      const key = includeBuiltIn ? workerStarterTaskKey(role) : null;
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
  const appliedLeadModelKeyRef = useRef<string | null>(null);
  const interactedRef = useRef(false);
  const taskInteractedRef = useRef(false);

  const canUseLeadModelGroup = !sshRemote && (!leadDeviceId || taskHostCaps?.supportsOrcaWorkerModelGroup !== false);
  const applyLeadModelDefault = (
    lead: WorkerLeadModelDefault,
    leadLocation: string | null,
  ): void => {
    setModelSelectionStatus(false, false);
    patchDraft(workerDraftFromLeadModel(lead, { leadLocation, canUseLeadModelGroup, pluginEnginesAllowed }));
  };
  const applyLeadModelDefaultRef = useRef(applyLeadModelDefault);
  applyLeadModelDefaultRef.current = applyLeadModelDefault;

  const restoreDraft = (seed: WorkerDraftSeed, targetDeviceId: string | null = null) => restoreWorkerDraft(seed, {
    sshRemote,
    leadDeviceId,
    leadModel: targetDeviceId ? null : leadModelRef.current,
    leadLocation: targetDeviceId ? null : leadAgentDeviceIdRef.current,
    canUseLeadModelGroup,
    pluginEnginesAllowed,
    modelSelectionScope: scopeForExecution(targetDeviceId),
    dataOwnerId,
    leadDefaultsFullAccess,
    executionDeviceId: targetDeviceId,
    remoteWorkerModel,
    defaultTaskFor: defaultTaskForRef.current,
  });
  const restoreForm = (seed: WorkerDraftSeed) => {
    const restored = restoreDraft(seed);
    setPrefs(seed.stored);
    modelSelectionChosenRef.current = restored.values.modelSelectionChosen;
    restoredModelSelectionRef.current = restored.values.restoredModelSelection;
    appliedLeadModelKeyRef.current = restored.appliedLeadModel ? leadModelKeyRef.current : null;
    const launch = companionLaunchRef.current;
    patchDraft(launch ? {
      ...restored.values,
      carrySourceContext: launch.messageCount > 0,
      initialTask: launch.initialDraft?.trim() ?? '',
    } : restored.values);
  };
  const restoreFormRef = useRef(restoreForm);
  restoreFormRef.current = restoreForm;
  useEffect(() => {
    if (editingTeamMember) return;
    if (!open) {
      setPrefsRestored(false);
      appliedLeadModelKeyRef.current = null;
      return;
    }
    setAnimateDismissal(false);
    interactedRef.current = false;
    taskInteractedRef.current = false;
    patchDraft({ permissionChosen: false, initialTaskEdited: undefined, modelSettingsEdited: undefined });
    setPermissionResetError(null);
    if (leadDeviceId) restoreFormRef.current({ stored: DEFAULT_WORKER_CREATION_PREFS, roles: EMPTY_WORKER_ROLE_PREFS, prefsFromHost: false });
    else {
      const stored = readWorkerCreationPrefs();
      restoreFormRef.current({
        stored,
        roles: readWorkerRolePrefs(stored, getDataOwnerGeneration().dataOwnerId),
        prefsFromHost: true,
      });
    }
    setMoreSettingsOpen(false);
    patchDraft({ executionDeviceId: null });
    setExecutionProjectSnapshot(undefined);
    patchDraft({ remoteDirMode: 'dialogue', remoteDir: '' });
    setPrefsRestored(true);
  }, [editingTeamMember, leadDeviceId, modelSelectionScope, open, sshRemote]);

  useEffect(() => {
    if (
      !open
      || !prefsRestored
      || executionDeviceId
      || selectedBotKey
      || interactedRef.current
      || modelSelectionChosenRef.current
      || draft.modelSettingsEdited
      || !leadModelKey
      || appliedLeadModelKeyRef.current === leadModelKey
    ) return;
    const currentLead = leadModelRef.current;
    if (!currentLead) return;
    appliedLeadModelKeyRef.current = leadModelKey;
    applyLeadModelDefaultRef.current(currentLead, leadAgentDeviceIdRef.current);
  }, [draft.modelSettingsEdited, executionDeviceId, leadModelKey, open, prefsRestored, selectedBotKey]);

  const permissionRequest = useCallback(async (request?: { kind: 'reset'; confirmedFullAccess: boolean }) => {
    const api = window.electronAPI;
    const value = leadDeviceId
      ? await api.deviceLink.invoke(leadDeviceId, ORCA_WORKER_PERMISSION_PREFERENCE, request ? [request] : [])
      : await api.workerPermissionPreference?.(request);
    return parseOrcaWorkerPermissionPreference(value);
  }, [leadDeviceId]);
  useEffect(() => {
    if (!open || editingTeamMember || sshRemote || !owner.dataOwnerId) return;
    let active = true;
    const revision = permissionReadRevision.current;
    void permissionRequest().then(value => {
      if (!value || !active || currentPermissionScope.current !== permissionScope ||
          !isDataOwnerGenerationCurrent(owner) || permissionReadRevision.current !== revision) return;
      setPermissionPreference({ scope: permissionScope, value });
    }).catch(() => {});
    return () => { active = false; };
  }, [open, editingTeamMember, sshRemote, owner, permissionScope, permissionRequest]);
  useEffect(() => {
    if (!open || executionDeviceId || modelSelectionChosenRef.current) return;
    if (!pluginEngine && !modelGroup) {
      patchDraft({ agentDeviceId: leadAgentDeviceId ?? null });
    } else if (!pluginEngine && modelGroup && isExpandedModelGroupId(modelGroup)) {
      patchDraft({ agentDeviceId: leadAgentDeviceId ?? null });
    } else if (pluginEngine && pluginEngineOrigin === 'lead') {
      const nextDeviceId = leadAgentDeviceId ?? undefined;
      if (pluginEngine.deviceId !== nextDeviceId) {
        setDraft((current) => {
          if (!current.pluginEngine) return current;
          const { deviceId: _prev, ...rest } = current.pluginEngine;
          return { ...current, pluginEngine: nextDeviceId ? { ...rest, deviceId: nextDeviceId } : rest };
        });
      }
      patchDraft({ agentDeviceId: leadAgentDeviceId ?? null });
    }
  }, [leadAgentDeviceId, executionDeviceId, modelGroup, open, pluginEngine, pluginEngineOrigin]);

  useEffect(() => {
    if (editingTeamMember) return;
    setExecutionOptions(null);
    if (!open || !executionDevicesEnabled) return;
    if (isScopedPeer(leadDeviceId)) {
      setExecutionOptions({ source: executionOptionsSource, devices: EMPTY_EXECUTION_DEVICES });
      return;
    }
    let disposed = false;
    const workflows = leadDeviceId ? orcaWorkflowsForDevice(leadDeviceId) : window.electronAPI?.localDb?.orcaWorkflows;
    void Promise.all([
      workflows?.listExecutionDevices?.(),
      workflows?.getCollaborationSettings
        ? readCollaborationSettingsForDevice(leadDeviceId, () => workflows.getCollaborationSettings())
        : Promise.resolve(null),
    ])
      .then(([value, settings]) => {
        if (!disposed) setExecutionOptions({
          source: executionOptionsSource,
          devices: parseExecutionDevices(value),
          remoteWorkerModel: parseOrcaCollaborationSettings(settings).remoteWorkerModel,
        });
      })
      .catch(() => {
        if (!disposed) setExecutionOptions({ source: executionOptionsSource, devices: EMPTY_EXECUTION_DEVICES });
      });
    return () => {
      disposed = true;
    };
  }, [editingTeamMember, executionDevicesEnabled, executionOptionsSource, leadDeviceId, open]);

  const hostPrefs =
    !leadDeviceId || (remoteRoles?.deviceId === leadDeviceId && remoteRoles.memory === 'host');
  const selectExecutionDevice = useCallback(
    (next: string | null, useCompanionDefaults = false) => {
      if (next === executionDeviceId) return;
      interactedRef.current = true;
      let snapshots = modelSnapshots.get(modelSnapshotFormId);
      if (!snapshots || snapshots.role !== selectedRole || snapshots.customRole !== draft.customRole) {
        snapshots = { role: selectedRole, customRole: draft.customRole, devices: new Map() };
        modelSnapshots.set(modelSnapshotFormId, snapshots);
      }
      const editingTeam = Boolean(teamMemberRef.current);
      if (!selectedBotKey) snapshots.devices.set(executionDeviceId, {
        ...workerModelSnapshot(draft),
        ...(editingTeam && draft.teamRoleSources ? { teamRoleSources: draft.teamRoleSources.filter(field => field !== 'permission') } : {}),
      });
      const previousModel = useCompanionDefaults ? undefined : snapshots.devices.get(next);
      setExecutionProjectSnapshot(undefined);
      const expectedPrefix = next ? `${next}:` : 'local:';
      const restored = !useCompanionDefaults && !previousModel ? roleDraftForRef.current(selectedRole, next) : null;
      const targetScope = next
        ? workerModelSelectionScope(dataOwnerId, next === controllerDeviceId ? 'local' : next)
        : modelSelectionScope;
      const roleDefaults = editingTeam && !useCompanionDefaults && !previousModel && !selectedBotKey
        ? teamRoleDraftDefaults(
            teamMemberRef.current?.context.roleSettings,
            selectedRole ?? draft.customRole,
            targetScope,
            false,
          )
        : null;
      const { teamRoleSources: roleSources, ...roleModelDefaults } = roleDefaults ?? {};
      const hasRoleModel = roleModelDefaults.agent !== undefined;
      const modelPatch = previousModel ?? (hasRoleModel ? {
        ...restored?.modelValues,
        ...roleModelDefaults,
        modelSelectionChosen: roleModelDefaults.modelSelectionChosen ?? true,
        restoredModelSelection: roleModelDefaults.restoredModelSelection ?? true,
      } : restored?.values.restoredModelSelection ? {
        ...restored.modelValues,
        ...roleModelDefaults,
        modelSelectionChosen: restored.values.modelSelectionChosen,
        restoredModelSelection: true,
      } : null);
      const sources = [...(previousModel?.teamRoleSources ?? roleSources ?? [])];
      if (draft.teamRoleSources?.includes('permission')) sources.push('permission');
      setModelSelectionStatus(modelPatch?.modelSelectionChosen ?? false, modelPatch?.restoredModelSelection ?? false);
      patchDraft({
        ...(modelPatch ?? {
          pluginEngine: null, pluginEngineOrigin: null, modelGroup: null, modelGroupOrigin: null,
          agentDeviceId: next ? null : leadAgentDeviceIdRef.current,
          providerSource: next || (leadDeviceId && !hostPrefs) ? null : prefs[agent].providerId,
          ...roleModelDefaults,
        }),
        modelSettingsEdited: previousModel?.modelSettingsEdited ?? roleModelDefaults.modelSettingsEdited,
        ...(editingTeam ? { teamRoleSources: sources.length ? sources : undefined } : {}),
        executionDeviceId: next,
        selectedBotKey: selectedBotKey?.startsWith(expectedPrefix) ? selectedBotKey : null,
        remoteDirMode: 'dialogue',
        remoteDir: '',
      });
    },
    [agent, controllerDeviceId, dataOwnerId, draft, executionDeviceId, hostPrefs, leadDeviceId, modelSelectionScope,
      modelSnapshotFormId, modelSnapshots, patchDraft, prefs, selectedBotKey, selectedRole, setModelSelectionStatus],
  );

  useEffect(() => {
    if (
      !supportsWorkerPermissionModeSelection
      && selectedWorkerPermissionMode !== 'auto'
    ) {
      patchDraft({ selectedWorkerPermissionMode: 'auto' });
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
    if (sshRemote === true && modelGroupOrigin === 'restored') return;
    if (modelGroupsAllowed && modelGroupResolved) return;
    if (attachedSourceRoute && (modelGroupOrigin === 'lead' || modelGroupOrigin === 'restored')) {
      patchDraft({ modelGroup: null, modelGroupOrigin: null });
      return;
    }
    if (customModelGroup && modelGroupOrigin === 'lead') {
      patchDraft({ modelGroup: null, modelGroupOrigin: null });
      const currentLead = leadModelRef.current;
      if (currentLead?.agent === 'acp' && pluginEnginesAllowed && currentLead.providerId && currentLead.model) {
        patchDraft({
          pluginEngine: {
            providerId: currentLead.providerId,
            modelId: currentLead.model,
            ...(leadAgentDeviceIdRef.current ? { deviceId: leadAgentDeviceIdRef.current } : {}),
            ...(currentLead.effort ? { effort: currentLead.effort as PluginEngineEffort } : {}),
            ...(currentLead.fast ? { fastMode: currentLead.fast } : {}),
          },
          pluginEngineOrigin: 'lead',
        });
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
    if (activePluginEngine || pluginEngineLoading || leadPluginEngineRestricted) return;
    patchDraft({ pluginEngine: null, pluginEngineOrigin: null });
    if (modelGroupOrigin === 'lead') {
      patchDraft({ modelGroup: null, modelGroupOrigin: null });
    }
  }, [activePluginEngine, leadPluginEngineRestricted, modelGroupOrigin, open, pluginEngine, pluginEngineLoading, pluginEngineOrigin, prefsRestored]);

  const followsRemoteDefault = !!executionDeviceId && draft.restoredModelSelection && !draft.modelSelectionChosen;
  const checkRemoteEffort = followsRemoteDefault && !modelCatalogLoading;
  const remoteEffortMeta = executionDeviceId && !modelCatalogLoading && !pluginEngine && currentModel && effort
    ? routeEffortMetaFor(model) ?? currentModel : undefined;
  const remoteEffortUnknown = remoteEffortMeta?.effortsUnknown === true;
  const remoteEffortUnavailable = pluginEngine
    ? checkRemoteEffort && !!pluginEngine.effort && !!activePluginEngine && activePluginEngine.effort !== pluginEngine.effort
    : checkRemoteEffort && !!remoteEffortMeta && !remoteEffortUnknown && !remoteEffortMeta.efforts.includes(effort);
  const rememberedSourceUnavailable = restoredModelSelectionRef.current
    && !pluginEngine && !customModelGroup
    && providerSource !== null && narrowProviderSource(providerSource, model) !== providerSource;

  useEffect(() => {
    if (!open || !prefsRestored || modelCatalogLoading || rememberedSourceUnavailable || remoteEffortUnavailable || pluginEngine || customModelGroup) return;
    const models = activeModels;
    if (models.length === 0) return;
    let selected = models.find((m) => m.id === model);
    if (!selected) {
      if (restoredModelSelectionRef.current) return;
      selected = models.find((m) => m.newSessionDefault?.includes(agent)) ?? models[0];
      patchDraft({ model: selected.id });
    }
    const effortMeta = routeEffortMetaFor(selected.id) ?? selected;
    const metaEfforts: readonly string[] = effortMeta.efforts;
    if (!remoteEffortUnknown && metaEfforts.length > 0 && !metaEfforts.includes(effort)) {
      patchDraft({ effort: effortMeta.defaultEffort ?? metaEfforts[metaEfforts.length - 1] });
    }
    if (providerSource !== null) {
      const narrowed = narrowProviderSource(providerSource, selected.id);
      if (narrowed !== providerSource && !restoredModelSelectionRef.current) patchDraft({ providerSource: narrowed });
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
    remoteEffortUnavailable,
    remoteEffortUnknown,
    providerSource,
    routeEffortMetaFor,
  ]);

  useEffect(() => {
    if (!modelCatalogLoading && !rememberedSourceUnavailable && currentModel && !currentModelSupportsFast && fast) {
      patchDraft({ fast: false });
    }
  }, [currentModel, currentModelSupportsFast, fast, modelCatalogLoading, rememberedSourceUnavailable]);

  const vendorKey = agentKindToVendor(agent);
  const updateAgent = useCallback(
    (nextAgent: 'claude-code' | 'codex' | 'pi') => {
      if (nextAgent === agent) return;
      interactedRef.current = true;
      setModelSelectionStatus(true, false);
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
      const remembered = snapshot[nextAgent];
      patchDraft({
        pluginEngine: null,
        pluginEngineOrigin: null,
        modelGroup: null,
        modelGroupOrigin: null,
        agent: nextAgent,
        model: remembered.model,
        effort: remembered.effort,
        fast: remembered.fast,
        providerSource: !agentDeviceId && !executionDeviceId && hostPrefs ? remembered.providerId : null,
      });
    },
    [agent, agentDeviceId, deviceId, effort, executionDeviceId, fast, hostPrefs, model, prefs, providerSource],
  );

  const updateModel = useCallback(
    (nextModel: string) => {
      interactedRef.current = true;
      setModelSelectionStatus(true, false);
      patchDraft({ model: nextModel });
      const effortMeta = routeEffortMetaFor(nextModel);
      const metaEfforts: readonly string[] = effortMeta?.efforts ?? [];
      if (effortMeta && metaEfforts.length > 0 && !metaEfforts.includes(effort)) {
        patchDraft({ effort: effortMeta.defaultEffort ?? metaEfforts[metaEfforts.length - 1] });
      }
      const narrowed = narrowProviderSource(providerSource, nextModel);
      patchDraft({ providerSource: narrowed });
      if (!providerFastSupported(narrowed, nextModel)) {
        patchDraft({ fast: false });
      }
    },
    [effort, narrowProviderSource, providerFastSupported, providerSource, routeEffortMetaFor],
  );

  const handleProviderChange = useCallback(
    (providerId: string | null, modelId?: string, reconciledEffort?: Effort, reconciledFast?: boolean | 'ultrafast') => {
      interactedRef.current = true;
      setModelSelectionStatus(true, false);
      const nextModel = modelId ?? model;
      const narrowed = narrowProviderSource(providerId, nextModel);
      const effectiveBefore = providerSource ?? effectiveSourceIdForModel(routableProviders, null, model, agent);
      patchDraft({ providerSource: narrowed });
      if (!modelId) return;
      if (modelId === model && narrowed !== null && narrowed === effectiveBefore && reconciledEffort === undefined && reconciledFast === undefined) {
        if (!deviceId && currentModel && currentModel.efforts.length > 0) {
          pickerModelMemory(null).setChoice?.(agent, narrowed, modelId, effort);
        }
        return;
      }
      patchDraft({ model: modelId });
      const effortSourceId =
        narrowed ?? effectiveSourceIdForModel(routableProviders, null, modelId, agent);
      const effortSourceProvider = effortSourceId
        ? routableProviders.find((p) => p.id === effortSourceId)
        : undefined;
      const sourceEntry = effortSourceProvider
        ? getModel(effortSourceProvider, modelId, agent)
        : undefined;
      const available = activeModels.find((m) => m.id === modelId);
      if (!available && !sourceEntry?.efforts) return;
      const effortMeta = sourceEntry?.efforts ? sourceEntry : available;
      if (!effortMeta) return;
      const validEfforts: readonly string[] = effortMeta.efforts;
      const remembered =
        reconciledEffort ??
        (!deviceId && providerId ? pickerModelMemory(null).getEffort(agent, providerId, modelId) : undefined);
      let nextEffort: Effort | null = null;
      if (remembered && validEfforts.includes(remembered)) {
        nextEffort = remembered;
      } else if (validEfforts.length > 0) {
        nextEffort = effortMeta.defaultEffort ?? effortMeta.efforts[effortMeta.efforts.length - 1];
      }
      if (nextEffort) patchDraft({ effort: nextEffort });
      if (!deviceId && effortSourceId && nextEffort) {
        pickerModelMemory(null).setChoice?.(agent, effortSourceId, modelId, nextEffort);
      }
      if (!providerFastSupported(narrowed, modelId)) {
        patchDraft({ fast: false });
      } else {
        const rememberedFast = !deviceId && providerId
          ? pickerModelMemory(null).getFast(agent, providerId, modelId)
          : undefined;
        patchDraft({ fast: (reconciledFast ?? rememberedFast) === true });
      }
    },
    [
      activeModels,
      agent,
      currentModel,
      deviceId,
      effort,
      model,
      pickerModelMemory,
      narrowProviderSource,
      providerFastSupported,
      providerSource,
      routableProviders,
    ],
  );

  const modelMemory = useMemo(() => agentDeviceId || !deviceId
    ? pickerModelMemory(agentDeviceId)
    : undefined, [agentDeviceId, deviceId, pickerModelMemory]);
  const activeMemorySourceId = !modelMemory
    ? null
    : narrowProviderSource(providerSource, model)
      ?? effectiveSourceIdForModel(routableProviders, null, model, agent);
  const updateEffort = useCallback(
    (next: Effort) => {
      interactedRef.current = true;
      if (modelGroup) setModelSelectionStatus(true, false);
      else if (followsRemoteDefault) setModelSelectionStatus(false, false);
      patchDraft({
        effort: next, modelSettingsEdited: true,
        ...(modelGroup ? { routeTaskEffort: isModelGroupTaskEffort(next) ? next : null } : {}),
      });
      rememberRoleEdit('effort');
      if (modelMemory && activeMemorySourceId && model) {
        modelMemory.setEffort(agent, activeMemorySourceId, model, next);
      }
    },
    [activeMemorySourceId, agent, followsRemoteDefault, model, modelGroup, modelMemory, patchDraft, rememberRoleEdit, setModelSelectionStatus],
  );
  const updateFast = useCallback(
    (enabled: boolean | 'ultrafast') => {
      interactedRef.current = true;
      if (followsRemoteDefault) setModelSelectionStatus(false, false);
      patchDraft({ fast: enabled, modelSettingsEdited: true });
      rememberRoleEdit('fast');
      if (modelMemory && activeMemorySourceId && model) {
        modelMemory.setFast(agent, activeMemorySourceId, model, enabled);
      }
    },
    [activeMemorySourceId, agent, followsRemoteDefault, model, modelMemory, patchDraft, rememberRoleEdit, setModelSelectionStatus],
  );

  const remoteAgentOptions = useMemo<RemoteAgentSelectorOptions | undefined>(
    () =>
      agentLocationSelectable && agentDevices && (agentDevices.length > 0 || !!executionDeviceId)
        ? {
            devices: agentDevices,
            catalogHostDeviceId: executionDeviceId ? executionCatalogHostDeviceId : catalogHostDeviceId,
            selectedDeviceId: agentDeviceId,
            ...(workerHostDeviceId ? { homeDeviceId: workerHostDeviceId } : { localModelMemory: pickerModelMemory(null) }),
            ...(executionModelHostId && executionDevice?.name ? { homeDeviceName: executionDevice.name } : {}),
            deviceModelMemory: pickerModelMemory,
          }
        : undefined,
    [agentDeviceId, agentLocationSelectable, workerHostDeviceId, agentDevices, executionDeviceId, executionCatalogHostDeviceId,
      catalogHostDeviceId, executionModelHostId, executionDevice?.name, pickerModelMemory],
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
  const activeRole = resolveWorkerDraftRole(draft, selectedCompanion, builtinRoleName);
  const selectCompanion = useCallback(
    (choice: SelectableCompanion | null) => {
      interactedRef.current = true;
      if (!choice) {
        const previousRole = editingTeamMember ? resolveWorkerDraftRole(draft, null, builtinRoleName) : selectedRole;
        const restoredRole = editingTeamMember && !previousRole ? listedRoles[0] : undefined;
        const workerIdentity = { selectedBotKey: null, ...(restoredRole ? { selectedRole: restoredRole, customRole: '' } : {}) };
        if (selectedBotKey && executionDeviceId && remoteWorkerModel) {
          const restored = roleDraftForRef.current(restoredRole ?? (previousRole || null), executionDeviceId);
          setModelSelectionStatus(restored.values.modelSelectionChosen, restored.values.restoredModelSelection);
          patchDraft({ ...workerIdentity, ...restored.modelValues });
        } else {
          patchDraft(workerIdentity);
        }
        return;
      }
      if (!choice.supported) return;
      if (choice.kind === 'remote') {
        if (executionDeviceId !== choice.deviceId) {
          selectExecutionDevice(choice.deviceId, true);
        } else {
          setModelSelectionStatus(false, false);
          patchDraft({ pluginEngine: null, pluginEngineOrigin: null, modelGroup: null, modelGroupOrigin: null });
        }
        patchDraft({ selectedBotKey: choice.key });
        return;
      }
      if (executionDeviceId !== null) {
        selectExecutionDevice(null, true);
      }
      patchDraft({ selectedBotKey: choice.key });
      setModelSelectionStatus(false, false);
      patchDraft({ pluginEngine: null, pluginEngineOrigin: null, modelGroup: null, modelGroupOrigin: null });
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
        setModelSelectionStatus(true, false);
        patchDraft({
          agentDeviceId: nextLocation,
          pluginEngine: {
            providerId: nextProvider,
            modelId: nextModel,
            ...(nextLocation ? { deviceId: nextLocation } : {}),
            ...(nextEffort ? { effort: nextEffort as PluginEngineEffort } : {}),
            ...(nextFast ? { fastMode: nextFast } : {}),
          },
          pluginEngineOrigin: 'restored',
          modelGroup: primaryRoute?.modelGroup ?? null,
          modelGroupOrigin: primaryRoute?.modelGroup ? 'restored' : null,
        });
        return;
      }
      if (nextAgent && nextModel) {
        setModelSelectionStatus(true, false);
        patchDraft({
          pluginEngine: null,
          pluginEngineOrigin: null,
          modelGroup: primaryRoute?.modelGroup ?? null,
          modelGroupOrigin: primaryRoute?.modelGroup ? 'restored' : null,
          agentDeviceId: nextLocation,
          agent: nextAgent,
          model: nextModel,
          providerSource: nextProvider,
          ...(nextEffort ? { effort: nextEffort } : {}),
          fast: nextFast,
        });
      }
    },
    [builtinRoleName, draft, editingTeamMember, executionDeviceId, listedRoles, patchDraft, remoteWorkerModel,
      selectExecutionDevice, selectedBotKey, selectedRole, setModelSelectionStatus],
  );
  const roleDraftFor = (role: string | null, targetDeviceId: string | null) => {
    const useControllerPrefs = !!targetDeviceId || !leadDeviceId;
    const stored = useControllerPrefs ? readWorkerCreationPrefs() : prefs;
    return restoreDraft({
      stored,
      roles: useControllerPrefs ? readWorkerRolePrefs(stored, dataOwnerId) : rolePrefs,
      prefsFromHost: hostPrefs && !targetDeviceId,
      role,
    }, targetDeviceId);
  };
  const roleDraftForRef = useRef(roleDraftFor);
  roleDraftForRef.current = roleDraftFor;
  const rolePreferencesPending = !!leadDeviceId && remoteRoles?.deviceId !== leadDeviceId;
  const remoteRolesRestored = useRef(remoteRoles?.deviceId === leadDeviceId && !!remoteRoles);
  useEffect(() => {
    if (!open) {
      remoteRolesRestored.current = false;
      return;
    }
    if (!leadDeviceId || remoteRoles?.deviceId !== leadDeviceId) return;
    if (editingTeamMember) {
      if (!draft.awaitingRolePreferences) return;
      patchDraft({ awaitingRolePreferences: undefined });
    } else {
      if (remoteRolesRestored.current) return;
      remoteRolesRestored.current = true;
    }
    if (remoteRoles.memory !== 'host' || executionDeviceId || selectedBotKey) return;
    if (!editingTeamMember && !interactedRef.current) return;
    const restored = roleDraftForRef.current(selectedRole, null);
    if (!modelSelectionChosenRef.current && !draft.modelSettingsEdited) {
      setModelSelectionStatus(restored.values.modelSelectionChosen, restored.values.restoredModelSelection);
      patchDraft(restored.modelValues);
    }
    if (!editingTeamMember && !companionLaunchContext && !taskInteractedRef.current) {
      setDraft((current) => current.initialTaskEdited ? current : ({
        ...current,
        initialTask: taskAfterTemplateChange(
          current.initialTask,
          defaultTaskFor(selectedRole, EMPTY_WORKER_ROLE_PREFS),
          defaultTaskFor(selectedRole, remoteRoles.prefs ?? EMPTY_WORKER_ROLE_PREFS),
        ),
      }));
    }
  }, [companionLaunchContext, defaultTaskFor, draft.awaitingRolePreferences, draft.modelSettingsEdited, editingTeamMember, executionDeviceId, leadDeviceId, open, remoteRoles,
    selectedBotKey, selectedRole, setDraft, setModelSelectionStatus, patchDraft]);
  const draftForRoleChange = (current: WorkerDraftValues, next: string | null, prefillTask: boolean): WorkerDraftValues => {
    const restored = roleDraftFor(next, current.executionDeviceId);
    const permission = next === null ? undefined : workerRoleMemory(rolePrefs, next)?.permission;
    return {
      ...current,
      ...((restored.hasRoleModel || restored.followsRemoteDefault) && !current.selectedBotKey ? {
        ...restored.modelValues,
        modelSettingsEdited: undefined,
        modelSelectionChosen: restored.values.modelSelectionChosen,
        restoredModelSelection: restored.values.restoredModelSelection,
      } : {}),
      ...(permission && supportsWorkerPermissionModeSelection && !leadDefaultsFullAccess ? {
        permissionChosen: true, selectedWorkerPermissionMode: permission,
      } : {}),
      selectedRole: next,
      customRole: '',
      awaitingRolePreferences: rolePreferencesPending ? true : undefined,
      initialTask: prefillTask && !current.initialTaskEdited
        ? taskAfterTemplateChange(current.initialTask, defaultTaskFor(current.selectedRole, rolePrefs), defaultTaskFor(next, rolePrefs))
        : current.initialTask,
    };
  };
  useEffect(() => {
    if (editingTeamMember) return;
    if (!open || !leadDeviceId) {
      setRemoteRoles(null);
      return;
    }
    let disposed = false;
    setRemoteRoles(null);
    void Promise.resolve()
      .then(() => window.electronAPI.deviceLink.invoke(leadDeviceId, ORCA_WORKER_ROLES_GET, []))
      .then((value) => {
        if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
        const remote = parseOrcaWorkerRoles(value);
        const roles = fromRemoteWorkerRoles(remote, modelSelectionScope);
        setRemoteRoles({ deviceId: leadDeviceId, prefs: roles, memory: 'host' });
        const stored = fromRemoteWorkerDefaults(remote, modelSelectionScope) ?? DEFAULT_WORKER_CREATION_PREFS;
        if (interactedRef.current) {
          setPrefs(stored);
          return;
        }
        restoreFormRef.current({ stored, roles, prefsFromHost: true });
      })
      .catch((error) => {
        if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
        const unsupported = extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
        setRemoteRoles({ deviceId: leadDeviceId, prefs: null, memory: unsupported ? 'controller' : 'none' });
        if (unsupported) {
          if (interactedRef.current) setPrefs(readWorkerCreationPrefs());
          else restoreFormRef.current({ stored: readWorkerCreationPrefs(), roles: EMPTY_WORKER_ROLE_PREFS, prefsFromHost: false });
        }
      });
    return () => {
      disposed = true;
    };
  }, [editingTeamMember, leadDeviceId, modelSelectionScope, open, owner, remoteRolesRequest]);
  const selectRole = (next: string | null) => {
    if (next === selectedRole) return;
    const values = draftForRoleChange(draft, next, true);
    setModelSelectionStatus(values.modelSelectionChosen, values.restoredModelSelection);
    patchDraft(values);
    focusCustomRoleRef.current = next === null;
  };
  const updateDraftsAfterRoleRemoval = (role: string, fromSingleEditor: boolean, remainingRoles: readonly string[]) => {
    setTeamDraft((current) => {
      const members = current.members.map((member) => {
        const values = clearRemovedWorkerRole(member.values, role, builtinRoleName);
        return values === member.values ? member : { ...member, values: reconcileTeamRoleSources(member.values, values) };
      });
      const customRoles = current.customRoles.filter((item) => item !== role);
      return customRoles.length === current.customRoles.length && members.every((member, index) => member === current.members[index])
        ? current : { ...current, members, customRoles };
    });
    const fallbackAllowed = fromSingleEditor && visibleSingle;
    const nextRole = remainingRoles[0] ?? null;
    if (fallbackAllowed && singleDraft.selectedRole === role) focusCustomRoleRef.current = nextRole === null;
    setSingleDraft((current) => fallbackAllowed && current.selectedRole === role
      ? draftForRoleChange(current, nextRole, true)
      : clearRemovedWorkerRole(current, role, builtinRoleName));
  };
  const updateDraftsAfterRoleRemovalRef = useRef(updateDraftsAfterRoleRemoval);
  updateDraftsAfterRoleRemovalRef.current = updateDraftsAfterRoleRemoval;
  const removeRole = async (role: string, fromSingleEditor: boolean): Promise<void> => {
    const confirmed = await confirmDialog({
      title: t('orca.createWorker.removePresetConfirm.title', {
        role: BUILTIN_WORKER_ROLES.includes(role) ? builtinRoleName(role) : role,
      }),
      description: t('orca.createWorker.removePresetConfirm.description'),
      confirmText: t('orca.createWorker.removePresetConfirm.confirm'),
      cancelText: t('orca.createWorker.removePresetConfirm.cancel'),
    });
    if (!confirmed || !isDataOwnerGenerationCurrent(owner)) return;
    interactedRef.current = true;
    let remainingRoles: readonly string[];
    if (leadDeviceId) {
      const mutation: OrcaWorkerRolesMutation = { kind: 'forget', role };
      try {
        const result = await window.electronAPI.deviceLink.invoke(leadDeviceId, ORCA_WORKER_ROLES_APPLY, [mutation]) as { ok?: boolean } | null;
        if (result?.ok !== true || !isDataOwnerGenerationCurrent(owner)) return;
      } catch {
        if (isDataOwnerGenerationCurrent(owner)) setRemoteRolesRequest((value) => value + 1);
        return;
      }
      const current = remoteRolesRef.current;
      const currentPrefs = current?.deviceId === leadDeviceId ? current.prefs : null;
      if (currentPrefs && current) {
        const nextPrefs = {
          ...currentPrefs,
          recentRoles: currentPrefs.recentRoles.filter((item) => item !== role),
          removedBuiltinRoles: [...currentPrefs.removedBuiltinRoles, role],
        };
        const next = { ...current, prefs: nextPrefs };
        remoteRolesRef.current = next;
        setRemoteRoles(next);
        remainingRoles = listedWorkerRoles(nextPrefs);
      } else {
        remainingRoles = listedRoles.filter((item) => item !== role);
      }
    } else {
      const ownerId = owner.dataOwnerId;
      const next = forgetWorkerRole(readWorkerCreationPrefs(), ownerId, role);
      if (!writeWorkerCreationPrefs(next)) return;
      setPrefs((current) => forgetWorkerRole(current, ownerId, role));
      remainingRoles = listedWorkerRoles(readWorkerRolePrefs(next, ownerId));
    }
    updateDraftsAfterRoleRemovalRef.current(role, fromSingleEditor, remainingRoles);
  };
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
  const savedModelUnavailable = prefsRestored && !sshAgentDeviceUnsupported && (
    remoteEffortUnavailable
    || restoredPluginEngineUnavailable
    || leadPluginEngineRestricted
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
  const usingCompanionDefaults = workerUsesCompanionDefaults(draft, selectedCompanion);
  const newTaskHostDialogueSupported = teamMember?.context.newTaskHostDialogueSupported;
  const newTaskHostDialogueSelected = newTaskHostDialogueSupported !== undefined && !executionDeviceId
    && draft.project.target && 'dialogue' in draft.project.target;
  const newTaskHostDialogueBlocked = newTaskHostDialogueSelected && !newTaskHostDialogueSupported;
  const creationIssue = resettingPermission || isSubmitting || remoteEffortUnavailable ? 'settings' : workerCreationIssue(draft, {
    role: activeRole,
    companion: selectedCompanion,
    companionLaunch: !!companionLaunchContext,
    companionHasContext,
    projectReady: (!projectEnabled || project.ready) && !projectCapabilityBlocked && !newTaskHostDialogueBlocked,
    executionDevice,
    executionDeviceUnavailable,
    remoteDirMode,
    permissionSupported: editingAppendMember && leadDeviceId
      ? supportsWorkerPermissionModeSelection
      : !requireWorkerPermissionModeSupport || !remoteWorkerPermissionModeUnsupported,
    pluginEngineAvailable: !!activePluginEngine,
    agentLocationUnsendable,
    customModelGroup: !!customModelGroup,
    customModelGroupAvailable: modelGroupsAllowed && !restoredModelGroupUnavailable && !customModelGroupLoading,
    modelAvailable: !remoteModelListBlocked && !rememberedSourceUnavailable && !!currentModel,
  });
  const canCreate = creationIssue === null;
  const resolvedTitle = title ?? t('orca.createWorker.title');
  const resolvedSubmitLabel = submitLabel ?? t('orca.createWorker.submit');

  const updateWorkerPermissionMode = useCallback(
    (nextMode: OrcaWorkerPermissionMode) => {
      interactedRef.current = true;
      patchDraft({
        permissionChosen: true,
        selectedWorkerPermissionMode: nextMode,
        ...(editingAppendMember ? { restorePermissionDefault: false } : {}),
      });
      rememberRoleEdit('permission');
    },
    [editingAppendMember, patchDraft, rememberRoleEdit],
  );
  const restoreDefaultPermission = async () => {
    if (!permissionState || followingPermission || resettingPermission) return;
    const isCurrent = () => currentPermissionScope.current === permissionScope && isDataOwnerGenerationCurrent(owner);
    setPermissionResetError(null);
    setResettingPermission(true);
    try {
      const full = (editingAppendMember ? defaultPermission : permissionState.defaultMode) === 'bypassPermissions';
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
      interactedRef.current = true;
      if (editingAppendMember) {
        if (currentAppendPermissionTarget.current !== appendPermissionTarget) return;
        patchDraft({ permissionChosen: false, restorePermissionDefault: true });
        rememberRoleEdit('permission');
        return;
      }
      permissionReadRevision.current += 1;
      const value = permissionState.override === null ? permissionState
        : await permissionRequest({ kind: 'reset', confirmedFullAccess: full });
      if (!isCurrent()) return;
      if (value?.override !== null) throw new Error('Worker permission reset was not confirmed');
      permissionReadRevision.current += 1;
      if (teamMember) teamMember.context.updatePermission(value);
      else setPermissionPreference({ scope: permissionScope, value });
      patchDraft({ permissionChosen: false });
      rememberRoleEdit('permission');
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
      patchDraft({ initialTask: next, initialTaskEdited: true });
    },
    disabled: isSubmitting,
    active: visibleSingle,
  });
  const taskVoiceRef = useRef(taskVoice);
  taskVoiceRef.current = taskVoice;

  const rememberedPermission = supportsWorkerPermissionModeSelection && !followingPermission
    ? effectivePermission
    : undefined;
  const submitProviderId = activePluginEngine ? null : narrowProviderSource(providerSource, model);

  const rememberSubmission = (submittedTask: string) => {
    if (selectedCompanion || companionLaunchContext) return;
    const rememberModel = !sshRemote && modelSelectionChosenRef.current;
    const builtIn = { agent, model, effort, fast, providerId: submitProviderId };
    let route: WorkerSavedModelRoute | undefined;
    if (rememberModel) {
      if (activePluginEngine) {
        route = {
          agent: 'acp',
          providerId: activePluginEngine.engine.providerId,
          model: activePluginEngine.modelId,
          ...(activePluginEngine.effort ? { effort: activePluginEngine.effort } : {}),
          ...(activePluginEngine.fastMode ? { fast: activePluginEngine.fastMode } : {}),
          agentDeviceId: activePluginEngine.engine.deviceId ?? null,
          ...(attachedSourceRoute && modelGroupsAllowed
            ? { modelGroup: attachedSourceRoute, routeTaskEffort: routeTaskEffort ?? null } : {}),
        };
      } else if (customModelGroup) {
        route = { kind: 'model-group', modelGroup: customModelGroup, routeTaskEffort: routeTaskEffort ?? null };
      } else {
        route = {
          ...builtIn,
          agentDeviceId,
          ...(attachedSourceRoute && modelGroupsAllowed
            ? { modelGroup: attachedSourceRoute, routeTaskEffort: routeTaskEffort ?? null } : {}),
        };
      }
    }
    const currentRoles = remoteRolesRef.current;
    void rememberWorkerSubmission({
      owner,
      role: activeRole,
      ...workerSubmittedTask(activeRole, submittedTask, t, !!appendTeamId),
      permission: rememberedPermission,
      route,
      leadDeviceId,
      executionDeviceId,
      memoryHome: currentRoles && currentRoles.deviceId === leadDeviceId ? currentRoles.memory : 'none',
      globalModel: {
        lastAgent: prefs.lastAgent,
        builtIn: (executionDeviceId && !rememberModel) || activePluginEngine || customModelGroup ? undefined : builtIn,
        rememberBuiltInHere: !deviceId,
        sendBuiltInToHost: agentDeviceId === null && !executionDevice,
      },
      onLocalWrite: setPrefs,
    });
  };

  const makeWorkerRequest = (submittedTask: string) => {
    const effectiveCarrySourceContext = companionHasContext && carrySourceContext;
    const effectiveInitialTask =
      companionLaunchContext && submittedTask.trim().length === 0 && effectiveCarrySourceContext
        ? t('orca.createWorker.companionDefaultContinueTask', {
            name: companionLaunchContext.companionName,
          })
        : submittedTask;
    const submitEffortMeta = activePluginEngine ? undefined : routeEffortMetaFor(model) ?? currentModel;
    const submitEfforts: readonly string[] = submitEffortMeta?.efforts ?? [];
    const submitEffort = remoteEffortUnknown || submitEfforts.includes(effort)
      ? effort
      : submitEfforts.length ? submitEffortMeta?.defaultEffort ?? undefined : undefined;
    return buildWorkerRequest(draft, {
      role: activeRole,
      botId: selectedCompanion?.id,
      carrySourceContext: companionLaunchContext ? effectiveCarrySourceContext : undefined,
      submittedTask: effectiveInitialTask,
      workerPermissionMode: rememberedPermission,
      followingPermission,
      project: projectEnabled ? project.fields
        : newTaskHostDialogueSelected && !newTaskHostDialogueBlocked ? { workerDialogue: true } : undefined,
      executionDevice,
      remoteDirMode,
      agentLocationSelectable,
      activePluginEngine,
      modelGroupsAllowed,
      usingCompanionDefaults,
      submitProviderId,
      submitEffort,
      currentModelSupportsFast,
    });
  };

  const preparedMemberId = teamMember?.member.id;
  const memberModelId = activePluginEngine?.modelId ?? selectedWorkerModelId(model, modelGroup);
  const selectedModelGroup = modelGroup && modelGroupsConfig
    ? findModelGroupRoute(modelGroupsConfig, { type: 'route', id: modelGroup }) : undefined;
  const routeName = selectedModelGroup?.name;
  const shownModelEffort = modelGroup
    ? routeTaskEffort ?? selectedModelGroup?.effort ?? routeEffortMetaFor(model)?.defaultEffort ?? ''
    : effort;
  const memberModelName = formatWorkerModelName({
    modelId: memberModelId,
    modelName: currentModel && currentModel.id === memberModelId ? currentModel.displayName : undefined,
    pluginModelName: pluginEngineModelName(activePluginEngine?.engine, activePluginEngine?.modelId),
    routeName,
  });
  const reportTeamMember = teamMember?.context.report;
  const explicitLocalWorkingDir = projectEnabled && draft.project.target && 'directory' in draft.project.target
    ? project.context?.selected.directory : undefined;
  const sharedDefaultPermission = supportsWorkerPermissionModeSelection && followingPermission && !leadDefaultsFullAccess
    ? effectivePermission : undefined;
  useLayoutEffect(() => {
    if (!preparedMemberId || !reportTeamMember) return;
    const warning = canCreate ? undefined
      : projectCapabilityBlocked ? t('orca.workerProject.remoteUnsupported')
      : projectEnabled && project.explicitSelection && project.failed ? t('orca.workerProject.loadFailed')
        : projectEnabled && !project.dialogueSelected && project.context?.selected.exists === false ? t('orca.workerProject.missingDirectory')
          : savedModelUnavailable ? t(followsRemoteDefault ? 'settings.collaboration.remoteWorkerModelUnavailable' : 'orca.createWorker.savedModelUnavailable')
            : creationIssue === 'model' && !modelCatalogLoading && !pluginEngineLoading && !customModelGroupLoading
              ? t('orca.teamView.favorites.fix.model') : undefined;
    reportTeamMember(preparedMemberId, {
      missingCompanionGoal: creationIssue === 'companionGoal',
      warning,
      projectName: projectEnabled && project.context && !project.dialogueSelected
        ? workerProjectName(project.context) : undefined,
      worktreeBranch: projectEnabled && project.fields.worktree ? project.sourceBranchLabel : undefined,
      permission: { mode: effectivePermission, followingDefault: followingPermission },
      prepared: canCreate ? {
        values: draft,
        modelLabel: memberModelName,
        pluginEngineName: activePluginEngine?.engine.name,
        explicitLocalWorkingDir,
        workerPermissionMode: rememberedPermission,
        sharedDefaultPermission,
        makeRequest: makeWorkerRequest,
        fingerprint: JSON.stringify([makeWorkerRequest(initialTask), explicitLocalWorkingDir, sharedDefaultPermission]),
      } : null,
    });
  });
  useEffect(() => () => {
    if (preparedMemberId) reportTeamMember?.(preparedMemberId, null);
  }, [preparedMemberId, reportTeamMember]);

  const handleCreate = async () => {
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
    try {
      if (onSingleSubmit && !isDataOwnerGenerationCurrent(owner)) return;
      const form = makeWorkerRequest(submittedTask);
      if (onSingleSubmit) {
        const id = crypto.randomUUID();
        const bot = selectedCompanion?.bot;
        const { names } = planWorkerTeamNames([{ workerId: id, role: form.role, bot }],
          existingWorkerTeamIdentities(appendTeam?.existingMembers), appendTeam?.occupiedLabels ?? [], t);
        const started = onSingleSubmit({
          id,
          form,
          displayName: names[0],
          botName: bot?.name,
          modelLabel: memberModelName,
          pluginEngineName: activePluginEngine?.engine.name,
        }, {
          ...EMPTY_TEAM,
          members: [{ id, values: { ...draft, initialTask: submittedTask } }],
        });
        if (started) rememberSubmission(submittedTask);
        else toast.error(t('orca.teamProgress.reason.state-unavailable'));
      } else {
        rememberSubmission(submittedTask);
        await submitWorker(form);
      }
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const openerRef = useRef<HTMLElement | null>(null);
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
        patchDraft({ remoteDir: result.path, remoteDirMode: 'path' });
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
    patchDraft({ remoteDir: path, remoteDirMode: path ? 'path' : 'dialogue' });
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

  const cancelNewTaskTeam = () => {
    if (teamDraft.members.length || !isDataOwnerGenerationCurrent(owner)) return;
    updateTeamMemory(({ unsavedDraft, favoriteDrafts }) => ({ unsavedDraft, favoriteDrafts }));
    teamEnable?.newTask?.onCancel?.();
    handleClose();
  };

  const dismissPopover = () => {
    if (teamEnable?.newTask?.onCancel && editDraft && teamDraft.members.length === 0) {
      cancelNewTaskTeam();
    } else {
      handleClose();
    }
  };

  const legacyModelPicker = !!deviceId && remoteProviders.unsupported;
  const modelField: WorkerModelFieldProps = {
    vendorSwitch: legacyModelPicker ? {
      value: vendorKey,
      width: 220,
      ariaLabel: t('orca.createWorker.agentLabel'),
      onChange: (next) => {
        const nextAgent = next === 'codex' ? 'codex' : next === 'pi' ? 'pi' : 'claude-code';
        if (nextAgent === agent) return;
        updateAgent(nextAgent);
        rememberRoleEdit('model');
      },
    } : undefined,
    fastToggle: legacyModelPicker && currentModelSupportsFast ? {
      enabled: !!fast,
      onToggle: () => {
        if (editingTeamMember) updateFast(!fast);
        else setDraft((current) => ({ ...current, fast: !current.fast }));
      },
    } : undefined,
    savedModelUnavailable,
    selector: executionDeviceUnavailable ? null : {
      openRequest: modelPickerOpenRequest,
      onOpenRequestConsumed: (request) => setModelPickerOpenRequest((pending) => pending === request ? 0 : pending),
      ariaContext: savedModelUnavailable ? t('orca.createWorker.savedModelUnavailable') : undefined,
      fastModeConfigurable: ['codex', 'pi'],
      unifiedAgents: pickerAgents,
      modelGroups: workerModelGroups,
      readModelGroupDevices: modelGroupsAllowed && workerHostDeviceId ? remoteModelGroups.read : undefined,
      onUnifiedSelect: legacyModelPicker ? undefined : (selection) => {
        if (selection.agentDevice !== undefined && executionDeviceId && !agentLocationSelectable) return;
        interactedRef.current = true;
        patchDraft({ pluginEngine: null, pluginEngineOrigin: null, modelGroup: null, modelGroupOrigin: null });
        setModelSelectionStatus(true, false);
        updateAgent(selection.engine === 'cc' ? 'claude-code' : selection.engine);
        patchDraft({
          ...(selection.agentDevice !== undefined ? { agentDeviceId: selection.agentDevice?.deviceId ?? null } : {}),
          model: selection.modelId,
          providerSource: selection.providerId,
          effort: selection.effort ?? '',
          fast: selection.fast,
        });
        if (selection.resetToRecommended && teamMemberRef.current) {
          setDraft(current => clearTeamRoleSources(current, 'effort', 'fast'));
        }
        rememberRoleEdit('model');
      },
      modelId: model,
      effort: shownModelEffort,
      onModelChange: (...args: Parameters<typeof updateModel>) => {
        patchDraft({ pluginEngine: null, pluginEngineOrigin: null, modelGroup: null, modelGroupOrigin: null });
        updateModel(...args);
        rememberRoleEdit('model');
      },
      onEffortChange: updateEffort,
      vendorKey,
      deviceId: catalogDeviceId,
      ...(pluginEnginePicker ? { pluginEngines: pluginEnginePicker } : {}),
      remoteAgent: remoteAgentOptions && !legacyModelPicker ? remoteAgentOptions : undefined,
      agentDevice: agentDeviceId ? { deviceId: agentDeviceId, name: agentDeviceName } : undefined,
      excludeSubscriptionDirect: sshRemote === true,
      excludeChatBridgedCodex: sshRemote === true,
      popoverSide: 'bottom',
      currentProviderId: sshRemote === true ? narrowProviderSource(providerSource, model) : providerSource,
      onProviderChange: legacyModelPicker ? undefined : (...args: Parameters<typeof handleProviderChange>) => {
        patchDraft({ pluginEngine: null, pluginEngineOrigin: null, modelGroup: null, modelGroupOrigin: null });
        handleProviderChange(...args);
        rememberRoleEdit('model');
      },
      reselectEmitsChange: true,
      onNavigateToProviders: leadDeviceId || executionDeviceId || isSidebarWindow()
        ? undefined
        : (target) => {
            dismissPopover();
            navigate(providersSettingsPath(target));
          },
      modelMemory,
      fastMode: agent === 'codex' || agent === 'pi' ? fast : undefined,
      onFastModeChange: agent === 'codex' || agent === 'pi' ? updateFast : undefined,
    },
  };

  const permissionField: WorkerFormFieldsProps['permission'] = remoteWorkerPermissionModeUnsupported ? null : {
      effectivePermission,
      resettingPermission,
      permissionState: editingAppendMember && permissionState ? { defaultMode: defaultPermission } : permissionState,
      followingPermission,
      restoreDefaultPermission,
      updateWorkerPermissionMode,
      vendorKey,
      leadDeviceId,
      supportsWorkerPermissionModeSelection,
      pluginEngineModes: activePluginEngine?.engine.permissionModes,
    };
  const sshProjectUnsupported = sshRemote === true && !executionDeviceId
    && (Boolean(draft.project.target) || draft.project.worktreeChecked);
  const sshDeviceUnsupported = sshAgentDeviceUnsupported || (sshRemote === true && Boolean(executionDeviceId));
  const sshCompanionUnsupported = sshRemote === true && Boolean(selectedBotKey);
  const clearSshDevice = () => {
    let nextPluginEngine = pluginEngine;
    if (pluginEngine?.deviceId) {
      const { deviceId: _deviceId, ...rest } = pluginEngine;
      nextPluginEngine = rest;
    }
    patchDraft({
      executionDeviceId: null, remoteDirMode: 'dialogue', remoteDir: '', agentDeviceId: null,
      ...(nextPluginEngine !== pluginEngine ? { pluginEngine: nextPluginEngine } : {}),
    });
  };
  const workerFeedback = <>
      {permissionResetError && <ErrorNotice message={t(permissionResetError)} />}
      {sshProjectUnsupported && <ErrorNotice
        role="status"
        message={t('orca.workerProject.fallbackDefault')}
        actions={<Button size="sm" variant="secondary" tone="quiet" onClick={() => setProjectDraft(EMPTY_WORKER_PROJECT_DRAFT)}>{t('orca.workerProject.useDefault')}</Button>}
      />}
      {sshDeviceUnsupported && <ErrorNotice
        role="status"
        message={t('orca.teamView.favorites.fix.executionDevice')}
        actions={<Button size="sm" variant="secondary" tone="quiet" onClick={clearSshDevice}>{t('orca.teamView.favorites.clearExecutionDevice')}</Button>}
      />}
      {sshCompanionUnsupported && <ErrorNotice
        role="status"
        message={t('orca.teamView.favorites.fix.companion')}
        actions={<Button size="sm" variant="secondary" tone="quiet" onClick={() => selectCompanion(null)}>{t('orca.teamView.favorites.clearCompanion')}</Button>}
      />}
      {projectCapabilityBlocked && <ErrorNotice
        role="status"
        message={t('orca.workerProject.remoteUnsupported')}
        actions={<Button size="sm" variant="secondary" tone="quiet" onClick={project.useDefault}>{t('orca.workerProject.useDefault')}</Button>}
      />}
      {!restoredPluginEngineUnavailable && !leadPluginEngineRestricted && !restoredModelGroupUnavailable && !activePluginEngine && !customModelGroup && !pluginEngineLoading && !customModelGroupLoading && noAvailableLocalModels ? (
        <p className="-mt-2 mb-4 text-12 leading-snug text-[var(--error-fg)]" role="status">
          {t('orca.createWorker.noAvailableModels', {
            agent: agent === 'codex' ? 'Codex' : agent === 'pi' ? 'Pi' : 'Claude Code',
          })}
        </p>
      ) : savedModelUnavailable ? (
        <ErrorNotice
          className="-mt-2 mb-4"
          role="status"
          message={followsRemoteDefault ? t('settings.collaboration.remoteWorkerModelUnavailable') : t('orca.createWorker.savedModelUnavailable')}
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
    </>;
  const moreSettingsField: WorkerFormFieldsProps['moreSettings'] = hasMoreSettings ? {
      moreSettingsExpanded,
      moreSettingsSummary,
      onExpandedChange: setMoreSettingsOpen,
      project: projectEnabled ? {
        selection: project,
        disabled: isSubmitting,
        dialogueAllowed,
        remoteDevice: leadDeviceId ? { deviceId: leadDeviceId, deviceName: leadComputer?.name ?? leadDeviceId } : undefined,
      } : null,
      execution: executionDevices.length > 0 ? {
        devices: executionDevices,
        leadComputerLabel,
        deviceLabel: executionDeviceLabel,
        canReadDevice: canReadExecutionDevice,
        selectedId: executionDevice?.deviceId ?? null,
        onSelect: selectExecutionDevice,
        dirMode: remoteDirMode,
        executionRunsHere,
        allowDirectoryPath: executionDirectoryPathAllowed,
        onDirModeChange: (remoteDirMode) => patchDraft({ remoteDirMode }),
        dir: remoteDir,
        onPickDirectory: (initialMode) => void pickExecutionDirectory(initialMode),
        onSelectProject: selectExecutionProject,
        projects: executionProjects,
        dirInvalid: remoteDirInvalid && trimmedRemoteDir.length > 0,
      } : null,
    } : null;

  const panelRoleDefaults = (role: string | null, targetDeviceId: string | null) =>
    teamRoleDraftDefaults(teamMemory.roleSettings, role, scopeForExecution(targetDeviceId), supportsWorkerPermissionModeSelection);
  const restoreTeamMember = (seed: WorkerTeamMemberSeed): WorkerDraftValues => {
    const restored = roleDraftFor(seed.kind === 'worker' ? seed.role : null, seed.kind === 'worker' ? seed.executionDeviceId : null);
    return {
      ...createWorkerDraft(companionHasContext),
      ...restored.values,
      awaitingRolePreferences: rolePreferencesPending ? true : undefined,
      initialTask: '',
      carrySourceContext: companionHasContext,
      ...(seed.kind === 'worker' ? panelRoleDefaults(seed.role, seed.executionDeviceId) : {}),
    };
  };
  const changeTeamMemberRole = (values: WorkerDraftValues, role: string): WorkerDraftValues =>
    values.selectedRole === role ? values : {
      ...draftForRoleChange(values, role, false),
      ...panelRoleDefaults(role, values.executionDeviceId),
    };
  const preparedFor = (values: WorkerDraftValues, id: string) => {
    if (rolePreferencesPending || values.awaitingRolePreferences) return null;
    if ((teamEnable?.remoteFirstTeam || teamEnable?.newTask?.recheckPermissionDefaults) && !permissionState && !values.permissionChosen) return null;
    if (sshRemote === true && (
      values.executionDeviceId !== null
      || values.agentDeviceId !== null
      || values.selectedBotKey !== null
      || unsupportedSshWorkerModel(values)
      || values.project.worktreeChecked
      || values.project.target !== undefined
    )) return null;
    const prepared = memberPreparations.get(id)?.prepared;
    return prepared && Object.keys(prepared.values).every((key) => key === 'initialTask'
      || prepared.values[key as keyof WorkerDraftValues] === values[key as keyof WorkerDraftValues]) ? prepared : null;
  };
  const preparedTeam = teamDraft.members.map(({ id, values }) => preparedFor(values, id));
  const permissionWrites = preparedTeam.flatMap(entry => entry?.workerPermissionMode ? [entry.workerPermissionMode] : []);
  const originalPermission = permissionState ? permissionState.override
    : teamEnable?.remoteFirstTeam ? null : workerPermissionOverride(prefs, owner.dataOwnerId);
  const needsPermissionSnapshot = (mode: OrcaWorkerPermissionMode | undefined): mode is OrcaWorkerPermissionMode =>
    mode !== undefined && permissionWrites.some(written => written !== mode);
  const permissionConflicts = new Set(appendTeamId ? [] : teamDraft.members.flatMap(({ id }, index) => {
    const mode = preparedTeam[index]?.sharedDefaultPermission;
    return needsPermissionSnapshot(mode) && mode !== originalPermission && !permissionWrites.includes(mode) ? [id] : [];
  }));
  const teamDevices: WorkerTeamDevice[] = showTeam ? executionDevices.map(device => {
    const linked = linkedDevices?.find(item => item.deviceId === device.deviceId);
    const link = peerLinks.links.find(item => item.open && item.deviceId === device.deviceId);
    const agentNetRoute = peerLinks.agentNetRoutes?.find(item => item.deviceId === device.deviceId);
    const encrypted = link ? link.encrypted : agentNetRoute && true;
    const protocol = leadDeviceId || encrypted === undefined ? undefined : encrypted ? 'agent-net' : 'device-link';
    return {
      ...device,
      name: linked?.name || device.name,
      platform: linked?.platform ?? device.platform,
      online: linked ? linked.online && linked.remoteControlEnabled && linked.controlEnabled : device.supported,
      protocol,
    };
  }) : [];
  const teamLeadComputer = leadDeviceId ? leadComputer : linkedDevices?.find(device => device.isSelf);
  const teamLeadName = teamLeadComputer?.isSelf ? selfDeviceName(teamLeadComputer) : teamLeadComputer?.name;
  const teamLeadModelLabel = (() => {
    if ((!showTeam && !teamProgress) || !leadModel) return undefined;
    const { agent, model, providerId } = leadModel;
    if (agent === 'acp') return displayNameOfStoredModelId(model);
    const leadProviders = leadAgentDeviceId || leadDeviceId ? providers : localProviders.providers;
    const preferred = leadProviders.find((provider) => provider.id === providerId);
    return (preferred && getModel(preferred, model, agent)?.name)
      || leadProviders.map((provider) => getModel(provider, model, agent)?.name).find(Boolean)
      || displayNameOfStoredModelId(model);
  })();
  const teamLead = {
    name: teamEnable?.leadName ?? leadSessionId ?? '',
    agent: leadModel?.agent,
    engineName: leadModel?.agent === 'acp'
      ? pickerPluginEngines.engines.find(({ providerId, deviceId }) => providerId === leadModel.providerId
        && (deviceId ?? null) === (leadAgentDeviceId ?? null))?.name
      : undefined,
    providerId: leadModel?.providerId,
    modelId: leadModel?.model,
    agentDeviceId: leadAgentDeviceId,
    modelGroup: leadModel?.modelGroup,
    modelLabel: teamLeadModelLabel,
    computer: {
      name: teamLeadName || leadComputerLabel,
      nameIsFallback: !teamLeadName,
      platform: teamLeadComputer?.platform ?? (!leadDeviceId ? window.electronAPI?.platform ?? null : null),
      isCurrent: !leadDeviceId || leadDeviceId === controllerDeviceId,
    },
  };
  const teamEditorContext: TeamEditorContext | null = showTeam ? {
    roleSettings: teamMemory.roleSettings,
    rememberRoleEdit: (id, edit) => updateTeamMemory((memory) => {
      const values = memory.draft?.members.find(member => member.id === id)?.values;
      if (!values) return memory;
      const roleSettings = rememberTeamRoleEdit(memory.roleSettings, values, scopeForExecution(values.executionDeviceId), edit);
      return roleSettings === memory.roleSettings ? memory : { ...memory, roleSettings };
    }),
    modelSnapshots,
    props: {
      leadSessionId, deviceId: leadDeviceId, sshRemote, executionDevicesEnabled, projectSelectionEnabled, leadAgentDeviceId, actualLeadAgentDeviceId,
      remoteAgentDevices, catalogHostDeviceId, pluginEnginesEnabled, leadPermissionMode, leadModel,
      requireWorkerPermissionModeSupport, companionLaunchContext, appendTeam,
    },
    devices: teamDevices.filter(device => device.online),
    remoteWorkerModel,
    controllerDevices,
    companions: eligibleCompanions,
    prefs,
    remoteRoles,
    permission: permissionState,
    updatePermission: (value) => {
      if (isDataOwnerGenerationCurrent(owner)) {
        permissionReadRevision.current += 1;
        setPermissionPreference({ scope: permissionScope, value });
      }
    },
    firstMemberId: teamDraft.members[0]?.id,
    newTaskHostDialogueSupported: !isNewTaskTeam ? undefined : leadDeviceId
      ? !hostCaps.loading && !hostCaps.error && hostCaps.capabilities?.supportsOrcaWorkerDialogue === true
      : newLocalTeamCapabilities?.supportsOrcaWorkerDialogue === true,
    recheckMembers: teamEnable?.newTask?.recheckMembers,
    readBaseContext: readTeamBaseContext,
    draftLeadProject,
    report: reportPreparation,
  } : null;

  return (
    <>
    {teamMember && !teamMember.inactive && (
      <WorkerTeamMemberFields
        {...teamMember}
        identity={companionPickerEnabled ? {
          eligibleCompanions: teamMember.companionChoices ?? [],
          selectedCompanionKey: selectedBotKey,
          selectCompanion,
        } : null}
        permission={permissionField}
        model={modelField}
        moreSettings={moreSettingsField}
        feedback={workerFeedback}
        teamRoleSources={draft.teamRoleSources?.filter(field => field === 'permission'
          ? permissionField?.supportsWorkerPermissionModeSelection && !followingPermission
          : modelField.selector && !savedModelUnavailable
            && (field !== 'fast' || currentModelSupportsFast)
            && (field !== 'effort' || !pluginEffortFellBack))}
        companionLaunchContext={companionLaunchContext}
        taskPlaceholder={editingAppendMember && !draft.selectedBotKey && BUILTIN_WORKER_ROLES.includes(activeRole)
          ? t(`orca.createWorker.templates.${activeRole}.example`) : undefined}
        suggestedTask={draft.selectedBotKey ? undefined : defaultTaskFor(activeRole, rolePrefs, true)}
      />
    )}
    {!teamMember && <Dialog.Root open={visibleSingle} onOpenChange={(next) => { if (!next) dismissPopover(); }}>
      {(visibleSingle || (!open && !teamProgress && animateDismissal)) && <Dialog.Portal>
      <Dialog.Overlay
        className={cn('modal-scrim fixed inset-0 z-modal flex items-center justify-center', className)}
        style={WINDOW_NO_DRAG_STYLE}
      >
      <Dialog.Content
        className={cn('modal-panel relative z-raised max-h-[calc(100dvh-48px)] max-w-[calc(100vw-32px)] overflow-y-auto p-6 outline-none',
          teamAvailable ? 'worker-collab-panel w-[520px]' : 'w-[500px]')}
        {...(description ? {} : { 'aria-describedby': undefined })}
        onPointerDownOutside={(event) => event.preventDefault()}
        onPointerDownCapture={() => { interactedRef.current = true; }}
        onKeyDownCapture={(event) => {
          interactedRef.current = true;
          if (event.target === taskInputRef.current) taskInteractedRef.current = true;
        }}
        onClickCapture={(event) => {
          interactedRef.current = true;
          if (event.target === taskInputRef.current) taskInteractedRef.current = true;
        }}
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
        <div className={cn('mb-5 flex items-start justify-between gap-3',
          teamAvailable && '-mx-6 -mt-6 min-h-[68px] items-center border-b border-[var(--border-default)] px-6 py-3')}>
          <div className="min-w-0">
            <Dialog.Title asChild>
              <span className={cn('block text-16 text-[var(--text-primary)]', teamAvailable ? 'font-semibold' : 'font-medium')}>{resolvedTitle}</span>
            </Dialog.Title>
            {description ? (
              <Dialog.Description className="mt-1.5 text-12 leading-snug text-[var(--text-secondary)]">
                {description}
              </Dialog.Description>
            ) : null}
          </div>
          {teamAvailable && <div className="ml-auto shrink-0">
            <OrcaTeamModeSwitch team={false} disabled={isSubmitting || taskVoice.isBusy} onChange={chooseTeamMode} />
          </div>}
          <Tip text={t('orca.createWorker.closeAria')}>
            <Button
              size="sm"
              variant="secondary"
              tone="quiet"
              aria-label={t('orca.createWorker.closeAria')}
              className="-m-0.5 w-7 px-0"
              disabled={isSubmitting}
              onClick={dismissPopover}
            >
              <X size={15} aria-hidden />
            </Button>
          </Tip>
        </div>

        <WorkerFormFields
          value={draft}
          member={{ eligibleCompanions, selectedCompanionKey: selectedBotKey, selectCompanion }}
          role={{
            listedRoles,
            displayName: roleDisplayName,
            rolesEditable,
            isSubmitting,
            roleInputRef,
            selectRole,
            removeRole: (role) => removeRole(role, true),
            onCustomRoleChange: (customRole) => patchDraft({ customRole }),
          }}
          task={{
            companionLaunchContext,
            companionHasContext,
            taskInputRef,
            taskVoice,
            isSubmitting,
            submittingVoice,
            onCarrySourceContextChange: (carrySourceContext) => patchDraft({ carrySourceContext }),
            onTaskChange: (initialTask) => patchDraft({ initialTask, initialTaskEdited: true }),
          }}
          permission={permissionField}
          model={modelField}
          feedback={workerFeedback}
          moreSettings={moreSettingsField}
        />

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
    </Dialog.Root>}
    {(teamProgress || (open && teamAvailable)) && (
      <TeamEditorContext.Provider value={teamEditorContext}>
        <WorkerTeamView
          open={showTeam || !!teamProgress}
          onClose={dismissPopover}
          lead={teamProgress?.canvas?.lead ?? teamLead}
          draft={teamProgress?.draft ?? teamDraft}
          existingMembers={appendTeam?.existingMembers}
          existingTeamId={appendTeam?.id}
          onSaveExistingMember={appendMemberEdit}
          existingMemberRuntime={appendMemberRuntime}
          identityReadOnlyReason={appendMemberIdentityReadOnlyReason}
          occupiedLabels={appendTeam?.occupiedLabels}
          onArchiveExistingMember={appendMemberArchive && ((workerId) => void appendMemberArchive.request(workerId, confirmDialog))}
          archivingExistingMember={appendMemberArchive?.pending}
          existingMemberHostId={leadDeviceId ?? undefined}
          existingLeadSessionId={appendTeam ? leadSessionId : undefined}
          onOpenExistingMemberSession={appendTeam ? appendMemberOpenSession : undefined}
          draftMemoryScope={teamDraftScope}
          onDraftChange={setTeamDraft}
          devices={teamProgress?.canvas?.devices ?? teamDevices}
          devicesReady={teamProgress?.canvas !== undefined || !executionDevicesEnabled || executionOptions !== null}
          roles={listedRoles}
          removeRole={rolesEditable ? (role) => removeRole(role, false) : undefined}
          companions={eligibleCompanions}
          progress={teamProgress}
          limits={appendTeamLimits === undefined ? teamLimits : appendTeamLimits}
          onOpenLimitSettings={leadDeviceId || isSidebarWindow() ? undefined : (runId) => {
            const returnOwner = getDataOwnerGeneration();
            let restoreTeam: OrcaTeamRestoreTarget | undefined;
            if (teamProgress) {
              if (runId && leadSessionId) restoreTeam = { kind: 'progress', leadSessionId, runId, teamId: appendTeamId };
            } else if (newTaskDraftKey) {
              restoreTeam = { kind: 'new-task', draftKey: newTaskDraftKey };
            } else if (leadSessionId) {
              restoreTeam = appendTeamId ? { kind: 'append-team', leadSessionId, teamId: appendTeamId }
                : { kind: 'enable-team', leadSessionId };
            }
            handleClose();
            if (!location) {
              navigate('/settings?section=collaboration');
              return;
            }
            const returnState = restoreTeam
              ? { ...location.state, restoreOrcaTeam: { ...restoreTeam, owner: returnOwner } }
              : location.state ?? undefined;
            navigate('/settings?section=collaboration', {
              state: { returnTo: location.pathname + location.search, returnState, returnOwner },
            });
          }}
          favoritesContext={favoritesContext ?? (newLocalTeam
            ? { leadIsOnCurrentComputer: true, capabilities: newLocalTeamCapabilities }
            : undefined)}
          restoreMember={restoreTeamMember}
          changeRole={changeTeamMemberRole}
          validateMember={(values, id) => Boolean(preparedFor(values, id))}
          modelLabel={(values, id) => preparedFor(values, id)?.modelLabel}
          projectName={(id) => memberPreparations.get(id)?.projectName}
          worktreeBranch={(id) => memberPreparations.get(id)?.worktreeBranch}
          memberNotice={id => teamEnable?.newTask?.recheckMembers?.has(id)
            ? t('orca.newTaskTeam.recheckMember')
            : teamEnable?.newTask?.recheckProjectMembers?.has(id)
              ? t('orca.newTaskTeam.recheckLeadProjectMember')
              : undefined}
          memberWarning={id => memberPreparations.get(id)?.warning}
          memberNeedsGoal={id => memberPreparations.get(id)?.missingCompanionGoal === true}
          memberError={id => showPermissionConflicts && permissionConflicts.has(id) ? t('orca.teamView.permissionConflict') : undefined}
          engineName={(id) => memberPreparations.get(id)?.prepared?.pluginEngineName}
          memberPermission={(id) => memberPreparations.get(id)?.permission}
          Editor={TeamWorkerEditor}
          prepareAllMembers
          autoOpenAddMember={teamDraft.members.length === 0 && !appendTeamId}
          title={appendTeamId ? t('orca.teamView.appendTitle') : isNewTaskTeam ? t('orca.newTaskTeam.plannerTitle') : resolvedTitle}
          submitLabel={teamEnable?.newTask ? t('orca.newTaskTeam.writeToLead') : undefined}
          submitHint={teamEnable?.newTask ? t('orca.newTaskTeam.createTogether') : undefined}
          onCancelEmpty={teamEnable?.newTask?.onCancel ? cancelNewTaskTeam : undefined}
          headerControls={(afterVoice) => <OrcaTeamModeSwitch
            team
            disabled={teamProgress?.running || appendMemberArchive?.pending || !!teamModeLockReason}
            disabledReason={teamProgress?.running ? t('orca.teamMode.creatingHint') : teamModeLockReason}
            onChange={(next) => afterVoice(() => {
              if (teamProgress) {
                if (!next && !teamProgress.running) teamProgress.onSwitchToSingle();
                return;
              }
              chooseTeamMode(next);
            })}
          />}
          onSubmit={(members, displayNames) => {
            if (!teamEnable || !isOrcaTeamModeEnabled() || !isDataOwnerGenerationCurrent(owner) || submittingRef.current) return;
            if (permissionConflicts.size > 0) {
              setShowPermissionConflicts(true);
              return;
            }
            const prepared = members.map(({ id, values }) => ({
              id, values, entry: preparedFor(values, id),
              companion: eligibleCompanions.find(item => item.key === values.selectedBotKey),
            }));
            if (prepared.some(({ entry }) => !entry)) return;
            const requests = prepared.flatMap(({ id, values, entry, companion }, index) => entry ? [{
              id, form: entry.makeRequest(values.initialTask), explicitLocalWorkingDir: entry.explicitLocalWorkingDir,
              sharedDefaultPermission: entry.sharedDefaultPermission,
              displayName: displayNames[index], botName: companion?.bot.name,
              modelLabel: entry.modelLabel, pluginEngineName: entry.pluginEngineName,
            }] : []);
            const queued: TeamEnableMember[] = requests.map(({ form, explicitLocalWorkingDir, sharedDefaultPermission, ...display }, index) => {
              const request = index > 0 && companionLaunchContext && !form.workerDialogue && !form.executionDeviceId
                ? { ...form, workingDir: explicitLocalWorkingDir } : form;
              return {
                ...display,
                form: needsPermissionSnapshot(sharedDefaultPermission)
                  ? { ...request, workerPermissionMode: sharedDefaultPermission } : request,
              };
            });
            const canvas: WorkerTeamCanvas = {
              lead: teamLead,
              devices: teamDevices.map(({ deviceId, name, platform, protocol, online, supported }) => ({
                deviceId, name, platform, protocol, online, supported,
              })),
              members: Object.fromEntries(queued.map(({ id, form }, index) => {
                const { entry, companion } = prepared[index];
                const followsCompanionModel = usesCompanionModel(form);
                return [id, {
                  name: displayNames[index],
                  engineName: entry?.pluginEngineName,
                  model: followsCompanionModel ? undefined : entry?.modelLabel,
                  projectName: memberPreparations.get(id)?.projectName,
                  worktreeBranch: memberPreparations.get(id)?.worktreeBranch,
                  followsCompanionModel,
                  permission: memberPreparations.get(id)?.permission,
                  avatar: companion ? {
                    name: companion.bot.name,
                    avatar: companion.bot.avatar,
                    avatarColor: companion.bot.avatarColor,
                    deviceId: companion.deviceId ?? undefined,
                  } : undefined,
                }];
              })),
            };
            const confirmedDraft = { ...teamDraft, members };
            if (teamEnable.onSubmit(queued, confirmedDraft, canvas)) {
              if (isNewTaskTeam && teamDraftScope) updateTeamMemory(memory => ({
                ...memory, draft: confirmedDraft, confirmedDraft,
              }));
            }
          }}
        />
      </TeamEditorContext.Provider>
    )}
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
    {open && !teamMember?.inactive && directoryPickerOpen && executionDeviceId && !executionRunsHere && !executionDeviceUnavailable ? <AddRemoteProjectDialog
      open={open && directoryPickerOpen}
      onOpenChange={setDirectoryPickerOpen}
      initialDeviceId={executionDeviceId}
      fixedDeviceId={executionDeviceId}
      initialMode={directoryPickerInitialMode}
      existingDeviceProjects={{
        deviceId: executionDeviceId,
        loading: executionProjects.loading,
        rows: executionProjectRows,
        failed: executionProjects.status === 'error',
        onRetry: () => executionProjectSnapshot?.retry(),
      }}
      title={t('orca.createWorker.remoteDirLabel', { device: executionDevice?.name })}
      confirmText={t('newChat.folderPicker.selectFolder')}
      onProjectAdded={(target) => {
        const current = directoryTargetRef.current;
        if (!isDataOwnerGenerationCurrent(owner) || !current.open || !current.pickerOpen || target.kind !== 'device-link' || target.deviceId !== current.deviceId) return;
        patchDraft({ remoteDir: target.path, remoteDirMode: 'path' });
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

type ExecutionProjectSnapshot = ExecutionProjectRead & { scope: string; retry: () => void };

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
  const { projects, status, loading, retry } = useDeviceLinkProjects(deviceId, deviceName, !controlRemoved);
  useEffect(() => {
    onChange({ scope, projects, status, loading, retry });
  }, [scope, projects, status, loading, retry, onChange]);
  return null;
}
