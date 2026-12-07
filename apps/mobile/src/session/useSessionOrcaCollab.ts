/**
 * 手机端协同(Orca)页面状态。
 *
 *  - useOrcaWorkerForm:「开启协同 / 创建新 Worker」表单状态(会话页与新建任务页共用),含
 *    完全访问确认与 Worker 模型选择器的开合编排。
 *  - useSessionOrcaCollab:会话页 + 面板「协同模式」二级视图、团队操作与 Lead / Worker 导航。
 *
 * 真身在被控端;所有写操作完成后以被控端列表为准(整表重拉),本地只在开启 / 结束协同时
 * 乐观改 orcaRole、归档 Worker 时乐观移出 Worker 任务(见 beginOptimisticWorkerArchive),
 * 权威值随 sessions 推送回流。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { AgentKind } from '@cindy/model-providers/types';
import { isOrcaWorkerPrefsWindowUnavailable, parseOrcaWorkerPermissionPreference, type OrcaExecutionDeviceView, type OrcaWorkerPermissionPreference } from '@cindy/device-link';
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
import { subscribeRemoteOrcaWorkerChanged, useDeviceLink } from '@/device-link/DeviceLinkContext';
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

// ─── 团队状态 ────────────────────────────────────────────────────────────────

export interface OrcaTeamSnapshot {
  workers: OrcaTeamWorker[];
  /**
   * 被控端的协同设置(只读权威值)。null = 还没读到;读取失败时保留上一次读到的值,
   * 不用默认值冒充——否则会误判名额上限,错误地禁用或放行创建。
   */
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

/** Worker 任务有 status 在途写(乐观归档中):团队视图不展示它。 */
function isWorkerArchivePending(worker: OrcaTeamWorker): boolean {
  return sessionPendingWrites.pendingFields(worker.sessionId).includes('status');
}

/**
 * Worker 归档的乐观落地(协同面板长按与 Worker 自身菜单共用),写序与在途登记复用任务列表
 * 归档那一套 app 级单例(sessionMetaWriteGuard / sessionPendingWrites):
 *  - 先登记 status 在途写,再按物理 shard 把 Worker 任务移出 store——在途期间 sessions 推送、
 *    全量对账与单条 upsert 都不会把它复活,useOrcaTeam 也据此把它从团队视图藏起;
 *  - 返回 settle(ok):成功释放登记并主动对账该 shard(防归档前发出的读取迟到复活);
 *    失败先释放登记(否则回滚的 upsert 会被在途保护挡掉),仍是最新写才把原会话整行插回
 *    同一 shard,并一律 reseed——被同会话后续写取代时终态由新写负责。
 */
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
      // 归档 RPC 不回行:释放在途登记后,归档前已发出、成功后才落地的列表 / 单条读取
      // 可能把旧 active 行插回。主动对账一次该 shard,以写库后的权威列表收敛。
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

/**
 * Lead 任务的 Worker 列表 + 协同设置。`leadSessionId` 为 null 时不拉取。被控端推送
 * worker-changed(需会话页持有 `session:<leadId>` topic)或调用 refresh 时整表重拉;
 * 旧请求的迟到结果按请求代次丢弃。
 */
export function useOrcaTeam(params: {
  maker: MobileMakerTransport;
  deviceId: string | null;
  leadSessionId: string | null;
  includeSettings?: boolean;
  /** 隧道重连代次:断线期间可能漏掉 worker-changed 推送,重连后整表重拉一次。 */
  connectionEpoch?: number;
}): OrcaTeamSnapshot & {
  refresh(): Promise<void>;
  /** 乐观归档:把 Worker 从本地视图摘掉;返回的 restore 在失败时把它插回原位(团队没换时)。 */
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

  const refresh = useCallback(async () => {
    const generation = ++generationRef.current;
    if (!leadSessionId) {
      setSnapshot(EMPTY_TEAM);
      return;
    }
    setSnapshot((current) => ({ ...current, loading: true }));
    try {
      const [workers, settings] = await Promise.all([
        makerRef.current.orca.listWorkers(leadSessionId),
        includeSettings ? makerRef.current.orca.getCollaborationSettings().catch(() => null) : null,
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
    if (!deviceId || !leadSessionId) return undefined;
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

  // 归档在途的 Worker 不展示:在途期间迟到的整表重拉、其它页面加载过的旧快照都不得把它带回来。
  const workers = snapshot.workers.some(isWorkerArchivePending)
    ? snapshot.workers.filter((worker) => !isWorkerArchivePending(worker))
    : snapshot.workers;
  return { ...snapshot, workers, refresh, dropWorker };
}

/** Worker 任务 → 所属 Lead(被控端团队记录为准;查不到 = null,「返回 Lead」入口不出现)。 */
export function useOrcaWorkerLeadSessionId(params: {
  maker: MobileMakerTransport;
  workerSessionId: string | null;
  /** 隧道重连代次:首次查询赶上断线 / 瞬时失败时,重连后再查一次。 */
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


/**
 * Worker 表单状态(与桌面 CreateWorkerPopover 同一套记忆规则,见 orcaWorkerPrefs):
 * 打开表单时恢复上次的 Agent 与该 Agent 的模型 / 推理强度 / Fast、权限;切 Agent 时带出
 * 该 Agent 上次的选择;提交成功后调用 remember() 写回。完整手动选择按账号 / 任务电脑隔离，
 * 不随 Lead 变化；旧版逐 Agent 记忆仍按当前电脑能力收敛。
 *
 * 模型选择器与 + 面板是两个 sheet(iOS 原生 sheet 不能叠开):选模型前收起面板,
 * 选择器完全收起后再展开面板回到表单。
 *
 * 记忆存在任务所在的电脑上(用户裁决：不记在手机上)，打开表单时读、提交或移除时写回(见
 * orcaWorkerRoles)：角色清单与每个角色记的任务、权限、模型，以及上面说的不分角色的「上次选择」。
 * 读到时用户还没动过表单，就按那台电脑的「上次选择」重建表单、选中第一个角色并带回它记的内容。
 *  - 那台电脑版本太旧、没有这组通道：只列内置角色、不能增删，「上次选择」沿用手机本地的旧记忆
 *    (orcaWorkerPrefs)，这是给旧电脑留的兼容。
 *  - 一时读不到(连不上、账号切换中)：按首次默认值打开，不改用手机上的记忆。
 */
/** 当前主任务（Lead）正在使用的模型配置；在尚无上次 Worker 模型记忆时作为默认模型。 */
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
  /** 记忆按登录账号隔离;null = 未登录,不读写记忆(用首次默认值)。 */
  prefsScope: string | null;
  taskHostDeviceId?: string | null;
  sshRemote?: boolean;
  active: boolean;
  setSheetOpen(open: boolean): void;
  /** 隧道重连代次:断线时 Agent 列表 / 模型能力读失败,重连后在打开的表单上重读一次。 */
  connectionEpoch?: number;
  /** Lead 的 Agent 所在电脑(远程供应商)；null / 缺省 = 任务所在电脑。Worker 默认跟它。 */
  leadAgentDeviceId?: string | null;
  /** Lead 当前权限档；为 `bypassPermissions` 时弹窗默认完全访问，不沿用历史上的 `auto` 偏好。 */
  leadPermissionMode?: string | null;
  /** Lead 当前模型配置；尚无上次 Worker 模型记忆时默认跟随它。 */
  leadModel?: OrcaWorkerLeadModelDefault | null;
  /**
   * 被控电脑支持给 Worker 单独选 Agent 所在电脑(supportsOrcaWorkerAgentDevice)：表单带上位置，
   * 模型选择器列出其他电脑与分享的供应商。不支持时不发送，Worker 跟 Lead。
   */
  agentLocationSelectable?: boolean;
  modelGroupSelectable?: boolean;
  /**
   * Lead 是否已有可查的工作(缺省 true)。新建任务的草稿传 false：「审查」「测试」自带的首条任务
   * 说的是 Lead 已有的工作，这时还没有，不带出。
   */
  leadHasWork?: boolean;
  /** False when the hosting screen is blurred; pauses plugin-engine push refreshes. */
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
  /**
   * 复位时 Worker 的 Agent 位置：跟 Lead。Lead 在另一台电脑时本机记忆的模型属于别的目录，
   * 模型回到「默认」交给被控端按那台的目录解析(与桌面不指定模型时同口径)。
   */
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
  const workerAgentLocationSelectable = params.agentLocationSelectable === true
    && (!form.executionDeviceId || executionDevices.some(device => device.deviceId === form.executionDeviceId && device.supportsAgentDevice === true));
  agentLocationSelectableRef.current = workerAgentLocationSelectable;
  const [executionDevicesLoading, setExecutionDevicesLoading] = useState(false);
  const [executionDevicesError, setExecutionDevicesError] = useState<string | null>(null);
  const [customRoleMode, setCustomRoleMode] = useState(false);
  const customRoleModeRef = useRef(customRoleMode);
  customRoleModeRef.current = customRoleMode;
  /**
   * 任务所在电脑上的角色清单，连同它是从哪台电脑读的：换了电脑后上一台的清单不再算数。
   * null = 还没读到或读不到，此时只列内置角色、不能增删也不记。
   */
  const [rolesState, setRolesState] = useState<{
    source: MobileMakerTransport;
    entries: readonly OrcaWorkerRoleEntry[];
  } | null>(null);
  const roleEntries = rolesState?.source === maker ? rolesState.entries : null;
  const roleEntriesRef = useRef(roleEntries);
  roleEntriesRef.current = roleEntries;
  const rolesMakerRef = useRef(maker);
  rolesMakerRef.current = maker;
  /**
   * 「上次选择」记在哪，按任务所在的电脑各自判断：'host' = 记在那台电脑上，prefs 是读回来的那份
   * (本页提交后同步更新，不落盘)；'phone' = 那台电脑版本太旧，沿用手机本地的旧记忆(prefsRef)；
   * null = 还没读到或一时读不到，表单按首次默认值起步，这一端不存。
   */
  const memoryHomeRef = useRef<
    | { source: MobileMakerTransport; home: 'host'; prefs: OrcaWorkerCreationPrefs }
    | { source: MobileMakerTransport; home: 'phone' }
    | null
  >(null);
  const memoryHome = useCallback(
    () => (memoryHomeRef.current?.source === rolesMakerRef.current ? memoryHomeRef.current : null),
    [],
  );
  /** 表单起步、切 Agent 时带出模型用的「上次选择」。 */
  const currentPrefs = useCallback((): OrcaWorkerCreationPrefs => {
    const home = memoryHome();
    if (home?.home === 'host') return home.prefs;
    return home?.home === 'phone' ? prefsRef.current : defaultOrcaWorkerCreationPrefs();
  }, [memoryHome]);
  const [agents, setAgents] = useState<readonly OrcaWorkerAgentKind[]>(ALL_AGENTS);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelsByAgent, setModelsByAgent] = useState<Partial<Record<OrcaWorkerAgentKind, readonly MobileModelOption[]>>>({});
  const makerRef = useRef(executionMaker);
  makerRef.current = executionMaker;
  const formRef = useRef(form);
  formRef.current = form;
  const prefsRef = useRef<OrcaWorkerCreationPrefs>(defaultOrcaWorkerCreationPrefs());
  const prefsLoadedRef = useRef(false);
  /** 本次复位后用户是否动过表单:动过就不再让迟到的记忆 / 能力结果覆盖用户的选择。 */
  const touchedRef = useRef(false);
  /** 本次打开后用户是否明确选过 Agent(切 Agent / 选择器选模型 / 恢复草稿)。 */
  const agentChosenRef = useRef(false);
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  // 两个代次各管一条不变量,互不推进:
  //  - formEpochRef:当前这次「打开表单」(复位 / 恢复草稿 / 换账号各开一次)。迟到的记忆
  //    只在同一次打开、且用户还没动过表单时补用;Agent 列表、能力这类非用户事件不推进它。
  //  - convergeGenRef:只让最近一次模型收敛请求的结果生效;用户手选模型也作废在途收敛。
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
    }).catch(() => {}); // Older endpoints keep the existing form.
    return () => { mounted = false; };
  }, [active, maker, permissionScope, prefsScope, sshRemote]);

  const hostRef = useRef(taskHostDeviceId);
  hostRef.current = taskHostDeviceId;
  const prefsScopeRef = useRef(prefsScope);
  prefsScopeRef.current = prefsScope;

  // 设备列表必须从 Lead 所在电脑读；模型与 Agent 则从选中的运行设备读。
  // 老电脑不支持这个只读通道时隐藏选择入口，仍可创建 Lead 本机 Worker。
  const leadMakerRef = useRef(maker);
  useEffect(() => {
    if (leadMakerRef.current !== maker || !params.executionDevicesEnabled) {
      leadMakerRef.current = maker;
      setExecutionDevices([]);
      setExecutionDevicesError(null);
      setForm((current) => current.executionDeviceId
        ? { ...current, executionDeviceId: undefined, remoteDirMode: undefined, remoteDir: undefined, model: null, modelSelectionExplicit: false }
        : current);
    }
  }, [maker, params.executionDevicesEnabled]);
  useEffect(() => {
    if (!active || !params.executionDevicesEnabled) {
      setExecutionDevicesLoading(false);
      return undefined;
    }
    let cancelled = false;
    setExecutionDevicesLoading(true);
    setExecutionDevicesError(null);
    void maker.orca.listExecutionDevices()
      .then((value) => { if (!cancelled) setExecutionDevices(parseOrcaExecutionDevices(value)); })
      .catch((error) => {
        if (cancelled) return;
        setExecutionDevices([]);
        if (!isOrcaUnsupportedError(error)) {
          setExecutionDevicesError(describeOrcaError(error, 'session.collab.errors.loadExecutionDevices'));
        }
      })
      .finally(() => { if (!cancelled) setExecutionDevicesLoading(false); });
    return () => { cancelled = true; };
  }, [active, connectionEpoch, maker, params.executionDevicesEnabled]);

  // 挂载 / 换账号时预读记忆,复位时即可同步恢复,不在用户操作期间异步覆盖表单。
  // 换账号时推进代次:上一个账号还在路上的读取 / 能力收敛一律作废,不写进新账号的表单。
  useEffect(() => {
    formEpochRef.current += 1;
    convergeGenRef.current += 1;
    prefsLoadedRef.current = false;
    prefsRef.current = defaultOrcaWorkerCreationPrefs();
    // 另一个账号在那台电脑上是另一份记忆：上一个账号读到的不再算数。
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
      // 读取失败时仍按默认值展示,但不算「已读到」:复位时再读一次。
      prefsLoadedRef.current = hasLoadedOrcaWorkerCreationPrefs(scope);
    });
    return () => { cancelled = true; };
  }, [prefsScope, taskHostDeviceId, withLeadLocation]);


  /**
   * 按被控端能力收敛模型选择;能力读不到时保留原选择(提交时由被控端裁决)。
   * 只改模型字段,且只有最近一次请求的结果生效(期间又收敛 / 用户又改了模型则丢弃)。
   */
  const converge = useCallback((agent: OrcaWorkerAgentKind) => {
    const generation = ++convergeGenRef.current;
    const source = makerRef.current;
    source.getCapabilities(agent)
      .then((raw) => {
        const capabilities = normalizeMobileAgentCapabilities(raw);
        // 能力按 Agent 缓存,供老被控端(没有来源目录)时模型选择器的扁平回退列表使用。
        // 只缓存当前这台电脑的结果:换电脑后迟到的上一台响应不写入。
        if (capabilities && makerRef.current === source) {
          setModelsByAgent((current) => ({ ...current, [agent]: capabilities.availableModels }));
        }
        if (generation !== convergeGenRef.current || makerRef.current !== source) return;
        // Agent 在另一台电脑(远程供应商)时模型属于那台的目录，不按被控电脑的能力收敛。
        setForm((current) => (current.agent === agent && !current.modelSelectionExplicit
          && !orcaWorkerAgentElsewhere(current, leadAgentDeviceIdRef.current)
          ? { ...current, model: convergeOrcaWorkerModel(current.model, capabilities) }
          : current));
      })
      .catch(() => undefined);
  }, []);

  // ─── 角色清单(存在任务所在的电脑上) ────────────────────────────────────────

  const leadHasWorkRef = useRef(params.leadHasWork !== false);
  leadHasWorkRef.current = params.leadHasWork !== false;
  const defaultRoleTask = useCallback(
    (role: string, entries: readonly OrcaWorkerRoleEntry[]) => orcaRoleDefaultTask(role, entries, leadHasWorkRef.current),
    [],
  );

  /**
   * 一个角色记的模型路线能不能带回表单：选了其他运行设备或 SSH 任务时模型目录不属于任务所在的
   * 电脑，不套用；这台电脑不支持给 Worker 单独选 Agent 位置时，只套用和 Lead 同一位置的路线，
   * 免得表单停在一个交不上去的选择上。
   */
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

  /**
   * 表单落到某个角色上(null = 一个角色都不剩，进入添加角色)：角色、它的任务，以及它记的权限和
   * 模型；没记过的保持表单当前的选择不动。
   */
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

  /** 带回的是一条手动选定的完整路线：和在选择器里选模型一样，作废在途的能力收敛。 */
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

  /**
   * 按一份「上次选择」重建表单(上次的 Agent 不在当前电脑上时取第一个可用 Agent)，并落到角色清单
   * 的第一个角色上：带出它的任务，以及它记的权限和模型(优先于这份「上次选择」)；
   * 尚无上次 Worker 模型记忆时，默认跟随当前主任务的模型。
   */
  const applyPrefs = useCallback((prefs: OrcaWorkerCreationPrefs) => {
    const selection = !sshRemote && taskHostDeviceId ? prefs.modelSelectionByHost?.[taskHostDeviceId] : undefined;
    const available = agentsRef.current;
    const fallbackAgent = available.includes(prefs.lastAgent) ? prefs.lastAgent : available[0] ?? prefs.lastAgent;
    const entries = roleEntriesRef.current ?? BUILTIN_ORCA_ROLE_ENTRIES;
    const role = entries[0]?.role ?? null;
    setCustomRoleMode(role === null);
    let base: OrcaWorkerFormValue;
    leadModelActiveRef.current = false;
    // 旧端不支持单独选位置时：与 Lead 同位置记成 undefined（避免发送 agentDeviceId 被能力检查拒掉），
    // 不同位置保留原值交由 valid fail-closed 阻断提交。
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
    // 刚由记忆构造的表单没有选运行设备。
    settleRoleRoute({}, role, entries);
    const nextForm = withRole(base, role, entries, role === null ? '' : defaultRoleTask(role, entries));
    setForm(nextForm);
    if (nextForm.agent !== 'acp' && !(nextForm.modelGroup && !nextForm.model)) {
      converge(nextForm.agent);
    }
  }, [converge, defaultRoleTask, settleRoleRoute, sshRemote, taskHostDeviceId, withLeadLocation, withRole]);

  /** 旧电脑：按手机本地的旧记忆重建表单；预读还没完成(刚登录就打开)时读完后在没动过的表单上补一次。 */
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

  /**
   * 向任务所在的电脑读记忆(角色清单 + 「上次选择」)。读到时这次打开的表单还没被动过，就按它重建
   * 表单；已经动过则只更新角色这一排，不替用户改选。那台电脑版本太旧时改用手机本地的旧记忆；
   * 一时读不到则保持现状。
   */
  const loadRoles = useCallback((epoch: number) => {
    const source = maker;
    void Promise.resolve()
      .then(() => source.orca.getWorkerRoles())
      .then((value) => parseOrcaHostMemory(value, taskHostDeviceId))
      .then(({ entries, prefs }) => {
        if (rolesMakerRef.current !== source) return;
        const previous = memoryHome();
        // 本页上次读到的内容没变、表单就是按它打开的：不用再套一遍。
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

  // 重连后在打开的表单上重读一次：断线时读失败会停在「只有内置角色」。
  const rolesEpochRef = useRef(connectionEpoch);
  useEffect(() => {
    if (rolesEpochRef.current === connectionEpoch) return;
    rolesEpochRef.current = connectionEpoch;
    if (active) loadRoles(formEpochRef.current);
  }, [active, connectionEpoch, loadRoles]);

  /** 点一个角色(null = 加号，输入一个新角色名)：任务框只在为空或仍是上一个角色原样带出的内容时替换。 */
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

  /**
   * 长按一个角色：确认后把它从电脑上的清单里移除(连同它记的内容)。这一排先拿掉；电脑没改成就
   * 重新读一次，以它的实际清单为准。移除的是正在选中的那个时换到剩下的第一个。
   */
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

  // 换了被控电脑(新建任务页切设备):上一台的 Agent 列表作废,回到乐观全集等这台的结果,
  // 不让复位按上一台的列表挑 Agent。
  const rosterMakerRef = useRef(executionMaker);
  useEffect(() => {
    if (rosterMakerRef.current === executionMaker) return;
    rosterMakerRef.current = executionMaker;
    convergeGenRef.current += 1;
    agentsRef.current = ALL_AGENTS;
    setAgents(ALL_AGENTS);
    setModelsByAgent({});
  }, [executionMaker]);

  // 读被控端实际注册的 Agent。复位时列表可能还是乐观的三个:结果回来后,当前 Agent 不在这台
  // 电脑上就切到第一个可用 Agent 并带出它的模型记忆(不论用户是否改过其它字段——角色、任务、
  // 权限原样保留),避免表单停在一个必然提交失败的 Agent 上。当前 Agent 可用时也按能力再收敛
  // 一次模型:重连后重跑本 effect 时,断线期间没能完成的收敛在这里补上。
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
        // 目标 Agent:用户明确选过就尊重其选择;否则按记忆的上次 Agent(复位时可能因列表
        // 还是乐观 / 上一台电脑的而落在别的 Agent 上)。不在这台电脑上时取第一个可用。
        // 记住的路线由其所属电脑校验，不能被任务电脑的 Agent 列表改写。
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
          // 本机记忆的模型只属于被控电脑的目录；Agent 在另一台电脑时回到「默认」。
          model: orcaWorkerAgentElsewhere(value)
            ? null
            : { id: agentPrefs.model, providerId: agentPrefs.providerId ?? null, effort: agentPrefs.effort, fast: agentPrefs.fast },
        }));
        converge(switched);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [active, connectionEpoch, converge, currentPrefs, executionMaker]);

  /** 重新打开已确认的表单(新建任务的协同草稿):角色模式跟随保存的角色,不沿用上次未提交的编辑。 */
  const restore = useCallback((value: OrcaWorkerFormValue) => {
    formEpochRef.current += 1;
    agentChosenRef.current = true;
    convergeGenRef.current += 1;
    touchedRef.current = true;
    setPermissionChosen(!value.followPermissionDefault);
    // 草稿里的角色直接显示在这一排(不在清单里时排在最前)，不回到输入角色名的状态。
    setCustomRoleMode(false);
    setForm(value);
    loadRoles(formEpochRef.current);
  }, [loadRoles]);

  /**
   * 打开表单：先按手头已有的「上次选择」起步(本页上次从电脑读到的；旧电脑用手机本地的；都没有则
   * 首次默认值)，同时向任务所在的电脑读一次，读到后在没动过的表单上以它为准。
   */
  const reset = useCallback(() => {
    const epoch = ++formEpochRef.current;
    touchedRef.current = false;
    setPermissionChosen(false);
    agentChosenRef.current = false;
    setCustomRoleMode(false);
    if (memoryHome()?.home === 'phone') applyPhonePrefs(epoch);
    else applyPrefs(currentPrefs());
    loadRoles(epoch);
  }, [applyPhonePrefs, applyPrefs, currentPrefs, loadRoles, memoryHome]);

  /** 切 Agent:带出该 Agent 上次的模型 / 推理强度 / Fast(对齐桌面)。 */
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
      // 自动带出的旧模型仍要按当前目录收敛，不能沿用上一行的显式选择标记。
      modelSelectionExplicit: false,
      // 本机记忆的模型只属于被控电脑的目录；Agent 在另一台电脑时回到「默认」。
      model: orcaWorkerAgentElsewhere(current)
        ? null
        : { id: remembered.model, providerId: remembered.providerId ?? null, effort: remembered.effort, fast: remembered.fast },
    }));
    converge(agent);
  }, [converge, currentPrefs]);

  /**
   * 提交成功后记住这次的选择(与桌面一样只在提交时记)。记在任务所在的电脑上：这个角色的任务、
   * 权限和手动选定的模型路线，连同不分角色的「上次选择」，手机不留副本。只有那台电脑版本太旧时
   * 才按旧办法记在手机本地(读—合并—写由 rememberOrcaWorkerChoice 一处完成)。
   */
  const remember = useCallback((choice: OrcaWorkerFormValue) => {
    if (prefsScopeRef.current !== prefsScope || hostRef.current !== taskHostDeviceId) return;
    const hostCatalog = !sshRemote && !choice.executionDeviceId;
    const explicit = choice.modelSelectionExplicit === true;
    const fallbackBuiltInAgent: OrcaWorkerAgentKind =
      choice.agent === 'acp' ? currentPrefs().lastAgent : choice.agent;
    // 未指定位置时按 Lead 的实际位置记忆，不能把旧端跟随远程 Lead 的模型写进本机旧槽。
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
    // 完整路线按任务电脑隔离，运行设备与 SSH 不进入这份记忆。
    const submitted = {
      ...choice,
      agent: fallbackBuiltInAgent,
      keepBuiltInPrefs: choice.agent === 'acp' || isCustomModelGroup,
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
      // 本页手头的这份跟着更新(不落盘)：马上再打开表单时不用等那台电脑读回来。
      const merged = mergeOrcaWorkerChoice(home.prefs, submitted);
      // 这次提交的来源也留在手头这份里：马上再打开表单切 Agent 时，不能退回「不指定来源」。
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
      // 还没读到那台电脑的记忆就提交了，结果它版本太旧：这次按旧办法记在手机上。
      if (!home && isOrcaUnsupportedError(error)) rememberOnPhone();
    });
  }, [currentPrefs, memoryHome, prefsScope, sshRemote, taskHostDeviceId]);

  const patch = useCallback((next: Partial<OrcaWorkerFormValue>) => {
    touchedRef.current = true;
    if ('executionDeviceId' in next && next.executionDeviceId !== formRef.current.executionDeviceId) {
      convergeGenRef.current += 1;
      // 换工作电脑先回到它的本机默认；插件引擎仅限本机 Worker，切到远端执行电脑时回落内置 Agent。
      setForm((current) => ({
        ...current,
        ...next,
        agent: next.executionDeviceId && current.agent === 'acp'
          ? (agentsRef.current[0] ?? 'claude-code')
          : current.agent,
        model: null,
        modelGroup: undefined,
        modelSelectionExplicit: false,
        remoteDirMode: 'dialogue',
        remoteDir: '',
        agentDeviceId: next.executionDeviceId
          ? executionDevices.some(device => device.deviceId === next.executionDeviceId && device.supportsAgentDevice === true) ? null : undefined
          : params.agentLocationSelectable ? leadAgentDeviceIdRef.current : undefined,
      }));
    } else {
      setForm((current) => ({ ...current, ...next,
        ...('agentDeviceId' in next && !agentLocationSelectableRef.current ? { agentDeviceId: undefined } : {}),
      }));
    }
  }, [executionDevices, params.agentLocationSelectable]);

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
      // 选择器列出远程供应商时，行带着它所属的电脑(null = 任务所在电脑)：Worker 的 Agent 跟着换过去。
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
  // 从电脑记忆带回的路由只有 id，读到目录后补全展示名；若合并来源路由已失效则仅摘掉外层合并标记，
  // 跟随 Lead 带来的自定义智能路由失效时自动回退到 Lead 的具体模型。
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
  // 打开表单后 Lead 模型信息若稍晚到达且用户尚未改动过、也没有宿主记忆锁定，同步跟随 Lead。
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
  // 被控电脑的 supportsOrcaWorkerModelGroup 能力晚一步就绪时，若用户尚未改动表单，补恢复一次记忆/Lead。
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
      // 选自定义智能路由时不再保留旧的具体模型，由宿主按路由解析；提交时按自定义路由记忆。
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
      // 合并来源路由挂在刚选中的具体模型（内置或插件引擎）外层，不清空当前插件引擎。
      modelSelectionExplicit: true,
      modelGroup: { id: routeId, name: expanded?.name ?? routeId },
    }));
  }, [hostGroupsPayload]);
  const activeCustomModelGroup = useMemo(
    () => (form.modelGroup ? (hostGroups?.find((item) => item.id === form.modelGroup!.id) ?? null) : null),
    [form.modelGroup, hostGroups],
  );
  const activeCustomModelGroupId = activeCustomModelGroup?.id ?? null;
  // 与新任务同一口径：胶囊写给 Worker 定的档，否则路由默认档；不写「自定义」。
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
  const { invoke } = useDeviceLink();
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

  /**
   * 老被控端没有 `maker:provider:list` 时,模型选择器走扁平列表:用当前 Agent 的能力模型,
   * 选中后按「不指定来源」写回表单(提交前再按实际来源对账 effort / Fast)。
   */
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
    /** 提交用的表单：添加角色时输入的名字若是某个内置角色的名字，就按那个内置角色提交。 */
    submission,
    restore,
    customRoleMode,
    /** 这一排列出的角色(最近使用在前)；表单当前的角色不在清单里时排在最前。 */
    roles,
    /** 电脑上的清单已读到：可以添加、长按移除，提交后会记住。 */
    rolesEditable: roleEntries !== null,
    selectRole,
    removeRole,
    patch,
    changeAgent,
    changePermission,
    agents,
    pickerAgents,
    valid: !restoringPermission && canSubmitOrcaWorkerForm(submission)
      && (form.agent !== 'acp' || (pluginEnginesAllowed && !!form.model?.providerId && !activeCustomModelGroupId))
      && (!form.modelGroup || (modelGroupsAllowed && (
        !!form.model
        || !hostGroupsPayload
        || hostGroupsPayload.groups.some((item) => item.id === form.modelGroup!.id)
      )))
      && (!form.modelSelectionExplicit || workerAgentLocationSelectable
        || form.agentDeviceId === undefined || form.agentDeviceId === (form.executionDeviceId ? null : params.leadAgentDeviceId ?? null))
      && (!form.executionDeviceId || executionDevices.some((device) => device.deviceId === form.executionDeviceId && device.supported)),
    /** 模型选择器是否列出远程供应商(Lead 与选定工作电脑均支持独立 Agent 位置)。 */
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

// 模块级记录同一 Lead->Worker 在本进程内已用过的 snapshotBeforeMs：
// 避免用户从 Lead 进入 Worker 再返回 Lead（SessionScreen 重挂）后，二次派单撞上宿主机 runAssignmentOnce 永久去重缓存。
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
  /** Worker 创建偏好的记忆范围(按区域限定的账号键 accountKey);null = 不记忆。 */
  prefsScope: string | null;
  /** 隧道重连代次(会话页的 connectionEpoch):重连后补拉团队与 Worker 所属 Lead。 */
  connectionEpoch?: number;
  /** 提交时读被控端来源目录(未就绪 = null),用于收窄已失效的显式来源。 */
  getProviders?: () => readonly ProviderView[] | null;
  /** 是否提供普通任务的协同编排。 */
  enabled: boolean;
  /** 已带队的伙伴可以浏览团队及打开 Worker。 */
  browseCompanionTeam?: boolean;
  /** + 面板当前是否展示协同视图。 */
  sheetView: CollabSheetView | null;
  sheetOpen: boolean;
  setSheetView(view: 'main' | CollabSheetView): void;
  setSheetOpen(open: boolean): void;
  /** target 缺省 = 当前任务所在电脑；在另一台电脑运行的 Worker 传那台。 */
  openSession(sessionId: string, target?: { deviceId: string; deviceName?: string | null }): void;
  /** 被控电脑支持给 Worker 单独选 Agent 所在电脑(远程供应商)，见 useOrcaWorkerForm。 */
  workerAgentLocationSelectable?: boolean;
  workerModelGroupSelectable?: boolean;
  screenFocused?: boolean;
  /** 被控电脑支持修改 Worker 身份元数据(supportsOrcaWorkerUpdate)，旧端 fail-closed 隐藏入口。 */
  canUpdateWorker?: boolean;
  /** 当前会话本地消息缓存页是否被截断（宿主机上仍有更早历史）。 */
  hasOlderMessages?: boolean;
}) {
  const { maker, deviceId, sessionId, session, prefsScope, connectionEpoch, getProviders, enabled, sheetView, sheetOpen, setSheetView, setSheetOpen, openSession } = params;
  const hasOlderMessagesRef = useRef(params.hasOlderMessages === true);
  hasOlderMessagesRef.current = params.hasOlderMessages === true;
  // 远端真实任务的团队在另一台电脑，不能走本机团队查询或嵌套开启协同。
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
  // Worker 任务自己在团队里的记录(焦点 / workerId),供详情菜单的 Worker 操作使用。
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
  // 同步写锁，防止同渲染帧双点或 Alert 回调期间穿透 React state busy 触发并发写操作。
  const busyRef = useRef(false);
  // 设备或会话切换时递增，避免旧请求的异步回包覆写新会话的草稿、错误或面板跳转。
  const sessionGenerationRef = useRef(0);
  // 同一次派单超时/失败后保留稳定的 snapshotBeforeMs，供重试命中宿主机 runAssignmentOnce 去重。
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

  // 切换面板子视图（含点顶部返回）时清掉上一个子视图遗留的报错，避免串显到列表或管理页。
  const prevSheetViewRef = useRef(sheetView);
  useEffect(() => {
    if (prevSheetViewRef.current !== sheetView) {
      prevSheetViewRef.current = sheetView;
      setError(null);
    }
  }, [sheetView]);

  // 权威元数据补齐 Worker 身份时收起之前的协同表单。
  useEffect(() => {
    if (!eligible && sheetView !== null && !(sheetView === 'collab' && isLead)) setSheetView('main');
  }, [eligible, isLead, sheetView, setSheetView]);

  // 正在查看 / 编辑 / 派单的 Worker 被归档或消失时，安全退回团队列表。
  useEffect(() => {
    if (
      (sheetView === 'collab-worker' || sheetView === 'collab-dispatch' || sheetView === 'collab-edit')
      && !selectedWorker
    ) {
      setSheetView('collab');
    }
  }, [selectedWorker, setSheetView, sheetView]);

  // 换任务:错误与入口状态都属于上一个任务,整体复位并推进代次。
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

  // 打开 + 面板时读一次入口状态(能力 + 协同插件开关);Lead 只需确认能力。
  // 重连后重读:断线时读失败会落成「不可用」,不能让已打开的表单一直卡住。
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

  // 协同视图展示中时顺带刷新一次团队(推送之外的兜底)。
  const refreshTeam = team.refresh;
  const dropTeamWorker = team.dropWorker;
  useEffect(() => {
    if (sheetOpen && sheetView === 'collab' && isLead) void refreshTeam();
  }, [sheetOpen, sheetView, isLead, refreshTeam]);

  const resetWorkerForm = workerForm.reset;
  const rememberWorkerForm = workerForm.remember;
  /** + 面板主视图的「协同模式」行:Lead 进团队面板,其它进开启表单。 */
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
      // 超时不当作失败:主机可能仍在执行(结束协同会逐个关闭 Worker)。只读回查团队,提示以列表为准。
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

  /**
   * 乐观归档 Worker(面板与 Worker 自身菜单共用):当帧从团队视图摘掉并把 Worker 任务移出
   * store,RPC 在后台跑。成功后再摘一次(在途期间迟到的整表重拉可能把它带回快照)并以被控端
   * 列表收敛;失败(含超时回查仍未确认)回滚 store 与团队视图并整表重拉。返回失败原因,null = 成功。
   */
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
    // 看到「已完成」即确认(对齐桌面:可见的 done Worker 自动 acknowledge);状态已变则忽略。
    if (eligible && worker.status === 'done') {
      void makerRef.current.orca.acknowledgeDone(sessionId, worker.workerId).catch(() => undefined);
    }
    // 在另一台电脑运行的 Worker：本机这条只是代理任务，打开那台上的真实任务。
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

  /**
   * 进入单个 Worker 的编排管理视图(点按行尾管理按钮或长按行触发；点按行主体仍直达对话)。
   * 放在同一 ContextSheet 二级视图里，避免 Android Alert 三按钮上限并支持派单 / 编辑 / 置闲 / 归档。
   */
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
          // 只有结果未确认的超时/断链/DELIVERY_UNKNOWN 保留同一 snapshotBeforeMs 供重试命中宿主机去重；
          // 宿主机明确拒绝时清除待重试键，避免被宿主机 runAssignmentOnce 永久复用旧 rejected promise。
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

  /** 跨机远端 Worker：一键跳回所属 Lead 所在电脑上的 Lead 任务。 */
  const openRemoteLead = useCallback(() => {
    if (!remoteLead?.leadDeviceId || !remoteLead.leadSessionId) return;
    openSession(remoteLead.leadSessionId, {
      deviceId: remoteLead.leadDeviceId,
      deviceName: remoteLead.leadDeviceName || undefined,
    });
  }, [openSession, remoteLead]);

  // ─── Worker 任务自身的操作(详情菜单) ─────────────────────────────────────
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

  /**
   * 归档自身:确认弹窗在调用方的面板上直接弹出;用户确认后先调 onConfirmed(如收起详情面板),
   * 立即回到 Lead(这个 Worker 任务即将不可用)并乐观归档;失败时 Worker 任务已插回,弹窗提示。
   */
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
    /** Worker 任务自身在团队里的记录;查不到(老被控端 / 读取中)为 null,Worker 操作不出现。 */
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
