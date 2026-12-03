import { parseSessionModelChoice, type createSessionModelChoiceStore, type SessionModelChoiceCommit } from '../localDb/sessionModelChoice.js';
import { parseScheduledModelBaseline, type ScheduledBaselinePermissionMode } from '../../shared/scheduledModelBaseline.js';
/**
 * session-agent-switch:同一会话的引擎／模型选择与发送时应用。
 *
 * 意图制(2026-07-20):外部调用(IPC)只登记切换意图并返回 deferred——用户在
 * 选择器里反复改选零成本;renderer 乐观呈现意图。真切换在下一条消息发送时刻由
 * send 事务(applyPendingAgentSwitchIfIdle → applyNow=true)执行一次:
 *   校验 → 查目标引擎停泊绑定(Phase 2)→ 构造交接文本(纯代码,
 *   agentHandoff.buildHandoffText:有停泊绑定 = 增量模式,否则全量)
 *   → 关旧 live session → DB 提交(agent_kind + model + provider_id + effort/fast;
 *   sdk_session_id 落迁移／停泊 id 或 null)→ 插 agent_switch 边界行(交接全文持久化
 *   于此,UI 可展开)→ 登记 pending 注入 →(resume 时)立即重建新引擎 session。
 *
 * Phase 2(双会话停泊/切回续接):每家引擎的原生会话在离场时"停泊"——离场
 * 快照(fromSdkSessionId)就存在边界行里,不新增 schema。切回时 resume 停泊
 * 会话 + 只注入增量交接(离开期间的进展),prompt cache 前缀与引擎自身记忆
 * 都保住;resume spawn 失败走确定性回落(清停泊 id → 全量交接 → 全新会话)。
 *
 * 失败语义:
 *  - DB 提交之前任何失败 → 原样抛错,会话状态不变;
 *  - DB 提交即切换成功的 commit point;之后边界行插入失败只降级(无分隔条,注入
 *    靠内存 pending 保住本进程内语义),新引擎 spawn 失败返回 engineReady=false,
 *    下一条消息走既有 lazy-create 路径重试并复用其错误呈现(resume 模式先走
 *    上述回落再降级)。
 *
 * 边界:远程会话(remoteHostId)仍不支持切换(UNSUPPORTED_CAPABILITY)。Orca Lead/Worker
 * 复用同一交接与停泊事务，协同身份由 vendorOptions/DB 在重建时恢复。
 * Orca Lead 的 Agent 在另一台电脑时，关闭旧远程会话若因链路失败(离线/不可达/超时/拥塞/无响应)
 * 而没送到对方，不挡住 Lead 离开那台电脑；其它错误仍原样抛出。
 * turn 进行中登记 pending 推迟到下一条消息发送时刻执行。
 *
 * 远程 Agent 换电脑(agentDeviceId 变化,null = 任务所在电脑):原生会话记录在原来运行 Agent
 * 的那台电脑上；同引擎优先迁移原生历史并恢复，不可用时回落到有界交接；
 * 目标是另一台电脑时，登记与落地前都按那台的目录校验，不留一个发送时必然失败的意图。
 */

import { CredentialModeSwitchBusyError } from '../maker-host/credentialSwitchError.js';
import { PROVIDER_GROUP_SUPERSEDED_ERROR } from '../provider-group/failurePolicy.js';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import {
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  isSharedTaskPeer,
  parseProviderSharePeer,
} from '@cindy/device-link';
import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { deviceLinkInvokeControllerSupports, getDeviceLinkInvokeContext, isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin, runOutsideDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { createSharedTaskPendingSelectionGuard, createSharedTaskSettingGuard } from './sharedTaskSetting.js';

import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import {
  buildHandoff,
  buildUserReplayHandoff,
  resolvePluginHandoffMaxUtf8Bytes,
  type BuildHandoffOptions,
  type UserReplayHandoff,
  type HandoffCoverage,
  type DbAgentKind,
  type HandoffSourceMessage,
} from './agentHandoff.js';
import { modelGroupBindingMatchesTarget, unbindModelGroupSession, type PendingModelGroupTarget } from '../model-groups/sessionBindings.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { redactLocalPathText } from './coldPiRehydrationFailure.js';
import { shouldApplyExclusiveProviderRerouteLive } from '../maker-host/model-route-guard-catalog.js';
import {
  dbToMakerAgentKind,
  dbToMakerEngineKind,
  isPluginEngineKind,
  makerToDbAgentKind,
  makerToDbEngineKind,
  normalizeDbAgentKind,
  normalizeDbEngineKind,
  type DbEngineKind,
} from '../../shared/agentKindConversion.js';
import {
  recordSessionRuntimeRouteChange,
  sanitizeRouteChangeReason,
  type SessionRuntimeRouteChangeActor,
  type SessionRuntimeRouteChangeAttribution,
} from './sessionRuntimeControl.js';
import { isPluginEngineSwitchSourceAllowed, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { decideProviderGroupFailure, providerGroupFailureSignals } from '../provider-group/failurePolicy.js';

function throwIfAgentSwitchAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('agent switch aborted');
  }
}

/** Only race read-only preparation. Close, commits and startup keep their cleanup owner. */
async function readBeforeAgentSwitch<T>(value: T | PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return value;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([value, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

/**
 * 要换过去的那台此刻接不了这个任务(连不上、保留的远程任务数已满、不提供这个模型等)，与原生记录能不能恢复无关：
 * 改用摘要同样打不开。判定沿用供应商组的唯一口径(provider-group/failurePolicy)。
 */
function isSwitchTargetUnavailable(error: unknown): boolean {
  const decision = decideProviderGroupFailure(providerGroupFailureSignals(error), 'target');
  return decision.action === 'switch' && decision.cause === 'unavailable';
}

/**
 * closeSession 失败时仍可切回本机的链路错误码。两侧都认：
 * 裸码 = main→main 经 remoteAgentLinkError 保留的 DeviceLinkError.code；
 * DEVICE_LINK_* = ipc.ts DEVICE_LINK_CODE_MAP 给 renderer 的映射名（消息里的前缀）。
 * 不认：REMOTE_DISABLED / CHANNEL_NOT_ALLOWED / ACCESS_REVOKED / VERSION_MISMATCH / 裸 TIMEOUT / 无 code 的 REMOTE_AGENT_UNAVAILABLE。
 * 改这里时对照 apps/desktop/src/main/device-link/ipc.ts 的 DEVICE_LINK_CODE_MAP。
 */
const AGENT_SWITCH_LINK_CLOSE_CODES = new Set([
  'DEVICE_OFFLINE',
  'INVOKE_TIMEOUT',
  'DEVICE_UNRESPONSIVE',
  'NOT_CONNECTED',
  'LINK_NOT_OPEN',
  'PEER_RESET',
  'BACKPRESSURE',
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_DEVICE_UNRESPONSIVE',
  'DEVICE_LINK_NOT_CONNECTED',
  'DEVICE_LINK_BUSY',
]);

function agentSwitchLinkCloseErrorCode(error: unknown): string | null {
  const tokens = new Set<string>();
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code) tokens.add(code);
  const message = error instanceof Error ? error.message : String(error ?? '');
  for (const match of message.matchAll(/\[([A-Z_]+)\]/g)) tokens.add(match[1]!);
  for (const token of tokens) {
    if (AGENT_SWITCH_LINK_CLOSE_CODES.has(token)) return token;
  }
  return null;
}

/** Phase 2:目标引擎的停泊原生会话绑定(localDb findParkedEngineSession 的投影)。 */
export interface ParkedEngineSessionRef {
  sdkSessionId: string;
  watermarkCreatedAt: number;
  watermarkRowid: number;
}

/** DB ↔ maker-core 形态映射 —— 正本在 shared/agentKindConversion.ts,此处仅转发。 */
export function toDbAgentKind(kind: AgentKind): DbAgentKind {
  return makerToDbAgentKind(kind);
}

export function toMakerAgentKind(dbKind: string): AgentKind {
  return dbToMakerAgentKind(dbKind);
}

/** 插件引擎读不到名称(插件已停用或卸载)时交接 framing 用的名字(「the plugin engine」)。 */
const PLUGIN_ENGINE_FALLBACK_LABEL = 'plugin';

/** 交接 framing 与边界卡展示用的引擎名；插件引擎优先用它自己的名称(describePluginEngine)。 */
export function agentEngineLabel(dbKind: DbEngineKind): string {
  if (dbKind === 'codex') return 'Codex';
  if (dbKind === 'pi') return 'Pi';
  if (dbKind === 'acp') return PLUGIN_ENGINE_FALLBACK_LABEL;
  return 'Claude Code';
}

/** role='agent_switch' 边界行的 content 结构(与 renderer AgentSwitchContent 对齐)。 */
export interface AgentSwitchBoundaryContent {
  /** 'acp' = 插件引擎(fromProviderId / toProviderId 指出是哪一个)；旧端把它显示成 Claude Code。 */
  fromAgentKind: DbEngineKind;
  toAgentKind: DbEngineKind;
  fromModel: string | null;
  toModel: string | null;
  /** 离场引擎与目标引擎各自的 provider 快照；缺失表示旧版边界。 */
  fromProviderId?: string | null;
  toProviderId?: string | null;
  /**
   * 旧引擎的原生 session id 快照 = 它的停泊绑定:Phase 2 切回该引擎时由
   * findParkedEngineSession 从最近一条"它离场"的边界行读回,resume 续接。
   */
  fromSdkSessionId: string | null;
  handoff: string;
  handoffCoverage?: HandoffCoverage;
  /**
   * Phase 2:本次切换是否 resume 了目标引擎的停泊原生会话(交接为增量模式)。
   * 缺省/false = 全新原生会话 + 全量交接(v1 行为)。
   */
  resumed?: boolean;
  /**
   * 交接前缀是否已被某条 user 消息跨过 vendor accepted 边界消费。
   * 缺失表示 v1 老行,重建时继续使用“边界后是否存在 user 行”的兼容启发式。
   */
  consumed?: boolean;
  /**
   * 离场设备始终记录；toAgentDeviceId 只在 Agent 换电脑时出现(null = 任务所在电脑)。
   * 名称只在换电脑时快照,那台电脑之后改名或移除，分隔条仍看得懂；缺名称时界面显示
   * 「另一台电脑」。
   */
  fromAgentDeviceId?: string | null;
  toAgentDeviceId?: string | null;
  fromAgentDeviceName?: string | null;
  toAgentDeviceName?: string | null;
  /**
   * 只在供应商组换电脑、且原因要告诉用户时出现：`quota-rebalance` = 用户确认为了先用那台的配额换过去
   * (原电脑没出问题，provider-groups.md §6.2「任务进行中换号」)；`start-failed` = 换过去的那台没能启动
   * Agent，组自动换到下一台，这一轮实际跑在别处(issue #12182)。旧端忽略，照常显示「Agent 已改到 X 上运行」。
   */
  switchReason?: 'quota-rebalance' | 'start-failed';
  /** Distinguishes native relocation from a lossy fallback; absent on old boundaries. */
  nativeHistory?: 'restored' | 'fallback';
  /**
   * 插件引擎那一侧在切换时的名称快照：插件之后停用或卸载，分隔条仍看得懂。只在该侧是插件引擎时出现，
   * 旧端忽略。
   */
  fromEngineName?: string;
  toEngineName?: string;
  /**
   * 路由切换归因快照（何时、谁发起、结构化原因码）。可选追加字段，不改 SQLite schema，
   * 旧端忽略；应用重启后供 get_session_runtime / get_task_digest 回读最近一次路由切换来源。
   */
  attribution?: {
    at: string;
    by: SessionRuntimeRouteChangeActor;
    reason: string | null;
  };
}

const NATIVE_RELOCATION_NOTE = '[Session location changed] Your native conversation history was restored on another computer. '
  + 'Continue the current task. Use the current environment and tools for file paths and running processes; '
  + 'historical machine-local paths and process handles may no longer apply.';

function nativeRelocationHandoff(pending: string | null | undefined): string {
  if (!pending) return NATIVE_RELOCATION_NOTE;
  // A previous switch may have opened a native session without sending its pending context yet.
  // Repeated relocations reuse the same location note instead of growing a chain of notes.
  return pending.startsWith(NATIVE_RELOCATION_NOTE) ? pending : `${NATIVE_RELOCATION_NOTE}\n\n${pending}`;
}

export interface AgentSwitchSessionRow {
  id: string;
  agentKind: string;
  model: string | null;
  providerId: string | null;
  status: string;
  remoteHostId: string | null;
  orcaRole: string | null;
  /** Execution-device Worker binding; these tasks have no local orcaRole. */
  orcaRemoteLead?: string | null;
  sdkSessionId: string | null;
  workingDir?: string | null;
  source?: string | null;
  /** Agent 在哪台电脑运行(null / 缺省 = 任务所在电脑)。 */
  agentDeviceId?: string | null;
  /** 切到插件引擎时按该引擎提供的权限模式收窄；缺省 = 不读。 */
  permissionMode?: string | null;
  /** 绑定自动化临时覆盖前保存的原任务路由；非空且无待落定伙伴版本时界面投影此基线。 */
  scheduledModelBaseline?: string | null;
}

/** 与 create-session 的 agentDeviceId 校验同一口径。 */
const AGENT_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface MakerSessionAgentSwitchHandlerDeps {
  resolveBuiltinPermissionMode?(agent: AgentKind, mode: ScheduledBaselinePermissionMode): ScheduledBaselinePermissionMode;
  /**
   * 任务要换到供应商组那一项(组所在电脑上那个建了组的供应商)时，由组按它的状态选一台能用的电脑
   * (docs/product-rules/provider-groups.md §6)：返回选中那台的位置；不是组那一项或组读不到返回 null(照用户选的位置)；
   * 组里都不能用时抛错。只在真正提交(applyNow)、要换电脑时调用。缺省 = 不经组选。
   */
  resolveProviderGroupTarget?(
    sessionId: string,
    target: {
      agentKind: 'claude-code' | 'codex' | 'pi';
      model: string;
      providerId: string | null;
      /** 用户选的位置(null = 任务所在电脑)。 */
      agentDeviceId: string | null;
      /** 任务此刻的位置。 */
      current: { agentDeviceId: string | null; providerId: string | null };
    },
  ): Promise<{
    agentDeviceId: string | null;
    providerId: string | null;
    /**
     * 把这次选中的组内电脑写进绑定；调用方必须等本次切换真正提交成功再调用，
     * 不要在选定位置后立即调(chatgpt-codex-connector P2, PR #5792 review)。
     */
    commitBinding?: () => Promise<void>;
  } | null>;
  /**
   * 切到不归内置供应商组管理的引擎(如插件引擎 `acp`)提交成功后清除旧的供应商组绑定，
   * 避免残留绑定继续给远程打开打上 `groupAssigned` 或污染组状态。缺省 = 跳过。
   */
  clearProviderGroupBinding?(sessionId: string): Promise<void>;
  /** Same-engine choices use SET_MODEL validation; only the send boundary applies them. Caller owns the session lock. */
  selectSameAgentModel?(
    sessionId: string,
    intent: PendingAgentSwitchIntent,
    applyNow: boolean,
    assertSelectionCurrent?: () => void,
    beforeMutation?: () => Promise<void>,
    pendingSelectionAccess?: ReturnType<typeof createSharedTaskPendingSelectionGuard>,
    nextInputChars?: number,
  ): Promise<{ deferred: boolean; superseded?: boolean }>;
  /** 与 send / SET_MODEL 共用的 session 锁；生产注入，最小测试 harness 可省略。 */
  withSessionLock?<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  /** Retire this task's uncompleted remote startup after an authorized manual
   * choice, before waiting for the send lock held by its historical probe. */
  cancelPendingRemoteStart?(sessionId: string, reason?: Error): void;
  /** Desktop admission for a completed, unbound automation task. */
  canSwitchCompletedAutomationSession?(sessionId: string, returningToBuiltin: boolean): Promise<boolean>;
  /**
   * 停用轴的边界裁决(生产 = register.ts 的 assertModelRouteUsable,内核纯逻辑在
   * model-route-guard.ts)。跨引擎切换是新的路由选择,目标 (agent, model, 来源) 被
   * 停用必须抛错拒绝 —— 本 channel 在 device-link allowlist 内,且切回停泊引擎会以
   * resumeSessionId bootstrap,create 侧的 resume 豁免拦不住它(PR #744 review)。
   * 返回非空 = 隐式来源的默认落点被停用,应改路由到该启用来源。缺省 = 不裁决
   * (测试最小 harness)。
   */
  assertModelRouteUsable?(
    agent: 'claude-code' | 'codex' | 'pi',
    model: string,
    providerId: string | null,
    /** 被切换的任务；Agent 在另一台电脑运行的任务按那台的目录裁决(本机不校验)。 */
    sessionId?: string,
    /** 本次选择的 Agent 位置；undefined = 按任务当前位置，null = 任务所在电脑。 */
    targetAgentDeviceId?: string | null,
  ): Promise<string | undefined>;
  /**
   * Agent 将在另一台电脑运行时的准入：那台在线、允许被远程调用该供应商、目录里有这个模型。
   * 不满足抛错。缺省 = 不校验(测试最小 harness)。
   */
  assertAgentDeviceRouteUsable?(
    deviceId: string,
    agent: 'claude-code' | 'codex' | 'pi',
    model: string,
    providerId: string | null,
    options?: { live: true },
  ): Promise<number | null | void>;
  /** 分隔条展示用的电脑名(null = 任务所在电脑)。缺省 = 不记名称。 */
  describeAgentDevice?(deviceId: string | null): string | null;
  /**
   * 切到插件引擎(targetAgentKind 'acp')的准入，规则与在它上面新建任务相同
   * (pluginEngineSessionAdmission.admitPluginEngineSwitchTarget)：引擎此刻必须由本机提供且可用，
   * 不可用时抛错。返回该引擎下实际使用的模型、思考深度与权限模式。缺省 = 不支持切到插件引擎。
   */
  admitPluginEngineTarget?(target: {
    providerId: string;
    model: string;
    effort?: unknown;
    permissionMode?: string | null;
  }): {
    model: string;
    effort: string;
    permissionMode: string;
    engineName: string;
  };
  /** 伙伴候选链等切到另一台电脑开放远程调用的插件引擎时按那台目录裁决。 */
  admitRemotePluginEngineTarget?(
    deviceId: string,
    target: {
      providerId: string;
      model: string;
      effort?: unknown;
      permissionMode?: string | null;
    },
  ): Promise<{
    model: string;
    effort: string;
    permissionMode: string;
    engineName: string;
  }>;
  /** 插件引擎的显示名(交接说明与分隔条用)；插件已停用或卸载时返回 null。 */
  describePluginEngine?(providerId: string | null): string | null;
  getSessionRow(sessionId: string): Promise<AgentSwitchSessionRow | null>;
  getLiveSession(sessionId: string): { isTurnRunning(): boolean; sdkSessionId?: string;
    hasStartedClosing?(): boolean } | null | undefined;
  readOwnerGeneration?(): number;
  resolveHandoffWindow?(input: {
    sessionId: string; agent: 'claude-code' | 'codex' | 'pi'; model: string;
    providerId: string | null; agentDeviceId: string | null;
  }): Promise<number | null>;
  resolveLocalPluginHandoffWindow?(providerId: string, modelId: string): number | null;
  listCompanionSessionIds?(sessionId: string): Promise<{ sessionIds: string[]; chatsTruncated: boolean } | undefined>;
  relocateNativeHistory?(input: {
    sessionId: string; kind: 'claude-code' | 'codex' | 'pi'; nativeId: string; workingDir: string;
    fromDevice: string | null; toDevice: string | null; assertCurrent(): void;
  }): Promise<string | null>;
  closeSession(sessionId: string): Promise<void>;
  /** after = 停泊水位线(Phase 2 增量交接):只取严格晚于该边界行的消息。 */
  listMessagesForHandoff(
    sessionId: string,
    after?: { createdAt: number; rowid: number },
  ): Promise<HandoffSourceMessage[]>;
  /**
   * Phase 2:查目标引擎的停泊原生会话(边界行派生)。缺省(测试最小 harness /
   * 显式关闭)= 恒无绑定,回落 v1 全量交接行为。fromAgentDeviceId 用于排除在
   * 另一台电脑离场的原生线程——本机没有它的历史,误 resume 会合成错误身份。
   */
  findParkedEngineSession?(
    sessionId: string,
    targetDbKind: DbAgentKind,
    fromAgentDeviceId: string | null,
  ): Promise<ParkedEngineSessionRef | null>;
  /**
   * 提交切换:update agent_kind/model/provider_id + sdk_session_id + 广播
   * sessions:patched。sdkSessionId null = 全新原生会话;Phase 2 切回时传停泊 id,
   * 随后 bootstrap / lazy-create 走标准 resume 路径。
   */
  applyAgentSwitchToDb(
    sessionId: string,
    patch: {
      agentKind: DbEngineKind;
      model: string;
      providerId: string | null | undefined;
      sdkSessionId?: string | null;
      /** 目标引擎下的 effort / fastMode(意图登记时由 renderer 解析,apply 时一并落库)。 */
      effort?: string;
      fastMode?: boolean | 'ultrafast';
      /** Agent 换电脑:undefined = 不动,null = 改回任务所在电脑。 */
      agentDeviceId?: string | null;
      /** 只在切到插件引擎时写：收窄到该引擎提供的权限模式。undefined = 不动。 */
      permissionMode?: string;
    },
    modelChoiceCommit?: SessionModelChoiceCommit,
  ): Promise<void>;
  /**
   * DB 提交成功后同步跨引擎 provider route。这里只在显式携带 providerId 的
   * 生命周期切换边界调用，避免普通 create/resume 的异步 DB 读取覆盖运行时 SET_MODEL。
   */
  setSessionProvider(sessionId: string, providerId: string | null): void;
  /**
   * 新的跨引擎选择淘汰较早的 deferred model/provider 选择。后者可能正在等待
   * close 完成，必须先清登记，避免它在新 agent route 提交后回写旧 provider。
   */
  supersedePendingCredentialSwitch?(sessionId: string): void;
  projectDeferredCredentialSwitchIntent?(sessionId: string): PublicAgentSwitchIntent | null;
  /** 返回边界行 clientId(resume 回落时原子改写定位用)。 */
  insertBoundaryMessage(sessionId: string, content: AgentSwitchBoundaryContent): Promise<string>;
  /**
   * Phase 2:resume bootstrap 失败时,在单个 SQLite 事务内清 sdk_session_id 并
   * 把边界行改成全量交接。任一目标行不存在或写失败都整体回滚。
   */
  applyResumeFallbackAtomically(
    sessionId: string,
    clientId: string,
    content: AgentSwitchBoundaryContent,
  ): Promise<void>;
  /**
   * 写待注入交接。`expectedGeneration` 取自 readPendingHandoffGeneration:本函数从读
   * 历史到写回之间有大量异步工作,期间若发生 /clear,这份按 clear 前历史算出的交接
   * 必须被丢弃,而不是盖掉 clear 立的墓碑。
   */
  setPendingHandoff(sessionId: string, handoff: string, expectedGeneration?: number, replay?: UserReplayHandoff): void;
  /** 读交接注册表的当前代次(在读历史之前取一次)。 */
  readPendingHandoffGeneration?(sessionId: string): number;
  peekPendingHandoff?(sessionId: string): Promise<string | null>;
  /** 从 DB 行(切换已提交后的新值)重建 live session;抛错 = 引擎未就绪。 */
  /** 记录用户对目标模型的思考开关选择（跨引擎切换提交后落本机偏好镜像）。 */
  rememberThinkingIntent?(input: {
    agentKind: AgentKind;
    providerId: string | null;
    model: string;
    thinking: boolean;
  }): void;
  bootstrapSwitchedSession(sessionId: string, opts?: { thinkingEnabled?: boolean; nativeHistoryResume?: boolean }): Promise<void>;
  /**
   * close→bootstrap 窗口的 onClose 重副作用抑制(desktop 注入
   * withRehydrateCloseSuppressed)——切换的瞬态 close 绝不能触发 worktree
   * stash/清理等 session 收尾钩子(与 Orca rehydrate 同保护)。
   */
  withCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  /**
   * pending 切换意图注册表。缺省(测试最小 harness)时 turn 运行中回落抛
   * SESSION_RUNNING 的旧语义。
   */
  pendingSwitches?: PendingAgentSwitchRegistry;
  /** pending intent 变化后广播给本机窗口与 device-link 控制端。 */
  onPendingSwitchChanged?(
    sessionId: string,
    intent: PublicAgentSwitchIntent | null,
  ): void;
  /**
   * 用户选择的路由落地(应用成功)后回调 —— 供 IM 侧给任务打「脱离跟随」标记:
   * 「单独改过」按选择行为判定, 同值重选也永久脱离跟随(greptile P1 补充, PR #5155)。
   * 系统配置对齐(configStaged)与 Agent 自选不触发。**失败会抛错**: 墓碑写不进去时
   * 意图保留、下一条消息重试, 不把用户选择当成功消费。
   */
  onUserRouteSelectionLanded?(sessionId: string): void | Promise<void>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

export interface SessionAgentSwitchResult {
  switched: boolean;
  agentKind: EngineKind;
  model: string;
  /** 新引擎 live session 是否已就绪;false 时下一条消息走 lazy-create 重试。 */
  engineReady: boolean;
  /**
   * engineReady=false 时新会话没能启动的原因(错误原文)。供应商组换电脑据此判断是不是那台电脑的问题、要不要
   * 换下一台(provider-group/failurePolicy)。
   */
  bootstrapError?: string;
  /**
   * turn 运行中登记为 pending:切换不打断当前 turn,推迟到下一条消息发送时刻
   * 由 send 事务执行(applyPendingAgentSwitchIfIdle)。true 时 switched=false,
   * 会话状态(DB / 消息流 / chip)保持旧引擎——旧 turn 确实仍由旧引擎驱动。
   */
  deferred?: boolean;
  /** resume 回落的原子事务失败,保留切换意图供下一条消息重试恢复尾段。 */
  retryPending?: boolean;
  /**
   * 同引擎 no-op 成功清除意图后的 host 修订号。renderer 后续 SET_MODEL 必须带回
   * 该值做 CAS，防止另一控制端的更新在 ack 往返期间被旧选择覆盖。
   */
  sameEngineRevision?: number;
  pendingSwitchRevision?: number;
  /** 同引擎请求已被更晚的意图写入/撤销超车，renderer 必须丢弃旧选择。 */
  sameEngineSuperseded?: boolean;
}

/** 登记的切换意图(下一条消息发送时刻执行;effort/fastMode 由 renderer 按目标引擎解析好带入)。 */
export interface PendingAgentSwitchIntent {
  /** Host-owned progress for this exact choice; a replacement starts afresh. */
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  /** Agent-requested complete selection, exposed by the runtime control query. */
  runtimeSource?: 'agent';
  /**
   * 系统配置对齐(IM 渠道默认跟随 / 伙伴模型对齐)登记的意图 —— 不是用户选择,
   * 落地时不给任务打「脱离跟随」标记。用户 picker 选择不带此标(PR #5155)。
   */
  configStaged?: boolean;
  /** Auto 跟随登记时验证的两端身份；仅内存使用，目录移除来源后仍可撤销/改登记。 */
  cindyAutoRelocation?: { fromProviderId: string; targetProviderId: string };
  /** A manual choice whose target is a remote source on the current owner’s account. */
  persistedModelChoice?: string;
  modelChoiceCommit?: SessionModelChoiceCommit;
  rememberRemoteSelection?: true;
  /** SET_MODEL intent: apply the route without a cross-engine handoff. */
  sameAgentSelection?: boolean;
  /** Keep a rejected pick as a send barrier until a new user selection replaces it. */
  requiresModelReselection?: true;
  /** Deterministic failure that set the barrier; replayed so later sends keep the actionable reason. */
  reselectionFailureCode?: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' | 'MODEL_SELECTION_UNAVAILABLE';
  /** Original user input, before staging fills omitted axes from the current row. */
  credentialSelectionAxes?: { effort: boolean; fastMode: boolean };
  /** A trusted local picker authorized this automation task's switch. Internal only. */
  localAutomationSwitch?: true;
  /** Set by the host at selection time. Never projected or accepted from IPC. */
  deviceLinkModelSelectionOrigin?: 'owner' | 'scoped';
  /** Internal only: preserve the task's smart-routing binding when landing this pending intent. */
  preserveModelGroupBinding?: boolean;
  /** Candidate confirmed by the model-group bind handler for this exact pending choice. */
  modelGroupPickedKey?: string;
  /** Internal only: attribution for who initiated this route switch and why. */
  routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
  /** 'acp' = 插件引擎，providerId 必为 acp-plugin:<插件>:<引擎>。 */
  targetAgentKind: EngineKind;
  model: string;
  providerId: string | null | undefined;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  /**
   * Agent 在另一台电脑运行的任务：点选时按那台的目录确认过的目标上下文窗口。本机目录里没有
   * 那台的模型，发送时据此做「换小窗口前先交接」。本机 Orca 也保留选择时核对的窗口，
   * 发送时必须与实际目标窗口匹配，不能把 deferred 当作任意窗口的确认。
   */
  confirmedContextWindow?: number;
  /** 选择同时换 Agent 所在电脑(null = 任务所在电脑)；缺省 = 位置不变。 */
  targetAgentDeviceId?: string | null;
  /**
   * Pi-only：目标模型的思考开关意图（renderer 记忆，缺省开）。发送时刻回放暂存
   * 选择时必须一并应用，否则上一模型的 off 会残留——Pi 的 set_model 不重置
   * thinking level。
   */
  thinking?: boolean;
  /** resume 回落事务失败后的内部恢复载荷；下一次 send 先重试这笔原子事务。 */
  resumeFallbackRecovery?: {
    boundaryClientId: string | null;
    boundaryContent: AgentSwitchBoundaryContent;
    handoff: string;
    /**
     * 构造这份 handoff 时的 clear 纪元。重试路径必须用它、而不是重试开始时重读——
     * intent 里的 handoff 是按**当初**的历史生成的,若这中间用户 /clear 过(而 /clear
     * 并不取消 intent),重读会拿到 clear 之后的纪元,让这份已作废的历史绕过墓碑写回去。
     */
    handoffClearEpoch?: number;
  };
}

/** 用户 picker 意图的统一来源判据；引擎与执行电脑是否改变不影响归属。 */
export function isUserPendingAgentSwitchIntent(
  intent: PendingAgentSwitchIntent | undefined,
): intent is PendingAgentSwitchIntent {
  return !!intent && intent.configStaged !== true && intent.runtimeSource !== 'agent';
}

/** 控制端可见的 pending intent 投影；刻意排除 main 内部恢复载荷。 */
export interface PublicAgentSwitchIntent {
  /** Optional progress; old controllers keep their existing pending display. */
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  /** 'acp' 为新增取值(插件引擎)：旧控制端只认三种内置引擎，遇到它按「无意图」处理。 */
  targetAgentKind: EngineKind;
  model: string;
  providerId: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  /** 只在换 Agent 所在电脑时出现(null = 任务所在电脑)；旧控制端忽略。 */
  agentDeviceId?: string | null;
}

/** Pending switch choices, consumed only at the send boundary. */
type SelectionWriteGuard = {
  beforeMutation?: () => Promise<void>;
  assertSelectionCurrent?: () => void;
};

export interface PendingAgentSwitchRegistry {
  set(sessionId: string, intent: PendingAgentSwitchIntent, guard?: SelectionWriteGuard): void | Promise<void>;
  get(sessionId: string): PendingAgentSwitchIntent | undefined;
  clear(sessionId: string): void | Promise<void>;
  /** Clears a persisted deferred smart-route choice (`kind: 'route'`) when the user picks a concrete model directly. */
  clearDeferredRoute?(sessionId: string): Promise<boolean>;
  forget?(sessionId: string): void;
  restore?(sessionId: string): Promise<void>;
  canRememberRemoteSelection?(): boolean;
  revision?(sessionId: string): number;
  clearIfRevision?(sessionId: string, expectedRevision: number): number | null | Promise<number | null>;
}

/** 将 main 内部 intent 收窄成可跨 IPC / device-link 暴露的只读投影。 */
export function projectPendingAgentSwitchIntent(
  intent: PendingAgentSwitchIntent | undefined,
): PublicAgentSwitchIntent | null {
  if (!intent) return null;
  return {
    targetAgentKind: intent.targetAgentKind,
    ...(intent.preparation ? { preparation: intent.preparation } : {}),
    ...(intent.preparationError ? { preparationError: intent.preparationError } : {}),
    model: intent.model,
    providerId: intent.providerId ?? null,
    ...(intent.effort ? { effort: intent.effort } : {}),
    ...((typeof intent.fastMode === 'boolean' || intent.fastMode === 'ultrafast') ? { fastMode: intent.fastMode } : {}),
    ...(intent.targetAgentDeviceId !== undefined ? { agentDeviceId: intent.targetAgentDeviceId } : {}),
  };
}

/** Main-process view for model-group matching. Omitted position inherits the current task location. */
export function projectPendingModelGroupTarget(intent?: PendingAgentSwitchIntent): PendingModelGroupTarget | null {
  if (!intent) return null;
  return {
    agentKind: makerToDbEngineKind(intent.targetAgentKind),
    providerId: intent.providerId ?? null,
    model: intent.model,
    agentDeviceId: intent.targetAgentDeviceId,
    pickedKey: intent.modelGroupPickedKey ?? (intent.configStaged ? undefined : null),
  };
}

export function createPendingAgentSwitchRegistry(
  persistence?: Pick<ReturnType<typeof createSessionModelChoiceStore>, 'read' | 'write' | 'clear'> & {
    scopeKey(): string | null;
    onDeferredRouteCleared?(sessionId: string): void;
  },
): PendingAgentSwitchRegistry & {
  markModelGroupPick(sessionId: string, pickedKey: string): void;
  forget(sessionId: string): void;
} {
  const newState = (scope: string | null) => ({
    scope,
    pending: new Map<string, PendingAgentSwitchIntent>(),
    revisions: new Map<string, number>(),
    writes: new Map<string, Promise<unknown>>(),
  });
  let active = newState(null);
  const state = () => {
    const scope = persistence?.scopeKey() ?? null;
    if (active.scope !== scope) active = newState(scope);
    return active;
  };
  const forget = (sessionId: string) => {
    const snapshot = state();
    snapshot.pending.delete(sessionId);
    snapshot.revisions.set(sessionId, (snapshot.revisions.get(sessionId) ?? 0) + 1);
  };
  const restore = async (sessionId: string) => {
    const snapshot = state();
    if (!persistence || !snapshot.scope) return;
    const revision = snapshot.revisions.get(sessionId);
    const stored = await persistence.read(sessionId);
    if (state() !== snapshot || snapshot.revisions.get(sessionId) !== revision) return;
    const current = snapshot.pending.get(sessionId);
    if (stored?.choice.kind === 'manual') {
      if (current?.persistedModelChoice !== stored.raw) {
        snapshot.pending.set(sessionId, { ...stored.choice.intent, rememberRemoteSelection: true, persistedModelChoice: stored.raw });
        snapshot.revisions.set(sessionId, (revision ?? 0) + 1);
      }
    } else if (current?.persistedModelChoice) {
      // The SQLite commit precedes native resume and may wake a picker read.
      // Only the same choice's receipt can leave its in-flight preparation intact.
      if (stored?.choice.kind === 'applied' && current.preparation === 'preparing' &&
          stored.revision === parseSessionModelChoice(current.persistedModelChoice)?.revision) return;
      forget(sessionId);
    }
  };
  function change(sessionId: string, intent?: PendingAgentSwitchIntent, expectedRevision?: number, guard?: SelectionWriteGuard) {
    const snapshot = state();
    const apply = () => {
      const revision = snapshot.revisions.get(sessionId) ?? 0;
      if (expectedRevision !== undefined && revision !== expectedRevision) return null;
      if (intent) snapshot.pending.set(sessionId, intent);
      else snapshot.pending.delete(sessionId);
      snapshot.revisions.set(sessionId, revision + 1);
      return revision + 1;
    };
    if (!persistence || !snapshot.scope) return apply();
    const write = (snapshot.writes.get(sessionId) ?? Promise.resolve()).then(async () => {
      const assertCurrent = () => {
        if (state() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Account changed while saving the model choice');
      };
      assertCurrent();
      if (expectedRevision !== undefined && (snapshot.revisions.get(sessionId) ?? 0) !== expectedRevision) return null;
      const current = snapshot.pending.get(sessionId);
      let clearedDeferredRoute = false;
      if (intent?.rememberRemoteSelection) {
        const previous = !intent.persistedModelChoice ? await persistence.read(sessionId) : null;
        assertCurrent();
        clearedDeferredRoute = previous?.choice.kind === 'route';
        intent.persistedModelChoice = await persistence.write(
          sessionId, { kind: 'manual', intent }, intent.persistedModelChoice,
        );
      } else if (current?.persistedModelChoice) {
        const cleared = await persistence.clear(sessionId, current.persistedModelChoice);
        if (!cleared && expectedRevision !== undefined) return null;
      } else if (intent && !intent.preserveModelGroupBinding && !intent.configStaged &&
          (intent.runtimeSource !== 'agent' || (intent.routeChangeAttribution?.by === 'agent' && intent.routeChangeAttribution.reason === 'explicit'))) {
        const saved = await persistence.read(sessionId);
        if (intent.runtimeSource === 'agent') {
          if (guard?.beforeMutation) await guard.beforeMutation();
          guard?.assertSelectionCurrent?.();
        }
        assertCurrent();
        // A concrete set_session_runtime selection supersedes a deferred group
        // route just like the picker. Other durable receipts retain their owner.
        if (saved && (saved.choice.kind === 'route' || isUserPendingAgentSwitchIntent(intent))) {
          if (!await persistence.clear(sessionId, saved.raw)) {
            throwIpcError('PRECONDITION_FAILED', 'Model selection changed while staging the next send');
          }
          clearedDeferredRoute = saved.choice.kind === 'route';
        }
      }
      assertCurrent();
      const nextRevision = apply();
      if (clearedDeferredRoute) persistence.onDeferredRouteCleared?.(sessionId);
      return nextRevision;
    });
    const settled = write.then(() => {}, () => {});
    snapshot.writes.set(sessionId, settled);
    void settled.then(() => {
      if (snapshot.writes.get(sessionId) === settled) snapshot.writes.delete(sessionId);
    });
    return write;
  }
  const clearDeferredRoute = (sessionId: string): Promise<boolean> => {
    const snapshot = state();
    if (!persistence || !snapshot.scope) return Promise.resolve(false);
    const write = (snapshot.writes.get(sessionId) ?? Promise.resolve()).then(async () => {
      if (state() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Account changed while clearing the route');
      const saved = await persistence.read(sessionId);
      if (state() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Account changed while clearing the route');
      if (saved?.choice.kind !== 'route') return false;
      return persistence.clear(sessionId, saved.raw);
    });
    const settled = write.then(() => {}, () => {});
    snapshot.writes.set(sessionId, settled);
    void settled.then(() => {
      if (snapshot.writes.get(sessionId) === settled) snapshot.writes.delete(sessionId);
    });
    return write;
  };
  return {
    restore: persistence ? restore : undefined,
    canRememberRemoteSelection: persistence ? () => !!state().scope : undefined,
    set: (sessionId, intent, guard) => { const result = change(sessionId, intent, undefined, guard); if (result instanceof Promise) return result.then(() => undefined); },
    get: (sessionId) => state().pending.get(sessionId),
    forget,
    markModelGroupPick: (sessionId, pickedKey) => {
      const intent = state().pending.get(sessionId);
      if (intent) intent.modelGroupPickedKey = pickedKey;
    },
    clear: (sessionId) => { const result = change(sessionId); if (result instanceof Promise) return result.then(() => undefined); },
    clearDeferredRoute: persistence ? clearDeferredRoute : undefined,
    revision: (sessionId) => state().revisions.get(sessionId) ?? 0,
    clearIfRevision: (sessionId, expectedRevision) => change(sessionId, undefined, expectedRevision),
  };
}

/** SET_MODEL 成功后才取消跨引擎意图；apply 抛错时 registry 与 renderer 都不动。 */
export async function applySetModelThenCancelAgentSwitchIntent<T>(
  pendingSwitches: PendingAgentSwitchRegistry,
  sessionId: string,
  applySetModel: () => Promise<T>,
  broadcastCanceled: (sessionId: string) => void,
): Promise<T> {
  const result = await applySetModel();
  await pendingSwitches.clear(sessionId);
  broadcastCanceled(sessionId);
  return result;
}

/**
 * 打开任务时 Agent 没能启动、要换到另一个位置重新打开(供应商组启动阶段换电脑，docs/product-rules/provider-groups.md §6)：
 * 同 Harness 优先迁移原生记录；源端不可用或目标端不支持时回落有界交接。没有开着的会话
 * (这次就是要打开它)，也不在这里启动：调用方正在启动 Agent，按返回后的任务记录接着打开，这次发送带上交接。
 * `sharedRelocation`：位置仍是同一个分享、由分享者的组换一台(分隔条不写电脑名称)。
 */
export async function relocateForFreshStart(
  deps: Pick<
    MakerSessionAgentSwitchHandlerDeps,
    | 'getSessionRow'
    | 'listMessagesForHandoff'
    | 'resolveHandoffWindow'
    | 'listCompanionSessionIds'
    | 'applyAgentSwitchToDb'
    | 'setSessionProvider'
    | 'insertBoundaryMessage'
    | 'setPendingHandoff'
    | 'readPendingHandoffGeneration'
    | 'peekPendingHandoff'
    | 'relocateNativeHistory'
    | 'readOwnerGeneration'
    | 'applyResumeFallbackAtomically'
    | 'describeAgentDevice'
    | 'describePluginEngine'
    | 'log'
  >,
  params: {
    sessionId: string;
    agentDeviceId: string | null;
    providerId: string | null;
    /** 原来那个位置(调用方可能已把任务记录改到了目标位置)；不给 = 按任务记录。 */
    from?: { agentDeviceId: string | null; providerId: string | null };
    sharedRelocation?: boolean;
    retryClientId?: string;
    /** Publish the shared handoff only after the replacement runtime is ready. */
    deferSharedCommit?: true;
    assertCurrent?: () => void;
    routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
  },
): Promise<{ nativeId: string | null; fallback?: () => Promise<void>; commit?: () => Promise<void> }> {
  const ownerGeneration = deps.readOwnerGeneration?.();
  const { sessionId, agentDeviceId, providerId } = params;
  const row = await deps.getSessionRow(sessionId);
  if (!row || row.status === 'deleted') throwIpcError('NOT_FOUND', `Session ${sessionId} not found`);
  const pluginEngine = isPluginEngineKind(row.agentKind);
  if (pluginEngine && !params.sharedRelocation) {
    throwIpcError('PRECONDITION_FAILED', 'tasks running on a plugin engine run on this computer only');
  }
  if (!row.model && !pluginEngine) throwIpcError('PRECONDITION_FAILED', `Session ${sessionId} has no model to relocate`);
  const model = row.model ?? '';
  const dbKind: DbEngineKind = normalizeDbEngineKind(row.agentKind);
  const pluginEngineName = dbKind === 'acp' ? deps.describePluginEngine?.(providerId ?? row.providerId) ?? undefined : undefined;
  const engineLabel = pluginEngineName ?? agentEngineLabel(dbKind);
  const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
  const source = await deps.listMessagesForHandoff(sessionId);
  const handoffOptions: BuildHandoffOptions = {
    fromLabel: `${engineLabel} (on a different computer)`,
    toLabel: engineLabel,
    sessionId,
    reason: 'agent-switch',
    targetContextWindow: dbKind === 'acp'
      ? null
      : await deps.resolveHandoffWindow?.({
          sessionId, agent: dbToMakerAgentKind(dbKind), model, providerId, agentDeviceId,
        }),
    ...(dbKind === 'acp'
      ? (() => {
          const maxUtf8Bytes = resolvePluginHandoffMaxUtf8Bytes(providerId ?? row.providerId);
          return maxUtf8Bytes !== undefined ? { maxUtf8Bytes } : {};
        })()
      : {}),
    ...(await switchCompanionRecall(deps, sessionId)),
  };
  const full = buildHandoff(source, handoffOptions);
  const fromAgentDeviceId = params.from ? params.from.agentDeviceId : row.agentDeviceId ?? null;
  const fromProviderId = params.from ? params.from.providerId : row.providerId;
  const assertCurrent = () => {
    params.assertCurrent?.();
    if (deps.readOwnerGeneration?.() !== ownerGeneration) throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
    if (handoffGeneration !== undefined && deps.readPendingHandoffGeneration?.(sessionId) !== handoffGeneration) {
      throw new Error('Session history changed during agent relocation');
    }
  };
  let nativeId: string | null = null;
  if (dbKind !== 'acp' && !params.sharedRelocation && fromAgentDeviceId !== agentDeviceId && row.sdkSessionId && row.workingDir && deps.relocateNativeHistory) {
    try {
      nativeId = await deps.relocateNativeHistory({ sessionId, kind: dbToMakerAgentKind(dbKind),
        nativeId: row.sdkSessionId, workingDir: row.workingDir, fromDevice: fromAgentDeviceId, toDevice: agentDeviceId, assertCurrent });
    } catch (error) {
      assertCurrent();
      deps.log.warn('agent-switch: native history unavailable on startup relocation', { sessionId, error: String(error) });
    }
  }
  assertCurrent();
  const handoff = nativeId ? nativeRelocationHandoff(await deps.peekPendingHandoff?.(sessionId)) : full.handoff;
  assertCurrent();
  const relocationAttribution = {
    at: new Date().toISOString(),
    by: params.routeChangeAttribution?.by ?? ('provider-group' as SessionRuntimeRouteChangeActor),
    reason: sanitizeRouteChangeReason(params.routeChangeAttribution?.reason ?? 'unavailable'),
  };
  const boundaryContent: AgentSwitchBoundaryContent = {
    fromAgentKind: dbKind,
    toAgentKind: dbKind,
    fromModel: model,
    toModel: model,
    fromProviderId,
    toProviderId: providerId,
    fromSdkSessionId: row.sdkSessionId,
    handoff,
    ...(!nativeId ? { handoffCoverage: full.handoffCoverage } : {}),
    resumed: !!nativeId,
    nativeHistory: nativeId ? 'restored' : 'fallback',
    consumed: false,
    fromAgentDeviceId,
    toAgentDeviceId: agentDeviceId,
    fromAgentDeviceName: params.sharedRelocation ? null : deps.describeAgentDevice?.(fromAgentDeviceId) ?? null,
    toAgentDeviceName: params.sharedRelocation ? null : deps.describeAgentDevice?.(agentDeviceId) ?? null,
    ...(pluginEngineName ? { fromEngineName: pluginEngineName, toEngineName: pluginEngineName } : {}),
    attribution: relocationAttribution,
  };
  const deferred = params.sharedRelocation === true && params.deferSharedCommit === true;
  const publish = async () => {
    assertCurrent();
    if (!deferred) await deps.applyAgentSwitchToDb(sessionId, {
      agentKind: dbKind,
      model,
      providerId,
      sdkSessionId: nativeId,
      agentDeviceId,
    });
    if (!deferred) deps.setSessionProvider(sessionId, providerId);
    recordSessionRuntimeRouteChange(
      sessionId,
      {
        at: relocationAttribution.at,
        by: relocationAttribution.by,
        reason: relocationAttribution.reason,
        from: {
          agentKind: dbToMakerEngineKind(dbKind),
          model,
          providerId: fromProviderId,
          agentDeviceId: fromAgentDeviceId,
        },
        to: {
          agentKind: dbToMakerEngineKind(dbKind),
          model,
          providerId,
          agentDeviceId,
        },
      },
      { force: params.sharedRelocation === true },
    );
    let boundaryId: string | null = null;
    try {
      boundaryId = await deps.insertBoundaryMessage(sessionId, boundaryContent);
    } catch (err) {
      if (deferred) throw err;
      if (nativeId) {
        // A native copy cannot be published without the boundary needed for an
        // atomic fallback. Abort before opening it and retain the source identity.
        assertCurrent();
        await deps.applyAgentSwitchToDb(sessionId, {
          agentKind: dbKind, model, providerId: fromProviderId,
          sdkSessionId: row.sdkSessionId, agentDeviceId: fromAgentDeviceId,
        });
        assertCurrent();
        deps.setSessionProvider(sessionId, fromProviderId);
        throw err;
      }
      deps.log.warn('agent-switch: boundary message insert failed on fresh-start relocation (degraded)', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    if (deferred) assertCurrent();
    const retry = nativeId ? undefined : buildUserReplayHandoff(source, handoffOptions, params.retryClientId);
    if (retry) deps.setPendingHandoff(sessionId, handoff, handoffGeneration, retry);
    else deps.setPendingHandoff(sessionId, handoff, handoffGeneration);
    deps.log.info('agent-switch: relocated for a fresh start', {
      sessionId,
      handoffChars: handoff.length,
      agentDeviceChange: params.sharedRelocation ? 'reassigned-by-provider-group' : agentDeviceId ? 'other-device' : 'task-device',
    });
    return boundaryId;
  };
  if (deferred) {
    return { nativeId, commit: async () => { await publish(); } };
  }
  const boundaryId = await publish();
  return { nativeId, ...(nativeId ? { fallback: async () => {
    assertCurrent();
    if (!boundaryId) throw new Error('Cannot replace native relocation without its boundary record');
    await deps.applyResumeFallbackAtomically(sessionId, boundaryId, {
      ...boundaryContent, ...full, resumed: false, nativeHistory: 'fallback',
    });
    deps.setPendingHandoff(sessionId, full.handoff, handoffGeneration);
  } } : {}) };
}

/**
 * 组里换机后那一台没启动成功、要写位置提示时,挑「要说明的那台」。
 *
 * 组内可以有多台电脑，也可以有同一台电脑上的多个账号：B 起不来 → C 的账号一也起不来
 * → C 的账号二跑起来了这时来源要留第一次跨电脑的那台（B），否则来源和目标都在 C，
 * 同位置写不出分隔条，界面仍停在换机前那台。
 * 所以取最后一次「换到别的电脑」的失败那台；全都在同一台电脑上失败就没有换机要说明。
 */
export function pickStartFailureSource(
  failedRoutes: Array<{ agentDeviceId: string | null; providerId: string | null }>,
  to: { agentDeviceId: string | null; providerId: string | null },
): { agentDeviceId: string | null; providerId: string | null } | null {
  for (let i = failedRoutes.length - 1; i >= 0; i -= 1) {
    const route = failedRoutes[i]!;
    if (route.agentDeviceId !== to.agentDeviceId) return route;
  }
  return null;
}

/**
 * 供应商组按配额把任务换到另一台电脑后，那台没能启动 Agent：组自动换到下一台再试。
 * 不带 resume id 重新启动时没有交接，也就没有分隔条，界面上仍停在换机前那台，
 * 而这一轮其实跑在别处(issue #12182)。这里在**这一轮真的跑起来之后**补一条只说明去向的
 * 分隔条：没起来的那台 → 真正跑的那台。不重做交接，也不提前写「已在运行」。
 */
export async function insertStartFailureHint(
  deps: Pick<
    MakerSessionAgentSwitchHandlerDeps,
    'insertBoundaryMessage' | 'describeAgentDevice' | 'log'
  >,
  params: {
    sessionId: string;
    agentKind: EngineKind;
    model: string | null;
    /** 没启动成功的那台(换机前的位置)。 */
    from: { agentDeviceId: string | null; providerId: string | null };
    /** 真正跑起这一轮的那台。 */
    to: { agentDeviceId: string | null; providerId: string | null };
  },
): Promise<void> {
  const { sessionId, from, to } = params;
  // 没换位置就没有要说明的换机；同位置不写分隔条。
  if (!sessionId || from.agentDeviceId === to.agentDeviceId) return;
  const dbKind = makerToDbEngineKind(params.agentKind);
  const content: AgentSwitchBoundaryContent = {
    fromAgentKind: dbKind,
    toAgentKind: dbKind,
    fromModel: params.model,
    toModel: params.model,
    fromProviderId: from.providerId,
    toProviderId: to.providerId,
    // 那一台从没起起来：没有原生会话可停泊(空快照 = 无绑定)。
    fromSdkSessionId: null,
    // 只说明去向，不带交接正文(不为了显示提示再做一次交接)。
    handoff: '',
    resumed: false,
    consumed: false,
    fromAgentDeviceId: from.agentDeviceId,
    toAgentDeviceId: to.agentDeviceId,
    fromAgentDeviceName: deps.describeAgentDevice?.(from.agentDeviceId) ?? null,
    toAgentDeviceName: deps.describeAgentDevice?.(to.agentDeviceId) ?? null,
    switchReason: 'start-failed',
    attribution: {
      at: new Date().toISOString(),
      by: 'provider-group',
      reason: 'start-failed',
    },
  };
  try {
    await deps.insertBoundaryMessage(sessionId, content);
  } catch (err) {
    // 分隔条缺失只是外观问题：这一轮已经在新位置跑起来了，不能因此让任务失败。
    deps.log.warn('provider group: start-failure hint insert failed (degraded)', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function switchCompanionRecall(
  deps: Pick<MakerSessionAgentSwitchHandlerDeps, 'listCompanionSessionIds'>,
  sessionId: string,
) {
  // The host resolves the active bot link; no source hint grants recall.
  const recall = await deps.listCompanionSessionIds?.(sessionId);
  return recall ? {
    companion: true,
    companionSessionIds: recall.sessionIds,
    companionSessionIdsTruncated: recall.chatsTruncated,
  } : {};
}

/** 带思考意图重建？不传时保持单参调用形状（既有调用方/断言都不受影响）。 */
function bootstrapSwitchedSessionWithThinking(
  deps: MakerSessionAgentSwitchHandlerDeps,
  sessionId: string,
  thinkingEnabled: boolean | undefined,
  nativeHistoryResume = false,
): Promise<void> {
  if (nativeHistoryResume) return deps.bootstrapSwitchedSession(sessionId, { thinkingEnabled, nativeHistoryResume: true });
  return thinkingEnabled === undefined
    ? deps.bootstrapSwitchedSession(sessionId)
    : deps.bootstrapSwitchedSession(sessionId, { thinkingEnabled });
}

function validateAgentSwitchRequest(params: {
  sessionId: unknown;
  targetAgentKind: unknown;
  model: unknown;
  providerId?: unknown;
  confirmedContextWindow?: unknown;
  agentDeviceId?: unknown;
}) {
  const { sessionId, targetAgentKind, model, providerId, confirmedContextWindow, agentDeviceId } = params;
  if (confirmedContextWindow !== undefined &&
      (typeof confirmedContextWindow !== 'number' || !Number.isSafeInteger(confirmedContextWindow) || confirmedContextWindow <= 0)) {
    throwIpcError('INVALID_PARAMS', 'confirmedContextWindow must be a positive integer');
  }
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throwIpcError('INVALID_PARAMS', 'sessionId required');
  }
  if (targetAgentKind !== 'claude-code' && targetAgentKind !== 'codex' && targetAgentKind !== 'pi' && targetAgentKind !== 'acp') {
    throwIpcError('INVALID_PARAMS', 'targetAgentKind must be claude-code | codex | pi | acp');
  }
  if (typeof model !== 'string' || model.length === 0) {
    throwIpcError('INVALID_PARAMS', 'model required');
  }
  if (providerId !== undefined && providerId !== null && typeof providerId !== 'string') {
    throwIpcError('INVALID_PARAMS', 'providerId must be string | null');
  }
  // 插件引擎(docs/plans/acp-plugin-bridge.md)由 providerId 指出是哪一个；内置引擎的分支只拿到内置值。
  const builtinTarget: AgentKind | null = targetAgentKind === 'acp' ? null : targetAgentKind;
  if (!builtinTarget && !pluginEngineKeyFromProviderId(typeof providerId === 'string' ? providerId.trim() : null)) {
    throwIpcError('INVALID_PARAMS', 'a plugin engine target needs providerId acp-plugin:<plugin>:<harness>');
  }
  if (
    agentDeviceId !== undefined &&
    agentDeviceId !== null &&
    (typeof agentDeviceId !== 'string' || !AGENT_DEVICE_ID_PATTERN.test(agentDeviceId))
  ) {
    throwIpcError('INVALID_PARAMS', 'agentDeviceId must be a device id or null');
  }
  return {
    sessionId, targetAgentKind: targetAgentKind as SessionAgentSwitchResult['agentKind'],
    model, providerId, confirmedContextWindow, builtinTarget, agentDeviceId,
  };
}

/** 业务体(纯依赖注入,单测直接调):校验 → 交接 → 提交 → 重建。 */
export async function performSessionAgentSwitch(
  deps: MakerSessionAgentSwitchHandlerDeps,
  params: {
    sessionId: unknown;
    targetAgentKind: unknown;
    model: unknown;
    providerId?: unknown;
    /** 目标引擎下应生效的 effort / fastMode(renderer 按目标目录与预设解析好带入)。 */
    effort?: unknown;
    fastMode?: unknown;
    /** Local picker acknowledgement of this route's checked context window. */
    confirmedContextWindow?: unknown;
    /**
     * 选择的 Agent 位置(远程 Agent):undefined = 保持任务当前位置(内部调用与不认识该字段的
     * 旧控制端都走这里，不做推断)，null = 任务所在电脑，字符串 = 同账号另一台电脑。
     */
    agentDeviceId?: unknown;
    /**
     * Pi-only：目标模型的思考开关意图。重登记(意图期内改档位 / 改选 / 切思考
     * 开关)时必须带上；缺省时由同引擎分支继承既有 intent，不能静默丢字段。
     */
    thinking?: unknown;
    /**
     * pending-apply 路径(send 事务派发前执行):跳过新引擎立即重建——send 随后
     * 的 lazy-create 会按 DB 新值 spawn(reconcileCreateOptsWithDb 校正兜底),
     * 不必重复 bootstrap 一次。
     */
    skipBootstrap?: boolean;
    /**
     * 意图制(2026-07-20 产品反馈"切换应以消息实际发出为准"):外部调用(IPC)
     * 一律只登记意图立即返回 deferred——用户在选择器里反复改选零成本,不反复
     * 关引擎/建交接/插边界行;真正的切换事务只在下一条消息发送时刻由
     * applyPendingAgentSwitchIfIdle 以 applyNow=true 执行一次。
     */
    applyNow?: boolean;
    /** Abort signal for direct scheduler/IM sends; checked at side-effect boundaries. */
    signal?: AbortSignal;
    runtimeSource?: 'agent';
    /** 系统配置对齐(IM 渠道默认跟随 / 伙伴模型对齐)登记: 落地时不打「脱离跟随」标记。 */
    configStaged?: boolean;
    /** Recheck caller CAS after asynchronous validation, before staging any intent. */
    assertSelectionCurrent?: () => void;
    localWindowRequest?: boolean;
    requireLiveRemoteAdmission?: true;
    modelChoiceCommit?: SessionModelChoiceCommit;
    /** Explicit immediate replacement: evict the old in-memory choice after the route commits. */
    supersedePendingSelection?: true;
    beforeMutation?: () => Promise<void>;
    /** Internal forced group relocation: admit before an actual close or route commit, never during preparation. */
    onRelocationMutationStart?: () => void;
    /**
     * 仅限 main 内部(不接受 IPC 传入)：Agent 位置不变也按换电脑重新交接、新建原生会话。供应商组替分享的人
     * 换电脑时任务的位置仍是同一个分享，实际运行的电脑由组所在电脑重新选(docs/product-rules/provider-groups.md §6.1)。
     * 只在 applyNow 且 Agent 在另一台电脑上时生效。
     */
    forceRelocation?: boolean;
    retryClientId?: string;
    /** Length of the next input, known only to the internal send path. */
    nextInputChars?: number;
    /**
     * 仅限 main 内部(不接受 IPC 传入)：供应商组为这个任务换电脑——引擎与模型不变、只换 Agent 所在位置
     * (docs/product-rules/provider-groups.md §6.1)。只在 applyNow 时生效。
     */
    providerGroupRelocation?: boolean;
    /**
     * 仅限 main 内部：供应商组换电脑的原因写进分隔条。`quota-rebalance` = 用户确认为了先用那台的配额换过去
     * (provider-groups.md §6.2「任务进行中换号」)。只在真正换了电脑时写。
     */
    providerGroupSwitchReason?: 'quota-rebalance';
    /** 仅限 main 内部(不接受 IPC 传入)：定时任务恢复原引擎时一并还原被临时插件引擎收窄的权限模式。 */
    permissionMode?: string;
    /** 仅限 main 内部(不接受 IPC 传入)：绑定自动化经 scheduledModelScope 临时切换或恢复原引擎。 */
    scheduledModelSwitch?: boolean;
    /** 仅限 main 内部：由智能路由选路或持续托管发起的切换，保留/更新智能路由绑定而不解绑。 */
    preserveModelGroupBinding?: boolean;
    modelGroupPickedKey?: string;
    /** 仅限 main 内部：记录此次路由切换的发起方与原因码。 */
    routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
    /**
     * 仅限 main 内部：智能路由选中的本机账号槽位(model-groups.md §3.5)。`changes` 为真表示任务换到同一供应商的另一个账号：
     * 引擎、模型、位置都没变也按换连接处理——关闭旧原生会话、全量交接、不续接停泊会话(原生历史属于原账号)。
     * `commit` 在切换提交后、新原生会话启动前把任务改绑到这个账号。只在 applyNow 时生效。
     */
    localSubscriptionAccount?: { changes: boolean; commit(): Promise<void> };
  },
): Promise<SessionAgentSwitchResult> {
  const ownerGeneration = deps.readOwnerGeneration?.();
  const { signal } = params;
  // Pi 跨引擎重建时同样要带上思考开关意图：不传就容易落到被控端镜像/默认值，
  // 与用户在意图期内刚改的开关不一致（device-link 远程场景最明显）。
  const thinkingEnabled = typeof params.thinking === 'boolean' ? params.thinking : undefined;
  throwIfAgentSwitchAborted(signal);
  const { sessionId, targetAgentKind, model, providerId, confirmedContextWindow, builtinTarget, agentDeviceId } =
    validateAgentSwitchRequest(params);
  if (!params.applyNow || params.supersedePendingSelection) await deps.pendingSwitches?.restore?.(sessionId);
  const supersededSelection = params.supersedePendingSelection ? deps.pendingSwitches?.get(sessionId) : undefined;
  let requestedAgentDeviceId = agentDeviceId;
  // Capture after cold hydration, before route admission can await another computer.
  const pendingRevisionAtStart = deps.pendingSwitches?.revision?.(sessionId);
  if (deps.readOwnerGeneration?.() !== ownerGeneration) throwIpcError('PRECONDITION_FAILED', 'Account changed while choosing a model');
  let normalizedProviderId =
    typeof providerId === 'string' ? providerId.trim() || null : providerId;

  const row = await readBeforeAgentSwitch(deps.getSessionRow(sessionId), signal);
  throwIfAgentSwitchAborted(signal);
  if (!row || row.status === 'deleted') {
    throwIpcError('NOT_FOUND', `Session ${sessionId} not found`);
  }
  if (params.runtimeSource === 'agent' && row.status === 'archived') {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'archived task cannot change harness');
  }
  if (row.source === 'review') {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Review task settings are fixed to the source task');
  }
  if (row.remoteHostId) {
    // SSH can run all three Harnesses, but cannot hand off an existing task between them.
    throwIpcError('SSH_HARNESS_SWITCH_UNSUPPORTED', 'agent switch is not supported for remote sessions');
  }
  const sourceIsPluginEngine = isPluginEngineKind(row.agentKind);
  const scheduledBaseline = parseScheduledModelBaseline(row.scheduledModelBaseline);
  const currentAgentDeviceId = row.agentDeviceId ?? null;
  const projectedAgentDeviceId = scheduledBaseline?.agentDeviceId === undefined
    ? currentAgentDeviceId
    : scheduledBaseline.agentDeviceId;
  const activeScheduledBaseline = scheduledBaseline && !scheduledBaseline.pendingBotProfileVersion
    && !params.applyNow
    && !params.scheduledModelSwitch
    && !params.configStaged
    && !params.runtimeSource
    && !params.modelChoiceCommit
    ? scheduledBaseline : null;

  // 停用轴准入(PR #744 review):意图登记与 applyNow 提交都要过裁决(applyNow 重入
  // 本函数时按最新目录再判一次)。目标路由被停用 → 抛错;隐式默认落点被停用而有
  // 启用替代拷贝 → 直接以显式来源落地(后续意图/提交/内存路由全部用改后的值)。
  // 插件引擎不在内置模型目录里，准入在读到任务行之后按本机此刻提供的引擎裁决(见下)。
  // 定时临时覆盖期间省略 agentDeviceId 时按投影基线的电脑判定，不按临时 DB 行误判本机/远程。
  if (deps.assertModelRouteUsable && builtinTarget) {
    const routeCheckAgentDeviceId = requestedAgentDeviceId === undefined
      ? (activeScheduledBaseline ? projectedAgentDeviceId : undefined)
      : requestedAgentDeviceId;
    const reroute = await readBeforeAgentSwitch(deps.assertModelRouteUsable(
      builtinTarget,
      model,
      typeof normalizedProviderId === 'string' ? normalizedProviderId : null,
      sessionId,
      routeCheckAgentDeviceId,
    ), signal);
    throwIfAgentSwitchAborted(signal);
    if (reroute && shouldApplyExclusiveProviderRerouteLive(normalizedProviderId)) {
      normalizedProviderId = reroute;
    }
  }
  const returningToScheduledBaseline = activeScheduledBaseline !== null
    && (builtinTarget
      ? activeScheduledBaseline.agentKind === builtinTarget
      : activeScheduledBaseline.agentKind === 'acp'
        && (activeScheduledBaseline.providerId ?? null) === (normalizedProviderId ?? null))
    && (requestedAgentDeviceId === undefined || requestedAgentDeviceId === projectedAgentDeviceId);
  const modelChoiceCommit = params.modelChoiceCommit && {
    ...params.modelChoiceCommit,
    scheduledBaseline: params.modelChoiceCommit.scheduledBaseline !== undefined
      ? params.modelChoiceCommit.scheduledBaseline : row.scheduledModelBaseline,
  };
  const baselineMode = parseScheduledModelBaseline(modelChoiceCommit?.scheduledBaseline)?.permissionMode;
  const permissionMode = params.permissionMode || (builtinTarget && baselineMode
    ? deps.resolveBuiltinPermissionMode?.(builtinTarget, baselineMode) ?? baselineMode : baselineMode);
  // 普通任务可切到本机或自己另一台电脑开放的插件引擎，并沿用文字交接。
  let pluginTarget: ReturnType<NonNullable<MakerSessionAgentSwitchHandlerDeps['admitPluginEngineTarget']>> | null = null;
  // 任务本来就在另一台电脑的这个插件引擎上(新建任务时选的，第三期)，调用方又没有点名另一台位置：这是原地的
  // 选择(同一引擎内换模型走 SET_MODEL，这里只撤销此前登记的换引擎意图)，位置不变。不能当成「换回本机」：
  // 本机可能没装这个插件，装了的话会把 Agent 悄悄从那台挪到本机。
  const stayingOnRemotePluginEngine = (!builtinTarget && sourceIsPluginEngine && !!row.agentDeviceId
    && (requestedAgentDeviceId === undefined || requestedAgentDeviceId === row.agentDeviceId)
    && (row.providerId ?? null) === (normalizedProviderId ?? null)
    && !(
      params.scheduledModelSwitch !== true
      && scheduledBaseline !== null
      && (scheduledBaseline.agentKind !== 'acp'
        || (scheduledBaseline.providerId ?? null) !== (normalizedProviderId ?? null)
        || (requestedAgentDeviceId ?? row.agentDeviceId) !== projectedAgentDeviceId)
    )) || (returningToScheduledBaseline && !builtinTarget && !!projectedAgentDeviceId);
  const pluginTargetDeviceId = builtinTarget ? null : requestedAgentDeviceId ?? null;
  if (!builtinTarget || (sourceIsPluginEngine && !returningToScheduledBaseline)) {
    // 从插件引擎换到内置引擎时目标位置照常：可以是另一台电脑或供应商组(下面按内置引擎换电脑裁决)。
    // 共享任务访客仍受只读/访客边界限制；其余所有非 review / 非 SSH 的会话（含普通、伙伴、IM、
    // Hook、侧边追问、定时任务与多 Agent 协同）均与内置引擎同等开放插件引擎切换。
    if (getDeviceLinkInvokeContext()?.sharedTask || !isPluginEngineSwitchSourceAllowed(row.source)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'this task cannot switch to or from a plugin engine yet');
    }
    if (!builtinTarget) {
      if (pluginTargetDeviceId && (isSharedTaskPeer(pluginTargetDeviceId) || parseProviderSharePeer(pluginTargetDeviceId))) {
        throwIpcError('PRECONDITION_FAILED', 'invalid plugin engine target device');
      }
      if (!stayingOnRemotePluginEngine && !pluginTargetDeviceId) requestedAgentDeviceId = null;
    }
    if (sourceIsPluginEngine && builtinTarget && normalizedProviderId === undefined) {
      // 留在行上的是插件引擎的标识，内置引擎不能沿用；未指定来源 = 走该引擎的默认来源。
      normalizedProviderId = null;
    }
  }
  const admitPluginTarget = async () => {
    const target = {
      providerId: normalizedProviderId as string,
      model,
      effort: params.effort,
      permissionMode: permissionMode ?? row.permissionMode ?? null,
    };
    if (!pluginTargetDeviceId) {
      if (!deps.admitPluginEngineTarget) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'plugin engines are not available here');
      }
      return deps.admitPluginEngineTarget(target);
    }
    if (!deps.admitRemotePluginEngineTarget) {
      throwIpcError('PRECONDITION_FAILED', 'switching to a plugin engine on another computer is not available here');
    }
    const admitted = await readBeforeAgentSwitch(deps.admitRemotePluginEngineTarget(pluginTargetDeviceId, target), signal);
    throwIfAgentSwitchAborted(signal);
    if (deps.readOwnerGeneration?.() !== ownerGeneration) {
      throwIpcError('PRECONDITION_FAILED', 'the signed-in account changed while choosing a plugin engine');
    }
    return admitted;
  };
  // 选择已在用的远程插件引擎时只撤销登记的切换。同一引擎内换模型另走 SET_MODEL。
  if (!builtinTarget && !stayingOnRemotePluginEngine) {
    pluginTarget = await admitPluginTarget();
  }
  // Orca Lead / Worker tasks live on this computer, so moving their Agent works like
  // a normal task (2026-10-16). An execution-device Worker's task also lives on this
  // computer (the one it runs on); since 2026-11-12 its Agent moves through the same
  // deferred handoff. Its remote-Lead identity is restored from the DB on rebuild, and
  // the send transaction refuses to deliver to the old Agent while an intent is pending.
  // Controllers only offer this when the host declares supportsOrcaRemoteWorkerAgentRelocation.
  if (params.beforeMutation) await params.beforeMutation();
  params.assertSelectionCurrent?.();

  const fromDbKind: DbEngineKind = sourceIsPluginEngine ? 'acp' : normalizeDbAgentKind(row.agentKind);
  const toDbKind: DbEngineKind = builtinTarget ? makerToDbAgentKind(builtinTarget) : 'acp';
  // 两个不同的插件引擎同为 'acp'，是不是同一个引擎看 providerId。
  const sameEngine = fromDbKind === toDbKind
    && (toDbKind !== 'acp' || (row.providerId ?? null) === (normalizedProviderId ?? null));
  let targetAgentDeviceId =
    requestedAgentDeviceId === undefined
      ? (activeScheduledBaseline ? projectedAgentDeviceId : currentAgentDeviceId)
      : requestedAgentDeviceId;
  // 换到供应商组那一项、要换电脑：由组按它此刻的状态选一台能用的电脑，不直接落到组所在电脑本身
  // (docs/product-rules/provider-groups.md §6，2026-10-11 用户反馈)。登记意图时不选，真正提交时按那一刻的状态选。
  let groupResolvedToCurrentPosition = false;
  let commitProviderGroupBinding: (() => Promise<void>) | undefined;
  // 切换已提交后，绑定文件失败不能把整次切换当成未发生，否则重试会丢掉原电脑的交接。
  async function commitBindingAfterSwitch(): Promise<void> {
    try {
      await commitProviderGroupBinding?.();
    } catch (error) {
      deps.log.warn('agent-switch: provider group binding save failed after switch committed', {
        sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
  async function clearBindingAfterSwitch(): Promise<void> {
    try {
      await deps.clearProviderGroupBinding?.(sessionId);
    } catch (error) {
      deps.log.warn('agent-switch: provider group binding clear failed after switch committed', {
        sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // 同机换来源时的组选只服务于用户亲手选择的来源。系统配置对齐、定时模型覆盖、智能路由等内部调用方
  // 已经定好来源与位置，并在切换后按原路线继续应用，组选改写会让两边不一致(PR #11873 review)。
  const userChoseSource = params.configStaged !== true && params.scheduledModelSwitch !== true &&
    params.preserveModelGroupBinding !== true && !params.localSubscriptionAccount;
  if (
    builtinTarget &&
    params.applyNow === true &&
    params.providerGroupRelocation !== true &&
    (targetAgentDeviceId !== currentAgentDeviceId ||
      (userChoseSource && typeof normalizedProviderId === 'string' && normalizedProviderId !== row.providerId)) &&
    deps.resolveProviderGroupTarget
  ) {
    const chosen = await readBeforeAgentSwitch(deps.resolveProviderGroupTarget(sessionId, {
      agentKind: builtinTarget,
      model,
      providerId: typeof normalizedProviderId === 'string' ? normalizedProviderId : null,
      agentDeviceId: targetAgentDeviceId,
      current: { agentDeviceId: currentAgentDeviceId, providerId: row.providerId ?? null },
    }), signal);
    throwIfAgentSwitchAborted(signal);
    if (chosen) {
      targetAgentDeviceId = chosen.agentDeviceId;
      requestedAgentDeviceId = chosen.agentDeviceId;
      normalizedProviderId = chosen.providerId;
      // 组把这次换电脑选回了当前位置：下面会撞上同引擎同位置的 no-op 分支——但这次
      // 提交本来就是新模型 / effort / fastMode 落地的时刻(登记意图时还没经过组选，
      // 不是走 selectSameAgentModel 的 picker 直选)，no-op 会悄悄丢弹已选的新设置
      // (greptile-apps P1, PR #5792 review)。标记后改走真正的同引擎模型应用路径。
      groupResolvedToCurrentPosition = true;
      // 绑定推迟到本次切换真正提交成功再写：下面还要做目标目录校验和实际交接，
      // 失败时不应该已经持久化新绑定(chatgpt-codex-connector P2, PR #5792 review)。
      commitProviderGroupBinding = chosen.commitBinding;
    }
  }
  const agentDeviceChanges = targetAgentDeviceId !== currentAgentDeviceId;
  const projectedAgentDeviceChanges = targetAgentDeviceId !== projectedAgentDeviceId;
  // 未恢复的 scheduledModelBaseline 正向界面投影另一套路由时，界面不知道物理行已临时切到目标插件引擎，
  // 因此发来的是 switchSessionAgent 而不是 SET_MODEL；不能按同引擎 no-op 吃掉用户的显式选择。
  const scheduledBaselineHidesAcpTarget =
    toDbKind === 'acp'
    && params.scheduledModelSwitch !== true
    && scheduledBaseline !== null
    && (scheduledBaseline.agentKind !== 'acp'
      || (scheduledBaseline.providerId ?? null) !== (normalizedProviderId ?? null)
      || projectedAgentDeviceChanges);
  // 组内同一台电脑可有多个独立连接。换连接必须关闭旧原生会话并全量交接，不能落入同引擎 no-op，
  // 也不能把旧账号的停泊会话或原生历史交给新账号。只认组内立即执行／组选结果，不改变普通换模型语义。
  const providerConnectionChanges =
    (params.providerGroupRelocation === true || groupResolvedToCurrentPosition) && params.applyNow === true
    && !agentDeviceChanges && normalizedProviderId !== undefined && normalizedProviderId !== row.providerId;
  // 位置不变的强制换电脑(只认内部 applyNow 调用，且 Agent 在另一台电脑上)：交接、提交、分隔条都按换电脑处理。
  const forcedRelocation =
    !agentDeviceChanges && params.forceRelocation === true && params.applyNow === true && targetAgentDeviceId !== null;
  const relocating = agentDeviceChanges || forcedRelocation;
  const subscriptionAccountChanges = params.applyNow === true && params.localSubscriptionAccount?.changes === true;
  const rebuildingRoute = relocating || providerConnectionChanges || subscriptionAccountChanges;
  // 协同任务点了别处的供应商组、组又选回当前位置：同引擎原地换模型在发送时要用点选时核对过的窗口，
  // 而这次点选按换电脑登记、没有窗口确认，换到更小窗口的模型时会一直卡在发送前。用户已确认过按交接
  // 重新开始，这里照此全量交接重建，不走原地换模型。
  const orcaGroupReturnRebuild = groupResolvedToCurrentPosition && (!!row.orcaRole || !!parseOrcaRemoteLead(row.orcaRemoteLead)) && fromDbKind === toDbKind;
  // 落到另一台电脑的完整切换(换引擎或换电脑)：登记与落地前都按那台的目录裁决。同引擎同位置
  // 的模型选择走 selectSameAgentModel，在 SET_MODEL 链路里裁决。
  let remoteHandoffWindow: number | null | void = undefined;
  // 插件引擎由 admitPluginTarget 按执行电脑的目录裁决。内置引擎还需要核对上下文窗口。
  if (builtinTarget && targetAgentDeviceId && (rebuildingRoute || orcaGroupReturnRebuild || fromDbKind !== toDbKind)) {
    remoteHandoffWindow = await readBeforeAgentSwitch(deps.assertAgentDeviceRouteUsable?.(
      targetAgentDeviceId,
      builtinTarget,
      model,
      typeof normalizedProviderId === 'string' ? normalizedProviderId : null,
      ...(params.requireLiveRemoteAdmission ? [{ live: true as const }] as const : []),
    ), signal);
    if (params.beforeMutation) await params.beforeMutation();
    throwIfAgentSwitchAborted(signal);
    params.assertSelectionCurrent?.();
  }
  if (returningToScheduledBaseline) {
    // 选回定时任务临时覆盖前保存的原引擎基线：只撤销此前登记的切换意图并返回 sameEngineRevision，
    // 不走 selectSameAgentModel（避免作用在临时 DB 行上），由调用方继续走 SET_MODEL 更新基线。
    let sameEngineRevision: number | undefined;
    if (deps.pendingSwitches?.clearIfRevision && pendingRevisionAtStart !== undefined) {
      const clearedRevision = await deps.pendingSwitches.clearIfRevision(
        sessionId,
        pendingRevisionAtStart,
      );
      if (clearedRevision === null) {
        return {
          switched: false,
          agentKind: targetAgentKind,
          model,
          engineReady: true,
          sameEngineSuperseded: true,
        };
      }
      sameEngineRevision = clearedRevision;
    } else {
      await deps.pendingSwitches?.clear(sessionId);
    }
    deps.onPendingSwitchChanged?.(sessionId, null);
    return {
      switched: false,
      agentKind: targetAgentKind,
      model,
      engineReady: true,
      ...(sameEngineRevision !== undefined ? { sameEngineRevision } : {}),
    };
  }
  if (sameEngine && !rebuildingRoute && !orcaGroupReturnRebuild && !scheduledBaselineHidesAcpTarget) {
    // Only picker calls stage a model choice here. Internal cross-engine apply/recovery
    // callers retain the existing same-engine no-op; send consumes staged choices below.
    // 同一个插件引擎内换模型直接走 SET_MODEL(立即生效，见 sessionRuntimeSelectionApply)，
    // 这里只撤销此前登记的跨引擎意图。
    if (deps.selectSameAgentModel && toDbKind !== 'acp' && (!params.applyNow || groupResolvedToCurrentPosition)) {
      // 重登记可能不带思考意图(旧调用方 / 只改 effort·Fast)：仍指向同一个目标时
      // 继承既有 intent，否则登记时的快照被覆盖成 undefined，结算回放会丢掉思考
      // 档位收敛；目标已换（改选到别的模型）时不继承——旧模型的开关不适用，
      // 宁可当未提供，让运行时按目标模型自己的能力处理。
      const existingIntent = deps.pendingSwitches?.get?.(sessionId);
      const sameTarget =
        existingIntent !== undefined &&
        existingIntent.model === model &&
        (existingIntent.providerId ?? null) === (normalizedProviderId ?? null);
      const thinking =
        typeof params.thinking === 'boolean'
          ? params.thinking
          : sameTarget
            ? existingIntent?.thinking
            : undefined;
      const result = await deps.selectSameAgentModel(sessionId, {
        targetAgentKind,
        model,
        providerId: normalizedProviderId,
        ...(typeof params.effort === 'string' ? { effort: params.effort } : {}),
        ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
        ...(typeof thinking === 'boolean' ? { thinking } : {}),
        sameAgentSelection: true,
        ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
        ...(params.runtimeSource ? { runtimeSource: params.runtimeSource } : {}),
        ...(params.configStaged === true ? { configStaged: true } : {}),
        ...(params.preserveModelGroupBinding === true ? { preserveModelGroupBinding: true } : {}),
        ...(params.modelGroupPickedKey ? { modelGroupPickedKey: params.modelGroupPickedKey } : {}),
        ...(params.routeChangeAttribution ? { routeChangeAttribution: params.routeChangeAttribution } : {}),
        ...(modelChoiceCommit ? { modelChoiceCommit } : {}),
      }, params.applyNow === true, params.assertSelectionCurrent, params.beforeMutation);
      // 组选回当前位置并且模型应用真正成功(非 deferred/superseded)时才持久化新绑定；
      // 没落地的调用不应该殊到已纳入组(chatgpt-codex-connector P2, PR #5792 review)。
      if (groupResolvedToCurrentPosition && !result.deferred && !result.superseded) {
        await commitBindingAfterSwitch();
      }
      return {
        switched: false,
        agentKind: targetAgentKind,
        model,
        engineReady: true,
        deferred: result.deferred,
        ...(result.superseded ? { sameEngineSuperseded: true } : {}),
      };
    }
    // 同引擎 = 纯模型切换,调用方应走 SET_MODEL;这里按 no-op 成功返回。
    // 顺带清 pending:用户先登记了跨引擎切换、又选回当前引擎 = 改主意取消。
    let sameEngineRevision: number | undefined;
    if (deps.pendingSwitches?.clearIfRevision && pendingRevisionAtStart !== undefined) {
      const clearedRevision = await deps.pendingSwitches.clearIfRevision(
        sessionId,
        pendingRevisionAtStart,
      );
      if (clearedRevision === null) {
        return {
          switched: false,
          agentKind: targetAgentKind,
          model,
          engineReady: true,
          sameEngineSuperseded: true,
        };
      }
      sameEngineRevision = clearedRevision;
    } else {
      // 最小测试 harness / 旧内嵌调用方没有修订能力时维持原 no-op 清除语义。
      await deps.pendingSwitches?.clear(sessionId);
    }
    deps.onPendingSwitchChanged?.(sessionId, null);
    return {
      switched: false,
      agentKind: targetAgentKind,
      model,
      engineReady: true,
      ...(sameEngineRevision !== undefined ? { sameEngineRevision } : {}),
    };
  }

  // 跨引擎选择比此前登记的凭证切换更新；即使旧切换已在 await close，清掉登记后
  // 它也会在收口前重读并放弃，避免 DB 已是新 agent、内存 route 却被旧 provider 覆盖。
  if (params.onRelocationMutationStart) params.assertSelectionCurrent?.();
  deps.supersedePendingCredentialSwitch?.(sessionId);

  // 意图制:外部调用(非 applyNow)一律只登记意图——空闲/运行中同一语义,
  // 用户反复改选零成本;renderer 乐观显示意图,真切换在下一条消息发送时刻执行。
  // 重复登记 = 覆盖(同一意图的最新表达);但只改档位/Fast 的重登记(旧调用方不带
  // 思考意图)仍指向同一目标时继承旧值——登记快照被覆盖成 undefined 后,发送回放
  // 会丢掉思考开关。目标已换则不继承:旧目标的开关不适用于新目标。
  if (!params.applyNow && deps.pendingSwitches) {
    const existingIntent = deps.pendingSwitches.get?.(sessionId);
    const sameTarget =
      existingIntent !== undefined &&
      existingIntent.targetAgentKind === targetAgentKind &&
      existingIntent.model === model &&
      (existingIntent.providerId ?? null) === (normalizedProviderId ?? null);
    const thinking =
      typeof params.thinking === 'boolean'
        ? params.thinking
        : sameTarget
          ? existingIntent?.thinking
          : undefined;
    const intent: PendingAgentSwitchIntent = {
      ...(row.source === 'scheduler' && params.localWindowRequest && (sourceIsPluginEngine || !builtinTarget)
        ? { localAutomationSwitch: true } : {}),
      ...(params.runtimeSource ? { runtimeSource: params.runtimeSource } : {}),
      ...(params.configStaged === true ? { configStaged: true } : {}),
      ...(params.preserveModelGroupBinding === true ? { preserveModelGroupBinding: true } : {}),
      ...(params.modelGroupPickedKey ? { modelGroupPickedKey: params.modelGroupPickedKey } : {}),
      ...(params.routeChangeAttribution ? { routeChangeAttribution: params.routeChangeAttribution } : {}),
      targetAgentKind,
      model,
      providerId: normalizedProviderId,
      ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
      ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
      ...(typeof thinking === 'boolean' ? { thinking } : {}),
      // 即使物理行与目标在同一台电脑，若未恢复的 scheduledModelBaseline 正向界面投影另一台电脑，
      // 或切到远端插件引擎需要回放目标目录，仍须显式携带 targetAgentDeviceId(含 null = 任务所在电脑)，
      // 避免界面回落到被投影的旧设备而找不到本机插件引擎或错读远端目录。
      ...((agentDeviceChanges || projectedAgentDeviceChanges || (!builtinTarget && targetAgentDeviceId !== null))
        ? { targetAgentDeviceId }
        : {}),
    };
    if (deps.pendingSwitches.canRememberRemoteSelection?.() && targetAgentDeviceId && isUserPendingAgentSwitchIntent(intent) &&
        (!isDeviceLinkInvoke() || readDeviceLinkModelSelectionOrigin() === 'owner') && !intent.localAutomationSwitch) {
      intent.targetAgentDeviceId = targetAgentDeviceId;
      intent.rememberRemoteSelection = true;
    }
    await deps.pendingSwitches.set(sessionId, intent, params);
    if (!intent.rememberRemoteSelection && !params.configStaged && !params.providerGroupRelocation && !params.scheduledModelSwitch && !params.preserveModelGroupBinding) {
      unbindModelGroupSession(sessionId);
    }
    deps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(intent));
    deps.log.info('agent-switch: intent registered (applies on next send)', {
      sessionId,
      targetAgentKind,
      model,
      ...(agentDeviceChanges ? { agentDeviceChange: targetAgentDeviceId ? 'other-device' : 'task-device' } : {}),
    });
    return {
      switched: false, agentKind: targetAgentKind, model, engineReady: true, deferred: true,
      pendingSwitchRevision: deps.pendingSwitches.revision?.(sessionId),
    };
  }

  const live = deps.getLiveSession(sessionId);
  if (live?.isTurnRunning()) {
    // applyNow 只应在空闲时被调用(applyPendingAgentSwitchIfIdle 已前置检查);
    // 竞态兜底:仍在跑就拒绝,绝不打断进行中的 turn。
    throwIpcError('SESSION_RUNNING', `Session ${sessionId} is running a turn`);
  }
  // 交接注册表代次:必须在读历史**之前**取。下面到 setPendingHandoff 之间全是异步活,
  // 期间用户可能 /clear——带上它,过期的写入会被 registry 丢弃而不是盖掉墓碑。
  const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
  // 交接素材与停泊绑定先于任何状态变更取得(失败不留半切换状态)。
  // Phase 2:目标引擎有停泊原生会话 → resume + 增量交接(只补离开期间的进展,
  // 工作状态区仍按全量历史提取);无绑定 → v1 全量交接 + 全新原生会话。
  // 换电脑不复用目标电脑旧的停泊记录；同机回切也只认在本机离场的线程，
  // 避免把另一台电脑上的原生会话误当成本机可续接的历史。
  // 插件引擎不能导入别处的历史，也不复用它此前的原生会话：切到插件引擎总带完整交接。
  // 切回内置引擎照常找它停泊的原生会话(插件引擎的边界行不会被当成内置引擎的停泊记录)。
  const parked = deps.findParkedEngineSession && toDbKind !== 'acp' && !rebuildingRoute && !orcaGroupReturnRebuild
    ? await readBeforeAgentSwitch(deps.findParkedEngineSession(sessionId, toDbKind, currentAgentDeviceId), signal)
    : null;
  const fullSourceMessages = await readBeforeAgentSwitch(deps.listMessagesForHandoff(sessionId), signal);
  throwIfAgentSwitchAborted(signal);
  const fromEngineName = fromDbKind === 'acp'
    ? deps.describePluginEngine?.(row.providerId) ?? PLUGIN_ENGINE_FALLBACK_LABEL
    : null;
  const toEngineName = pluginTarget?.engineName ?? null;
  const handoffOptsBase = {
    // 同引擎换电脑时两边引擎名相同，标出旧的那段跑在另一台电脑上。
    fromLabel: relocating
      ? `${fromEngineName ?? agentEngineLabel(fromDbKind)} (on a different computer)`
      : fromEngineName ?? agentEngineLabel(fromDbKind),
    toLabel: toEngineName ?? agentEngineLabel(toDbKind),
    // 附带早期原文检索指引(get_chat_history / search_chat_history 定向到本会话)。
    sessionId,
    reason: 'agent-switch' as const,
    // Only the local ACP endpoint's reports are available here; remote and shared targets keep the fallback.
    targetContextWindow: !builtinTarget
      ? (!targetAgentDeviceId && pluginTarget && typeof normalizedProviderId === 'string'
        ? deps.resolveLocalPluginHandoffWindow?.(normalizedProviderId, pluginTarget.model) ?? null
        : null)
      : targetAgentDeviceId
        ? remoteHandoffWindow ?? null
        : await readBeforeAgentSwitch(deps.resolveHandoffWindow?.({
            sessionId, agent: builtinTarget, model,
            providerId: normalizedProviderId === undefined ? row.providerId : normalizedProviderId,
            agentDeviceId: null,
          }), signal),
    ...(!builtinTarget
      ? (() => {
          const maxUtf8Bytes = resolvePluginHandoffMaxUtf8Bytes(normalizedProviderId ?? row.providerId);
          return {
            nextInputChars: params.nextInputChars,
            ...(maxUtf8Bytes !== undefined ? { maxUtf8Bytes } : {}),
          };
        })()
      : {}),
    ...(await readBeforeAgentSwitch(switchCompanionRecall(deps, sessionId), signal)),
  };
  let full: ReturnType<typeof buildHandoff> | undefined;
  const buildFullHandoff = () => full ??= buildHandoff(fullSourceMessages, handoffOptsBase);
  let replay: ReturnType<typeof buildHandoff>;
  if (parked) {
    const deltaMessages = await readBeforeAgentSwitch(deps.listMessagesForHandoff(sessionId, {
      createdAt: parked.watermarkCreatedAt,
      rowid: parked.watermarkRowid,
    }), signal);
    replay = buildHandoff(deltaMessages, {
      ...handoffOptsBase,
      mode: 'delta',
      workStateMessages: fullSourceMessages,
    });
  } else {
    replay = buildFullHandoff();
  }

  let handoff = replay.handoff;

  // Orca Lead 或智能路由持续托管离开另一台电脑时，旧远程 Session 的 close 请求可能因对方不可达而没送到；
  // 这种链路失败不该挡住 Lead 或智能路由自动接替离开故障电脑(普通任务与 Worker 手动切换的关闭失败语义不变)。
  const orcaLeadOrManagedLeavingRemote =
    (row.orcaRole === 'lead' || params.preserveModelGroupBinding === true)
    && currentAgentDeviceId !== null
    && targetAgentDeviceId !== currentAgentDeviceId;

  return deps.withCloseSuppressed(sessionId, async () => {
    // Account handoff authority or companion configuration can change while history is read.
    if (subscriptionAccountChanges || (params.providerGroupRelocation && row.source === 'bot')) {
      await params.beforeMutation?.();
    }
    throwIfAgentSwitchAborted(signal);
    params.assertSelectionCurrent?.();
    if (live) {
      if (params.onRelocationMutationStart) {
        params.assertSelectionCurrent?.();
        const currentLive = deps.getLiveSession(sessionId);
        if (currentLive && currentLive !== live) throw new Error('Session runtime changed during agent relocation');
        // History reads may have outlived the source. A no-op/already-started
        // close must not admit recovery before the later route commit.
        if (currentLive && !currentLive.hasStartedClosing?.()) params.onRelocationMutationStart();
      }
      try {
        await deps.closeSession(sessionId);
      } catch (error) {
        const linkCode = orcaLeadOrManagedLeavingRemote ? agentSwitchLinkCloseErrorCode(error) : null;
        if (!linkCode) throw error;
        // 旧远程 Session 的 close 已在本地 finish/dispose；链路失败只表示 close 请求没送到对方。
        // Maker 把该实例标成 error 仍占 activeSessions，bootstrap/lazy-create 会再 close 一次后换新。
        deps.log.warn('agent-switch: close failed while leaving a remote computer; continuing', {
          sessionId,
          code: linkCode,
        });
      }
    }

    let relocatedNativeId: string | null = null;
    let sourceNativeId = row.sdkSessionId;
    let nativeBootstrapReady = false;
    const probeQuotaNativeResume = params.providerGroupSwitchReason === 'quota-rebalance'
      && rebuildingRoute && fromDbKind === toDbKind && !forcedRelocation
      && !isProviderShareAgentDeviceId(currentAgentDeviceId)
      && !isProviderShareAgentDeviceId(targetAgentDeviceId);
    const assertTransferCurrent = () => {
      if (deps.readOwnerGeneration?.() !== ownerGeneration) throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
      throwIfAgentSwitchAborted(signal);
      params.assertSelectionCurrent?.();
      if (handoffGeneration !== undefined && deps.readPendingHandoffGeneration?.(sessionId) !== handoffGeneration) {
        throw new Error('Session history changed during agent relocation');
      }
    };
    const closeFailedNativeSession = async () => {
      if (!deps.getLiveSession(sessionId)) return;
      try {
        await deps.closeSession(sessionId);
      } catch (error) {
        // The failed target is only cleanup. Its link cannot veto source rollback
        // or the atomic removal of an unusable native ID and restored boundary.
        deps.log.warn('agent-switch: failed native session cleanup failed; continuing fallback', {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const restoreNativeProbeSource = async (error: unknown) => {
      // Cancel/selection changes still restore the source, but never restore old
      // history after clear or write the previous owner's route into a new account.
      const assertProbeOwner = () => {
        if (deps.readOwnerGeneration?.() !== ownerGeneration
          || (handoffGeneration !== undefined && deps.readPendingHandoffGeneration?.(sessionId) !== handoffGeneration)) {
          throw error;
        }
      };
      assertProbeOwner();
      await closeFailedNativeSession();
      assertProbeOwner();
      await deps.applyAgentSwitchToDb(sessionId, {
        agentKind: fromDbKind, model: row.model ?? model, providerId: row.providerId,
        sdkSessionId: sourceNativeId, agentDeviceId: currentAgentDeviceId,
      });
      assertProbeOwner();
      deps.setSessionProvider(sessionId, row.providerId);
      assertTransferCurrent();
    };
    if (builtinTarget && relocating && !forcedRelocation && fromDbKind === toDbKind && deps.relocateNativeHistory) {
      // Close flushes the last native ID. Never snapshot the pre-close ID after a native fork/compact.
      const fresh = await deps.getSessionRow(sessionId);
      assertTransferCurrent();
      if (!fresh) throw new Error('Session no longer exists');
      sourceNativeId = fresh.sdkSessionId;
      if (fresh.sdkSessionId && fresh.workingDir) {
        try {
          relocatedNativeId = await deps.relocateNativeHistory({
            sessionId, kind: builtinTarget, nativeId: fresh.sdkSessionId, workingDir: fresh.workingDir,
            fromDevice: currentAgentDeviceId, toDevice: targetAgentDeviceId, assertCurrent: assertTransferCurrent,
          });
        } catch (error) {
          assertTransferCurrent();
          deps.log.warn('agent-switch: native history unavailable; using handoff replay', {
            sessionId, error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (relocatedNativeId) {
        // History is already in the native session. Only explain the changed execution environment.
        handoff = nativeRelocationHandoff(await deps.peekPendingHandoff?.(sessionId));
      }
    }
    if (rebuildingRoute) assertTransferCurrent();

    // Revalidate before probing or committing the target route.
    const revalidateRoute = async () => {
      if (!builtinTarget) {
        // 读历史、关旧引擎期间插件可能被停用：提交前按此刻的引擎再准入一次。
        pluginTarget = await admitPluginTarget();
        return;
      }
      if (!deps.assertModelRouteUsable) return;
      const rerouteAtCommit = await deps.assertModelRouteUsable(
        builtinTarget, model, typeof normalizedProviderId === 'string' ? normalizedProviderId : null,
        sessionId, requestedAgentDeviceId,
      );
      if (rerouteAtCommit && typeof normalizedProviderId !== 'string') normalizedProviderId = rerouteAtCommit;
    };
    await revalidateRoute();
    if (rebuildingRoute) assertTransferCurrent();

    if (probeQuotaNativeResume && relocatedNativeId) {
      // Probe before publishing the boundary. A failed probe restores the source
      // route first so that an unavailable target leaves the source ready to send.
      await deps.applyAgentSwitchToDb(sessionId, {
        agentKind: toDbKind, model, providerId: normalizedProviderId,
        sdkSessionId: relocatedNativeId, agentDeviceId: targetAgentDeviceId,
      });
      if (normalizedProviderId !== undefined) deps.setSessionProvider(sessionId, normalizedProviderId);
      try {
        assertTransferCurrent();
        await bootstrapSwitchedSessionWithThinking(deps, sessionId, thinkingEnabled, true);
        assertTransferCurrent();
        if (deps.getLiveSession(sessionId)?.sdkSessionId !== relocatedNativeId) {
          throw new Error('Native history resume did not restore the transferred session');
        }
        nativeBootstrapReady = true;
      } catch (error) {
        await restoreNativeProbeSource(error);
        // An unavailable target cannot accept replay either. The caller sends on
        // the restored source route (provider-groups.md §6.2「换不过去」).
        if (isSwitchTargetUnavailable(error)) {
          deps.log.warn('agent-switch: quota relocation target cannot take the task; staying on the source', {
            sessionId, error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        relocatedNativeId = null;
        replay = buildFullHandoff();
        handoff = replay.handoff;
        deps.log.warn('agent-switch: native quota relocation failed; restored source before replay fallback', {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (subscriptionAccountChanges || (params.providerGroupRelocation && row.source === 'bot')) {
      await params.beforeMutation?.();
    }
    if (rebuildingRoute) assertTransferCurrent();
    params.assertSelectionCurrent?.();
    params.onRelocationMutationStart?.();
    // ---- commit point:此后切换生效 ----
    try {
      await deps.applyAgentSwitchToDb(sessionId, pluginTarget
        // 插件引擎：空串表示使用引擎默认档位，必须覆盖上一个模型的档位。
        // 没有 Fast，权限模式收窄到它提供的范围；不续接任何原生会话。
        ? {
            agentKind: toDbKind,
            model,
            providerId: normalizedProviderId,
            sdkSessionId: null,
            effort: pluginTarget.effort,
            fastMode: false,
            permissionMode: pluginTarget.permissionMode,
            ...(agentDeviceChanges ? { agentDeviceId: targetAgentDeviceId } : {}),
          }
        : {
            agentKind: toDbKind,
            model,
            providerId: normalizedProviderId,
            sdkSessionId: relocatedNativeId ?? parked?.sdkSessionId ?? null,
            ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
            ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            // 同机换连接／组选回的当前位置在另一台电脑时也带上位置：提交按它判断窗口该查哪台的目录，不能拿本机目录。
            ...(agentDeviceChanges || ((orcaGroupReturnRebuild || providerConnectionChanges) && targetAgentDeviceId)
              ? { agentDeviceId: targetAgentDeviceId }
              : {}),
          }, ...(modelChoiceCommit ? [modelChoiceCommit] as const : []));
    } catch (error) {
      // A successful probe already persisted and opened the target. If the final
      // settings write fails, the caller must see the original route, not a half switch.
      if (nativeBootstrapReady) await restoreNativeProbeSource(error);
      throw error;
    }
    if (params.supersedePendingSelection && deps.pendingSwitches) {
      // The route write already replaced the durable choice. Forget only the superseded
      // in-memory intent, leaving the receipt and any newer choice intact.
      if (deps.pendingSwitches.get(sessionId) === supersededSelection) {
        deps.pendingSwitches.forget?.(sessionId);
      }
      if (!deps.pendingSwitches.get(sessionId)) deps.onPendingSwitchChanged?.(sessionId, null);
    }
    if (normalizedProviderId !== undefined) {
      deps.setSessionProvider(sessionId, normalizedProviderId);
    }
    if (typeof thinkingEnabled === 'boolean' && builtinTarget) {
      // 跨引擎切换提交后把用户的思考选择落到本机偏好镜像：普通 send 的 lazy-create
      // 只读镜像（不经过 bootstrap），否则远端推送未回流时会用旧值建会话。
      deps.rememberThinkingIntent?.({
        agentKind: builtinTarget,
        providerId: normalizedProviderId ?? row.providerId ?? null,
        model,
        thinking: thinkingEnabled,
      });
    }
    // DB 已过 commit point，切换生效：此刻再持久化组内绑定，前面的目录校验 /
    // closeSession / assertModelRouteUsable 任何一步抛错都不会让新绑定抔先持久化
    // (chatgpt-codex-connector P2, PR #5792 review)。
    if (commitProviderGroupBinding) {
      await commitBindingAfterSwitch();
    } else if (toDbKind === 'acp') {
      await clearBindingAfterSwitch();
    }
    if (params.applyNow === true && params.localSubscriptionAccount) {
      try {
        await params.localSubscriptionAccount.commit();
      } catch (error) {
        deps.log.warn('agent-switch: subscription account binding failed after switch committed', {
          sessionId,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!params.configStaged && !params.providerGroupRelocation && !params.scheduledModelSwitch && !params.preserveModelGroupBinding) {
      unbindModelGroupSession(sessionId);
    }

    const committedProviderId =
      normalizedProviderId === undefined ? row.providerId : normalizedProviderId;
    const switchActor: SessionRuntimeRouteChangeActor =
      params.routeChangeAttribution?.by ??
      (params.providerGroupRelocation
        ? 'provider-group'
        : params.scheduledModelSwitch
          ? 'scheduler'
          : params.runtimeSource === 'agent'
            ? 'agent'
            : params.configStaged
              ? 'config-sync'
              : 'user');
    const switchReason = sanitizeRouteChangeReason(
      params.routeChangeAttribution?.reason ??
        (params.providerGroupSwitchReason ??
          (params.providerGroupRelocation
            ? 'unavailable'
            : params.scheduledModelSwitch
              ? 'scheduled'
              : params.configStaged
                ? 'config-sync'
                : 'explicit')),
    );
    const switchAttribution = {
      at: new Date().toISOString(),
      by: switchActor,
      reason: switchReason,
    };
    recordSessionRuntimeRouteChange(
      sessionId,
      {
        at: switchAttribution.at,
        by: switchAttribution.by,
        reason: switchAttribution.reason,
        from: {
          agentKind: dbToMakerEngineKind(fromDbKind),
          model: row.model,
          providerId: row.providerId,
          agentDeviceId: currentAgentDeviceId,
        },
        to: {
          agentKind: targetAgentKind,
          model,
          providerId: committedProviderId,
          agentDeviceId: targetAgentDeviceId,
        },
      },
      { force: forcedRelocation },
    );

    const boundaryContent: AgentSwitchBoundaryContent = {
      fromAgentKind: fromDbKind,
      toAgentKind: toDbKind,
      fromModel: row.model,
      toModel: model,
      fromProviderId: row.providerId,
      toProviderId: committedProviderId,
      fromSdkSessionId: row.sdkSessionId,
      handoff,
      ...(!relocatedNativeId ? { handoffCoverage: replay.handoffCoverage } : {}),
      resumed: !!(relocatedNativeId || parked),
      ...(relocating && fromDbKind === toDbKind ? { nativeHistory: relocatedNativeId ? 'restored' as const : 'fallback' as const } : {}),
      consumed: false,
      // Always record where this engine left from, including same-device engine
      // switches: a later relocation must not make an old local boundary look
      // resumable. The renderer only treats toAgentDeviceId as a device change,
      // so a same-device boundary stays visually unchanged.
      fromAgentDeviceId: currentAgentDeviceId,
      ...(relocating
        ? {
            toAgentDeviceId: targetAgentDeviceId,
            // 强制换电脑时实际运行的电脑由对方选，本机不知道是哪台(也不该显示)：分隔条写「另一台电脑」。
            fromAgentDeviceName: forcedRelocation ? null : deps.describeAgentDevice?.(currentAgentDeviceId) ?? null,
            toAgentDeviceName: forcedRelocation ? null : deps.describeAgentDevice?.(targetAgentDeviceId) ?? null,
            ...(params.providerGroupSwitchReason ? { switchReason: params.providerGroupSwitchReason } : {}),
          }
        : {}),
      ...(fromDbKind === 'acp' ? { fromEngineName: deps.describePluginEngine?.(row.providerId) ?? undefined } : {}),
      ...(pluginTarget ? { toEngineName: pluginTarget.engineName } : {}),
      attribution: switchAttribution,
    };
    let boundaryClientId: string | null = null;
    try {
      boundaryClientId = await deps.insertBoundaryMessage(sessionId, boundaryContent);
    } catch (err) {
      // 降级:分隔条缺失是外观问题;注入语义由下面的内存 pending 保住(本进程内)。
      deps.log.warn('agent-switch: boundary message insert failed (degraded)', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    const retry = !relocatedNativeId && !parked
      ? buildUserReplayHandoff(fullSourceMessages, handoffOptsBase, params.retryClientId) : undefined;
    if (retry) deps.setPendingHandoff(sessionId, handoff, handoffGeneration, retry);
    else deps.setPendingHandoff(sessionId, handoff, handoffGeneration);

    let engineReady = true;
    let bootstrapError: string | undefined;
    let resumed = !!(relocatedNativeId || parked);
    let retryPending = false;
    // resume 模式无视 skipBootstrap:只有 eager spawn 才能确定性观测 resume 失败
    // 并在同一事务内回落全量交接;交给 lazy-create 的话,失效的停泊 id 会让之后
    // 每次发送反复失败且无人回落。
    // 插件引擎不在这里提前启动：下一条消息的 lazy-create 按任务行启动它(插件引擎任务只在本机、
    // 只走普通发送，见上面的准入)。
    if (toDbKind !== 'acp' && !nativeBootstrapReady && (relocatedNativeId || parked || !params.skipBootstrap)) {
      try {
        await bootstrapSwitchedSessionWithThinking(deps, sessionId, thinkingEnabled, !!relocatedNativeId);
        if (rebuildingRoute) assertTransferCurrent();
        if (relocatedNativeId && deps.getLiveSession(sessionId)?.sdkSessionId !== relocatedNativeId) {
          throw new Error('Native history resume did not restore the transferred session');
        }
      } catch (err) {
        if (rebuildingRoute) assertTransferCurrent();
        if (relocatedNativeId || parked) {
          if (relocatedNativeId) {
            await closeFailedNativeSession();
            assertTransferCurrent();
          }
          // ---- resume 回落:清停泊 id → 换全量交接 → 全新原生会话重试 ----
          // 停泊原生会话可能已失效(transcript 被清理、CLI 升级不兼容等),这些
          // 只有 spawn 时才暴露。回落是确定性代码路径,不留半 resume 状态。
          deps.log.warn('agent-switch: resume parked session failed; fallback to fresh + full handoff', {
            sessionId,
            targetAgentKind,
            parkedSdkSessionId: relocatedNativeId ?? parked?.sdkSessionId,
            err: err instanceof Error ? err.message : String(err),
          });
          resumed = false;
          const full = buildFullHandoff();
          const fullHandoff = full.handoff;
          const fallbackBoundaryContent = {
            ...boundaryContent,
            ...full,
            resumed: false,
            ...(relocatedNativeId ? { nativeHistory: 'fallback' as const } : {}),
          };
          let fallbackCommitted = false;
          if (boundaryClientId) {
            try {
              await deps.applyResumeFallbackAtomically(
                sessionId,
                boundaryClientId,
                fallbackBoundaryContent,
              );
              fallbackCommitted = true;
            } catch (err2) {
              // 清 id 与改边界必须同成同败。失败后重新登记完整意图与恢复载荷,
              // 下一条消息先重试原子恢复尾段,而不是带半状态继续 lazy-create。
              await deps.pendingSwitches?.set(sessionId, {
                ...(params.runtimeSource ? { runtimeSource: params.runtimeSource } : {}),
                ...(params.configStaged === true ? { configStaged: true } : {}),
                targetAgentKind,
                model,
                providerId: normalizedProviderId,
                ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
                ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
                resumeFallbackRecovery: {
                  boundaryClientId,
                  boundaryContent: fallbackBoundaryContent,
                  handoff: fullHandoff,
                  handoffClearEpoch: handoffGeneration,
                },
              });
              engineReady = false;
              retryPending = true;
              deps.log.warn('agent-switch: atomic resume fallback failed; intent retained for retry', {
                sessionId,
                err: err2 instanceof Error ? err2.message : String(err2),
              });
            }
          } else {
            // 边界插入失败时无法原子保证“清 id + 改边界”。保留意图自愈,
            // 避免只清 sdk id 后 DB pending 与实际注入内容分叉。
            await deps.pendingSwitches?.set(sessionId, {
              ...(params.runtimeSource ? { runtimeSource: params.runtimeSource } : {}),
              ...(params.configStaged === true ? { configStaged: true } : {}),
              targetAgentKind,
              model,
              providerId: normalizedProviderId,
              ...(typeof params.effort === 'string' && params.effort ? { effort: params.effort } : {}),
              ...((typeof params.fastMode === 'boolean' || params.fastMode === 'ultrafast') ? { fastMode: params.fastMode } : {}),
              resumeFallbackRecovery: {
                boundaryClientId: null,
                boundaryContent: fallbackBoundaryContent,
                handoff: fullHandoff,
                handoffClearEpoch: handoffGeneration,
              },
            });
            engineReady = false;
            retryPending = true;
            deps.log.warn('agent-switch: resume fallback has no boundary row; intent retained for retry', {
              sessionId,
            });
          }
          // 仍用最初那个纪元,**不要**在这里重读:纪元只由 /clear 推进,所以覆盖自己
          // 先前写的增量交接本来就不会被挡;而重读会在"期间发生过 /clear、首次写入
          // 已被正确拒绝"时拿到 clear 之后的新纪元,让这份基于清空前历史构造的全量
          // 交接反而绕过墓碑写进去。
          deps.setPendingHandoff(sessionId, fullHandoff, handoffGeneration);
          if (fallbackCommitted) {
            try {
              await bootstrapSwitchedSessionWithThinking(deps, sessionId, thinkingEnabled);
            } catch (err2) {
              engineReady = false;
              bootstrapError = err2 instanceof Error ? err2.message : String(err2);
              deps.log.warn('agent-switch: fresh bootstrap after resume fallback failed', {
                sessionId,
                targetAgentKind,
                err: err2 instanceof Error ? err2.message : String(err2),
              });
            }
          }
        } else {
          engineReady = false;
          bootstrapError = err instanceof Error ? err.message : String(err);
          deps.log.warn('agent-switch: bootstrap new engine failed; next send will lazy-create', {
            sessionId,
            targetAgentKind,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    deps.log.info('agent-switch: switched', {
      sessionId,
      from: fromDbKind,
      to: toDbKind,
      model,
      engineReady,
      resumed,
      handoffChars: handoff.length,
      ...(agentDeviceChanges ? { agentDeviceChange: targetAgentDeviceId ? 'other-device' : 'task-device' } : {}),
      ...(forcedRelocation ? { agentDeviceChange: 'reassigned-by-provider-group' } : {}),
    });
    return {
      switched: true,
      agentKind: targetAgentKind,
      model,
      engineReady,
      ...(bootstrapError !== undefined ? { bootstrapError } : {}),
      ...(retryPending ? { retryPending: true } : {}),
    };
  });
}

/**
 * send 事务派发前执行 pending 切换(makerSendTransaction.applyPendingAgentSwitch
 * 钩子的实现体)。语义:
 *  - 无 pending → no-op;
 *  - turn 仍在跑(排队消息提前 drain 等竞态)→ 保留 pending 本次不 apply,交给
 *    send 事务既有的 SESSION_RUNNING guard / coordinator 重试;
 *  - 空闲 → 执行完整切换事务(skipBootstrap:随后的 lazy-create 会按 DB 新值
 *    spawn),成功后才以 CAS 清 pending;
 *  - 普通同设备跨引擎准备失败时保留意图，沿原来源发送；派发消息必须保留来源差异和失败详情。
 *    完整 Agent 选择、同引擎选择、换电脑等原有阻断边界保持。resume 回落事务
 *    已进入 commit point 后若失败,则只重试其原子恢复尾段。
 */
/** 墓碑写失败: 一律阻止发送并保留可重试状态。 */
export class UserRouteSelectionMarkerError extends Error {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'UserRouteSelectionMarkerError';
    this.cause = cause;
  }
}

/**
 * 用户选择落地 → 给任务打「脱离跟随」标记。只认用户选择: 系统配置对齐
 * (configStaged)与 Agent 自选都由默认变化覆盖, 不得永久脱离。
 *
 * **先立碑再清意图**: 同值重选的唯一证据就是这份墓碑, 写入必须等成功 —— 失败抛错
 * 让意图保留、下一条消息重试, 不得把选择当成功消费(PR #5155 review P2)。
 */
async function noteLandedUserRouteSelection(
  deps: MakerSessionAgentSwitchHandlerDeps,
  sessionId: string,
  intent: PendingAgentSwitchIntent,
): Promise<void> {
  if (!isUserPendingAgentSwitchIntent(intent)) return;
  try {
    await deps.onUserRouteSelectionLanded?.(sessionId);
  } catch (err) {
    deps.log.warn('failed to record landed user route selection', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    // 保留可重试状态: 切换事务内部的同引擎 no-op 收口可能已把意图清掉, 重新登记,
    // 下一条消息重试立碑 —— 否则进程一退, 在世证据与落点双双丢失(PR #5155 review P2)。
    if (!deps.pendingSwitches?.get(sessionId)) await deps.pendingSwitches?.set(sessionId, intent);
    throw new UserRouteSelectionMarkerError(err);
  }
}

const pendingAgentSwitchApplyInFlight = new Map<string, Promise<void>>();

/**
 * 系统路由切换(`applySessionRouteUnderSendLock`)应用后的意图收口裁决。
 *
 * 普通跨引擎允许失败后沿原来源发送；系统路由调用方仍须区分忙、恢复尾段待重试与
 * 空闲但未落地，后者由调用方报错，不能误说成已应用。
 */
export function settleSystemRouteSwitchIntent(input: {
  /** 本次要应用的意图(登记后读回)。 */
  stagedIntent: unknown;
  /** 应用尝试之后仍在登记的意图。 */
  remainingIntent: unknown;
  /** 应用尝试之后会话是否空闲(不忙 = 意图没被真的推迟, 而是没生效)。 */
  sessionIdle: boolean;
}): 'applied' | 'staged' | 'failed' {
  const { stagedIntent, remainingIntent, sessionIdle } = input;
  if (!remainingIntent) return 'applied';
  // resume 回落尾段待重试 = 切换已过 commit 点, 保留意图是对的, 下一条消息续跑。
  if ((remainingIntent as { resumeFallbackRecovery?: unknown } | null)?.resumeFallbackRecovery) {
    return 'staged';
  }
  // 意图被更晚的选择超车, 或应用瞬间会话又忙起来了: 留给各自的收口, 按待生效处理。
  if (remainingIntent !== stagedIntent || !sessionIdle) return 'staged';
  return 'failed';
}

export function applyPendingAgentSwitchIfIdle(
  deps: MakerSessionAgentSwitchHandlerDeps,
  sessionId: string,
  opts?: { bootstrapAfterSwitch?: boolean; signal?: AbortSignal; expectedRevision?: number; nextInputChars?: number; scheduled?: boolean },
): Promise<void> {
  if (opts?.scheduled && deps.pendingSwitches?.get(sessionId)?.localAutomationSwitch) return Promise.resolve();
  if (opts?.expectedRevision !== undefined && (!deps.pendingSwitches?.get(sessionId)
    || deps.pendingSwitches.revision?.(sessionId) !== opts.expectedRevision)) {
    throwIpcError('HARNESS_SWITCH_NOT_READY', 'The selected computer changed before retry; confirm the new selection and retry');
  }
  const existing = pendingAgentSwitchApplyInFlight.get(sessionId);
  if (existing) return existing;

  // `run` is captured by its own finally handler to clear the in-flight map.
  let run: Promise<void>;
  // eslint-disable-next-line prefer-const
  run = (async () => {
    if (deps.pendingSwitches?.restore) {
      const owner = deps.readOwnerGeneration?.();
      await deps.pendingSwitches.restore(sessionId);
      if (deps.readOwnerGeneration?.() !== owner) throwIpcError('PRECONDITION_FAILED', 'Account changed before applying the model choice');
      if (opts?.expectedRevision !== undefined && deps.pendingSwitches.revision?.(sessionId) !== opts.expectedRevision) {
        throwIpcError('HARNESS_SWITCH_NOT_READY', 'The selected computer changed before retry; confirm the new selection and retry');
      }
    }
    throwIfAgentSwitchAborted(opts?.signal);
    const intent = deps.pendingSwitches?.get(sessionId);
    if (!intent) return;
    const live = deps.getLiveSession(sessionId);
    if (live?.isTurnRunning()) return;
    const preparation = new AbortController();
    const preparationTimer = setTimeout(() => preparation.abort(createIpcError('HARNESS_SWITCH_NOT_READY',
      'Model switch preparation timed out after 120 seconds')), 120_000);
    const signal = opts?.signal ? AbortSignal.any([opts.signal, preparation.signal]) : preparation.signal;
    const publishPreparation = (preparation: PendingAgentSwitchIntent['preparation'], error?: unknown) => {
      if (deps.pendingSwitches?.get(sessionId) !== intent) return;
      intent.preparation = preparation;
      intent.preparationError = error === undefined ? undefined
        : redactLocalPathText(redactSensitiveText(error instanceof Error ? error.message : String(error))).slice(0, 4000);
      deps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(intent));
    };
    const assertSelectionCurrent = () => {
      if (deps.pendingSwitches?.get(sessionId) !== intent) {
        throwIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed during preparation; retry with the latest selection');
      }
    };
    try {
      publishPreparation('preparing');
      // A matching model alone is insufficient: a direct pick of that model opts out.
      let preserveModelGroupBinding = intent.preserveModelGroupBinding === true;
      if (intent.modelGroupPickedKey) {
        const current = intent.targetAgentDeviceId === undefined ? await deps.getSessionRow(sessionId) : undefined;
        assertSelectionCurrent();
        throwIfAgentSwitchAborted(signal);
        preserveModelGroupBinding = current !== null && modelGroupBindingMatchesTarget(sessionId, {
          ...projectPendingModelGroupTarget(intent),
          agentDeviceId: intent.targetAgentDeviceId === undefined ? current?.agentDeviceId : intent.targetAgentDeviceId,
        }, intent.modelGroupPickedKey);
      }
      if (intent.sameAgentSelection) {
        if (intent.rememberRemoteSelection) {
          const row = await deps.getSessionRow(sessionId);
          assertSelectionCurrent();
          if (!row || row.status === 'deleted' || row.agentDeviceId !== intent.targetAgentDeviceId ||
              normalizeDbAgentKind(row.agentKind) !== makerToDbEngineKind(intent.targetAgentKind)) {
            throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The task location changed; select a model again');
          }
          if (row.agentDeviceId && intent.targetAgentKind !== 'acp') {
            await readBeforeAgentSwitch(deps.assertAgentDeviceRouteUsable?.(
              row.agentDeviceId, intent.targetAgentKind, intent.model, intent.providerId ?? null, { live: true },
            ), signal);
          }
          assertSelectionCurrent();
        }
        if (!deps.selectSameAgentModel) throw new Error('model selection apply is unavailable');
        const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
        const access = sharedTask ? createSharedTaskPendingSelectionGuard(sharedTask, sessionId) : undefined;
        access?.();
        if (intent.requiresModelReselection) {
          const reselectionCode = intent.reselectionFailureCode ?? 'MODEL_SELECTION_UNAVAILABLE';
          throwIpcError(reselectionCode, reselectionCode === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'
            ? 'The target context window cannot be verified; choose the model again'
            : 'Select an available model before sending');
        }
        // #7825: the guest triggers a send, but the choice above came from the
        // host registry. Apply only that choice under host authority; retain the
        // captured send fence through preflight and admit before mutation. Keep
        // this admission separate from the guest invoke's settings transaction.
        const applyIntent = { ...intent, preserveModelGroupBinding };
        const applySelection = () => deps.selectSameAgentModel!(
          sessionId, applyIntent, true, assertSelectionCurrent, undefined, access, opts?.nextInputChars,
        );
        const result = await (sharedTask ? runOutsideDeviceLinkInvokeContext(applySelection) : applySelection());
        if (result.deferred && deps.projectDeferredCredentialSwitchIntent?.(sessionId)) {
          throw new CredentialModeSwitchBusyError([sessionId]);
        }
        if (result.deferred || result.superseded) {
          throw new Error('model selection could not be applied before send');
        }
        await noteLandedUserRouteSelection(deps, sessionId, intent);
        if (deps.pendingSwitches?.get(sessionId) === intent) {
          await deps.pendingSwitches.clear(sessionId);
          deps.onPendingSwitchChanged?.(sessionId, null);
        }
        throwIfAgentSwitchAborted(opts?.signal);
        if (opts?.bootstrapAfterSwitch && !deps.getLiveSession(sessionId)) {
          await bootstrapSwitchedSessionWithThinking(deps, sessionId, intent.thinking);
        }
        return;
      }
      if (intent.resumeFallbackRecovery) {
        const recovery = intent.resumeFallbackRecovery;
        throwIfAgentSwitchAborted(opts?.signal);
        // 用**构造这份 handoff 时**记下的纪元,不要在这里重读:intent 里的 handoff 按
        // 当初的历史生成,而 /clear 并不取消 intent——重读会拿到 clear 之后的纪元,让
        // 这份已作废的历史绕过墓碑写回去。
        const recoveryHandoffGeneration = recovery.handoffClearEpoch;
        const boundaryClientId = recovery.boundaryClientId ??
          await deps.insertBoundaryMessage(sessionId, recovery.boundaryContent);
        // 边界补写成功、原子事务仍失败时记住 id；下次只重试事务，不重复插边界。
        recovery.boundaryClientId = boundaryClientId;
        await deps.applyResumeFallbackAtomically(
          sessionId,
          boundaryClientId,
          recovery.boundaryContent,
        );
        deps.setPendingHandoff(sessionId, recovery.handoff, recoveryHandoffGeneration);
        await noteLandedUserRouteSelection(deps, sessionId, intent);
        if (deps.pendingSwitches?.get(sessionId) === intent) {
          await deps.pendingSwitches.clear(sessionId);
          deps.onPendingSwitchChanged?.(sessionId, null);
        }
        return;
      }
      const result = await performSessionAgentSwitch(deps, {
        sessionId,
        targetAgentKind: intent.targetAgentKind,
        runtimeSource: intent.runtimeSource,
        // 系统配置对齐的身份必须随重入传递: resume 回落的恢复意图丢了它, 就会被
        // 当成用户选择打上 manual 墓碑, 任务永久脱离跟随(chatgpt-codex-connector P2,
        // PR #5155)。
        configStaged: intent.configStaged,
        localWindowRequest: intent.localAutomationSwitch,
        ...(intent.rememberRemoteSelection ? { requireLiveRemoteAdmission: true as const } : {}),
        ...(intent.persistedModelChoice ? { modelChoiceCommit: { expected: intent.persistedModelChoice, binding: null } } : {}),
        model: intent.model,
        providerId: intent.providerId,
        effort: intent.effort,
        fastMode: intent.fastMode,
        thinking: intent.thinking,
        agentDeviceId: intent.targetAgentDeviceId,
        nextInputChars: opts?.nextInputChars,
        // 普通 maker send 随后会按 DB 真源 lazy-create,无需在 apply 内多 spawn 一次;
        // Goal / IM / scheduler 三条直发路径没有该 lazy-create 事务,必须先把新引擎
        // bootstrap 好再拿 live session 发送,否则会继续持有已关闭的旧 session。
        skipBootstrap: opts?.bootstrapAfterSwitch !== true,
        ...(preserveModelGroupBinding ? { preserveModelGroupBinding: true } : {}),
        ...(intent.routeChangeAttribution ? { routeChangeAttribution: intent.routeChangeAttribution } : {}),
        applyNow: true,
        signal,
        assertSelectionCurrent,
      });
      if (result.retryPending && intent.runtimeSource === 'agent') {
        throwIpcError('HARNESS_SWITCH_NOT_READY', 'Harness switch recovery is pending; retry the send after recovery');
      }
      // CAS 语义:执行期间用户可能又选了另一个目标,不能把新意图一起清掉。
      if (!result.retryPending) {
        // 同引擎 CAS 超车(sameEngineSuperseded)= 这次选择没落地, 不立碑。
        if (result.sameEngineSuperseded !== true) {
          await noteLandedUserRouteSelection(deps, sessionId, intent);
        }
        // CAS 语义:执行期间用户可能又选了另一个目标,不能把新意图一起清掉。
        if (deps.pendingSwitches?.get(sessionId) === intent) {
          await deps.pendingSwitches.clear(sessionId);
          deps.onPendingSwitchChanged?.(sessionId, null);
        }
      }
      // Once the switch has committed, the intent has been consumed even if
      // cancellation arrived during the final bootstrap step.  The caller's
      // post-apply guard will still abort the fire without replaying it.
      throwIfAgentSwitchAborted(opts?.signal);
    } catch (err) {
      publishPreparation(opts?.signal?.aborted ? undefined : 'failed', opts?.signal?.aborted ? undefined : err);
      // 确定性失败(模型已不可用、目标窗口无法核实)重放同一条意图永远不会成功。
      // 用户 pick 保留为发送闸门并要求重选;系统/自动化登记的意图直接撤销,否则它会把
      // 之后每条消息都拖进同一个失败,表现为「会话空闲但发不出去」(#6509)。
      // 普通 INVALID_PARAMS(如模型暂时不在目录里)不在此列:目录恢复后同一条意图应能自动落地。
      const applyFailureCode = isIpcError(err) ? err.code : undefined;
      if (intent.sameAgentSelection
        && (applyFailureCode === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'
          || applyFailureCode === 'MODEL_SELECTION_UNAVAILABLE')) {
        if (isUserPendingAgentSwitchIntent(intent)) {
          // Mutate only the object that failed. A concurrent re-selection owns a fresh intent.
          intent.requiresModelReselection = true;
          intent.reselectionFailureCode = applyFailureCode === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'
            ? 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'
            : 'MODEL_SELECTION_UNAVAILABLE';
        } else if (deps.pendingSwitches?.get(sessionId) === intent) {
          deps.pendingSwitches.clear(sessionId);
          deps.onPendingSwitchChanged?.(sessionId, null);
        }
        deps.log.warn('agent-switch: deterministic apply failure; intent not retried', {
          sessionId,
          targetAgentKind: intent.targetAgentKind,
          code: applyFailureCode,
        });
        throw err;
      }
      // 其余失败(包括 pre-check 后 running guard 的竞态)保留原 intent,下一次发送重试。
      deps.log.warn('agent-switch: pending apply failed; intent retained for next send', {
        sessionId,
        targetAgentKind: intent.targetAgentKind,
        err: err instanceof Error ? err.message : String(err),
      });
      // A companion task's explicit choice must not dispatch its queued input
      // through the old engine when the chosen target fails. Keep ordinary
      // same-device tasks' existing fail-continue policy.
      if (
        opts?.signal?.aborted ||
        err instanceof UserRouteSelectionMarkerError ||
        intent.sameAgentSelection ||
        intent.runtimeSource === 'agent' ||
        intent.targetAgentDeviceId !== undefined ||
        intent.localAutomationSwitch ||
        intent.targetAgentKind === 'acp' ||
        (isUserPendingAgentSwitchIntent(intent) && (await deps.getSessionRow(sessionId))?.source === 'bot')
      ) {
        throw err;
      }
    } finally {
      clearTimeout(preparationTimer);
    }
  })().finally(() => {
    if (pendingAgentSwitchApplyInFlight.get(sessionId) === run) {
      pendingAgentSwitchApplyInFlight.delete(sessionId);
    }
  });
  pendingAgentSwitchApplyInFlight.set(sessionId, run);
  return run;
}

/** SWITCH_SESSION_AGENT's 7th argument: the picker's confirmed window (shared with the Node Host's entry). */
export function readSwitchOptionsConfirmedContextWindow(options: unknown): unknown {
  return options && typeof options === 'object' && !Array.isArray(options)
    ? (options as { confirmedContextWindow?: unknown }).confirmedContextWindow : undefined;
}

/** SWITCH_SESSION_AGENT's 7th argument: the Agent's computer, when it moves (shared with the Node Host's entry). */
export function readSwitchOptionsAgentDeviceId(options: unknown): unknown {
  return options && typeof options === 'object' && !Array.isArray(options) && 'agentDeviceId' in options
    ? (options as { agentDeviceId?: unknown }).agentDeviceId
    : undefined;
}

export function registerMakerSessionAgentSwitchHandler(
  registry: IpcHandlerRegistry,
  deps: MakerSessionAgentSwitchHandlerDeps,
  onUserSwitchRequested?: (event: unknown, sessionId: string) => void,
): void {
  registry.handle(
    MAKER_INVOKE.SWITCH_SESSION_AGENT,
    async (
      event,
      sessionId: unknown,
      targetAgentKind: unknown,
      model: unknown,
      providerId: unknown,
      effort: unknown,
      fastMode: unknown,
      // 第 7 参(可选):{ agentDeviceId } —— 同时换 Agent 所在电脑。旧被控端忽略多余参数,
      // 位置保持不变(与今天一致)。
      options?: unknown,
      thinking?: unknown,
    ) => {
      const context = getDeviceLinkInvokeContext();
      const confirmedContextWindow = readSwitchOptionsConfirmedContextWindow(options);
      // Same trust boundary as SET_MODEL: remote controllers cannot authorize a
      // destructive local-context rebuild by supplying a confirmation number.
      if (isDeviceLinkInvoke() && confirmedContextWindow !== undefined) {
        throwIpcError('PRECONDITION_FAILED', 'remote model-window confirmation is unsupported');
      }
      const agentDeviceId = readSwitchOptionsAgentDeviceId(options);
      // 共享任务的访客只能在用户给的范围内改设置，不能把 Agent 挪到用户的其他电脑上。
      if (agentDeviceId !== undefined && context?.sharedTask) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'shared task guests cannot move the agent to another computer');
      }
      const guard = createSharedTaskSettingGuard(context?.sharedTask, String(sessionId), context?.sharedTaskSetting ?? { admitted: false });
      const request = {
        sessionId,
        targetAgentKind,
        model,
        providerId,
        effort,
        fastMode,
        ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
        ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
        thinking,
        assertSelectionCurrent: guard.admit,
      };
      if (onUserSwitchRequested) {
        const valid = validateAgentSwitchRequest(request);
        // Check permission without admitting the actual mutation, which must
        // still recheck access after waiting for the lock.
        guard();
        // An authorized manual choice supersedes recovery even if locked admission later rejects it.
        onUserSwitchRequested(event, valid.sessionId);
        deps.cancelPendingRemoteStart?.(valid.sessionId,
          new Error(PROVIDER_GROUP_SUPERSEDED_ERROR));
      }
      const localWindowRequest = !!onUserSwitchRequested && !isDeviceLinkInvoke();
      const run = () => performSessionAgentSwitch(deps, { ...request, localWindowRequest });
      const switched = typeof sessionId === 'string' && sessionId && deps.withSessionLock
        ? deps.withSessionLock(sessionId, run)
        : run();
      // Electron's own handler error line names no task; this one ties the refusal to it.
      return switched.catch((err: unknown) => {
        deps.log.warn('agent-switch: switch request failed', {
          sessionId: typeof sessionId === 'string' ? sessionId : undefined,
          code: isIpcError(err) ? err.code : undefined,
        });
        throw err;
      });
    },
  );
  registry.handle(
    MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT,
    async (_e, sessionId: unknown) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      await deps.pendingSwitches?.restore?.(sessionId);
      const intent = projectPendingAgentSwitchIntent(deps.pendingSwitches?.get(sessionId))
        ?? deps.projectDeferredCredentialSwitchIntent?.(sessionId) ?? null;
      if (intent?.targetAgentKind === 'acp' && isDeviceLinkInvoke()
        && !deviceLinkInvokeControllerSupports(CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1)) {
        return null;
      }
      return intent;
    },
  );
}
