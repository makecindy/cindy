import { composerSlashInvocationName, leadingSlashInvocation } from '@cindy/maker-shared/composer-palette';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { buildComposerPaletteCacheKey } from './composerPaletteCache';
import { deviceDisplayName } from '@/device-link/deviceName';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { modelNeedsReselection } from './modelReselection';
import { stripTrailingPathSeparators } from '@cindy/maker-shared/path-text';
import { collapseWorktreeDirForGrouping, sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { normalizeProjectOrderPath } from '@cindy/maker-shared/project-order-sync';
import { resolveProjectAliasForSessions, type ProjectAliasDisplayIndex } from '@cindy/maker-shared/project-alias-sync';
import { remoteProjectAlias } from '@cindy/maker-shared/mobile-home';
import {
  DEFAULT_DRAFT_SESSION_TITLE,
  deriveOptimisticSessionTitle,
} from '@cindy/maker-shared/session-title';
import { i18n } from '@/i18n';
import type {
  CreateSessionOptions,
  MobileMakerTransport,
  RemoteDirectoryDrive,
  RemoteDirectoryEntry,
} from '@/device-link/mobileMakerTransport';
import type { DeviceProvidersPayload } from '@/device-link/deviceProvidersCache';
import type { MobileModelOption } from './agentCapabilities';
import { isCindyAutoModelId } from '@cindy/model-providers/provider-identity';
import { effectiveSourceIdForModel, movedCindyAutoSourceId, type ProviderView } from '@cindy/model-providers/registry';
import { reconcileEffortForModel, type ProviderModelRow } from './providerModelSections';
import type { RemoteSession } from './types';
import type { NewSessionAgentKind, NewSessionRuntime, RecentWorkspaceOption } from './newSessionTypes';

export type { NewSessionAgentKind, NewSessionRuntime, RecentWorkspaceOption } from './newSessionTypes';
export type NewSessionWorkspaceKind = 'project' | 'dialogue';

export const NEW_SESSION_AGENT_OPTIONS: readonly { kind: NewSessionAgentKind; label: string }[] = [
  { kind: 'claude-code', label: 'Claude' },
  { kind: 'codex', label: 'Codex' },
  { kind: 'pi', label: 'Pi' },
];

/**
 * 按被控端 runtime 已注册的 agent 集合过滤新建入口(maker:list-available-agents)。
 * `available === null` = 尚未拉到 → fail-open 返回全部(避免异步期间误隐藏合法 agent);
 * 拉到后只保留已注册的 kind —— Pi 二进制缺失时被控端无 pi,过滤掉可防用户建出最终
 * requireAgent 报 not-registered 的会话(codex review P2)。
 */
export function availableNewSessionAgentOptions(
  available: ReadonlySet<NewSessionAgentKind> | null,
): readonly { kind: NewSessionAgentKind; label: string }[] {
  if (!available) return NEW_SESSION_AGENT_OPTIONS;
  const filtered = NEW_SESSION_AGENT_OPTIONS.filter((option) => available.has(option.kind));
  // 防御:被控端异常返回空集时不至于把入口清空到无法创建(至少保留 Claude)。
  return filtered.length > 0 ? filtered : NEW_SESSION_AGENT_OPTIONS.filter((o) => o.kind === 'claude-code');
}

export interface NewSessionDraft {
  agentKind: NewSessionAgentKind;
  workspaceKind: NewSessionWorkspaceKind;
  workingDir: string;
  model: string;
  /**
   * 显式选中的供应商(来源)id。null = 跟随被控端默认路由(对齐桌面:草稿不写本地 prefs 默认,
   * 由被控端 nativeDefaultSourceId 决定)。仅当用户在模型下拉里选了某来源时才非空。
   */
  providerId: string | null;
  effort: string;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  firstMessage: string;
  selectedSkill?: { name: string; invocation: string; context: string } | null;
  extraDirs?: string[];
  /**
   * 远程 Agent:Agent 在哪台电脑运行——同账号另一台电脑的 deviceId,或别人分享给被控电脑的
   * 供应商(`share:<shareId>`)。缺省 / null = 被控电脑自己。只在创建时由选中的远程模型写入
   * (见 applyRemoteAgentPick),模型与来源随之属于那台电脑的目录。
   */
  agentDeviceId?: string | null;
  /**
   * 插件提供的执行引擎(Desktop docs/plans/acp-plugin-bridge.md)：只在提交时由选中的引擎写入
   * (applyPluginEnginePick)，不进持久草稿。存在时任务按 agent_kind = 'acp' 创建，内置的
   * agentKind / model / providerId / Fast 不发；engine 只来自被控电脑的 listPluginEngines。
   */
  pluginEngine?: NewSessionPluginEngine | null;
  /**
   * 提交/失败恢复期间附带的本机自定义路由（含可选的「仅本次任务」强度覆盖）；
   * 不经 buildRemoteCreateSessionOptions 发给 maker:create-session，仅用于校验与返回编辑恢复。
   */
  modelGroup?: NewSessionDraftModelGroup | null;
}

/** 记住的某台被控电脑自定义路由选择（仅路由身份与展示名，不含一次性任务强度覆盖）。 */
export interface NewSessionModelGroupSelection {
  id: string;
  name?: string;
}

/** 提交/失败恢复期间附带在草稿上的自定义路由选择。 */
export interface NewSessionDraftModelGroup extends NewSessionModelGroupSelection {
  effort?: string;
}

/** 新任务选中的插件引擎(已按引擎规则校准：模型、思考深度、权限模式)。 */
export interface NewSessionPluginEngine {
  providerId: string;
  model: string;
  /** '' = 引擎自己决定。 */
  effort: string;
  permissionMode: string;
  /** 远程 / 共享插件引擎所在电脑或分享 id；缺省 / null = 被控电脑本机。 */
  agentDeviceId?: string | null;
}

/** 提交时把选中的插件引擎写进要创建的草稿；没有选插件引擎时清掉残留的插件引擎覆盖。 */
export function applyPluginEnginePick(
  draft: NewSessionDraft,
  pick: NewSessionPluginEngine | null,
): NewSessionDraft {
  if (!pick) {
    if (!draft.pluginEngine) return draft;
    const { pluginEngine: _pluginEngine, agentDeviceId: _agentDeviceId, ...rest } = draft;
    return rest;
  }
  return { ...draft, pluginEngine: pick, agentDeviceId: pick.agentDeviceId ?? null };
}

export async function lookupMobileSkillInvocation(
  maker: Pick<MobileMakerTransport, 'listAgentSkills'>,
  agentKind: NewSessionAgentKind | 'acp',
  workingDir: string,
  name: string,
): Promise<string> {
  const result = await maker.listAgentSkills(agentKind, { ...(workingDir ? { workingDir } : {}) });
  if (!result.success) throw new Error(result.error || 'Skill list unavailable');
  const match = result.skills?.find(item => item.kind === 'agent-skill' && item.name === name && item.enabled !== false);
  return match ? composerSlashInvocationName(match) : name;
}

/** Resolve a menu choice against the final engine when preparing delivery. */
export async function resolveNewSessionSkillDraft(
  draft: NewSessionDraft,
  deviceId: string,
  maker: Pick<MobileMakerTransport, 'listAgentSkills'>,
): Promise<NewSessionDraft> {
  const skill = draft.selectedSkill;
  if (!skill) return draft;
  const token = leadingSlashInvocation(draft.firstMessage);
  if (!token || (token.name !== skill.name && token.name !== skill.invocation)) return draft;
  const workingDir = draft.workspaceKind === 'project' ? draft.workingDir.trim() : '';
  const targetAgentKind = draft.pluginEngine ? ('acp' as const) : draft.agentKind;
  const targetAgentDeviceId = draft.pluginEngine
    ? (draft.pluginEngine.agentDeviceId ?? null)
    : (draft.agentDeviceId ?? null);
  const context = buildComposerPaletteCacheKey(targetAgentDeviceId || deviceId, targetAgentKind, workingDir);
  let invocation = skill.invocation;
  if (context !== skill.context) {
    // The controlled computer's catalog describes only its own engine.
    invocation = skill.name;
    if (!targetAgentDeviceId) {
      invocation = targetAgentKind === 'acp'
        ? await lookupMobileSkillInvocation(maker, targetAgentKind, workingDir, skill.name).catch(() => skill.name)
        : await lookupMobileSkillInvocation(maker, targetAgentKind, workingDir, skill.name);
    }
  }
  return {
    ...draft,
    firstMessage: draft.firstMessage.slice(0, token.start) + '/' + invocation + draft.firstMessage.slice(token.end),
    selectedSkill: { ...skill, context, invocation },
  };
}

/**
 * 新建任务里选中的另一台电脑上的模型(同账号远程供应商或分享来的供应商)。与草稿分开存:
 * 草稿的模型 / 来源一直按被控电脑的目录校准,这份不受那些校准影响,创建时整体覆盖进草稿。
 */
export interface NewSessionRemoteAgentPick {
  deviceId: string;
  agentKind: NewSessionAgentKind;
  model: string;
  providerId: string | null;
  effort: string;
  fastMode: boolean | 'ultrafast';
}

/** 把选中的远程模型落进要创建的草稿;没选时原样返回。 */
export function applyRemoteAgentPick(
  draft: NewSessionDraft,
  pick: NewSessionRemoteAgentPick | null,
): NewSessionDraft {
  if (!pick) return draft;
  const { pluginEngine: _pluginEngine, ...base } = draft;
  return {
    ...base,
    agentKind: pick.agentKind,
    model: pick.model,
    providerId: pick.providerId,
    effort: pick.effort,
    fastMode: pick.fastMode,
    agentDeviceId: pick.deviceId,
  };
}

export interface CreateSessionResult {
  sessionId: string;
  session?: RemoteSession;
  agentKind?: string;
  workDir?: string;
  capabilities?: unknown;
  usedProjectContext?: boolean;
}

/** Ordinary local non-collaborative dialogues can persist before lazy first-send startup. */
export function shouldDeferDialogueRuntimeStart(
  draft: Pick<NewSessionDraft, 'workspaceKind' | 'agentDeviceId' | 'pluginEngine'>,
  options?: { hasPrecreatedWorktree?: boolean; hasOrcaEnable?: boolean },
): boolean {
  return draft.workspaceKind === 'dialogue'
    && !draft.agentDeviceId
    && !draft.pluginEngine
    && !options?.hasPrecreatedWorktree
    && !options?.hasOrcaEnable;
}

export interface NewSessionDeviceOption {
  deviceId: string;
  name: string;
}

export const BUILTIN_AGENT_PERMISSION_MODES: Record<NewSessionAgentKind, readonly string[]> = {
  'claude-code': ['ask', 'acceptEdits', 'auto', 'bypassPermissions'],
  codex: ['ask', 'auto', 'bypassPermissions'],
  pi: ['ask', 'auto', 'bypassPermissions'],
};

/** 将跨引擎统一的权限选择解析为指定内置 Agent 支持的权限档（ask <-> default，不支持时安全回落）。 */
export function resolvePermissionModeForNewSessionAgent(
  agentKind: NewSessionAgentKind,
  preferred: string | null | undefined,
  supportedIds?: readonly string[],
): string {
  const options = supportedIds && supportedIds.length > 0
    ? supportedIds
    : BUILTIN_AGENT_PERMISSION_MODES[agentKind];
  return resolvePermissionModeForOptions(preferred, options, 'ask');
}

export interface NewSessionStoredPreferences {
  agentKind: NewSessionAgentKind | null;
  device: NewSessionDeviceOption | null;
  /** 上次显式选择的项目/对话模式；null 表示尚未选择，沿用入口默认。 */
  workspaceKind: NewSessionWorkspaceKind | null;
  /**
   * 跨内置 Harness / 插件引擎统一的最近一次新建任务权限选择；
   * 切换任意内置引擎或插件引擎时优先沿用它，不支持时按目标引擎安全回落。
   */
  lastPermissionMode?: string | null;
  /**
   * 每个 agent 上次在新建页显式选过的权限档(对齐桌面 lastByVendor 的权限记忆语义);
   * 没选过 = 缺失,回落该 agent 的安全种子默认。'plan' 不入记忆(计划模式是独立开关)。
   */
  permissionModeByAgent: Partial<Record<NewSessionAgentKind, string>>;
  /**
   * 每台被控电脑上次在新建页**显式选择**的项目目录(deviceId → 绝对路径,#4103)。
   * 只在用户点选最近项目 / 在目录浏览器里确认时写入;自动取最近项目首项不算显式选择。
   * 按设备归属,避免把一台电脑的路径套到另一台;没有记忆的设备沿用最近项目默认逻辑。
   */
  workingDirByDevice: Record<string, string>;
  /**
   * 每台被控电脑上次在新建页显式选择的工作区模式(deviceId → 'project' | 'dialogue')。
   * 按账号与设备保存，切换电脑时按目标电脑自己的记忆恢复项目或对话。
   */
  workspaceKindByDevice: Record<string, NewSessionWorkspaceKind>;
  /**
   * 每台被控电脑上、每个 agent 上次在新建页显式选的另一台电脑或分享来的模型
   * (被控电脑 deviceId → agent → 选择)。选回被控电脑自己的模型即清掉;打开新建页时恢复,
   * 那台电脑 / 那个分享此刻用不了时回到被控电脑的默认。与 workingDirByDevice 同样按账号存。
   */
  remoteAgentByDevice: Record<string, Partial<Record<NewSessionAgentKind, NewSessionRemoteAgentPick>>>;
  /**
   * 每台被控电脑上次在新建页显式选中的插件引擎（本机、同账号远程或分享）；
   * 选回内置模型或模型组时清掉。按账号保存，与 remoteAgentByDevice 同口径。
   */
  pluginEngineByDevice?: Record<string, import('./pluginEngines').MobilePluginEngineSelection>;
  /**
   * 每台被控电脑上次成功提交/选择的内置运行配置（用于长时间离线时兜底，不取代在线目录校验）。
   */
  runtimeByDevice?: Record<string, NewSessionRuntime & { fastMode?: boolean | 'ultrafast' }>;
  /**
   * 每台被控电脑上次在新建页选中的本机自定义路由（不含一次性任务强度覆盖）；
   * 选回内置模型、远程模型或插件引擎时清掉。按账号保存，并与支持同步的主机默认双向对齐。
   */
  modelGroupByDevice?: Record<string, NewSessionModelGroupSelection>;
}

export interface NewSessionDraftSummary {
  agentLabel: string;
  canCreate: boolean;
  runtimeLabel: string;
  scopeLabel: string;
  validationMessage: string | null;
  workspaceLabel: string;
}

export interface NewSessionCreatePreview {
  title: string;
  subtitle: string;
  details: string[];
}

export interface NewSessionDraftContentState {
  attachmentCount?: number;
  failedAttachmentName?: string;
}

export function serializeNewSessionDeviceOptions(
  options: readonly NewSessionDeviceOption[],
): string {
  return JSON.stringify(normalizeNewSessionDeviceOptions(options));
}

export function parseNewSessionDeviceOptions(
  value: unknown,
  fallback?: NewSessionDeviceOption | null,
): NewSessionDeviceOption[] {
  return normalizeNewSessionDeviceOptions([
    ...readNewSessionDeviceOptionsParam(value),
    ...(fallback ? [fallback] : []),
  ]);
}

export function normalizeNewSessionAgentKind(value: unknown): NewSessionAgentKind | null {
  return value === 'claude-code' || value === 'codex' || value === 'pi' ? value : null;
}

export function pickNewSessionDefaultDevice(input: {
  deviceOptions: readonly NewSessionDeviceOption[];
  preferredDeviceId?: string | null;
  routeDevice?: NewSessionDeviceOption | null;
  routeDeviceExplicit: boolean;
}): NewSessionDeviceOption | null {
  const preferred = input.preferredDeviceId
    ? input.deviceOptions.find((option) => option.deviceId === input.preferredDeviceId) ?? null
    : null;
  if (!input.routeDeviceExplicit && preferred) return preferred;
  if (input.routeDevice) return input.routeDevice;
  return preferred ?? input.deviceOptions[0] ?? null;
}

export const DEFAULT_NEW_SESSION_DRAFT: NewSessionDraft = {
  agentKind: 'claude-code',
  workspaceKind: 'project',
  workingDir: '',
  // 不写死模型:由被控电脑的新建任务默认 / 目录落定(见 isNewSessionRuntimePending),
  // 都拿不到时留空让用户自己选,不替用户挑一个电脑上未必可用的模型。
  model: '',
  providerId: null,
  effort: 'medium',
  // Claude 保留 Auto-review 种子默认；用户上次在新建页选过的档走
  // newSessionPreferenceStore 的 per-agent 记忆恢复。
  permissionMode: 'auto',
  fastMode: false,
  firstMessage: '',
};

/** 新建交互式会话的权限种子默认；三个 agent 都保留 Auto-review。 */
export function defaultPermissionModeForNewSessionAgent(_agentKind: NewSessionAgentKind): string {
  return 'auto';
}

export function withAgentDefaults(
  draft: NewSessionDraft,
  agentKind: NewSessionAgentKind,
): NewSessionDraft {
  if (draft.agentKind === agentKind) return draft;
  return {
    ...draft,
    agentKind,
    model: '',
    permissionMode: defaultPermissionModeForNewSessionAgent(agentKind),
    // 换 agent → 来源选择作废(各 agent 的供应商集不同),回到默认路由由被控端定。
    providerId: null,
    fastMode: agentKind === 'claude-code' ? false : draft.fastMode,
  };
}

export function validateNewSessionDraft(
  draft: NewSessionDraft,
  content: NewSessionDraftContentState = {},
): string | null {
  if (draft.workspaceKind === 'project' && !draft.workingDir.trim()) {
    return i18n.t('session.new.enterProjectPath');
  }
  if (!(draft.modelGroup?.id?.trim() || draft.pluginEngine?.model?.trim() || draft.model.trim())) {
    return i18n.t('session.new.enterModel');
  }
  if (content.failedAttachmentName !== undefined) {
    return i18n.t('composer.attachments.retryUpload', { name: content.failedAttachmentName });
  }
  if (!hasFirstMessagePayload(draft, content)) return i18n.t('session.new.enterFirstMessageOrAttachment');
  return null;
}

/**
 * 校验失败是否**仅**缺正文/附件(项目路径与模型均已通过)。
 * 语音听写中「点创建 = 停录并用转写创建」的豁免判定:只有这一类失败会被
 * 最终转写补上,才允许放行。结构化判定,与 validateNewSessionDraft 同模块
 * 同顺序维护——不要在调用方比对本地化文案(locale 异步恢复时 memo 住的
 * 旧语言文案与新 t() 输出不等,豁免会静默失效)。
 */
export function isNewSessionDraftMissingPayloadOnly(
  draft: NewSessionDraft,
  content: NewSessionDraftContentState = {},
): boolean {
  if (draft.workspaceKind === 'project' && !draft.workingDir.trim()) return false;
  if (!(draft.modelGroup?.id?.trim() || draft.pluginEngine?.model?.trim() || draft.model.trim())) return false;
  return !hasFirstMessagePayload(draft, content);
}

export function summarizeNewSessionDraft(
  draft: NewSessionDraft,
  content: NewSessionDraftContentState = {},
): NewSessionDraftSummary {
  const validationMessage = validateNewSessionDraft(draft, content);
  const agentLabel = draft.pluginEngine
    ? i18n.t('models.pluginEngines.genericName')
    : draft.agentKind === 'codex' ? 'Codex' : draft.agentKind === 'pi' ? 'Pi' : 'Claude';
  const rawModel = draft.modelGroup?.id?.trim()
    ? (draft.modelGroup.name?.trim() || draft.modelGroup.id.trim())
    : draft.pluginEngine ? draft.pluginEngine.model.trim() : draft.model.trim();
  const model = !draft.modelGroup?.id?.trim() && draft.pluginEngine && rawModel === 'default'
    ? i18n.t('models.pluginEngines.defaultModel')
    : rawModel || i18n.t('session.new.noModelSelected');
  const effort = (draft.modelGroup?.id?.trim()
    ? (draft.modelGroup.effort ?? '')
    : draft.pluginEngine ? (draft.pluginEngine.effort ?? '') : draft.effort).trim();
  const fastLabel = draft.modelGroup?.id?.trim() || draft.pluginEngine
    ? null
    : draft.fastMode === 'ultrafast'
      ? i18n.t('models.options.speed.ultrafast')
      : draft.fastMode ? 'Fast' : null;
  const workspaceLabel = draft.workspaceKind === 'dialogue'
    ? i18n.t('session.new.workspaceDialogue')
    : i18n.t('session.new.workspaceProject');
  const trimmedWorkingDir = draft.workingDir.trim();
  const extraDirs = normalizeExtraDirs(draft.extraDirs);
  return {
    agentLabel,
    canCreate: validationMessage === null,
    runtimeLabel: [agentLabel, model, effort || null, fastLabel].filter(Boolean).join(' · '),
    scopeLabel: draft.workspaceKind === 'dialogue'
      ? i18n.t('session.new.assignedDialogueDir')
      : trimmedWorkingDir
        ? [projectTitle(trimmedWorkingDir), extraDirs.length > 0 ? i18n.t('session.new.extraDirsSuffix', { num: extraDirs.length }) : null].filter(Boolean).join(' · ')
        : i18n.t('session.new.noProjectPath'),
    validationMessage,
    workspaceLabel,
  };
}

export function buildNewSessionCreatePreview(
  draft: NewSessionDraft,
  deviceName: string,
  content: NewSessionDraftContentState = {},
): NewSessionCreatePreview {
  const summary = summarizeNewSessionDraft(draft, content);
  const message = draft.firstMessage.trim();
  const attachmentCount = normalizeAttachmentCount(content.attachmentCount);
  const target = draft.workspaceKind === 'dialogue'
    ? i18n.t('session.new.dialogueWorkspace')
    : draft.workingDir.trim() || i18n.t('session.new.noProjectPath');
  const details = [
    i18n.t('session.new.previewDevice', { name: deviceName || i18n.t('session.new.unknownDevice') }),
    i18n.t('session.new.previewLocation', { target }),
    i18n.t('session.new.previewRuntime', { runtime: summary.runtimeLabel }),
    message
      ? i18n.t('session.new.previewFirstMessage', { preview: clipPreview(message, 64) })
      : attachmentCount > 0
        ? i18n.t('session.new.previewFirstAttachmentOnly')
        : i18n.t('session.new.previewFirstEmpty'),
    ...(attachmentCount > 0 ? [i18n.t('session.new.previewAttachments', { num: attachmentCount })] : []),
  ];
  return {
    title: summary.canCreate ? i18n.t('session.new.previewReadyTitle') : i18n.t('session.new.previewNotReadyTitle'),
    subtitle: summary.validationMessage ?? i18n.t('session.new.previewReadySubtitle'),
    details,
  };
}

export function parseExtraDirsInput(value: string): string[] {
  return normalizeExtraDirs(value.split(/[\n,]/));
}

/** 移动端项目目录浏览默认隐藏点号目录，用户显式开启后才完整展示。 */
export function filterRemoteDirectoryEntries(
  entries: readonly RemoteDirectoryEntry[],
  showHiddenDirectories: boolean,
): readonly RemoteDirectoryEntry[] {
  if (showHiddenDirectories) return entries;
  return entries.filter((entry) => !entry.name.startsWith('.'));
}

/**
 * 远端目录浏览的盘符切换项(Windows 被控端 fs:list-dir 的可选 `drives`)。旧被控端缺省、
 * 字段畸形或只有一个盘时返回空数组——没有可切换的目标就不显示盘符切换。
 */
export function normalizeRemoteDirectoryDrives(value: unknown): RemoteDirectoryDrive[] {
  if (!Array.isArray(value)) return [];
  const drives: RemoteDirectoryDrive[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { name, path, current } = item as Record<string, unknown>;
    if (typeof path !== 'string' || !path || seen.has(path)) continue;
    seen.add(path);
    drives.push({ name: typeof name === 'string' && name ? name : path, path, current: current === true });
  }
  return drives.length > 1 ? drives : [];
}

/** 目录请求是否仍属于当前被控电脑;切电脑后旧请求即使序号未变也不能写回。 */
export function isCurrentRemoteBrowseRequest(
  request: { seq: number; deviceId: string },
  current: { seq: number; deviceId: string },
): boolean {
  return Boolean(request.deviceId)
    && request.deviceId === current.deviceId
    && request.seq === current.seq;
}

/** 首次盘符枚举超时后,最多再拉几次当前目录;超过即停,避免空转。 */
const REMOTE_BROWSE_DRIVE_RETRY_LIMIT = 3;

export function shouldRetryRemoteBrowseDrives(drivesPending: unknown, attempt: number): boolean {
  return drivesPending === true && attempt >= 0 && attempt < REMOTE_BROWSE_DRIVE_RETRY_LIMIT;
}

export function buildRecentWorkspaceOptions(
  sessions: readonly RemoteSession[],
  deviceId?: string,
  limit = 6,
  projectAliases?: ProjectAliasDisplayIndex,
): RecentWorkspaceOption[] {
  const byPath = new Map<string, RecentWorkspaceOption>();
  const membersByPath = new Map<string, RemoteSession[]>();
  for (const session of sessions) {
    if (deviceId && session.deviceLinkDeviceId && session.deviceLinkDeviceId !== deviceId) continue;
    if (session.status === 'deleted') continue;
    if (session.workspaceKind !== 'project') continue;
    if (session.orcaRole === 'worker') continue;
    const rawWorkingDir = sessionProjectDirectory(session)?.trim();
    // A teammate's project is reached from the teammate, not offered for new tasks.
    if (!rawWorkingDir || isTeammateProjectPath(rawWorkingDir)) continue;
    const workingDir = collapseWorktreeDirForGrouping(rawWorkingDir);
    // Match home project grouping; keep the original path for display and remote actions.
    const pathKey = normalizeProjectOrderPath(workingDir);
    const members = membersByPath.get(pathKey) ?? [];
    members.push(session);
    membersByPath.set(pathKey, members);
    const lastActivityAt = getSessionListActivityAt(session) ?? session.createdAt;
    const current = byPath.get(pathKey);
    if (!current) {
      byPath.set(pathKey, {
        workingDir,
        title: projectTitle(workingDir),
        sessionCount: 1,
        lastActivityAt,
      });
      continue;
    }
    current.sessionCount += 1;
    if (lastActivityAt.localeCompare(current.lastActivityAt) > 0) {
      current.lastActivityAt = lastActivityAt;
    }
  }

  for (const [key, workspace] of byPath) {
    workspace.title = resolveProjectAliasForSessions(membersByPath.get(key) ?? [], projectAliases, deviceId)
      ?? workspace.title;
  }
  return [...byPath.values()]
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.workingDir.localeCompare(b.workingDir))
    .slice(0, Math.max(0, limit));
}

/** 被控端登记的项目行(`local-db:recent-workdirs:list` 的返回元素)。 */
export interface RegisteredProjectRow {
  path: string;
  lastUsedAt: string;
}

/**
 * 新建页的项目候选 = 会话推导的最近项目 + 被控端登记的项目目录(按项目目录去重)。
 *
 * 手机归档任务时把该任务移出本地会话,项目下的任务全部归档后,只从会话推导的清单里
 * 就没有这个项目了,新建页选不到它(#13362)。被控端登记的项目目录与任务归档无关,
 * 合并后这个项目仍能被选中新建任务。
 *
 * 会话列表还没到时(冷启动只有旧快照)用 `cached` 顶上:上游口径是「没有活的会话行
 * 才用缓存」,登记目录到了不等于缓存里的项目就该消失。
 *
 * 完整清单不受快捷项的条数上限约束(快捷选择由调用方另取前几条)。
 */
export function buildNewSessionProjectOptions(input: {
  sessions: readonly RemoteSession[];
  deviceId?: string;
  projectAliases?: ProjectAliasDisplayIndex;
  registered?: readonly RegisteredProjectRow[];
  /** 冷启动缓存里的最近项目(上一次打开新建页时的快照)。 */
  cached?: readonly RecentWorkspaceOption[];
}): RecentWorkspaceOption[] {
  const sessionOptions = buildRecentWorkspaceOptions(
    input.sessions,
    input.deviceId,
    Number.POSITIVE_INFINITY,
    input.projectAliases,
  );
  const byPath = new Map<string, RecentWorkspaceOption>();
  for (const option of sessionOptions) {
    byPath.set(normalizeProjectOrderPath(option.workingDir), { ...option });
  }
  for (const row of input.registered ?? []) {
    const path = row.path?.trim();
    if (!path) continue;
    // 与上面会话推导那条路同一个谓词:队友工作区只从队友进入,不进项目选择器。
    if (isTeammateProjectPath(path)) continue;
    const lastActivityAt = typeof row.lastUsedAt === 'string' ? row.lastUsedAt : '';
    const key = normalizeProjectOrderPath(path);
    const current = byPath.get(key);
    if (current) {
      // 同一个项目目录:保留会话侧的标题与任务数,只把更近的活跃时间补上。
      if (lastActivityAt > current.lastActivityAt) current.lastActivityAt = lastActivityAt;
      continue;
    }
    byPath.set(key, {
      workingDir: path,
      // 登记项目也可能被改过名:按「当前电脑 + 项目目录」取别名,取不到才用目录名,
      // 免得归档掉最后一个任务后新建页显示原始目录名、和首页对不上。
      title: remoteProjectAlias(input.projectAliases, input.deviceId, path) ?? projectTitle(path),
      sessionCount: 0,
      lastActivityAt,
    });
  }
  // 会话列表还没到时(冷启动只有旧快照),冷启动缓存里的项目继续留着:上游口径是
  // 「没有活的会话行才用缓存」,登记目录先到不等于缓存里的项目就该消失。
  if (!sessionOptions.length) {
    for (const option of input.cached ?? []) {
      const key = normalizeProjectOrderPath(option.workingDir);
      if (byPath.has(key)) continue;
      byPath.set(key, { ...option });
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.workingDir.localeCompare(b.workingDir));
}

type NewSessionDefaultModel = {
  id: string;
  efforts: readonly string[];
  defaultEffort: string | null;
  newSessionDefault?: readonly ('claude-code' | 'codex' | 'pi')[];
};

function isNewSessionDefaultForAgent(
  model: NewSessionDefaultModel,
  agentKind: NewSessionAgentKind,
): boolean {
  return model.newSessionDefault?.includes(agentKind) === true;
}

function pickRegionalNewSessionDefault<T extends NewSessionDefaultModel>(
  models: readonly T[],
  agentKind: NewSessionAgentKind,
): T | undefined {
  return models.find((model) => isNewSessionDefaultForAgent(model, agentKind));
}

/**
 * 校验 draft 里的来源(providerId)对当前 model 是否仍然有效:
 * - providerId 为空 → null(默认路由);
 * - catalogReady=false(目录未就绪,providers 仍在拉取)→ 无法校验,信任既有绑定 ——
 *   同设备最近会话的来源是当时最强的证据,被控端是最终路由真相;此处清空反而会把
 *   绑定丢掉(#1898);
 * - catalogReady=true(目录已就绪,哪怕为空)→ 必须仍存在 (provider, model) 匹配行,
 *   否则清空回默认路由 —— provider 被删/断开/模型下架后,继续带着失效来源会让创建
 *   或首条消息直接失败(Greptile/Copilot review P1:空清单与"加载中"必须区分)。
 *
 * 同时服务两个场景:自动默认继承最近会话来源时的校验,与目录就绪后的来源终检
 * (codex review P1:加载期信任的来源,就绪后必须复核)。
 */
export function validateModelProviderId(
  modelRows: readonly ProviderModelRow[],
  providerId: string | null | undefined,
  modelId: string,
  catalogReady: boolean,
): string | null {
  if (!providerId) return null;
  if (!catalogReady) return providerId;
  const stillOffered = modelRows.some(
    (row) => row.provider.id === providerId && row.model.id === modelId,
  );
  return stillOffered ? providerId : null;
}

/**
 * 联合解析 (model, providerId)(codex review P1:provider 失效时 model 必须一起回退——
 * 只清 provider 保留裸模型 id 会回落默认网关,正是 #1898 的 400 Invalid model name):
 *   1) 来源仍有效(或本来就走默认路由)→ 原样保留;
 *   2) 失效但仍有其他已连接来源提供该模型 → 顶替为该来源(模型照用);
 *   3) 没有任何来源提供该模型 → 落目录首项(连同其 provider);
 *   4) 目录为空 → 模型留空 + 默认路由,由用户自己选;
 * catalogReady=false 时不评判,维持信任语义(见 validateModelProviderId)。
 * 自动默认可以推荐替代来源；已有草稿的终检必须 preserveExplicitProvider，
 * 来源不可用时保留选择，由提交入口要求用户重选，不能按同名模型替换账号。
 */
export function resolveRecentModelAndProvider(
  modelRows: readonly ProviderModelRow[],
  recent: { model: string; providerId: string | null },
  agentKind: NewSessionAgentKind,
  catalogReady: boolean,
  providers: readonly ProviderView[],
  visibilityOverrides?: Record<string, boolean> | null,
  options: { preserveExplicitProvider?: boolean } = {},
): { model: string; providerId: string | null } {
  if (!catalogReady || modelNeedsReselection(visibilityOverrides, agentKind, recent.model, recent.providerId)) {
    return { model: recent.model, providerId: recent.providerId };
  }
  // 先处理组 Auto：Pi 的 null 来源就是 Cindy AI，不能先落到通用同名来源回退。
  // 身份取完整目录；目标限定可见模型行，旧来源仍列着模型但停用/断连时不算搬迁。
  if (isCindyAutoModelId(recent.model)) {
    const remembered = recent.providerId ?? (agentKind === 'pi' ? 'xd' : null);
    const relocationProviders = providers.filter((provider) =>
      provider.id === remembered || validateModelProviderId(modelRows, provider.id, recent.model, true),
    );
    const relocated = movedCindyAutoSourceId(relocationProviders, { agent: agentKind, ...recent });
    if (relocated) return { model: recent.model, providerId: relocated };
  }
  // providerId 为 null 分两种:①该会话本来就走被控端默认路由(合法来源);
  // ②历史版本遗留的「自定义供应商模型 + providerId=NULL」坏数据(#1898 典型
  // 现场)——目录就绪且 modelRows 存在同名模型行时补全为该行 provider,让自动
  // 默认自愈旧数据,不再产出「裸 model + 默认网关」的必 400 组合(copilot P2);
  // 无同名行(真内置默认模型)保持 null。
  if (!recent.providerId) {
    // 同名模型行的提供者集合:空 → 无该模型行(真内置默认)保持 null;
    // 唯一提供者 → 无歧义自愈(#1898 坏数据现场);多提供者 → 不能取目录首行——
    // 实际默认来源由被控端按 agent 解析(effectiveSourceIdForModel,Claude Code
    // 优先 XD,即使 Anthropic 排在目录前面),取首行会把默认路由固化成别的供应商,
    // 改变凭证/计费/Fast 语义(codex review P2:保留 null 草稿的默认来源语义)。
    // 多来源时按同一默认来源解析函数选来源,解析不到 → 保留 null 默认路由。
    const offerings = modelRows.filter((row) => row.model.id === recent.model);
    if (offerings.length === 1) return { model: recent.model, providerId: offerings[0].provider.id };
    if (offerings.length > 1) {
      const defaultSourceId = effectiveSourceIdForModel(
        offerings.map((row) => row.provider),
        null,
        recent.model,
        agentKind,
      );
      if (defaultSourceId) return { model: recent.model, providerId: defaultSourceId };
    }
    return { model: recent.model, providerId: null };
  }
  const valid = validateModelProviderId(modelRows, recent.providerId, recent.model, true);
  if (valid) return { model: recent.model, providerId: valid };
  if (options.preserveExplicitProvider) return recent;
  // 显式来源失效的替代选择:与 null 分支同口径(codex review P2:按 Agent 默认
  // 规则选择失效来源的替代项)——同名模型多来源时**不得取目录首行**(目录顺序
  // ≠ Agent 原生默认顺序,如 Codex 候选 [custom, xd] 会被首行绑定到 custom,
  // 而 effectiveSourceIdForModel 与模型面板高亮都选 xd,会悄然改用另一套凭证/
  // 计费/Fast 语义)。单来源 → 无歧义顶替;多来源 → 按 agent 默认解析,解析不到
  // → 落目录首项(整体回退)。
  const offerings = modelRows.filter((row) => row.model.id === recent.model);
  if (offerings.length === 1) return { model: recent.model, providerId: offerings[0].provider.id };
  if (offerings.length > 1) {
    const defaultSourceId = effectiveSourceIdForModel(
      offerings.map((row) => row.provider),
      null,
      recent.model,
      agentKind,
    );
    if (defaultSourceId) return { model: recent.model, providerId: defaultSourceId };
  }
  const top = modelRows[0];
  if (top) return { model: top.model.id, providerId: top.provider.id };
  return { model: '', providerId: null };
}

/**
 * 提交终检不得产出空模型:目录里已没有所选模型、也没有可顶替的行时,
 * resolveRecentModelAndProvider 会回退为空;电脑端拒收空模型,此时中止创建让用户重选。
 * 提交路径(创建前终检 / 鉴权后重验)统一经此判断。
 */
export function assertSubmitModelResolved(resolved: { model: string }, selectedModel: string): void {
  if (resolved.model.trim()) return;
  throw new Error(i18n.t('session.common.modelUnavailableReselect', { model: selectedModel }));
}

/** 提交守卫的完整快照：身份目录与可见行必须来自同一次响应。 */
export type SubmitGuardCatalog = {
  rows: readonly ProviderModelRow[];
  providers: readonly ProviderView[];
  catalogKnown: boolean;
  genAt: number;
  visibilityOverrides?: Record<string, boolean>;
};

/**
 * 提交终检的目录取信(代际安全版,独立 review P1-1):**唯一数据源 = 设备缓存 + 代际**,
 * 不再读渲染期 rows——catalogReadyRef 是渲染期镜像,外部驱逐后要等下一渲染才失效,
 * 渲染 rows 在该窗口内不可信(㉛ 分支此前因此被绕过)。缓存写入受代际门控
 * (fetch 完成时代际已变则不回写),故缓存内容恒为「当前代最新一次完成的快照」,
 * 缓存命中即当前代已确认目录(含 loaded-but-empty)。判定:
 * - 缓存命中 → 采信(不 fetch,零额外往返);
 * - 未命中 + 从未驱逐(gen=0,冷启动)→ 「一无所知」→ 信任(不加延迟,原语义);
 * - 未命中 + 曾驱逐(gen>0,重拉窗口)→ await 在途重拉(缓存层 inflight 去重,join);
 *   await **前后各核对一次代际**——期间换代则弃用旧 promise 返回值、join 新代
 *   (循环 ≤3,防代际持续抖动死循环);重拉失败且代际稳定 → 未知 → 信任(fail-open)。
 */
export async function resolveSubmitGuardCatalog(args: {
  /** 普通创建保留用户选择，由后台建链后的权威目录终检；Goal 不适用。 */
  deferRefreshToCreation?: boolean;
  /** 设备缓存读取(驱逐即清空;写入受代际门控)。 */
  cached: () => DeviceProvidersPayload | undefined;
  /** 当前设备缓存代际(驱逐 +1;0 = 从未驱逐)。 */
  gen: () => number;
  /** 拉取器(缓存层 inflight 去重)。 */
  fetch: () => Promise<DeviceProvidersPayload>;
  /** 把 payload 重建为守卫 rows(含 keepSelected 豁免)。 */
  buildRows: (payload: DeviceProvidersPayload) => readonly ProviderModelRow[];
}): Promise<SubmitGuardCatalog> {
  const { cached, gen, fetch, buildRows } = args;
  if (args.deferRefreshToCreation) {
    // 旧缓存可能缺少刚连接的来源，不能先把用户选择回退、再让 fresh 校验这个回退值。
    return { rows: [], providers: [], catalogKnown: false, genAt: gen() };
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const genAt = gen();
    const hit = cached();
    if (hit) {
      // 缓存命中也要与新鲜响应 revalidate(codex review P1):缓存仍含 provider A,
      // 但工作站已换成 B 时(confirmAgentUnauthenticated 现拉过 fresh 却不回写缓存),
      // 直接采信缓存会向已移除的来源发创建 → 失败。join 一次拉取(缓存层 inflight
      // 去重,不重复发请求):成功 → 用新目录(同时缓存层回写);失败 → 回退缓存命中
      // (历史知识优于未知,保持 fail-open 语义)。
      try {
        const fresh = await fetch();
        if (gen() !== genAt) continue; // 拉取期间换代 → join 新代
        return { rows: buildRows(fresh), providers: fresh.providers, catalogKnown: true, genAt,
          ...(fresh.modelVisibilityOverrides ? { visibilityOverrides: fresh.modelVisibilityOverrides } : {}),
        };
      } catch {
        if (gen() !== genAt) continue;
        return { rows: buildRows(hit), providers: hit.providers, catalogKnown: true, genAt,
          ...(hit.modelVisibilityOverrides ? { visibilityOverrides: hit.modelVisibilityOverrides } : {}),
        };
      }
    }
    if (genAt === 0) {
      // 冷启动:首轮拉取可能在途——join 它(缓存层 inflight 去重,不重复发请求),
      // 成功按新目录校验,避免带着已失效的最近会话绑定提交(Codex review P2:
      // 目录就绪后的终检 effect 来不及纠正提交);首轮拉取失败 → 未知 → 信任
      // (原 fail-open 语义)。
      try {
        const fresh = await fetch();
        if (gen() !== genAt) continue; // 拉取期间换代 → join 新代
        return { rows: buildRows(fresh), providers: fresh.providers, catalogKnown: true, genAt,
          ...(fresh.modelVisibilityOverrides ? { visibilityOverrides: fresh.modelVisibilityOverrides } : {}),
        };
      } catch {
        if (gen() !== genAt) continue;
        return { rows: [], providers: [], catalogKnown: false, genAt };
      }
    }
    try {
      const fresh = await fetch();
      // await 期间换代 → 旧 promise 返回值已过期(缓存层只拒绝回写、仍 resolve),
      // 弃用并 join 新代(下一轮循环重读缓存/新 inflight)。
      if (gen() !== genAt) continue;
      return { rows: buildRows(fresh), providers: fresh.providers, catalogKnown: true, genAt,
          ...(fresh.modelVisibilityOverrides ? { visibilityOverrides: fresh.modelVisibilityOverrides } : {}),
        };
    } catch {
      if (gen() !== genAt) continue;
      return { rows: [], providers: [], catalogKnown: false, genAt };
    }
  }
  return { rows: [], providers: [], catalogKnown: false, genAt: gen() };
}

/**
 * 设备切换时的预创建 worktree 补偿(独立 review P1-3):**不得在远端目录已产生后
 * 只删账本**——forgetPendingPrecreatedWorktree 会删掉唯一 ledger 行,而远端目录
 * 还在,恢复器从此找不到它 → 永久孤儿。分阶段:
 * - phase='precreated'(远端目录已产生):先 discardPrecreated 获**严格 ACK**
 *   (parseAck 返回 { discarded: true }),ACK 后才 forget + release;ACK 失败 /
 *   未知 / discard 抛错 → **保留 ledger**(留给 recovery 对账回收)。注意 retained
 *   分支本身不调 release——调用方的外层 finally 会兜底释放内存持有(volatile
 *   镜像只挡本进程重复造孤儿,不冒充跨进程保证)。
 * - phase='reserved'(仅账本,无远端副作用):直接 forget 安全。
 * 返回 'discarded' = 远端与账本均已清理;'retained' = 账本保留待 recovery。
 * deps 注入(含 parseAck)便于 node 单测覆盖各阶段时序。
 */
/**
 * started 落账后的设备切换处置(独立 review round-23 Spec P1-1/P1-2):
 * 设备已切换 → 尝试把账本 durable 降级回 precreated(可回收阶段):
 * - 降级成功 → 返回 'downgraded'(调用方 return,recovery 可回收);
 * - 降级失败(读/写异常或返回 false)→ **恢复 volatile 回 started** 后返回
 *   'commit'——register 在首个 await 前已同步把 volatile 升为 precreated,若不
 *   恢复,recovery 会读到可 discard 的 precreated,对「createSession 结果未知」
 *   的会话做 destructive discard,绕过「started 绝不回收未知创建」不变量。
 *   调用方收到 'commit' 后必须重跑有界 guard(降级 await 窗口可能换代)再零
 *   await 应用 + createSession。
 * deps 注入便于 deferred 行为测试。
 */
export async function resolveStartedDowngradeOrCommit(args: {
  downgrade: () => Promise<boolean>;
  restoreStarted: () => Promise<unknown>;
}): Promise<'downgraded' | 'commit'> {
  const downgraded = await args.downgrade().catch(() => false);
  if (downgraded) return 'downgraded';
  await args.restoreStarted().catch(() => undefined);
  return 'commit';
}

export async function compensatePrecreatedWorktree(args: {
  sessionId: string;
  recoveryKey: string;
  createdAt: number;
  phase: 'reserved' | 'precreated';
  /** 远端 discard(被控端 worktree:discard-precreated)。 */
  discard: () => Promise<unknown>;
  /** 严格 ACK 解析(parseDiscardPrecreatedAck 同款口径,注入避免拉 React 依赖)。 */
  parseAck: (value: unknown) => { discarded: true } | null;
  forget: () => Promise<void>;
  release: (() => void) | null;
}): Promise<'discarded' | 'retained'> {
  if (args.phase === 'precreated') {
    try {
      if (!args.parseAck(await args.discard())) return 'retained';
      await args.forget();
      args.release?.();
      return 'discarded';
    } catch {
      return 'retained';
    }
  }
  await args.forget();
  args.release?.();
  return 'discarded';
}

/**
 * 联合回退后的 effort 校准:回退改变了 (model, providerId) 时,用新组合精确匹配行
 * reconcile 既有档位,旧档位不受新模型支持时降到其默认档(codex review P2:回退模型
 * 时同步校准 effort)。组合未变化时调用方不应调用本函数(原样保留即可)。
 * 配套约定:组合变化时调用方还应把 fastMode 保守置 false(fast 能力 per-(provider,
 * model, agent),新组合是否支持无法本地判定,关闭最安全,用户可手动重开)。
 */
export function reconcileEffortAfterFallback(
  modelRows: readonly ProviderModelRow[],
  next: { model: string; providerId: string | null },
  baseEffort: string,
): string {
  const sectionModel = findSectionModelRow(modelRows, next.model, next.providerId)?.model;
  // 无匹配行 = 目录为空/loaded-but-empty,模型已回退为空:旧模型的档位
  // 对之后选的模型无效——省略 effort(创建时省略该字段,由被控端取默认),不得沿用
  // (Codex review P2:沿用会向不支持该档位的模型发送非法 effort)。
  return sectionModel ? reconcileEffortForModel(sectionModel, baseEffort) : '';
}

/**
 * 按 (providerId, modelId) 精确找 row;providerId 为空或无精确匹配时退回 modelId 首匹配。
 * 同一 modelId 可被多个 provider 提供(各自 effort 档位表可能不同)——reconcile effort
 * 必须用最终选中来源的那一行,否则会被错误降档/升档(Copilot review)。
 */
function findSectionModelRow(
  modelRows: readonly ProviderModelRow[],
  modelId: string,
  providerId: string | null,
): ProviderModelRow | undefined {
  if (providerId) {
    const exact = modelRows.find((row) => row.provider.id === providerId && row.model.id === modelId);
    if (exact) return exact;
  }
  return modelRows.find((row) => row.model.id === modelId);
}

/**
 * 被控电脑的新建任务默认回包是否已就绪。被控端只有在渲染进程推来草稿镜像后才回
 * worktreeEnabled;刚启动时回 {}(或只有模型预设),这时不能当成「从未选过模型」,
 * 调用方应稍后重读。旧被控端同样不带该字段,由调用方有限次重读后按无默认处理。
 */
export function isHostDraftDefaultsReady(defaults: unknown): boolean {
  return !!defaults && typeof defaults === 'object'
    && Object.prototype.hasOwnProperty.call(defaults, 'worktreeEnabled');
}

const CUSTOM_MODEL_GROUP_ID_MAX_LEN = 64;

/** 仅接受本机自定义路由 id（排除 `src:` / `auto:` 供应商合并路由与超长/空白值）。 */
export function sanitizeCustomModelGroupId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  if (!id || id.length > CUSTOM_MODEL_GROUP_ID_MAX_LEN || id.startsWith('src:') || id.startsWith('auto:')) {
    return null;
  }
  return id;
}

/**
 * 从被控电脑 `maker:get-new-maker-defaults` 回包解析本机自定义路由默认：
 * - `{ type: 'route', id }` = 新主机当前选中了该自定义路由；
 * - `null` = 新主机明确未选中自定义路由；
 * - `undefined` = 旧主机未提供该字段，或值畸形/非本机自定义路由（保守保留本地记忆）。
 */
export function hostDraftModelGroupFromDefaults(
  defaults: unknown,
): { type: 'route'; id: string } | null | undefined {
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(defaults, 'selectedModelGroup')) return undefined;
  const raw = (defaults as { selectedModelGroup?: unknown }).selectedModelGroup;
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as { type?: unknown; id?: unknown; deviceId?: unknown };
  if (item.type !== 'route' || (item.deviceId !== undefined && item.deviceId !== null)) return undefined;
  const id = sanitizeCustomModelGroupId(item.id);
  return id ? { type: 'route', id } : undefined;
}

/**
 * 被控电脑「新建任务默认」(maker:get-new-maker-defaults 回包)→ 该 agent 的默认运行配置。
 * 与桌面远程新建同一读源(deviceLinkDraftDefaults):在某台电脑上新建任务,默认就是那台电脑上
 * 新建任务时用户上次选的模型;不再从任务列表推断(自动化 / 测试任务会被误当成「最近使用」)。
 * 返回 null 时由调用方按目录区域默认兜底:
 *   - 旧被控端回 {} / 形状异常 / 无 model;
 *   - 被控端明确从未选过模型(modelChosenByUser=false)且未选来源 —— 它的 model 只是种子,
 *     与桌面同口径交给目录的 newSessionDefault 标记决定。
 */
export function hostDraftRuntimeFromDefaults(
  defaults: unknown,
  agentKind: NewSessionAgentKind,
): NewSessionRuntime | null {
  if (!defaults || typeof defaults !== 'object') return null;
  const value = defaults as {
    model?: unknown;
    effort?: unknown;
    providerId?: unknown;
    modelChosenByUser?: unknown;
  };
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (!model) return null;
  const providerId = typeof value.providerId === 'string' && value.providerId ? value.providerId : null;
  if (value.modelChosenByUser === false && providerId === null) return null;
  const effort = typeof value.effort === 'string' ? value.effort.trim() : '';
  return { agentKind, model, effort, providerId };
}

/**
 * 算"切到某 agent 后的默认运行配置(model + effort + providerId)",供新建对话「切 agent」入口复用,
 * 与初始自动默认共用同一套 fallback 口径。纯函数:所有输入显式传入,不读 react / 设备状态。
 * model 优先级:
 *   1) 被控电脑记住的该 agent 新建任务默认(hostDraftRuntimeFromDefaults,与桌面远程新建同源);
 *   2) 否则取区域门控后的新任务默认；无标记再取该 agent 的模型列表最上面那个
 *      (modelRows[0] —— providers 已加载时同步可得,与下拉渲染的第一项一致);
 *   3) 被控端明确不支持目录(旧电脑)时取它能力表里的模型:区域默认标记优先,否则首个;
 *   4) 否则留空(不写死模型),由用户自己选。
 * providerId 跟随 model 同源:
 *   1) 跟随被控电脑默认 → 继承其来源(validateModelProviderId 校验:目录已就绪且来源
 *      已删/不再提供该模型时清空回默认路由;同设备+同 agent 范围,供应商集天然兼容);
 *   2) 取列表首项 → 该行的 provider(modelRows[0].provider.id);
 *   3) 能力表模型 / 都没有 → null(默认路由)。
 * effort:reconcile 到目标 model 的合法档(reconcileEffortForModel,base = 被控电脑默认 effort ?? 当前 effort,
 *   SectionModel 按 (providerId, modelId) 精确匹配行——同模型多来源时不串档);
 *   拿不到目标 model 对应的 SectionModel(model 不在 modelRows 里,如模型留空或历史模型已下架)
 *   时保留 base effort 不动。
 */
export function pickAgentDefaultRuntime(args: {
  agentKind: NewSessionAgentKind;
  /** 被控电脑该 agent 的新建任务默认(hostDraftRuntimeFromDefaults);null = 无 / 旧被控端。 */
  hostRuntime: NewSessionRuntime | null;
  modelRows: readonly ProviderModelRow[];
  /** 完整目录用于识别没有可见模型行的旧来源。 */
  providers: readonly ProviderView[];
  currentEffort: string;
  /** 供应商目录是否已就绪(加载完成);未就绪时来源校验信任被控电脑默认(见 validateModelProviderId)。 */
  catalogReady: boolean;
  visibilityOverrides?: Record<string, boolean> | null;
  /** 仅当被控端明确不支持 provider:list 时传入该 agent 的能力表模型(与 resolveNewSessionAutoDefault 同口径)。 */
  flatModels?: readonly MobileModelOption[];
}): NewSessionRuntime {
  const { agentKind, modelRows, currentEffort, catalogReady } = args;
  let flatModel: MobileModelOption | undefined;
  const recent = args.hostRuntime?.agentKind === agentKind ? args.hostRuntime : null;
  const baseEffort = recent?.effort ?? currentEffort;
  let model: string;
  let providerId: string | null;
  if (recent?.model) {
    // 联合解析:来源失效时 model 随之一并回退(顶替其他来源 / 首项 / 内置默认),
    // 不留「裸模型 + 默认路由」的必 400 组合(codex review P1)。
    ({ model, providerId } = resolveRecentModelAndProvider(
      modelRows,
      { model: recent.model, providerId: recent.providerId },
      agentKind,
      catalogReady,
      args.providers,
      args.visibilityOverrides,
    ));
  } else if (catalogReady && modelRows[0]) {
    // 首项分支只在目录就绪时取——切到未缓存设备瞬间旧设备目录会短暂残留
    // (ready=false),抄它的首项会把别设备的来源写进草稿(codex review P1)。
    // 区域默认标记优先(上游 main 移植):模型声明 newSessionDefault 时按 agent 门控。
    // 在 ProviderModelRow 层面选行,保留来源身份(codex review P2):同 modelId
    // 多 provider 时按 id 回查会把标记行错绑到首见 provider;标记行优先、无标记
    // 取首行,模型与 provider 同源。
    const chosenRow = modelRows.find((row) => isNewSessionDefaultForAgent(row.model, agentKind))
      ?? modelRows[0];
    model = chosenRow.model.id;
    providerId = chosenRow.provider.id;
  } else if (args.flatModels?.length) {
    flatModel = pickRegionalNewSessionDefault(args.flatModels, agentKind) ?? args.flatModels[0];
    model = flatModel.id;
    providerId = null;
  } else {
    model = '';
    providerId = null;
  }
  // 目录未就绪时不做 effort 校准:catalogReady=false 时 modelRows 可能是上一设备
  // 的残留行,findSectionModelRow 的 modelId 回退会按错误来源校准 effort;新目录
  // 确认原 (provider, model) 有效后组合未变化又不再重校准,用户可能在能力表到达前
  // 提交该来源不支持的档位(codex review P2)。未就绪时保留被控电脑默认的 effort。
  // catalogReady 且无匹配行 = 目录为空/模型下架:旧自定义模型的
  // 档位对之后选的模型无效——省略 effort,由被控端取默认(codex review P2:模型无行
  // 回退时不得沿用旧档位;与 reconcileEffortAfterFallback 的 no-row 口径一致)。
  const sectionModel = catalogReady ? findSectionModelRow(modelRows, model, providerId)?.model : undefined;
  const effort = sectionModel
    ? reconcileEffortForModel(sectionModel, baseEffort)
    : flatModel
      ? reconcileEffortForModel(flatModel, baseEffort)
      : catalogReady && !modelNeedsReselection(args.visibilityOverrides, agentKind, model, providerId) ? '' : baseEffort;
  return { agentKind, model, effort, providerId };
}

/**
 * 新建页的模型是否仍在等数据落定(草稿初值为空 / 恢复上次 agent 时数据未到)。
 * 等待期间模型药丸显示「正在读取模型」且不能创建。
 * 落定 = 自动默认或恢复上次 agent 已按被控电脑默认 / 目录写入模型,或用户自己改过运行配置。
 * 数据不会再来时结束等待:目录拉取失败(含旧被控端不支持目录)、或目录已就绪但为空;
 * 此时若仍没有模型,药丸显示「未选择模型」,由用户自己选。
 */
export function isNewSessionRuntimePending(input: {
  settled: boolean;
  userTouched: boolean;
  remoteAgentPicked: boolean;
  selectedDeviceId: string;
  catalogReady: boolean;
  catalogFailed: boolean;
  modelRowCount: number;
}): boolean {
  if (input.settled || input.userTouched || input.remoteAgentPicked) return false;
  if (!input.selectedDeviceId) return false;
  if (input.catalogFailed) return false;
  return !(input.catalogReady && input.modelRowCount === 0);
}

/**
 * 创建失败后恢复的插件引擎选择现在走到哪一步(#14511)。
 * - `pending`:原引擎所在来源的引擎目录还没读到,继续等待,保持提交保护;
 * - `unavailable`:该来源的目录已成功读到,但原引擎不在或不可选——提示用户改选,
 *   仍不静默改用草稿里的内置模型;
 * - `ready`:原引擎重新可选,恢复正常提交;
 * - `idle`:没有恢复中的选择,或用户已经换了被控电脑(这份选择不再适用)。
 * 读取失败不算「引擎不可用」,只有成功读到的目录才能证明它没了。
 */
export function resolveRecoveredPluginEngineState(input: {
  recoveryPending: boolean | undefined;
  controlledDeviceId: string | null | undefined;
  selectedDeviceId: string | null | undefined;
  engineAvailable: boolean;
  catalogueSettled: boolean;
}): 'idle' | 'ready' | 'pending' | 'unavailable' {
  if (input.recoveryPending !== true) return 'idle';
  if (!input.controlledDeviceId || input.controlledDeviceId !== input.selectedDeviceId) return 'idle';
  // A retained list is not an answer while the catalogue is being re-read: a push or a
  // foreground resume asked for a fresh one, and the engine may have been disabled in the
  // gap. Submitting it then would never show the unavailable guidance.
  return input.engineAvailable && input.catalogueSettled ? 'ready' : input.catalogueSettled ? 'unavailable' : 'pending';
}

/**
 * 「恢复上次选过的 agent」是否仍待落定:有记忆的 agent、模型尚未落定,且当前设备就是恢复
 * 目标(没有偏好设备 = 不限设备)。
 */
export function isStoredAgentRestorePending(input: {
  storedAgentKind: NewSessionAgentKind | null | undefined;
  appliedStoredAgentKind: NewSessionAgentKind | null;
  expectedDeviceId: string;
  selectedDeviceId: string;
}): boolean {
  if (!input.storedAgentKind) return false;
  if (input.appliedStoredAgentKind === input.storedAgentKind) return false;
  return !input.expectedDeviceId || input.selectedDeviceId === input.expectedDeviceId;
}

/** 上次 agent 的恢复进度:agent = 已恢复 agent 与权限、模型仍是占位;done = 模型也已落定。 */
export interface StoredAgentRestoreState {
  agentKind: NewSessionAgentKind;
  phase: 'agent' | 'done';
}

/**
 * 恢复上次 agent 的下一步。不变量:agent 不依赖任何数据,偏好一到就恢复;只有模型要等
 * 被控电脑默认与目录(canResolveStoredAgentRuntime),且只补一次。
 * - 'full':数据已够,agent + 权限 + 模型一次恢复;
 * - 'agent':数据未到,先恢复 agent + 权限,模型用占位——否则目录一直拉不到时草稿停在
 *   别的 agent,创建会建错 agent 并把它存成新偏好;
 * - 'model':agent 已恢复、数据刚到,只补 model / effort / providerId,不动 agent 与权限;
 * - null:已落定,或 agent 已恢复但数据仍未到。
 */
export function nextStoredAgentRestoreStep(input: {
  storedAgentKind: NewSessionAgentKind;
  restored: StoredAgentRestoreState | null;
  modelReady: boolean;
}): 'full' | 'agent' | 'model' | null {
  const restored = input.restored?.agentKind === input.storedAgentKind ? input.restored : null;
  if (restored?.phase === 'done') return null;
  if (restored?.phase === 'agent') return input.modelReady ? 'model' : null;
  return input.modelReady ? 'full' : 'agent';
}

/**
 * 恢复上次的 agent 时,是否已有足够数据选模型(pickAgentDefaultRuntime 的输入):
 * 先等被控电脑的新建任务默认读完(否则会先按目录默认落定,读到的默认再也用不上);
 * 之后供应商目录已就绪 / 被控端明确不支持目录,或被控电脑已给出该 agent 的默认即可。
 * 都没有时 pickAgentDefaultRuntime 选不出模型(留空),
 * 这时只先恢复 agent(见 nextStoredAgentRestoreStep),模型等数据到了再补。
 * 不能用 `loading === false` 代替:useDeviceProviders 的 loading 初值就是 false,拉取失败后也是。
 */
export function canResolveStoredAgentRuntime(input: {
  deviceId: string;
  /** 被控电脑新建任务默认是否已读完(成功、旧被控端或读取失败都算读完)。 */
  hostDefaultsSettled: boolean;
  hostRuntime: NewSessionRuntime | null;
  catalogReady: boolean;
  providersUnsupported: boolean;
}): boolean {
  if (!input.deviceId) return true;
  if (!input.hostDefaultsSettled) return false;
  if (input.catalogReady || input.providersUnsupported) return true;
  return input.hostRuntime !== null;
}

/**
 * 新建对话「自动默认运行配置」effect 的决策核心(纯函数,从 new.tsx 那个 effect 内联逻辑抽出,便于单测)。
 * 返回 null = 本次不动 draft(已手动选过 / 无 selectedDevice / 该设备已应用过 / 被控电脑默认未读完 /
 * modelRows 未就绪且无被控电脑默认);
 * 返回 { patch, appliedDeviceId } = 调用方 setDraft(prev => ({ ...prev, ...patch })) 并记录 appliedDeviceId。
 * 意图(与桌面远程新建同一口径,不再从任务列表推断「最近使用」):
 *   0) 被控电脑新建任务默认未读完 → null(读完再定,避免先落目录默认);
 *   1) 被控电脑给出当前 agent 的默认 → 跟随(model + effort + providerId,不动 agentKind;
 *      effort reconcile 同 pickAgentDefaultRuntime 口径:SectionModel 按 (providerId, modelId)
 *      精确匹配;providerId 经 validateModelProviderId 校验后继承);
 *   2) 无默认 → 区域默认标记优先;无 provider 结构时才信 capabilities 扁平标记
 *      (上游 main 移植);无标记再取 provider 列表最上面(model + effort reconcile + 该行
 *      provider,不动 agentKind);
 *   3) 无默认且目录未就绪 / 两份模型列表都未就绪 → null(等下次数据就绪再设,绝不误设)。
 * currentEffort = 当前 draft.effort,作为 reconcile 的 base(与 effect 里 setDraft updater 读 current.effort 等价)。
 */
export function resolveNewSessionAutoDefault(input: {
  userTouched: boolean;
  appliedDeviceId: string | null;
  selectedDeviceId: string;
  /** 被控电脑新建任务默认是否已读完(成功、旧被控端或读取失败都算读完)。 */
  hostDefaultsSettled: boolean;
  /** 被控电脑 rowsAgentKind 的新建任务默认(hostDraftRuntimeFromDefaults);null = 无。 */
  hostRuntime: NewSessionRuntime | null;
  modelRows: readonly ProviderModelRow[];
  /** 完整目录用于识别没有可见模型行的旧来源。 */
  providers: readonly ProviderView[];
  /** modelRows 是按哪个 agent 的目录构建的;被控电脑默认只在同一 agent 时采用。 */
  rowsAgentKind: NewSessionAgentKind;
  /** 供应商目录是否已就绪;未就绪时来源校验信任被控电脑默认(见 validateModelProviderId)。 */
  catalogReady: boolean;
  visibilityOverrides?: Record<string, boolean> | null;
  /** Only an explicitly unsupported provider:list channel permits capabilities fallback. */
  providersUnsupported?: boolean;
  /** 仅在 provider-aware 列表不可用时传入,避免绕过被控端的模型可见性设置(上游 main 移植)。 */
  availableModels?: readonly MobileModelOption[];
  currentEffort: string;
}): { patch: Partial<NewSessionDraft>; appliedDeviceId: string; source: 'host-default' | 'catalog-default' } | null {
  const {
    userTouched,
    appliedDeviceId,
    selectedDeviceId,
    hostDefaultsSettled,
    modelRows,
    rowsAgentKind,
    catalogReady,
    providersUnsupported = false,
    availableModels = [],
    currentEffort,
  } = input;
  if (userTouched) return null;
  if (!selectedDeviceId) return null;
  if (appliedDeviceId === selectedDeviceId) return null;
  if (!hostDefaultsSettled) return null;
  const recent = input.hostRuntime?.agentKind === rowsAgentKind ? input.hostRuntime : null;
  if (recent) {
    // 联合解析(口径同 pickAgentDefaultRuntime):来源失效时 model 随之一并回退
    // (codex review P1)。
    const { model, providerId } = resolveRecentModelAndProvider(
      modelRows,
      { model: recent.model, providerId: recent.providerId },
      rowsAgentKind,
      catalogReady,
      input.providers,
      input.visibilityOverrides,
    );
    const sectionModel = findSectionModelRow(modelRows, model, providerId)?.model;
    return {
      appliedDeviceId: selectedDeviceId,
      source: 'host-default',
      patch: {
        model,
        effort: sectionModel
          ? reconcileEffortForModel(sectionModel, recent.effort || currentEffort)
          : recent.effort || currentEffort,
        providerId,
      },
    };
  }
  // 无被控电脑默认 → 区域默认标记优先;无 provider 结构时才信 capabilities 扁平标记
  // (上游 main 移植);provider-aware 列表由调用方传空 availableModels,避免区域
  // 默认绕过用户隐藏设置。目录未就绪(加载中/切设备间隙残留旧设备目录,
  // ready=false)则不动,等就绪后 effect 重算(codex review P1);目录「明确不可用」
  // (旧被控端明确不支持 provider:list 通道)才放行扁平回退,
  // 否则下方 availableModels 分支永远不可达(codex review P2)。
  if (!catalogReady && !providersUnsupported) return null;
  // 在 ProviderModelRow 层面选行,保留来源身份(codex review P2):同 modelId 多
  // provider 时按 id 回查会把标记行错绑到首见 provider;标记行优先、无标记取
  // 首行,模型与 provider 同源。modelRows 为空(旧被控端/目录不可用)才走扁平回退。
  const providerRow = modelRows.length > 0
    ? modelRows.find((row) => isNewSessionDefaultForAgent(row.model, rowsAgentKind))
      ?? modelRows[0]
    : undefined;
  const flatDefault = providerRow
    ? undefined
    : providersUnsupported ? pickRegionalNewSessionDefault(availableModels, rowsAgentKind) : undefined;
  const defaultModel = providerRow?.model ?? flatDefault;
  if (!defaultModel) return null;
  return {
    appliedDeviceId: selectedDeviceId,
    source: 'catalog-default',
    patch: {
      model: defaultModel.id,
      effort: reconcileEffortForModel(defaultModel, currentEffort),
      // 区域默认来自 provider 行 → 携带该行 provider(#1898);来自扁平列表 → 默认路由
      providerId: providerRow ? providerRow.provider.id : null,
    },
  };
}

/**
 * 空白新建的初始项目目录:草稿已有目录 → 不动;否则先用该设备记住的上次显式选择
 * (#4103,不要求它仍在最近列表里——列表只保留 6 项,且用户本就有目录浏览入口),
 * 没有记忆再取最近项目首项。
 */
export function pickInitialNewSessionWorkspace(
  currentWorkingDir: string,
  recentWorkspaces: readonly RecentWorkspaceOption[],
  rememberedWorkingDir?: string | null,
): string | null {
  if (currentWorkingDir.trim()) return null;
  // 记忆目录原样返回(首尾空格可能是路径的一部分),只用 trim 判空。
  if (rememberedWorkingDir?.trim()) return rememberedWorkingDir;
  return recentWorkspaces[0]?.workingDir ?? null;
}

/**
 * Resolve the initial workspace mode when the new-task screen opens for a settled device.
 * Uses the device's own remembered workspace mode first, falling back to the legacy global
 * workspaceKind when that device has no per-device entry.
 */
export function resolveInitialNewSessionWorkspaceKind(input: {
  deviceId: string;
  preferences: Pick<NewSessionStoredPreferences, 'workspaceKind' | 'workspaceKindByDevice'> | null;
  workspaceKindOverrides?: Record<string, NewSessionWorkspaceKind>;
}): NewSessionWorkspaceKind | null {
  const deviceId = input.deviceId.trim();
  if (deviceId) {
    const deviceKind =
      input.workspaceKindOverrides?.[deviceId]
      ?? input.preferences?.workspaceKindByDevice?.[deviceId]
      ?? null;
    if (deviceKind) return deviceKind;
  }
  return input.preferences?.workspaceKind ?? null;
}

/**
 * Resolve the target device's workspace when switching computers in the new-task form.
 * Restores that device's own last chosen project or explicit dialogue instead of letting
 * another computer's dialogue mode hide this device's remembered project.
 */
export function resolveWorkspaceForDeviceSwitch(input: {
  currentWorkspaceKind: NewSessionWorkspaceKind;
  targetDeviceId: string;
  preferences: Pick<NewSessionStoredPreferences, 'workingDirByDevice' | 'workspaceKindByDevice'> | null;
  workingDirOverrides?: Record<string, string>;
  workspaceKindOverrides?: Record<string, NewSessionWorkspaceKind>;
}): { workspaceKind: NewSessionWorkspaceKind; workingDir: string } {
  const rememberedKind =
    input.workspaceKindOverrides?.[input.targetDeviceId]
    ?? input.preferences?.workspaceKindByDevice?.[input.targetDeviceId]
    ?? null;
  const rememberedDir =
    input.workingDirOverrides?.[input.targetDeviceId]
    ?? input.preferences?.workingDirByDevice?.[input.targetDeviceId]
    ?? null;
  if (rememberedKind === 'dialogue') {
    return { workspaceKind: 'dialogue', workingDir: '' };
  }
  if (rememberedDir?.trim()) {
    return { workspaceKind: 'project', workingDir: rememberedDir };
  }
  if (rememberedKind === 'project') {
    return { workspaceKind: 'project', workingDir: '' };
  }
  return {
    workspaceKind: input.currentWorkspaceKind,
    workingDir: '',
  };
}

export function buildRemoteCreateSessionOptions(draft: NewSessionDraft, projectDir?: string): CreateSessionOptions {
  const extraDirs = normalizeExtraDirs(draft.extraDirs);
  const effort = draft.effort.trim();
  const providerId = draft.providerId?.trim();
  const engine = draft.pluginEngine;
  // 插件引擎任务：Desktop 接受带 acp-plugin: 标识的 'acp'（远程/共享引擎附带 agentDeviceId）；没有 Fast。
  const base = engine ? {
    agentKind: 'acp' as const,
    workspaceKind: draft.workspaceKind,
    model: engine.model || 'default',
    permissionMode: engine.permissionMode,
    fastMode: false,
    effort: engine.effort,
    providerId: engine.providerId,
    ...(engine.agentDeviceId ? { agentDeviceId: engine.agentDeviceId } : {}),
  } : {
    agentKind: draft.agentKind,
    workspaceKind: draft.workspaceKind,
    model: draft.model.trim(),
    permissionMode: draft.permissionMode,
    fastMode: draft.fastMode,
    ...(effort ? { effort } : {}),
    // 仅显式选了非空来源才带 providerId(空 = NULL = 被控端默认路由,对齐桌面 deviceLinkCreateArgs)。
    ...(providerId ? { providerId } : {}),
    // Agent 在另一台电脑运行:与桌面新建任务同一个参数,被控电脑记进任务并经那台运行 Agent。
    ...(draft.agentDeviceId ? { agentDeviceId: draft.agentDeviceId } : {}),
  };
  if (draft.workspaceKind === 'dialogue') return base;
  return {
    ...base,
    workingDir: draft.workingDir.trim(),
    ...(projectDir ? { projectDir } : {}),
    // 插件引擎不接受额外目录(与桌面一致，桌面对插件引擎隐藏这一项)。
    ...(extraDirs.length > 0 && !engine ? { extraDirs } : {}),
  };
}

export function normalizeCreateSessionResult(value: unknown): CreateSessionResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const sessionId = record.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  const candidate = record.session && typeof record.session === 'object' && !Array.isArray(record.session)
    ? record.session as RemoteSession
    : null;
  const session = candidate
    && candidate.id === sessionId
    && typeof candidate.workingDir === 'string'
    && candidate.workingDir.length > 0
    && candidate.workingDir === record.workDir
    ? candidate
    : undefined;
  return {
    sessionId,
    ...(session ? { session } : {}),
    agentKind: readString(record.agentKind),
    workDir: readString(record.workDir),
    capabilities: record.capabilities,
    usedProjectContext: record.usedProjectContext === true,
  };
}

export function sessionFromCreateResult(
  result: CreateSessionResult,
  fallback: Pick<NewSessionDraft, 'agentKind' | 'workspaceKind' | 'model' | 'effort' | 'permissionMode' | 'fastMode' | 'workingDir' | 'providerId' | 'agentDeviceId' | 'pluginEngine'> & {
    firstMessage?: string;
    attachments?: readonly { name?: string; originalName?: string; path?: string; category?: string }[];
  },
  now = new Date(),
): RemoteSession {
  const iso = now.toISOString();
  const first = fallback.attachments?.[0];
  const engine = fallback.pluginEngine ?? null;
  const resolvedAgentDeviceId = engine ? (engine.agentDeviceId ?? fallback.agentDeviceId ?? null) : (fallback.agentDeviceId ?? null);
  const optimisticTitle = deriveOptimisticSessionTitle({
    text: fallback.firstMessage,
    fileNames: (fallback.attachments ?? [])
      .filter((file) => !file.path?.startsWith('clipboard://'))
      .map((file) => file.originalName || file.name || '')
      .filter(Boolean),
    imageLabel: i18n.t('session.common.photo'),
    fileLabel: i18n.t('session.common.file'),
    firstFileIsImage: first?.category === 'image',
  });
  return {
    id: result.sessionId,
    userId: '',
    title: optimisticTitle || DEFAULT_DRAFT_SESSION_TITLE,
    workingDir: result.workDir ?? fallback.workingDir,
    workspaceKind: fallback.workspaceKind,
    model: engine ? (engine.model || 'default') : fallback.model,
    effort: engine ? engine.effort : fallback.effort,
    permissionMode: engine ? engine.permissionMode : fallback.permissionMode,
    fastMode: engine ? false : fallback.fastMode,
    status: 'active',
    agentKind: engine || result.agentKind === 'acp'
      ? 'acp'
      : fallback.agentKind === 'claude-code' ? 'cc' : fallback.agentKind,
    userSendAt: iso,
    createdAt: iso,
    updatedAt: iso,
    // 兜底/乐观会话必须带出来源:buildQueuedTextMessage 从这里复制 providerId 进
    // createOpts,缺了它,创建确认前排队的首条消息会丢来源路由(codex review P1)。
    providerId: engine ? engine.providerId : (fallback.providerId ?? null),
    // 乐观行就带上 Agent 所在电脑:会话页的模型药丸与目录从一开始就按那台显示。
    ...(resolvedAgentDeviceId ? { agentDeviceId: resolvedAgentDeviceId } : {}),
    _count: { messages: 0 },
  };
}

export function normalizeExtraDirs(value: readonly string[] | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function readNewSessionDeviceOptionsParam(value: unknown): NewSessionDeviceOption[] {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const record = item as Record<string, unknown>;
      const deviceId = readString(record.deviceId)?.trim() ?? '';
      if (!deviceId) return [];
      const name = deviceDisplayName(deviceId, readString(record.name));
      return [{ deviceId, name }];
    });
  } catch {
    return [];
  }
}

function normalizeNewSessionDeviceOptions(
  options: readonly NewSessionDeviceOption[],
): NewSessionDeviceOption[] {
  const result: NewSessionDeviceOption[] = [];
  const seen = new Set<string>();
  for (const option of options) {
    const deviceId = option.deviceId.trim();
    if (!deviceId || seen.has(deviceId)) continue;
    seen.add(deviceId);
    result.push({ deviceId, name: deviceDisplayName(deviceId, option.name) });
  }
  return result;
}

function projectTitle(workingDir: string): string {
  const trimmed = stripTrailingPathSeparators(workingDir);
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || workingDir;
}

function clipPreview(value: string, maxLength: number): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}...` : compact;
}

function hasFirstMessagePayload(
  draft: Pick<NewSessionDraft, 'firstMessage'>,
  content: NewSessionDraftContentState,
): boolean {
  return draft.firstMessage.trim().length > 0 || normalizeAttachmentCount(content.attachmentCount) > 0;
}

function normalizeAttachmentCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
