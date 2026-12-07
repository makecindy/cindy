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
import { Check, ChevronDown, CircleAlert, Folder, MessageCircle, Plus, TriangleAlert, X } from 'lucide-react';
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

/** 本机目录的模型级全局预设(与 composer 共用)。 */
const LOCAL_WORKER_MODEL_MEMORY = {
  getEffort: getProviderModelEffort,
  setEffort: setProviderModelEffort,
  setChoice: setProviderModelChoice,
  getFast: getProviderModelFast,
  setFast: setProviderModelFast,
};

export interface CreateWorkerForm {
  role: string;
  /** 可选：直接选已有伙伴作为本次 Worker（复用其模型配置、记忆、Skill 与能力）。 */
  botId?: string;
  /** 可选：从伙伴主对话发起协同时，是否携带来源对话的最近上下文。 */
  carrySourceContext?: boolean;
  /** 'acp' = 插件引擎 Worker(docs/plans/acp-plugin-bridge.md)：providerId 指出是哪一个引擎。 */
  agent: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  modelGroup?: string;
  /** 插件引擎 Worker 用引擎自己列出的档位。 */
  effort?: Effort | PluginEngineEffort;
  fast?: boolean | 'ultrafast';
  /** 显式选定的模型来源;null = 未显式,由 main 侧按默认路由解析。 */
  providerId: string | null;
  initialTask: string;
  /** 本次 Worker 权限；提交后同时成为下一次创建 Worker 的默认值。 */
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followsWorkerPermissionDefault?: true;
  /** 运行设备(同账号另一台电脑)；缺省 = 这台电脑。 */
  executionDeviceId?: string;
  /** 运行设备名，只用于失败提示。 */
  executionDeviceName?: string;
  /** 本机显式项目目录，或指定运行设备上的目录；远程缺省创建对话任务。 */
  workingDir?: string;
  worktree?: WorkerWorktreeRequest;
  projectPath?: string;
  workerDialogue?: true;
  /**
   * Worker 的 Agent 所在电脑(远程供应商)：string = 那台电脑或分享，null = 任务所在电脑。
   * 缺省 = 不指定(任务所在电脑不支持选择时)，Worker 跟 Lead。
   */
  agentDeviceId?: string | null;
}

/** 可放 Worker 的同账号其他电脑(`maker:orca:execution-devices`)。 */
export interface ExecutionDeviceOption {
  deviceId: string;
  name: string;
  platform: string | null;
  /** false = 版本过旧，不可选。 */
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

/** 运行设备的系统未知：接受 POSIX、Windows 盘符与 UNC 绝对路径，是否存在由那台检查。 */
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
  /** 标题下的一句说明；开启协同时用它讲清 Lead 与 Worker 的分工。 */
  description?: string;
  submitLabel?: string;
  className?: string;
  /** device-link controlled device; omitted for a local Lead session. */
  deviceId?: string;
  /**
   * SSH 远程 Lead(session.remoteHostId 非空):模型清单按 SSH 口径过滤 ——
   * 订阅直连(chatgpt/ / xai/)与 openai-chat 桥接 Codex 供应商的桥只挂在本地
   * proxy,远端不经翻译,选了必被 main 侧 remote-worker guard 拒绝
   * (codex review R28)。提交前就在面板里藏掉,与 ChatInput 同口径。
   */
  sshRemote?: boolean;
  /** 开启新协同时必须确认执行端支持权限偏好；已有旧版远程 Team 创建 Worker 仍兼容旧行为。 */
  requireWorkerPermissionModeSupport?: boolean;
  /** 允许把 Worker 放到同账号另一台电脑运行(SSH Lead 除外)。 */
  executionDevicesEnabled?: boolean;
  /** Lead 所在电脑已解析；草稿没有 leadSessionId，不提供项目选择。 */
  projectSelectionEnabled?: boolean;
  /**
   * Lead 的 Agent 所在电脑(远程供应商)：string = 那台电脑或分享，null / 缺省 = 任务所在电脑。
   * Worker 默认跟它，模型目录也先按它读(主进程不指定位置时同样让 Worker 跟 Lead)。
   */
  leadAgentDeviceId?: string | null;
  /**
   * 省略 agentDeviceId 时主进程实际会继承的 Lead 位置：string = 远端电脑或分享，
   * null = 任务所在电脑，'unknown' = 尚未解析（不可假定等同宿主）。
   * 目录降级（如旧宿主 Lead 在控制端本机或仅宿主收到的分享）时与 leadAgentDeviceId 可能不同，
   * 插件引擎校验能否省略 agentDeviceId 提交时以它为准；缺省时回退到 leadAgentDeviceId ?? null。
   */
  actualLeadAgentDeviceId?: string | null | 'unknown';
  /**
   * 可以放 Worker Agent 的其他电脑与分享(与任务输入框模型面板同一份候选，不含任务所在电脑)。
   * 传了且任务所在电脑支持时，模型面板左侧栏列出这些远程供应商；缺省 = 不提供(SSH 等)。
   */
  remoteAgentDevices?: readonly { deviceId: string; name: string }[];
  catalogHostDeviceId?: string;
  /**
   * 模型面板同时列出本机插件引擎(docs/plans/acp-plugin-bridge.md)。只在本机 Lead、Worker 也在这台
   * 电脑运行时生效(远程控制、SSH、另一台工作电脑都不列)；缺省 = 不列，面板与今天一致。
   */
  pluginEnginesEnabled?: boolean;
  /** Lead 当前权限档；为 `bypassPermissions` 时弹窗默认选中完全访问，不沿用历史上保存的 `auto`。 */
  leadPermissionMode?: string | null;
  /** Lead 当前模型配置；尚无上次 Worker 模型记忆时默认跟随它。 */
  leadModel?: WorkerLeadModelDefault | null;
  /** 当前 Lead 本身是某个伙伴时传入其 botId，从 Worker 伙伴候选中排除自己。 */
  excludeBotId?: string | null;
  /** 可选：需要一并排除的伙伴 id 列表（如已在当前团队里的活跃伙伴）。 */
  excludeBotIds?: readonly string[] | null;
  /** 从伙伴主对话发起独立协同时传入来源对话信息，用于带入上下文与草稿。 */
  companionLaunchContext?: {
    companionName: string;
    messageCount: number;
    latestTopic?: string | null;
    initialDraft?: string;
  } | null;
}

export function CreateWorkerPopover(props: CreateWorkerPopoverProps) {
  // A form belongs to one Lead, even if its parent keeps the popover mounted.
  // Reset before rendering any model/directory hooks for a different Lead.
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
  // 选中的预设角色；null = 「自定义」，角色名取下面的输入。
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
  // 远程控制的任务从任务所在电脑读到的记忆；prefs 为 null = 那台读不到角色清单。
  // memory 是「上次选择」记在哪：'host' = 那台电脑上；'controller' = 那台电脑版本太旧，沿用这台
  // 电脑自己的旧记忆；'none' = 一时读不到，按首次默认值打开，这台电脑不存。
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
  // 显式选定的模型来源(标准面板供应商分段);null = 未显式。device-link 远程创建
  // 面板退化为被控端纯列表(无来源维度),恒为 null。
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
  // Worker 的 Agent 所在电脑(远程供应商)；null = 任务所在电脑。没有手动记忆时跟 Lead。
  const [agentDeviceId, setAgentDeviceId] = useState<string | null>(null);
  const dataOwnerId = getDataOwnerGeneration().dataOwnerId;
  const modelSelectionScope = workerModelSelectionScope(dataOwnerId, leadDeviceId ?? 'local');
  // 模型、供应商与能力按 Worker 的 Agent 实际运行的电脑读取：选了远程供应商读那台(或分享)，
  // 远程控制的 Lead 读它所在的电脑，选了运行设备则读运行设备。权限档始终跟 Lead 所在电脑走。
  const controllerDeviceId = useCurrentAuthDeviceId();
  // The selected execution id remains relative to the Lead, even for this controller.
  // Read this computer's catalog locally instead of trying to open a link to itself.
  const executionRunsHere = !!leadDeviceId && !!executionDeviceId && executionDeviceId === controllerDeviceId;
  const executionDirectoryPathAllowed = !executionRunsHere || !isSidebarWindow();
  const remoteDirMode = executionDirectoryPathAllowed ? requestedRemoteDirMode : 'dialogue';
  const workerHostDeviceId = executionRunsHere ? undefined : (executionDeviceId ?? leadDeviceId);
  const deviceId = agentDeviceId ?? workerHostDeviceId ?? undefined;
  const catalogDeviceId = modelCatalogKey(deviceId, executionDeviceId ? undefined : catalogHostDeviceId);
  const executionDevice = executionDevices.find((d) => d.deviceId === executionDeviceId) ?? null;
  // The Lead supplies the execution candidates, but model and directory reads
  // come from this controller. A third computer must also be reachable from here.
  const canReadExecutionDevice = (id: string) =>
    !leadDeviceId || id === controllerDeviceId || controllerDevices?.some((device) => device.deviceId === id && device.online) === true;
  const executionDeviceUnavailable = !!executionDeviceId
    && (!executionDevice?.supported || !canReadExecutionDevice(executionDeviceId));
  // Keep the selection and its route, but detach every catalogue/directory reader
  // until that execution computer becomes readable again. Never read the Lead as a fallback.
  directoryTargetRef.current = { deviceId: executionDeviceId, open: open && !executionDeviceUnavailable, pickerOpen: directoryPickerOpen && !executionDeviceUnavailable };
  // Only the selected readable computer participates in the recent-project read.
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
  // 选中的插件引擎；null = 用内置模型。支持本机、同账号其他电脑与分享的插件引擎，也支持被控/远端执行电脑。
  // 被停用、卸载或报告不可用时按没选处理，回到下面的内置模型。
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
  // 面板常驻挂载：只在打开期间订阅引擎列表，关闭即停止。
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
  // Agent 在另一台电脑运行时只能用那台允许被远程调用的供应商(那台是最终裁决方)。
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
  // 协同的执行端是任务所在电脑：Worker 权限与「能否给 Worker 选 Agent 位置」按它的能力判，
  // 不跟着模型目录换到 Agent 所在电脑。这两位是整台电脑的协议位，用那台一定注册的 Claude Code
  // 读(Worker 选的 Agent 可能只装在 Agent 所在电脑上，按它读会读不到)。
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
  // If a selected project loses its host capability, don't silently create in a different directory.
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
  // 能否给 Worker 单独选 Agent 所在电脑：本机任务恒可以；远程控制的任务要那台声明支持(老端会把
  // 字段静默丢掉)。跨设备 Worker 还要工作电脑声明独立 Agent 能力。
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
          // 能力降级时保留已选中的插件引擎锚点（含远端项），交由位置校验阻断提交，避免静默回退到内置 Agent。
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
      const resolved = resolveActivePluginEngine(visiblePluginEngines, pluginEngine);
      if (pluginEngineOrigin !== 'picked' && resolved?.modelId !== pluginEngine?.modelId) return null;
      return resolved;
    },
    [pluginEnginesAllowed, visiblePluginEngines, pluginEngine, pluginEngineOrigin],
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
        // 合并整个供应商的路由像一个供应商列出来，选其中的模型后补记路由(SSH 不合并跨机供应商路由)。
        // 合并供应商下若刚选的是插件引擎行，保留 pluginEngine，避免把刚选中的引擎清掉。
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

  // 显式来源仅在「已连接、确实提供该模型、且该 (来源, 模型) 未被**停用**」时有效;
  // 其余(断开/下架/停用/换了模型)收窄为 null 交回默认路由解析。停用判据 =
  // buildRegistry 烘焙的 model.disabled(供应商级 suspended 已被
  // connectedProvidersForAgent 剔除)。「隐藏」不再收窄 —— 隐藏只是陈列过滤,
  // 记忆来源被隐藏仍然合法可路由(2026-07 启用/显示双轴拆分)。device-link 恒 null。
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
      // 非聊天模型不该被当成 worker 的有效显式来源(issue #882 第 3 点,2026-07
      // review):providerOffersModel 只看 id 是否存在,不看 mode——记忆来源的这份
      // 具体条目若是非聊天,即便面板列表(activeModels,来自另一个来源的聊天分类)
      // 里还看得到同 id,也不能提交这个来源,否则请求会发到 image/audio 端点。
      // 停用(disabled)判据同上方 routableProviders 注:隐藏不再收窄(2026-07
      // 启用/显示双轴拆分),故不查 isModelEnabled——记忆来源被隐藏仍合法可路由。
      return catalogModel &&
        isModelSelectableForNewRoute(catalogModel, { userProvider: provider.source === 'user' })
        ? candidate
        : null;
    },
    [agent, deviceId, remoteProviders.unsupported, routableProviders],
  );

  // per-provider Fast 能力:同一 model id 在不同来源下 supportsFastMode 可不同(见
  // CatalogModel)。显式选了来源按该来源条目查;未显式(null)也要先解析**生效默认
  // 来源**再查它自己的条目(codex review:拍平并集是首来源 wins,默认来源不支持时
  // 会把 stale true 一路带到提交)。device-link 同规则按被控端 provider 快照的生效
  // 默认来源判定(与被控端 main 的 fastModels re-gate 同口径);仅快照不可用(旧
  // peer 无 provider 镜像,解析不出来源)才回落拍平并集(codex review)。
  const providerFastSupported = useCallback(
    (candidate: string | null, modelId: string): boolean => {
      // 本机和远程显式来源同一口径；只有未指定时解析默认来源。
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
  // Fast 判定先对 providerSource 收窄:记忆来源刚失效(断开/掉模型/被隐藏)而收敛
  // effect 尚未把 state 置 null 的同一渲染里,直接用旧值会得到 false 并把记忆的
  // fast=true 清掉,回退默认来源支持 Fast 也不会恢复(codex review)。收窄后按
  // 「实际会生效的来源」口径判定,不经历 false 窗口。
  const currentModelSupportsFast = Boolean(
    (agent === 'codex' || agent === 'pi') &&
      activeCaps?.hasFastMode &&
      providerFastSupported(narrowProviderSource(providerSource, model), model),
  );
  // 实际路由来源的 effort 档位表:**显示收敛与提交共用同一口径**,保证面板显示的
  // effort 就是派发的 effort —— 只在提交口改写会出现「显示 high、创建 low」的静默
  // 不一致(codex review,device-link 与本地恢复路径同病)。显式来源(收窄后)优先,
  // 否则生效默认来源(local/remote 快照同规则);来源条目缺失或无档位元数据回落
  // 拍平条目(旧 peer 无快照),main 侧重归一兜底。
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

  // 选中一个预设时任务框里带出的内容：这个角色上次提交的文字；没记过的，内置检查类预设用自带的
  // 一句话。自带的任务只在 Lead 已有工作可查时提供，新建任务的草稿没有 leadSessionId。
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
  // 打开弹窗的 effect 只在打开那一刻读它：语言或任务切换不应把已填的表单重置一遍。
  const defaultTaskForRef = useRef(defaultTaskFor);
  defaultTaskForRef.current = defaultTaskFor;
  const focusCustomRoleRef = useRef(false);

  // 打开弹窗时恢复上次选择：回到上次提交的角色，带出它记下的任务文字、模型和权限。
  // Lead 的位置按打开那一刻读：打开期间它变化(分享列表异步读到、任务快照刷新)不清掉用户已填的内容，
  // 只在没有已保存的模型选择、本次也没手选时让 Worker 的位置继续跟着 Lead。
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
  // 打开后用户是否已经动过表单：远程的角色清单晚一步读到时，动过就不再替他改选。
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
    // 无论 Lead 是内置模型、插件引擎还是智能路由，都先准备好干净的内置兜底字段，
    // 防止插件引擎或智能路由不可用回退时读到上次打开弹窗残留的旧模型。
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
      // Lead 是插件引擎但当前入口不允许插件引擎(如 SSH / 共享任务)：保留上面已播好的内置默认。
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

  // 按一份「上次选择」和角色清单把表单恢复成打开时的样子：回到第一个(上次用的)角色，带出它记的
  // 任务、模型和权限，没记过的用「上次选择」；从未选过 Worker 模型时默认跟随当前主任务的模型。
  // 本机任务打开时用这台电脑的；远程控制的任务读到那台电脑的记忆后再按它恢复一次。
  // prefsFromHost：这份「上次选择」是任务所在的电脑自己记的(本机任务，或读到了被控端的记忆)。
  // 它记的来源(providerId)属于那台电脑的目录，可以带回；操作端自己的旧记忆里的来源不能用在别的电脑上。
  const restoreForm = (stored: WorkerCreationPrefs, roles: WorkerRolePrefs, prefsFromHost: boolean) => {
    // 这一排按最近使用排序，第一个就是上次用的角色；全部移除后只剩角色名输入。
    const role = listedWorkerRoles(roles)[0] ?? null;
    const roleMemory = role === null ? undefined : workerRoleMemory(roles, role);
    // 这个角色自己记的模型路线优先，其次是通用的上次选择。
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
    // 远程控制的任务：角色清单和「上次选择」都以那台电脑为准，这里先按没有记录打开，读到后再
    // 套用(见下)；不拿这台电脑自己的记忆垫底。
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

  // 主任务快照或路由绑定晚一步到达/更新时，若尚无保存的 Worker 模型且用户尚未改动表单，补跟主任务模型。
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
    }).catch(() => {}); // A previous version has no handler.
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

  // 可选运行设备：每次打开从 Lead 所在电脑读一次；读不到就沿用默认运行位置。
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

  // 当前这份「上次选择」是不是任务所在的电脑自己记的(本机任务，或已读到被控端的记忆)。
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
      // 换工作电脑后重新按它的目录选择来源；回到 Lead 时恢复本机记忆。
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
  // 远程控制任务上 hostCaps 尚在读取时，先不要把 modelGroupsAllowed === false 当作已就绪/不支持，
  // 避免把刚恢复或跟随 Lead 的 modelGroup 立即清空或闪出「上次选择的模型不可用」。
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

  // 跟随 Lead 带来的智能路由 / 合并来源路由若已删除或宿主机不支持，自动回退到 Lead 的具体模型。
  // 已保存的合并来源路由若不再存在，仅摘掉外层合并标记并保留底层已保存模型。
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

  // 跟随 Lead 带来的插件引擎若当前不可用（卸载 / 停用 / 入口关闭），在列表就绪后回退到内置可用模型，
  // 同时摘掉附在该插件引擎上的合并来源路由，避免把 ACP 合并路由残留到内置模型上。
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

  // capabilities 可能尚未加载或模型被移除；加载后把当前选择收敛到可用模型和 effort。
  useEffect(() => {
    if (!open || !prefsRestored || modelCatalogLoading || rememberedSourceUnavailable || pluginEngine || customModelGroup) return;
    const models = activeModels;
    if (models.length === 0) return;
    let selected = models.find((m) => m.id === model);
    if (!selected) {
      if (restoredModelSelectionRef.current) return;
      // Provider loading has settled, so activeModels is authoritative for both local and remote
      // creation. A capability entry alone does not make a disconnected provider's model usable.
      selected = models.find((m) => m.newSessionDefault?.includes(agent)) ?? models[0];
      setModel(selected.id);
    }
    // effort 收敛按**实际路由来源档位表**(routeEffortMetaFor,与提交同口径):
    // 按拍平条目收敛会留下「显示 high、提交时被对账成 low」的静默不一致
    // (codex review)。
    const effortMeta = routeEffortMetaFor(selected.id) ?? selected;
    const metaEfforts: readonly string[] = effortMeta.efforts;
    if (metaEfforts.length > 0 && !metaEfforts.includes(effort)) {
      setEffort(effortMeta.defaultEffort ?? metaEfforts[metaEfforts.length - 1]);
    }
    // 恢复出来的显式来源可能已断开或不提供收敛后的模型 —— 目录就绪后同步收窄。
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
      // 切走前把当前 agent 的 live 编辑(模型/effort/Fast/来源)快照进内存 prefs:
      // 恢复读的是 prefs,不快照会把「改了还没提交就切了个 tab」的编辑静默回滚到
      // 打开弹窗时的旧值(codex review)。只更新内存态,localStorage 仍只在提交时
      // 写 —— 关闭弹窗不持久化未提交编辑,语义不变。
      const snapshot: WorkerCreationPrefs = {
        ...prefs,
        // 另一台电脑(远程供应商)目录里的选择不进本机 Worker 偏好，与提交路径同规则。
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
      // Agent 就在任务所在的电脑上、也没选运行设备，且这份记忆来自那台电脑时，带回它记的来源。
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
      // flat 面板换模型(device-link 退化路径):effort 同样按路由来源档位表收敛,
      // 与收敛 effect / 提交同口径,不留显示与派发不一致的窗口。
      const effortMeta = routeEffortMetaFor(nextModel);
      const metaEfforts: readonly string[] = effortMeta?.efforts ?? [];
      if (effortMeta && metaEfforts.length > 0 && !metaEfforts.includes(effort)) {
        setEffort(effortMeta.defaultEffort ?? metaEfforts[metaEfforts.length - 1]);
      }
      // 仅换模型:当前显式来源不提供新模型时收窄,避免形成不可能组合;
      // Fast 与选行路径同判据(providerFastSupported,per-provider),不用拍平并集值。
      const narrowed = narrowProviderSource(providerSource, nextModel);
      setProviderSource(narrowed);
      if (!providerFastSupported(narrowed, nextModel)) {
        setFast(false);
      }
    },
    [effort, narrowProviderSource, providerFastSupported, providerSource, routeEffortMetaFor],
  );

  // 分段行原子选择 (来源, 模型):与 composer 的 handleProviderChange 同语义。
  // 面板选行只回传 (providerId, modelId) 两参,目标模型记忆的 effort/Fast 要在这里
  // 主动从模型级全局预设恢复(codex review:否则用户在非选中行 hover 配置的
  // effort/Fast 在选中该行后被丢弃);Fast 还要叠加该来源条目的 per-provider 能力。
  const handleProviderChange = useCallback(
    (providerId: string | null, modelId?: string, reconciledEffort?: Effort, reconciledFast?: boolean | 'ultrafast') => {
      interactedRef.current = true;
      modelSelectionChosenRef.current = true;
      restoredModelSelectionRef.current = false;
      const nextModel = modelId ?? model;
      const narrowed = narrowProviderSource(providerId, nextModel);
      // 「钉/重选当前生效来源」与「切到恰好提供同一模型的另一来源」必须区分
      // (codex review):前者保留表单 live 值(仅把生效来源钉成显式);后者是真实
      // 来源切换,要恢复目标行显示的预设。判据 = 目标来源是否就是切换前的生效来源
      // (显式值,未显式时为解析出的默认来源),不能只看模型是否相同。
      const effectiveBefore = providerSource ?? effectiveSourceIdForModel(routableProviders, null, model, agent);
      setProviderSource(narrowed);
      if (!modelId) return;
      if (modelId === model && narrowed !== null && narrowed === effectiveBefore && reconciledEffort === undefined && reconciledFast === undefined) {
        // 钉当前生效来源也是一次真实选定:live effort/Fast 保留,但 (来源, 模型)
        // 要记入全局 choice —— 该来源槽的 lastModel 可能还指着别的模型,不记会让
        // 其它标准选择器切到该来源时恢复 stale 模型(codex review)。无档模型跳过,
        // 与下方真实切换路径同规则。
        if (!deviceId && currentModel && currentModel.efforts.length > 0) {
          setProviderModelChoice(agent, narrowed, modelId, effort);
        }
        return;
      }
      setModel(modelId);
      const available = activeModels.find((m) => m.id === modelId);
      if (!available) return;
      // 档位表按选中来源自己的目录条目:activeModels 是首来源 wins 的拍平清单,
      // 同 id 模型的 efforts/defaultEffort 跨来源可分叉,按拍平条目校验会保留/赋予
      // 选中来源不支持的档位,提交后被 main 侧路由来源校验拒掉(codex review)。
      // 未收窄出显式来源时取生效默认来源的条目;来源条目缺失或无档位元数据时
      // 回落拍平条目(仅旧被控端缺少完整来源目录)。
      const effortSourceId =
        narrowed ?? effectiveSourceIdForModel(routableProviders, null, modelId, agent);
      const effortSourceProvider = effortSourceId
        ? routableProviders.find((p) => p.id === effortSourceId)
        : undefined;
      const sourceEntry = effortSourceProvider
        ? getModel(effortSourceProvider, modelId, agent)
        : undefined;
      const effortMeta = sourceEntry?.efforts ? sourceEntry : available;
      // 宽化为 string 数组做 includes:目录条目的 efforts 是 model-providers 包的
      // 字面量联合,与本组件的 Effort(string)不同源,语义同为档位 id。
      const validEfforts: readonly string[] = effortMeta.efforts;
      const remembered =
        reconciledEffort ??
        (!deviceId && providerId ? getProviderModelEffort(agent, providerId, modelId) : undefined);
      let nextEffort: Effort | null = null;
      if (remembered && validEfforts.includes(remembered)) {
        nextEffort = remembered;
      } else if (validEfforts.length > 0) {
        // 该模型无共享预设(如 workerCreationPrefs 早于预设 store 的老数据)时,对齐
        // 目标行显示的 defaultEffort(非活跃行的 effort 徽标 = 预设 ?? defaultEffort,
        // 见 ModelSelector 行级 effort 派生):旧 live 值恰好也被目标支持时保留它,
        // 会让创建参数与行上显示的档位不一致(codex review);与下方 Fast 的
        // 「无预设 = 对齐显示」同规则。钉/重选当前生效来源已在上方早退,live 值
        // 不受本分支影响。
        nextEffort = effortMeta.defaultEffort ?? effortMeta.efforts[effortMeta.efforts.length - 1];
      }
      if (nextEffort) setEffort(nextEffort);
      // 真实选定 (来源, 模型) 要写 choice:更新该来源槽的 lastModel(composer 与
      // 其它标准选择器的 resolveSourceSwitch 用它做切来源落点),否则本面板的显式
      // 选择不进全局记忆,别处切到该来源仍恢复旧模型(codex review)。无档模型
      // 跳过 —— store 的 lastModel 依附 effort 记录。
      if (!deviceId && effortSourceId && nextEffort) {
        setProviderModelChoice(agent, effortSourceId, modelId, nextEffort);
      }
      if (!providerFastSupported(narrowed, modelId)) {
        setFast(false);
      } else {
        // 面板行的 Fast 闪电按全局预设显示,无预设 = 关:选行后必须对齐显示,
        // 不能沿用上一个模型的 true(codex review)。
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

  // 活跃行的 effort/Fast 编辑走 onEffortChange/onFastModeChange 而非 modelMemory
  // (ModelSelector 有意区分两条通道),必须同步写回模型级全局预设 —— 否则切走再
  // 切回时 handleProviderChange 按旧全局值恢复,刚做的编辑被静默丢弃(codex review)。
  // 记忆槽位对显式来源先收窄(与 Fast 判定同口径):恢复读的是全局预设槽不受 key
  // 影响,但来源槽兼容副本按实际生效来源落 key,不在收敛 effect 前的窗口里写给已
  // 失效来源(copilot review;ChatInput 的 effectiveSourceId 同语义);收窄空则回落
  // 该模型的生效默认来源(全局预设本就是跨来源共享)。
  // 非选中行 hover 配置(推理强度/Fast)与 composer 共用同一份模型级全局预设。
  // device-link 远程创建不传:被控端记忆需镜像通道,宁可无记忆也不掺控制端本机。
  // Agent 在另一台电脑(远程供应商)时用本机为那台单独记的一份，与任务输入框同一份。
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

  // 远程 Agent：模型面板左侧栏在任务所在电脑的供应商之后列出其他电脑与分享的供应商，选中那里的
  // 模型 = Worker 的 Agent 在那台运行(与新建任务同一套)，工作电脑独立选择。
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

  // 角色清单与记忆的来源：本机任务读这台电脑的；远程控制的任务(device-link)读任务所在的那台电脑，
  // 读到之前、或那台电脑版本太旧读不到时，只列内置角色，不能增删也不记忆。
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
  // 输入的名字与某个预设同名就算继续用那个预设(移除过的内置预设也这样找回来)，不报错。
  // 选中已有伙伴时，直接以该伙伴名字作为角色标识。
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
  // 一个角色上次提交的模型和权限一起带回；没记过的保持表单当前的选择不动。
  // 选了其他运行设备时模型目录来自那台电脑，记的是任务所在电脑的路线，不套用。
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
  // 远程控制的任务：打开时向任务所在的电脑读记忆(角色清单 + 「上次选择」)。读到时用户还没动过
  // 表单，就像本机打开那样按它恢复；已经动过则只更新角色这一排，不替他改选。
  useEffect(() => {
    if (!open || !leadDeviceId) {
      setRemoteRoles(null);
      return;
    }
    let disposed = false;
    setRemoteRoles(null);
    // 包一层 Promise：调用本身抛错(通道还没就绪)也按读不到处理。
    void Promise.resolve()
      .then(() => window.electronAPI.deviceLink.invoke(leadDeviceId, ORCA_WORKER_ROLES_GET, []))
      .then((value) => {
        if (disposed) return;
        const remote = parseOrcaWorkerRoles(value);
        const roles = fromRemoteWorkerRoles(remote, modelSelectionScope);
        setRemoteRoles({ deviceId: leadDeviceId, prefs: roles, memory: 'host' });
        const stored = fromRemoteWorkerDefaults(remote, modelSelectionScope) ?? DEFAULT_WORKER_CREATION_PREFS;
        // 用户已动过表单：不替他改选，但那台电脑记的「上次选择」仍要接过来，之后切换 Agent
        // 等操作才会按它的记忆恢复，而不是退回首次默认值。
        if (interactedRef.current) {
          setPrefs(stored);
          return;
        }
        restoreFormRef.current(stored, roles, true);
      })
      .catch((error) => {
        if (disposed) return;
        // 那台电脑版本太旧、没有这组通道：只列内置角色、不能增删，「上次选择」沿用这台电脑自己的
        // 旧记忆。一时读不到(还没准备好、连不上)：保持按首次默认值打开，不提示错误。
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
      // 用户刚切到「自定义」：角色名输入出现后把焦点交给它。
      focusCustomRoleRef.current = next === null;
      applyRoleMemory(next === null ? undefined : workerRoleMemory(rolePrefs, next));
    },
    [applyRoleMemory, defaultTaskFor, rolePrefs, selectedRole],
  );
  const removeRole = useCallback(
    async (role: string) => {
      // 移除会丢掉这个角色记住的内容，先确认；说明里写清之后怎么加回来。
      const confirmed = await confirmDialog({
        title: t('orca.createWorker.removePresetConfirm.title', {
          role: BUILTIN_WORKER_ROLES.includes(role) ? builtinRoleName(role) : role,
        }),
        description: t('orca.createWorker.removePresetConfirm.description'),
        confirmText: t('orca.createWorker.removePresetConfirm.confirm'),
        cancelText: t('orca.createWorker.removePresetConfirm.cancel'),
      });
      if (!confirmed) return;
      // 移除的是正在选中的那个：换到剩下的第一个；一个都不剩就进入添加角色。
      if (selectedRole === role) selectRole(listedRoles.find((item) => item !== role) ?? null);
      if (leadDeviceId) {
        // 远程控制的任务：改的是任务所在那台电脑的清单。这里先从这一排拿掉；没改成就重新读一次，
        // 以那台电脑的实际清单为准。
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
      // 确认过的移除立即落盘；只改角色记忆，不把弹窗里尚未提交的模型编辑一并写进去。
      const ownerId = getDataOwnerGeneration().dataOwnerId;
      writeWorkerCreationPrefs(forgetWorkerRole(readWorkerCreationPrefs(), ownerId, role));
      setPrefs((current) => forgetWorkerRole(current, ownerId, role));
    },
    [builtinRoleName, confirmDialog, leadDeviceId, listedRoles, selectRole, selectedRole, t],
  );
  // 选了 Lead 之外的位置、但任务所在电脑现在不能带这个字段(能力还在读 / 已降级)：不能悄悄按 Lead 的位置建。
  // 插件引擎无法显式发送 agentDeviceId 时，只允许「宿主引擎且主进程继承位置为宿主」通过；已选远端项也须阻断。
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
  // Keep the remembered route intact; explain the blocked form only after its catalog settles.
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
    // 远端伙伴未显式改模型时由目标电脑按该伙伴自己的模型配置启动，不阻塞于远端通用目录。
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
    // 统一持久化本机与远端记忆：内置模型、插件引擎与智能路由都在提交时记住，
    // 只有非内置路线（插件引擎 / 自定义智能路由）不覆盖旧版逐内置 Agent 槽，避免写入未生效的底层模型。
    const persistSubmittedMemory = (
      rememberedRoute: WorkerSavedModelRoute | undefined,
      builtInLegacy?: { submitProviderId: string | null },
    ) => {
      // 选了已有伙伴或从伙伴聊天发起协同时，不污染临时 Worker 的自定义角色历史或默认模型偏好。
      if (selectedCompanion || companionLaunchContext) return;
      const withSubmission = (base: WorkerCreationPrefs): WorkerCreationPrefs => ({
        ...base,
        // 只记手动确认的路线，默认跟随与运行设备的临时目录不固化成模型偏好。
        ...(rememberedRoute ? {
          modelSelectionByHost: {
            ...base.modelSelectionByHost,
            [modelSelectionScope]: rememberedRoute,
          },
        } : {}),
        ...(builtInLegacy ? {
          lastAgent: agent,
          // 远程路线单独记在 modelSelectionByHost，不覆盖旧版逐 Agent 的本机目录记忆。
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
        // 远程控制的任务：记到任务所在的那台电脑上，这台电脑不留副本 —— 这个角色的内容，连同不分
        // 角色的「上次选择」(choice)。只有那台电脑版本太旧时，「上次选择」才按旧办法记在这台电脑上。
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
                // 逐 Agent 的模型只在它属于那台电脑自己的目录时记：Agent 就在那台电脑上，也没选运行设备。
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
              // 还没读到那台电脑的记忆就提交了，结果它版本太旧：这次按旧办法记在这台电脑上。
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
    // 提交前对 (来源, 模型) 再收窄一次:收敛 effect 与提交之间目录可能已变化。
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
    // 提交 effort 按**实际路由来源档位表**对账(codex/copilot review):恢复路径的
    // stale effort、以及路由来源条目无档而拍平条目有档的组合,直接把 live 值
    // explicit 下发会被 main 侧路由来源校验拒掉(INVALID_PARAMS 阻断创建)。条目
    // 无档 → 省略(main 按该来源 defaultEffort=null 落);live 值不在其档位表 →
    // 落其 defaultEffort。收敛 effect 与本对账共用 routeEffortMetaFor,显示与派发
    // 同口径,这里只是提交瞬间的兜底(收敛后目录仍可能变化)。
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
        // 任务所在电脑支持时总是显式带上 Worker 的 Agent 位置(null = 任务所在电脑)，不依赖
        // 创建时 Lead 的位置；不支持的老被控端不带，Worker 跟 Lead(与面板读的目录一致)。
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
  // 需要用户处理的问题(项目目录读不到 / 已不存在、其他电脑上的目录无效)不能藏在收起的分区里。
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
          ? t(project.context.dialogue && dialogueAllowed ? 'orca.workerProject.leadDialogue' : 'orca.workerProject.current')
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
      {/* A successful create closes via the controlled open prop. Release the
          overlay immediately, rather than depending on a background renderer
          delivering animationend. Keep the normal dismissal animation. */}
      {(open || animateDismissal) && <Dialog.Portal>
      <Dialog.Overlay
        className={cn('modal-scrim fixed inset-0 z-modal flex items-center justify-center', className)}
        // 遮罩不是拖拽区:标 drag 会把整块视口变成拖拽命中区,只给 500px 的 Content 挖洞,
        // 探出洞的浮层(模型面板)左侧就被吞掉 —— 与其它 modal 弹窗同口径(windowDrag.tsx)。
        style={WINDOW_NO_DRAG_STYLE}
      >
      <Dialog.Content
        className="modal-panel relative z-raised max-h-[calc(100dvh-48px)] w-[500px] overflow-y-auto p-6 outline-none"
        // 没有说明文字时显式置空,避免指向不存在的描述节点。
        {...(description ? {} : { 'aria-describedby': undefined })}
        onPointerDownOutside={(event) => event.preventDefault()}
        // 用户动过表单后，晚到的远程记忆不再替他改选。点击与输入也算：读屏和粘贴不一定先有
        // 指针或按键事件。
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
          {/* 28px 方形图标按钮;-m-0.5 让它在排版里仍只占原来的 24px,图标中心和标题行高度不变。 */}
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

        {/* 成员来源：可选本机或同账号其他在线电脑上的伙伴上岗（复用模型/记忆/技能/能力），也可继续用临时 Worker。 */}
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
                className={cn(choiceChipClass(selectedCompanion === null), 'max-w-full truncate')}
                onClick={() => selectCompanion(null)}
              >
                {t('orca.createWorker.temporaryWorker')}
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

        {/* 角色:先选让 Worker 做哪类事,选中即带回这个角色上次用的任务文字、模型和权限;内置的检查类
            角色另带一句现成的任务。顺序是最近使用在前。末尾的加号添加新角色:原地变成输入框,
            创建后它留在这一排。选了已有伙伴时跳过临时角色模板。 */}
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
                  {/* 移除按钮平时不显示:鼠标移到这个角色上或键盘聚焦到它时,浮在胶囊右上角,不挤动这一排。
                      远程任务读不到那台电脑的清单时改不了,不提供移除。 */}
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

        {/* 首条任务与输入框同构:上面写任务,底部一行选模型和权限。
            模型面板是 composer 同款全功能标准面板(2026-07 用户定稿基准:全软件一个模型选择面板,
            处处同行为):供应商分段、订阅来源、推理强度、Fast(行级配置列)全开;选定来源随创建参数
            显式下发,由 OrcaWorkerCreationService 精确 preflight。device-link 远程创建维持既有退化:
            被控端纯列表、无来源维度,且面板行级 Fast 依赖来源分段(fastEditable 走 connected 目录),
            故远程仍用外置 FastModeToggle,不能删。 */}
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
          {/* 底部一行与输入框同序:权限在左,模型和语音在右。 */}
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
                  // 与输入框同款的紧凑外观。弹窗是模态层:composer 的形变面板挂在弹窗之外,
                  // 会被模态层挡住点击,这里改用锚定的弹层。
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
                  // 列出远程供应商时，行带着它所属的电脑(null = 任务所在电脑)：一起换 Worker 的 Agent 位置。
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
                // Worker 的 Agent 在另一台电脑运行：trigger 用带信号波纹的远程供应商 Logo。
                agentDevice={agentDeviceId ? { deviceId: agentDeviceId, name: agentDeviceName } : undefined}
                // SSH 远程 Lead:与 ChatInput 同口径藏掉仅本地可桥接的模型/来源
                // (订阅直连接本地 compat-proxy,openai-chat 桥接 Codex 接本地
                // codex-proxy,远端都不经翻译)—— 否则提交才被 main 侧 guard 拒绝。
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
                // providerSource=null 时面板高亮的是**解析出来的生效默认来源**,点它的
                // 语义是「把默认来源钉成显式偏好」,必须照常回调(codex review)——否则
                // 用户点了没反应,之后默认路由一变创建就静默换来源。显式同值幂等无害。
                reselectEmitsChange
                // 分离侧栏窗口固定在 /sidebar-window 壳路由,本地 navigate 会把辅助
                // 窗口整壳替换成主设置路由(codex review)——与 OrcaWorkerPanel 的
                // settingsEnabled={!isSidebarWindow()} 同禁用口径,不接线跳转。
                // 只看任务所在电脑(远程控制的 Lead / 运行设备)：Worker 的 Agent 选在分享或其他电脑上时，
                // 面板自己决定底部入口(分享来的供应商直达设置里那一条)。
                onNavigateToProviders={
                  leadDeviceId || executionDeviceId || isSidebarWindow()
                    ? undefined
                    : (target) => {
                        onClose();
                        navigate(providersSettingsPath(target));
                      }
                }
                modelMemory={modelMemory}
                // worker 创建链的显式 Fast 派发支持 Codex 与 Pi(resolveWorkerConfig 对二者
                // 消费 input.fast,并按模型 supportsFastMode 收口):cc 层面为 no-op,不接线,
                // 面板就不显示 Fast 开关,避免「开关能开、提交被丢」的名不副实(codex review)。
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

        {/* 项目与运行设备多数时候用默认值,收进「更多设置」;收起时一行显示当前取值。 */}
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

                {/* 工作电脑与 Agent 所在电脑独立选择。 */}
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

/** 选中控制端本机时才订阅这台电脑的来源名单；不用 B 的目录，也不向自己开远程连接。 */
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
/** 标签里带用户起的名字(如设备名)时不转大写,和「让 Worker 做什么」同理:专有名词保持原样。 */
const NAMED_FIELD_LABEL_CLASS = 'mb-2 text-12 font-medium text-[var(--text-tertiary)]';

/** 弹窗内的单选胶囊(预设、其他电脑上的目录方式)。 */
function choiceChipClass(checked: boolean): string {
  return cn(
    'min-h-8 rounded-full border px-3 py-1.5 text-13 leading-none transition-colors',
    checked
      ? 'border-[var(--text-secondary)] bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
      : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--surface-chip)]',
  );
}

/** 运行设备下拉选择 + 选了其他电脑时的工作目录(对话 / 指定目录)。 */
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

// Stay mounted while the selected computer is readable, even if More Settings
// or the project dropdown closes. Neither ordinary local Workers nor unavailable
// devices mount this reader.
function RemoteExecutionProjectReader({
  scope, deviceId, deviceName, onChange,
}: {
  scope: string;
  deviceId: string;
  deviceName: string | null;
  onChange: (snapshot: ExecutionProjectSnapshot) => void;
}) {
  // Control revocation removes the mirror before the shared device directory's
  // asynchronous refresh settles. Do not treat that invalidation as a reconnect.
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
