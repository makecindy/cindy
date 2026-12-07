import { randomUUID } from 'node:crypto';
import { groupChatIslandId, type AgentIslandGroupChatInput } from './groupChat.js';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import {
  isCompactingWorkingStatus,
  publicToolPhase,
  publicToolResultPhase,
  readWorkingPhase,
  type WorkingPhase,
} from '@cindy/maker-shared';
import {
  isTerminalAgentErrorEvent,
  parseOverloadError,
  parseOverloadRetryProgress,
  parseReconnectAttemptMessage,
  parseTerminalRateLimitRetryProgress,
  TERMINAL_RATE_LIMIT_RETRY_REASON,
  UPSTREAM_OVERLOAD_REASON,
  type AgentEvent,
  type InteractionRequest,
} from '@cindy/maker-core';
import { formatModelRecoveryAction, modelRetryCounts, readModelRequestRetry } from '@cindy/maker-shared/agent-input-projection';
import { DEFAULT_TOOL_ROW_WORDING, type ToolRowWording } from '@cindy/maker-shared/message-presentation';
import { isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';

import { dbToMakerEngineKind, isDbEngineKind } from '../../shared/agentKindConversion';
import { LIVE_TASK_PRIORITY, liveTaskPriorityRank } from '../../shared/liveTaskPriority';
import { stripTrailingPathSeparators } from '../../shared/pathText';

import { formatIslandToolDetail } from './toolDetail.js';
import {
  appendActivityTextStream,
  cloneActivityTextStreamState,
  createActivityTextStreamState,
  normalizeActivityText,
  normalizeRemoteActivityText,
  type ActivityTextStreamState,
} from './activityTextStream.js';

import {
  createDefaultAgentIslandDisplayConfig,
  DEFAULT_AGENT_ISLAND_STRINGS,
  type AgentIslandActivityLine,
  type AgentIslandActivityLineKind,
  type AgentIslandCompanionSnapshot,
  type AgentIslandDisplayPolicy,
  type AgentIslandDisplaySurface,
  type AgentIslandDisplayState,
  type AgentIslandInteractionKind,
  type AgentIslandLayoutMode,
  type AgentIslandNotchStatus,
  type AgentIslandPillSnapshot,
  type AgentIslandRemoteSessionInput,
  type AgentIslandStrings,
  type AgentIslandSessionPhase,
  type AgentIslandSessionSnapshot,
} from '../../shared/agentIsland.js';

export type AgentIslandInteractionRequest =
  | InteractionRequest
  | { kind: 'plugin_setup'; requestId: string; detail: string }
  | { kind: 'input_handoff'; requestId: string; detail: string };

export const AGENT_ISLAND_COMPLETION_DWELL_MS = 5_000;
export const AGENT_ISLAND_ERROR_DWELL_MS = 12_000;
export const AGENT_ISLAND_REVEAL_DWELL_MS = 5_000;
const AGENT_ISLAND_SUBTLE_REMINDER_MS = 3_000;
// 12s → 8s:完成卡片的 dwell 现在能真正走完(临时会话调度 run 收尾时的 closeSession
// 不再抹掉条目,见 closeAgentIslandSessionPreservingUnread),不需要再用更长的上限去弥补
// 「随时可能被整条删掉」。
export const AGENT_ISLAND_COMPLETION_REVEAL_DWELL_MS = 8_000;
export const AGENT_ISLAND_ERROR_REVEAL_DWELL_MS = 12_000;
export const AGENT_ISLAND_EXPANDED_MIN_DWELL_MS = 1_000;
const AGENT_ISLAND_OUTSIDE_CLICK_PROTECTION_MS = 300;
export const AGENT_ISLAND_HOVER_EXPAND_DELAY_MS = 500;
export const AGENT_ISLAND_MOUSE_LEAVE_COLLAPSE_DELAY_MS = 150;
export const AGENT_ISLAND_HOVER_SHORT_COOLDOWN_MS = 300;
export const AGENT_ISLAND_TOOL_DETAIL_LINGER_MS = 2_000;
export const AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS = 1_600;
export const AGENT_ISLAND_FOCUS_VERIFY_TIMEOUT_MS = 1_500;
const AGENT_ISLAND_FOCUS_NAVIGATION_TIMEOUT_MS = 60_000;
// 已完成条目在**灵动岛浮窗**里的最长保留期。超过一天后无论是否未读、是否正悬停
// 展开,都不再展示;会话本身在侧栏 / 远程账本里的状态不受影响。岛 state 会按 TTL
// prune;远程绿/红点改订独立的 remoteUnreadTerminals 账本,不跟完整会话(含活动文本)
// 一起留下。
export const AGENT_ISLAND_COMPLETED_RETENTION_MS = 24 * 60 * 60 * 1_000;
// 未读 error 条目在灵动岛列表里驻留的上限;超过后即便用户没 ack 也 prune 掉。
export const AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS = 4 * 60 * 60 * 1_000;
const AGENT_ISLAND_COMPACT_CURRENT_MIN_DWELL_MS = 1_200;
const AGENT_ISLAND_MEASURED_HEIGHT_MAX = 2_000;
const AGENT_ISLAND_ACTIVITY_MAX_LINES = 3;
const AGENT_ISLAND_COMPACT_TITLE_MAX_LENGTH = 28;
const AGENT_ISLAND_COMPACT_DETAIL_MAX_LENGTH = 120;

type AgentIslandDisplayIntent =
  | { kind: 'closed' }
  | { kind: 'peek'; sessionId: string }
  | { kind: 'manualExpand'; sessionId: string | null }
  | { kind: 'blocking'; sessionId: string }
  | { kind: 'transient'; sessionId: string }
  | { kind: 'deferredReveal'; sessionId: string }
  | { kind: 'collapse'; reason: 'manual' | 'autoTransient' };

type AgentIslandDecisionSurface =
  | { kind: 'closed'; current: AgentIslandSessionState | null }
  | { kind: 'peek'; current: AgentIslandSessionState }
  | { kind: 'manualExpanded'; current: AgentIslandSessionState | null }
  | { kind: 'blocking'; current: AgentIslandSessionState }
  | { kind: 'transient'; current: AgentIslandSessionState };

interface AgentIslandDisplayDecision {
  intent: AgentIslandDisplayIntent;
  surface: AgentIslandDecisionSurface;
  mode: AgentIslandDisplayState['mode'];
  displayPolicy: AgentIslandDisplayPolicy;
  smartSuppressed: boolean;
  manualExpanded: boolean;
  autoReveal: boolean;
}

interface AgentIslandSessionMeta {
  sessionId: string;
  agentKind?: string;
  providerId?: string | null;
  workingDir?: string | null;
  projectDir?: string | null;
  title?: string | null;
  workspaceKind?: string | null;
  /** undefined = not resolved yet; null = not a companion's Session. */
  companion?: AgentIslandCompanionSnapshot | null;
}

interface ApplyAgentIslandEventOptions {
  suppressCompletionAttention?: boolean;
  preserveCompletionAttention?: boolean;
  /** Snapshot that permits this terminal error's paired completion event. */
  allowCompletionAfterTerminalError?: boolean;
}

interface AgentIslandRetryStrings {
  retrying: string;
  overload: string;
  overloadWithoutCount: string;
  rateLimit: string;
}

const DEFAULT_RETRY_STRINGS: AgentIslandRetryStrings = {
  retrying: 'Retrying automatically',
  overload: 'Model busy — retrying ({{attempt}}/{{maxAttempts}})…',
  overloadWithoutCount: 'Model busy — retrying automatically…',
  rateLimit: 'Rate limited — retrying ({{attempt}}/{{maxAttempts}})…',
};

interface AgentIslandSessionState {
  groupChat?: {
    input: AgentIslandGroupChatInput;
    avatars: AgentIslandCompanionSnapshot[];
    mentionLabel?: string;
    lastAlertAt: number | null;
    lastAlertMention: boolean;
  };
  completionNotification?: 'silent';
  pendingDeviceCompletionNotification?: boolean;
  sessionId: string;
  title: string | null;
  companion: AgentIslandCompanionSnapshot | null;
  projectName: string | null;
  detail: string;
  detailSource: 'tool' | 'status' | 'interaction' | null;
  /** Localized transient reconnect progress; kept separate from tool/interaction detail. */
  reconnectStatus: string | null;
  workingPhase?: WorkingPhase;
  workingTools: Map<string, WorkingPhase>;
  currentToolUseId: string | null;
  toolDetailUntil: number | null;
  phase: AgentIslandSessionPhase;
  agentKind: string;
  providerId?: string | null;
  interactionKind?: AgentIslandInteractionKind;
  pendingInteractionIds: Set<string>;
  pendingInteractionKinds: Map<string, AgentIslandInteractionKind>;
  pendingInteractionDetails: Map<string, string>;
  pendingPermissionCanAllowForSession: Map<string, boolean>;
  permissionRequestId: string | null;
  permissionCanAllowForSession: boolean;
  running: boolean;
  /**
   * `running` comes from a plugin engine still working after answering its prompt
   * (see setAgentIslandSessionBackgroundWork), not from a turn.
   */
  backgroundWork?: boolean;
  /**
   * The background-work signal is on. It is sent only when it changes, and a turn or an
   * interaction may still hold the session at that moment (a deferred completion, for
   * example). Kept until the signal goes off so the work takes over once the session is
   * released (resumeAgentIslandBackgroundWork).
   */
  backgroundWorkSignal?: boolean;
  completedUntil: number | null;
  errorUntil: number | null;
  /** Whether this terminal error belongs to a flow that deliberately emits a paired done. */
  completionAllowedAfterTerminalError: boolean;
  /** First time this session was seen completed; drives the one-day island retention. */
  completedAt: number | null;
  revealUntil: number | null;
  visibleInteractionSuppressedUntil: number | null;
  interactionRevealDismissed: boolean;
  deferredReveal: boolean;
  deferredRevealReason: 'visible-session' | 'app-focus' | 'queued' | 'manual-dismiss' | null;
  queuedRevealDwellMs: number | null;
  /** Reminder request order, including remote/group entries; preserved when requeued. */
  revealSequence: number;
  unread: boolean;
  activityLines: AgentIslandActivityLine[];
  activitySeq: number;
  assistantStreamLineId: string | null;
  assistantStream: ActivityTextStreamState;
  messagePreview: {
    line: AgentIslandActivityLine;
    until: number;
  } | null;
  messagePreviewQueue: AgentIslandActivityLine[];
  startedAt: number;
  /**
   * Sidebar-style sort clock: the latest user/scheduler prompt accepted for
   * this session. Agent replies, streaming text and tool progress must not
   * bump it. Sessions first observed through an agent event use startedAt as
   * the same fallback role as the sidebar's `userSendAt ?? updatedAt`.
   */
  sortActivityAt: number;
  lastActivityAt: number;
  /**
   * 无碰撞的卡片身份代数(全局单调不复用):只在真正换卡(新一轮 / 新失败 / 新完成)时
   * 推进,记账 / 样式事件不推进 —— 毫秒时间戳同毫秒会撞(review P1),无差别推进又会把
   * 收尾记账当成换卡(review P1 后续)。
   */
  activityGeneration: number;
  /**
   * 非 null = 镜像另一台设备(device-link「我控制它」)上运行的任务,生命周期由
   * {@link syncAgentIslandDeviceSessions} 的输入决定;本机 Maker 事件不会触达它。
   */
  sourceDeviceId: string | null;
  sourceCompletionToken?: string;
  /** Remote task hidden by this window's active left-sidebar rules (running & question still surface). */
  sidebarHidden?: boolean;
  /** Display-only chat projection; never written into the activity/relay state. */
  companionChat?: { unread: boolean; token: string };
}

const completionTokenEpoch = randomUUID();

export function agentIslandCompletionToken(session: AgentIslandSessionState): string | undefined {
  if (session.groupChat) return undefined;
  if (session.phase !== 'completed') return undefined;
  if (session.companionChat) return session.companionChat.unread ? session.companionChat.token : undefined;
  return session.sourceDeviceId ? session.sourceCompletionToken
    : `${completionTokenEpoch}:${session.activityGeneration}`;
}

export interface AgentIslandUserPromptRollbackToken {
  sessionId: string;
  session: AgentIslandSessionState | null;
}

/**
 * Mutable reducer state for the island. It stays in main so the renderer only
 * receives a display-ready snapshot and does no product-state arbitration.
 */
export interface AgentIslandState {
  /** A local display preference; does not alter unread or interaction state. */
  subtleReminders: boolean;
  sessions: Map<string, AgentIslandSessionState>;
  isMouseInMenuBarZone: boolean;
  isMouseInExpandedPanel: boolean;
  hoverDisplayId: number | null;
  hoverIntentAt: number | null;
  hoverExpanded: boolean;
  hoverCooldownUntil: number | null;
  collapseAt: number | null;
  measuredContentHeight: number;
  appFocused: boolean;
  visibleSessionId: string | null;
  visibleSessionIds: Set<string>;
  layoutDragActive: boolean;
  expandedSessionOrder: string[] | null;
  activeTransientSessionId: string | null;
  transientRevealQueue: string[];
  pendingFocusSessionId: string | null;
  pendingFocusDismissOnAck: boolean;
  // Short grace for a renderer ack before OS focus settles. Navigation itself
  // may take longer (for example a renderer reload); its bounded deadline is
  // derived from this timestamp by pendingFocusNavigationExpiresAt.
  pendingFocusUntil: number | null;
  lastDisplayMode: AgentIslandDisplayState['mode'] | null;
  lastDisplayPolicy: AgentIslandDisplayPolicy | null;
  lastDisplaySurface: AgentIslandDisplaySurface | null;
  lastDisplaySessionId: string | null;
  expandedProtectUntil: number | null;
  protectedDismissPending: boolean;
  compactCurrentSessionId: string | null;
  compactCurrentUntil: number | null;
  strings: AgentIslandStrings;
  retryStrings: AgentIslandRetryStrings;
  /** 工具状态文案的措辞实现:默认共享包中文表,service 注入本地化版(lazy t())。 */
  toolWording: ToolRowWording;
  /**
   * 远程侧栏绿/红点的未读账本。岛面 TTL 只决定浮窗还显不显,不删这里。
   * 条目只保留 phase / lastActivityAt,不含活动文本;resetRuntimeState 会清掉
   * (进程重启后靠 localDb 兜底补发收尾包)。
   */
  remoteUnreadTerminals: Map<string, AgentIslandRemoteUnreadTerminal>;
  turnInboxPolicies: Map<string, { policy: 'silent' | 'notify'; at: number }>;
  /**
   * 「消息免打扰」任务：只从**展示面**（岛面 / 菜单栏 / 提示音）排除，不删
   * `state.sessions`、也不影响事件摄取 —— 侧栏卡片的逐步活动、等待交互态与远端
   * 活动镜像都长在这份状态上，静音不该把任务藏起来。按 sessionId 保存而不是塞进
   * session 条目：条目会随岛面 TTL 被裁剪后重建，塞进去会丢。
   */
  displaySuppressedSessionIds: Set<string>;
  /**
   * 左侧任务栏隐藏/筛选规则排除的本机任务：运行中与提问仍可上岛，等待查看（completed）
   * 与等待处理（error / 非提问交互）不上岛面、Live Activity、菜单栏与提示音。
   * 同样不动 `state.sessions`、侧栏实时活动、远端镜像与手机计数。
   */
  sidebarHiddenSessionIds: Set<string>;
}

export interface AgentIslandRemoteUnreadTerminal {
  completionNotification?: 'silent';
  sessionId: string;
  phase: 'completed' | 'error';
  lastActivityAt: number;
}

// 卡片身份的无碰撞活动代数:全局单调递增、不复用。不要退回毫秒时间戳 —— 重试在同一
// 毫秒内再落新终态时时间戳会撞上(review P1),旧点击会误处置新提醒。
let agentIslandActivityGeneration = 0;
let agentIslandRevealSequence = 0;

function nextActivityGeneration(): number {
  return ++agentIslandActivityGeneration;
}

/** 活动时间戳照常推进;卡片身份不动 —— 记账 / 样式事件不得驱逐被点击的卡(review P1)。 */
function touchSessionActivity(session: AgentIslandSessionState, now: number): void {
  session.lastActivityAt = now;
}

/** 新一轮 / 新失败 / 新完成真正换卡时推进身份代数,被点击的旧卡随之失效。 */
function replaceAgentIslandCard(session: AgentIslandSessionState, now: number): void {
  session.lastActivityAt = now;
  session.activityGeneration = nextActivityGeneration();
}

export function createAgentIslandState(): AgentIslandState {
  return {
    subtleReminders: false,
    sessions: new Map(),
    isMouseInMenuBarZone: false,
    isMouseInExpandedPanel: false,
    hoverDisplayId: null,
    hoverIntentAt: null,
    hoverExpanded: false,
    hoverCooldownUntil: null,
    collapseAt: null,
    measuredContentHeight: 0,
    appFocused: false,
    visibleSessionId: null,
    visibleSessionIds: new Set(),
    layoutDragActive: false,
    expandedSessionOrder: null,
    activeTransientSessionId: null,
    transientRevealQueue: [],
    pendingFocusSessionId: null,
    pendingFocusDismissOnAck: false,
    pendingFocusUntil: null,
    lastDisplayMode: null,
    lastDisplayPolicy: null,
    lastDisplaySurface: null,
    lastDisplaySessionId: null,
    expandedProtectUntil: null,
    protectedDismissPending: false,
    compactCurrentSessionId: null,
    compactCurrentUntil: null,
    strings: { ...DEFAULT_AGENT_ISLAND_STRINGS },
    retryStrings: DEFAULT_RETRY_STRINGS,
    toolWording: DEFAULT_TOOL_ROW_WORDING,
    remoteUnreadTerminals: new Map(),
    turnInboxPolicies: new Map(),
    displaySuppressedSessionIds: new Set(),
    sidebarHiddenSessionIds: new Set(),
  };
}

export function resetAgentIslandState(state: AgentIslandState): void {
  const fresh = createAgentIslandState();
  state.sessions = fresh.sessions;
  state.isMouseInMenuBarZone = fresh.isMouseInMenuBarZone;
  state.isMouseInExpandedPanel = fresh.isMouseInExpandedPanel;
  state.hoverDisplayId = fresh.hoverDisplayId;
  state.hoverIntentAt = fresh.hoverIntentAt;
  state.hoverExpanded = fresh.hoverExpanded;
  state.hoverCooldownUntil = fresh.hoverCooldownUntil;
  state.collapseAt = fresh.collapseAt;
  state.measuredContentHeight = fresh.measuredContentHeight;
  state.appFocused = fresh.appFocused;
  state.visibleSessionId = fresh.visibleSessionId;
  state.visibleSessionIds = fresh.visibleSessionIds;
  state.layoutDragActive = fresh.layoutDragActive;
  state.expandedSessionOrder = fresh.expandedSessionOrder;
  state.activeTransientSessionId = fresh.activeTransientSessionId;
  state.transientRevealQueue = fresh.transientRevealQueue;
  state.pendingFocusSessionId = fresh.pendingFocusSessionId;
  state.pendingFocusDismissOnAck = fresh.pendingFocusDismissOnAck;
  state.pendingFocusUntil = fresh.pendingFocusUntil;
  state.lastDisplayMode = fresh.lastDisplayMode;
  state.lastDisplayPolicy = fresh.lastDisplayPolicy;
  state.lastDisplaySurface = fresh.lastDisplaySurface;
  state.lastDisplaySessionId = fresh.lastDisplaySessionId;
  state.expandedProtectUntil = fresh.expandedProtectUntil;
  state.protectedDismissPending = fresh.protectedDismissPending;
  state.compactCurrentSessionId = fresh.compactCurrentSessionId;
  state.compactCurrentUntil = fresh.compactCurrentUntil;
  state.strings = fresh.strings;
  state.remoteUnreadTerminals = fresh.remoteUnreadTerminals;
  state.turnInboxPolicies = fresh.turnInboxPolicies;
  // 展示面抑制(静音 / 侧栏规则)跟着账号/数据源一起重置:publish() 会重新对齐。
  state.displaySuppressedSessionIds = fresh.displaySuppressedSessionIds;
  state.sidebarHiddenSessionIds = fresh.sidebarHiddenSessionIds;
  // toolWording 是注入的配置(非会话状态),reset 时保留,避免退回默认中文表。
}

export function setAgentIslandStrings(state: AgentIslandState, strings: AgentIslandStrings, retryStrings?: AgentIslandRetryStrings): void {
  state.strings = { ...strings };
  if (retryStrings) state.retryStrings = retryStrings;
}

export function setAgentIslandToolWording(state: AgentIslandState, wording: ToolRowWording): void {
  state.toolWording = wording;
}

export function setAgentIslandAppFocused(state: AgentIslandState, focused: boolean, now = Date.now()): boolean {
  const previousFocused = state.appFocused;
  state.appFocused = focused;
  const changed = previousFocused !== focused;
  if (focused) {
    suppressRevealForVisibleSession(state, now);
  }
  syncVisibleInteractionSuppression(state, now);
  return changed;
}

export function setAgentIslandVisibleSession(
  state: AgentIslandState,
  sessionId: string | readonly string[] | null,
  now = Date.now(),
): boolean {
  const nextSessionIds = normalizeVisibleSessionIds(sessionId);
  const nextSessionId = nextSessionIds[0] ?? null;
  const previousSessionId = state.visibleSessionId;
  const previousSessionIds = state.visibleSessionIds;
  state.visibleSessionId = nextSessionId;
  state.visibleSessionIds = new Set(nextSessionIds);
  if (state.appFocused) {
    suppressRevealForVisibleSession(state, now);
  }
  syncVisibleInteractionSuppression(state, now);
  const focusChanged = applyVerifiedFocusIfMatched(state, now);
  const visibleSessionsChanged = previousSessionIds.size !== state.visibleSessionIds.size
    || nextSessionIds.some((id) => !previousSessionIds.has(id));
  return previousSessionId !== nextSessionId || visibleSessionsChanged || focusChanged;
}

export function setAgentIslandMeasuredContentHeight(
  state: AgentIslandState,
  measuredContentHeight: number,
): boolean {
  if (!Number.isFinite(measuredContentHeight)) return false;
  const next = Math.max(0, Math.min(AGENT_ISLAND_MEASURED_HEIGHT_MAX, Math.ceil(measuredContentHeight)));
  if (Math.abs(state.measuredContentHeight - next) < 1) return false;
  state.measuredContentHeight = next;
  return true;
}

export function setAgentIslandHovered(state: AgentIslandState, hovered: boolean, now: number): boolean {
  return setAgentIslandPointerZones(state, { menuBar: hovered, panel: false }, now);
}

export function setAgentIslandPointerZones(
  state: AgentIslandState,
  zones: { menuBar: boolean; panel: boolean; displayId?: number | null },
  now: number,
): boolean {
  if (state.layoutDragActive) return false;
  const wasPointerInside = isPointerInsideIsland(state);
  const previousHoverIntentAt = state.hoverIntentAt;
  const previousCollapseAt = state.collapseAt;
  const previousHoverExpanded = state.hoverExpanded;
  const previousCooldownUntil = state.hoverCooldownUntil;
  const previousMenuBarZone = state.isMouseInMenuBarZone;
  const previousExpandedPanel = state.isMouseInExpandedPanel;
  const previousHoverDisplayId = state.hoverDisplayId;

  state.isMouseInMenuBarZone = zones.menuBar;
  state.isMouseInExpandedPanel = zones.panel;

  if (isPointerInsideIsland(state)) {
    if (typeof zones.displayId === 'number' && Number.isFinite(zones.displayId)) {
      state.hoverDisplayId = zones.displayId;
    }
    state.collapseAt = null;
    if (state.hoverExpanded || state.isMouseInExpandedPanel) {
      state.hoverIntentAt = null;
    } else if (
      state.isMouseInMenuBarZone
      && !isHoverExpansionSuppressedByReminder(state, now)
      && (!state.hoverCooldownUntil || state.hoverCooldownUntil <= now)
    ) {
      state.hoverIntentAt = now + AGENT_ISLAND_HOVER_EXPAND_DELAY_MS;
    } else {
      state.hoverIntentAt = null;
    }
  } else {
    state.hoverIntentAt = null;
    if (state.hoverExpanded) {
      state.collapseAt = now + AGENT_ISLAND_MOUSE_LEAVE_COLLAPSE_DELAY_MS;
    } else {
      state.collapseAt = null;
      state.hoverDisplayId = null;
    }
    state.hoverCooldownUntil = now + AGENT_ISLAND_HOVER_SHORT_COOLDOWN_MS;
  }

  return wasPointerInside !== isPointerInsideIsland(state)
    || previousHoverIntentAt !== state.hoverIntentAt
    || previousCollapseAt !== state.collapseAt
    || previousHoverExpanded !== state.hoverExpanded
    || previousCooldownUntil !== state.hoverCooldownUntil
    || previousMenuBarZone !== state.isMouseInMenuBarZone
    || previousExpandedPanel !== state.isMouseInExpandedPanel
    || previousHoverDisplayId !== state.hoverDisplayId;
}

export function setAgentIslandLayoutDragActive(
  state: AgentIslandState,
  active: boolean,
): boolean {
  const previous = state.layoutDragActive;
  state.layoutDragActive = active;
  if (active) {
    state.hoverIntentAt = null;
    state.collapseAt = null;
    state.hoverDisplayId = null;
  }
  return previous !== active;
}

export function requestAgentIslandManualExpand(state: AgentIslandState, displayId?: number | null): boolean {
  if (state.layoutDragActive) return false;
  const nextDisplayId = typeof displayId === 'number' && Number.isFinite(displayId)
    ? displayId
    : state.hoverDisplayId;
  const changed = !state.hoverExpanded
    || state.hoverIntentAt !== null
    || state.collapseAt !== null
    || state.hoverCooldownUntil !== null
    || state.hoverDisplayId !== nextDisplayId;
  state.hoverIntentAt = null;
  state.hoverExpanded = true;
  state.hoverDisplayId = nextDisplayId;
  state.collapseAt = null;
  state.hoverCooldownUntil = null;
  return changed;
}

export function requestAgentIslandManualCollapse(state: AgentIslandState, now: number): boolean {
  if (state.layoutDragActive) return false;
  const changed = state.hoverExpanded
    || state.hoverIntentAt !== null
    || state.collapseAt !== null
    || state.protectedDismissPending;
  state.hoverIntentAt = null;
  state.hoverExpanded = false;
  state.collapseAt = null;
  state.protectedDismissPending = false;
  state.hoverCooldownUntil = now + AGENT_ISLAND_HOVER_SHORT_COOLDOWN_MS;
  // Keep current pointer-zone flags. Hover expand only re-arms after leave+re-enter,
  // so clicking the original compact position does not immediately pop the island open again.
  return changed;
}

export function applyAgentIslandMetadata(
  state: AgentIslandState,
  meta: AgentIslandSessionMeta,
  now: number,
): void {
  const session = getOrCreateSession(state, meta, now);
  applyMeta(session, meta);
}

export function patchAgentIslandMetadata(
  state: AgentIslandState,
  meta: AgentIslandSessionMeta,
): boolean {
  const session = state.sessions.get(meta.sessionId);
  if (!session) return false;
  const previousTitle = session.title;
  const previousCompanion = session.companion;
  const previousProjectName = session.projectName;
  const previousAgentKind = session.agentKind;
  const previousProviderId = session.providerId;
  applyMeta(session, meta);
  return previousTitle !== session.title
    || previousCompanion !== session.companion
    || previousProjectName !== session.projectName
    || previousAgentKind !== session.agentKind
    || (previousProviderId ?? null) !== (session.providerId ?? null);
}

export function applyAgentIslandUserPrompt(
  state: AgentIslandState,
  meta: AgentIslandSessionMeta,
  prompt: string,
  now: number,
): boolean {
  const text = normalizeActivityText(prompt);
  if (!text || isSyntheticTriggerText(text)) return false;
  const session = getOrCreateSession(state, meta, now);
  applyMeta(session, meta);
  markSessionRunning(state, session, now);
  session.phase = 'running';
  session.workingPhase = 'thinking';
  session.workingTools.clear();
  session.interactionKind = undefined;
  session.detail = '';
  session.detailSource = null;
  session.reconnectStatus = null;
  session.currentToolUseId = null;
  session.toolDetailUntil = null;
  clearAssistantStream(session);
  const line = appendNormalizedActivityLine(session, 'user', text);
  if (line) enqueueMessagePreview(session, line, now);
  session.sortActivityAt = now;
  replaceAgentIslandCard(session, now);
  return true;
}

export function createAgentIslandUserPromptRollbackToken(
  state: AgentIslandState,
  sessionId: string,
): AgentIslandUserPromptRollbackToken {
  const session = state.sessions.get(sessionId);
  return {
    sessionId,
    session: session ? cloneSession(session) : null,
  };
}

export function rollbackAgentIslandUserPrompt(
  state: AgentIslandState,
  token: AgentIslandUserPromptRollbackToken,
): void {
  // 只还原该 session 自己的条目和它自己的 reveal 归属。禁止整份写回
  // activeTransientSessionId / reveal queue,否则会盖掉其它 session。
  if (token.session) {
    const restored = cloneSession(token.session);
    state.sessions.set(token.sessionId, restored);
    restoreSessionScopedReveal(state, restored, Date.now());
    return;
  }
  state.sessions.delete(token.sessionId);
  removeQueuedTransientReveal(state, token.sessionId);
}

function restoreSessionScopedReveal(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
): void {
  // 静音或受侧栏规则抑制的卡不该重新活过来（展示面才有的概念，活动快照不受影响）。
  if (isSessionDisplaySuppressed(state, session)) return;
  const sessionId = session.sessionId;
  const wantsActive = session.revealUntil != null
    && session.revealUntil > now
    && session.deferredReveal !== true;
  const wantsQueued = session.deferredRevealReason === 'queued';
  if (!wantsActive && !wantsQueued) return;

  if (wantsActive) {
    if (!state.activeTransientSessionId || state.activeTransientSessionId === sessionId) {
      state.activeTransientSessionId = sessionId;
      state.transientRevealQueue = state.transientRevealQueue.filter(
        (queuedSessionId) => queuedSessionId !== sessionId,
      );
      return;
    }
    if (!state.transientRevealQueue.includes(sessionId)) {
      state.transientRevealQueue.push(sessionId);
    }
    session.deferredReveal = true;
    session.deferredRevealReason = 'queued';
    session.revealUntil = null;
    return;
  }

  if (state.activeTransientSessionId === sessionId) return;
  if (!state.transientRevealQueue.includes(sessionId)) {
    state.transientRevealQueue.push(sessionId);
  }
}

export function applyAgentIslandEvent(
  state: AgentIslandState,
  meta: AgentIslandSessionMeta,
  event: AgentEvent,
  now: number,
  options: ApplyAgentIslandEventOptions = {},
): boolean {
  if (!isIslandRelevantEvent(event)) return false;
  // A claimed done/status pair only seals one SDK turn. The product turn is
  // still running, so do not create/update an island entry or trigger any
  // completion transition here; the unclaimed terminal tail will do that.
  if (isTurnContinuationBoundaryEvent(event)) return false;
  const parentToolUseId = asRecord(event.data)?.parentToolUseId;
  const foreground = event.turnScope !== 'background' && !(typeof parentToolUseId === 'string' && isSubagentParentToolUseId(parentToolUseId));
  if (event.type === 'thinking' && !foreground) return false;
  const isRetryNotice = event.type === 'error' && !isTerminalAgentErrorEvent(event);
  // A notice describes work owned by an active turn. It cannot start a turn
  // or replace the generation used by an in-flight attention clear.
  if (isRetryNotice && (!foreground || !state.sessions.get(meta.sessionId)?.running)) return false;
  const assistantText = event.type === 'text' ? assistantTextFromEvent(event) : null;
  if (event.type === 'text' && !assistantText) return false;
  // A plugin engine's work after its turn shows only while the background-work signal holds
  // the session running (setAgentIslandSessionBackgroundWork). On its own it would open a
  // run that no turn end closes, and a new entry starts out as running.
  if (event.turnScope === 'background' && meta.agentKind === 'acp'
    && !state.sessions.get(meta.sessionId)?.running) return false;

  const session = getOrCreateSession(state, meta, now);
  applyMeta(session, meta);
  if (event.type === 'compact_boundary') {
    if (!foreground || !session.running || session.workingPhase !== 'compacting') return false;
    session.reconnectStatus = null;
    session.workingPhase = 'thinking';
    touchSessionActivity(session, now);
    return true;
  }
  if (event.type === 'thinking') {
    // Observe only the event kind. Repeated reasoning deltas neither change
    // public status nor wake the roster/resource subscribers.
    if (!session.running || session.workingPhase?.startsWith('reviewing-')) return false;
    const recovered = session.reconnectStatus !== null && Boolean(assistantTextFromEvent(event)?.trim());
    if (session.workingPhase === 'thinking' && !recovered) return false;
    if (recovered) session.reconnectStatus = null;
    session.workingPhase = 'thinking';
    touchSessionActivity(session, now);
    return true;
  }
  if (foreground && event.type !== 'error'
    && (event.type !== 'status' || asRecord(event.data)?.isRunning === false)) {
    session.reconnectStatus = null;
  }
  touchSessionActivity(session, now);

  if (event.type === 'text') {
    if (foreground) session.workingPhase = 'replying';
    clearToolDetail(session);
    const isFinal = asRecord(event.data)?.isFinal === true;
    const line = applyAssistantTextLine(session, assistantText ?? '', isFinal);
    if (line && !session.messagePreviewQueue.some((queued) => queued.id === line.id)
      && session.messagePreview?.line.id !== line.id) {
      enqueueMessagePreview(session, line, now);
    }
    return true;
  }

  if (event.type === 'status') {
    const data = asRecord(event.data);
    const isRunning = data?.isRunning;
    const status = typeof data?.status === 'string' ? data.status : null;
    if (event.turnScope === 'background') {
      if (status && !session.currentToolUseId && !session.toolDetailUntil) {
        session.detail = status;
        session.detailSource = 'status';
      }
      return true;
    }
    if (isRunning === true) {
      state.turnInboxPolicies.delete(session.sessionId);
      session.backgroundWork = false;
      if (!session.running) { session.workingPhase = 'thinking'; session.workingTools.clear(); }
      if (isCompactingWorkingStatus(status)) session.workingPhase = 'compacting';
      else if (status && session.workingPhase === 'compacting') session.workingPhase = 'thinking';
      markSessionRunning(state, session, now);
      if (session.pendingInteractionIds.size === 0) {
        session.phase = 'running';
        session.interactionKind = undefined;
      }
      if (status && !session.currentToolUseId && !session.toolDetailUntil) {
        session.detail = status;
        session.detailSource = 'status';
      }
      return true;
    }
    if (isRunning === false) {
      session.running = false;
      session.currentToolUseId = null;
      session.toolDetailUntil = null;
      if (session.detailSource === 'tool') {
        session.detail = '';
        session.detailSource = null;
      }
      if (session.pendingInteractionIds.size === 0 && status === 'Done') {
        completeAgentIslandSession(state, session, now, {
          suppressAttention: options.suppressCompletionAttention === true,
          preserveAttention: options.preserveCompletionAttention === true,
        });
      }
      return true;
    }
  }

  if (event.type === 'tool_use') {
    clearAssistantStream(session);
    const data = asRecord(event.data);
    const toolName = firstNonEmptyString(data?.toolName, data?.name);
    const toolUseId = toolUseIdsFromEvent(event)[0] ?? null;
    const toolInput = data?.input;
    if (foreground) {
      session.workingPhase = publicToolPhase(toolName, toolInput);
      if (toolUseId) session.workingTools.set(toolUseId, session.workingPhase);
    }
    const toolDescription = toolName
      ? formatIslandToolDetail(toolName, toolInput, { wording: state.toolWording }, data ?? undefined)
      : firstNonEmptyString(data?.description, data?.toolDescription);
    markSessionRunning(state, session, now);
    // Claude Code may report the assistant's tool_use after canUseTool has
    // requested confirmation for the same ID. Only dismissal/result settles it.
    if (session.pendingInteractionIds.size > 0) {
      session.currentToolUseId = null;
      session.toolDetailUntil = null;
      return true;
    }
    session.phase = 'running';
    session.interactionKind = undefined;
    session.currentToolUseId = toolUseId;
    session.toolDetailUntil = null;
    if (toolDescription || toolName) {
      session.detail = toolDescription || toolName || '';
      session.detailSource = 'tool';
    }
    return true;
  }

  if (event.type === 'tool_result') {
    const toolUseIds = toolUseIdsFromEvent(event);
    const phase = toolUseIds.map(id => session.workingTools.get(id)).find(Boolean);
    if (foreground) for (const id of toolUseIds) session.workingTools.delete(id);
    if (foreground && session.workingPhase !== 'compacting') {
      session.workingPhase = [...session.workingTools.values()].at(-1)
        ?? publicToolResultPhase(phase ?? session.workingPhase ?? 'processing');
    }
    if (
      session.currentToolUseId
      && (toolUseIds.length === 0 || toolUseIds.includes(session.currentToolUseId))
    ) {
      session.currentToolUseId = null;
      session.toolDetailUntil = session.detail ? now + AGENT_ISLAND_TOOL_DETAIL_LINGER_MS : null;
    }
    for (const toolUseId of toolUseIds) {
      dismissPendingInteraction(state, session, toolUseId, now, { requirePending: true });
    }
    return true;
  }

  if (event.type === 'done') {
    clearAssistantStream(session);
    session.running = false;
    session.backgroundWork = false;
    session.currentToolUseId = null;
    session.toolDetailUntil = null;
    // Codex ask_user / plan_review can outlive a successful turn, and an input
    // handoff never blocks it (the agent usually ends the turn right after
    // asking). Permission cards belong to the dead turn and must not keep the
    // island waiting.
    for (const [requestId, kind] of [...session.pendingInteractionKinds.entries()]) {
      if (kind === 'ask_user_question' || kind === 'plan_review' || kind === 'input_handoff') continue;
      dismissPendingInteraction(state, session, requestId, now, {
        requirePending: true,
        pruneIfIdle: false,
      });
    }
    if (session.pendingInteractionIds.size > 0) {
      session.phase = 'needs-interaction';
      restorePendingInteractionKind(session);
      session.detail = session.interactionKind
        ? (session.pendingInteractionDetails.get(
            [...session.pendingInteractionIds][0] ?? '',
          ) ?? session.detail)
        : session.detail;
      session.detailSource = 'interaction';
      session.completedUntil = null;
      replaceAgentIslandCard(session, now);
      return true;
    }
    session.permissionRequestId = null;
    session.permissionCanAllowForSession = false;
    session.detailSource = null;
    completeAgentIslandSession(state, session, now, {
      suppressAttention: options.suppressCompletionAttention === true,
      preserveAttention: options.preserveCompletionAttention === true,
    });
    if (session.sourceDeviceId === null && !session.groupChat && session.phase === 'completed') {
      const policy = event.agentMeta?.turnInboxPolicy;
      state.turnInboxPolicies.delete(session.sessionId);
      if (policy === 'silent' || policy === 'notify') {
        state.turnInboxPolicies.set(session.sessionId, { policy, at: now });
      }
    }
    return true;
  }

  if (event.type === 'error') {
    const data = asRecord(event.data);
    if (isRetryNotice) {
      session.reconnectStatus = formatIslandRetryStatus(state, data);
      return true;
    }
    session.reconnectStatus = null;
    clearAssistantStream(session);
    session.running = false;
    session.phase = 'error';
    session.completedAt = null;
    session.interactionKind = undefined;
    session.pendingInteractionIds.clear();
    clearPendingInteractionMetadata(session);
    session.permissionRequestId = null;
    session.permissionCanAllowForSession = false;
    session.interactionRevealDismissed = false;
    session.currentToolUseId = null;
    session.toolDetailUntil = null;
    // Known terminal reasons use Agent Island's localized string bundle; the
    // producer message remains diagnostic context. Unknown errors keep their detail.
    const isToolLoopError = data?.reason === 'tool_use_loop_detected';
    session.detail = data?.reason === 'output-limit'
      ? state.strings.outputLimit
      : isToolLoopError
        ? state.strings.error
        : typeof data?.message === 'string' && data.message.trim()
          ? data.message.trim()
          : '';
    session.detailSource = session.detail ? 'status' : null;
    if (session.detail) appendActivityLine(session, 'status', session.detail);
    session.errorUntil = now + AGENT_ISLAND_ERROR_DWELL_MS;
    session.completionAllowedAfterTerminalError = options.allowCompletionAfterTerminalError === true;
    session.completedUntil = null;
    // 报错必须挂未读:smart suppress(用户正停在该会话)只抑制自动展开,不代表
    // 用户真的看到了报错内容。unread 只能由显式已读 ack(renderer 确认报错 UI
    // 真实展示给用户)清除,否则条目会在 errorUntil 过期后被 prune 静默删除。
    requestAttentionReveal(state, session, now, AGENT_ISLAND_ERROR_REVEAL_DWELL_MS, { forceUnread: true });
    syncRemoteUnreadTerminal(state, session);
    // 新失败真正换卡:被点击的旧卡随之失效。
    replaceAgentIslandCard(session, now);
    return true;
  }

  return true;
}

export function applyAgentIslandInteractionRequest(
  state: AgentIslandState,
  meta: AgentIslandSessionMeta,
  request: AgentIslandInteractionRequest,
  now: number,
): void {
  const session = getOrCreateSession(state, meta, now);
  applyMeta(session, meta);
  session.reconnectStatus = null;
  session.pendingInteractionIds.add(request.requestId);
  session.pendingInteractionKinds.set(request.requestId, request.kind);
  session.pendingInteractionDetails.set(request.requestId, detailForInteraction(request, state.toolWording));
  markSessionRunning(state, session, now);
  session.completionAllowedAfterTerminalError = false;
  const activateRequest = request.kind !== 'permission' || session.permissionRequestId === null;
  if (request.kind === 'permission') {
    const canAllowForSession = hasSessionScopedPermissionSuggestion(request.suggestions);
    session.pendingPermissionCanAllowForSession.set(request.requestId, canAllowForSession);
    if (activateRequest) {
      session.permissionRequestId = request.requestId;
      session.permissionCanAllowForSession = canAllowForSession;
    }
  } else {
    session.permissionRequestId = null;
    session.permissionCanAllowForSession = false;
    session.pendingPermissionCanAllowForSession.delete(request.requestId);
  }
  if (!activateRequest) {
    touchSessionActivity(session, now);
    return;
  }
  session.phase = 'needs-interaction';
  session.interactionKind = request.kind;
  session.detail = session.pendingInteractionDetails.get(request.requestId) ?? '';
  session.detailSource = 'interaction';
  session.currentToolUseId = null;
  session.toolDetailUntil = null;
  session.completedUntil = null;
  session.errorUntil = null;
  session.visibleInteractionSuppressedUntil = null;
  session.interactionRevealDismissed = false;
  if (!isSessionDisplaySuppressed(state, session)) {
    deferActiveTransientReveal(state, 'queued');
  }
  requestAttentionReveal(state, session, now, AGENT_ISLAND_REVEAL_DWELL_MS);
  syncVisibleInteractionSuppression(state, now);
  replaceAgentIslandCard(session, now);
}

export function applyAgentIslandInteractionDismissed(
  state: AgentIslandState,
  sessionId: string,
  requestId: string,
  now: number,
): void {
  const session = state.sessions.get(sessionId);
  if (!session) return;
  // Dismissal broadcasts can arrive after the turn has already completed
  // (plugin setup intentionally keeps terminal UI visible for a short grace).
  // A request that is no longer pending must not clear newer completion/error
  // attention.
  dismissPendingInteraction(state, session, requestId, now, { requirePending: true });
}

function dismissPendingInteraction(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  requestId: string,
  now: number,
  options: { requirePending?: boolean; pruneIfIdle?: boolean } = {},
): void {
  if (options.requirePending === true && !session.pendingInteractionIds.has(requestId)) return;
  session.pendingInteractionIds.delete(requestId);
  session.pendingInteractionKinds.delete(requestId);
  session.pendingInteractionDetails.delete(requestId);
  session.pendingPermissionCanAllowForSession.delete(requestId);
  if (session.permissionRequestId === requestId) {
    restorePendingPermissionAction(session);
  }
  touchSessionActivity(session, now);
  if (session.pendingInteractionIds.size > 0) {
    restorePendingInteractionKind(session);
    return;
  }
  session.interactionKind = undefined;
  session.visibleInteractionSuppressedUntil = null;
  session.interactionRevealDismissed = false;
  // 未读归属 error 本身而非交互请求:错误善后时 maker 侧会撤销 pending 权限/提问,
  // 这里若无条件清 unread,刚挂上的 error 未读会被吞掉、条目随后被静默删除;
  // 同理,error 的自动展开(12s reveal)也不该被交互撤销打断。
  const preserveErrorUnread = session.phase === 'error' && session.unread;
  if (!preserveErrorUnread) {
    session.revealUntil = null;
    session.deferredReveal = false;
    session.deferredRevealReason = null;
    session.queuedRevealDwellMs = null;
  }
  session.unread = preserveErrorUnread;
  if (session.running) {
    session.phase = 'running';
    if (session.detailSource === 'interaction') {
      session.detail = '';
      session.detailSource = null;
    } else {
      session.detail = session.detail || '';
    }
    return;
  }
  if (session.completedUntil && session.completedUntil > now) {
    session.phase = 'completed';
    return;
  }
  if (session.errorUntil && session.errorUntil > now) {
    session.phase = 'error';
    return;
  }
  // errorUntil 已过期但未读的 error 账本仍在,不能删 —— 岛面 TTL 只影响展示。
  if (preserveErrorUnread) return;
  // done 会先清死 turn 的 permission，再记 completed。这里若立刻 prune，
  // 后续 complete 只能改到已脱离 state.sessions 的孤儿对象，岛面丢完成态。
  if (options.pruneIfIdle === false) return;
  // 插件引擎的后台工作信号还开着:留着条目,发布后由 resumeAgentIslandBackgroundWork 接管。
  if (session.backgroundWorkSignal) return;
  state.sessions.delete(session.sessionId);
}

/**
 * 已读 ack 的处理结果。原 boolean 返回把「state 有变化」与「为什么没变化」压成一个值,
 * 调用方无法区分「会话不存在(可以给远端发收尾包)」和「error 免疫(绝不能发收尾包,
 * 否则手机端红点被 passive 清掉)」——已读回执的确定性收敛(service 层
 * forceClearSession)依赖这个区分。
 *   - 'cleared'      有未读 / dwell / reveal 状态被清掉,调用方应 publish。
 *   - 'noop'         会话在但本来就没有可清的状态(重复 ack 等),无需 publish。
 *   - 'not-found'    state 里没有该会话(重启丢失 / 条目已过期删除)。
 *   - 'error-immune' 未读 error 对 passive ack 免疫,state 未动。
 */
export type AgentIslandSessionReadAckResult = 'cleared' | 'noop' | 'not-found' | 'error-immune';

/**
 * 灵动岛上一张未读完成 / 报错卡的身份。点击时记下,导航落地后再比对:新一轮、新的失败
 * 或新的完成(真正换卡)都会改变它,旧点击因此不会处置后来的提醒;失败 turn 的收尾记账
 * 事件保留同一张卡、不改身份。身份用无碰撞的活动代数而非毫秒时间戳,同毫秒内的新终态
 * 也拉得开。
 * 只认本机会话当前展示的未读终态;运行中、等待交互或只剩远程账本时返回 null。
 */
export function readAgentIslandUnreadTerminalStamp(
  state: AgentIslandState,
  sessionId: string,
): string | null {
  const session = state.sessions.get(sessionId);
  if (!session || session.sourceDeviceId !== null || !isUnreadTerminalLedger(session)) return null;
  return `${session.phase}:${session.activityGeneration}`;
}

export function acknowledgeAgentIslandSessionRead(
  state: AgentIslandState,
  sessionId: string,
  now: number,
  options: { source?: 'passive' | 'explicit' } = {},
): AgentIslandSessionReadAckResult {
  const session = state.sessions.get(sessionId);
  const unread = state.remoteUnreadTerminals.get(sessionId);
  // 未读 error 订账本,不订当前 live phase。新一轮 running 时 session.phase 已不是
  // error,但用户仍可能没看过那次报错;passive 必须先看账本,否则聚焦/路由可见会把
  // 旧红点清掉。
  if (options.source === 'passive' && (
    unread?.phase === 'error' || (session?.phase === 'error' && session.unread)
  )) {
    return 'error-immune';
  }
  if (!session) {
    if (!unread) return 'not-found';
    clearRemoteUnreadTerminal(state, sessionId);
    return 'cleared';
  }

  const wasUnread = session.unread;
  const hadDeferredReveal = session.deferredReveal;
  const hadReveal = session.revealUntil !== null;
  const hadCompletionDwell = session.completedUntil !== null;
  const hadErrorDwell = session.errorUntil !== null;

  session.unread = false;
  clearRemoteUnreadTerminal(state, sessionId);
  session.deferredReveal = false;
  session.deferredRevealReason = null;
  session.revealUntil = null;
  removeQueuedTransientReveal(state, sessionId);
  if (session.phase === 'completed') session.completedUntil = null;
  if (session.phase === 'error') session.errorUntil = null;

  // 其它设备的任务只随同步输入增删;这里删掉的话,下一次同步会把它当作新条目重新挂回未读。
  if (session.sourceDeviceId === null && canDropIdleSession(session, now)) {
    state.sessions.delete(sessionId);
    return 'cleared';
  }

  return wasUnread || hadDeferredReveal || hadReveal || hadCompletionDwell || hadErrorDwell
    ? 'cleared'
    : 'noop';
}

/**
 * A plugin engine keeps working after answering its prompt. While that lasts the session
 * is shown running (sidebar, other devices, phone) with no new reminder; when it ends the
 * session returns to completed silently, keeping whatever unread state the turn's own
 * completion left. A turn starting meanwhile takes the run over through its own status.
 *
 * The signal arrives only when it changes. If a turn or an interaction still holds the
 * session then, the signal is kept and the work takes over once that ends
 * (resumeAgentIslandBackgroundWork); otherwise a turn end processed later would leave the
 * session completed for as long as the engine keeps working.
 */
export function setAgentIslandSessionBackgroundWork(
  state: AgentIslandState,
  meta: AgentIslandSessionMeta,
  active: boolean,
  now: number,
  options: { turnStarting?: boolean } = {},
): boolean {
  if (active) {
    const existing = state.sessions.get(meta.sessionId);
    if (existing && (existing.running || existing.pendingInteractionIds.size > 0)) {
      existing.backgroundWorkSignal = true;
      return false;
    }
    const session = getOrCreateSession(state, meta, now);
    applyMeta(session, meta);
    session.backgroundWorkSignal = true;
    startSessionBackgroundWork(state, session, now);
    return true;
  }
  const session = state.sessions.get(meta.sessionId);
  if (session) session.backgroundWorkSignal = false;
  if (!session?.backgroundWork) return false;
  session.backgroundWork = false;
  if (!session.running) return false;
  if (options.turnStarting) {
    // The turn's running status follows and opens a fresh run.
    session.running = false;
    return true;
  }
  if (session.pendingInteractionIds.size > 0) {
    session.running = false;
    return true;
  }
  return completeAgentIslandSessionWithoutAttention(state, meta.sessionId, now, {
    preserveAttention: session.unread,
  });
}

/**
 * Background work whose signal is still on takes over sessions that a turn or an
 * interaction no longer holds. The caller runs this after publishing, so the turn's own
 * completion and its reminder go out first, the same as when the signal follows the turn end.
 */
export function resumeAgentIslandBackgroundWork(state: AgentIslandState, now: number): boolean {
  let changed = false;
  for (const session of state.sessions.values()) {
    if (!session.backgroundWorkSignal || session.running || session.pendingInteractionIds.size > 0) continue;
    startSessionBackgroundWork(state, session, now);
    changed = true;
  }
  return changed;
}

function startSessionBackgroundWork(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
): void {
  markSessionRunning(state, session, now);
  session.backgroundWork = true;
  session.phase = 'running';
  session.interactionKind = undefined;
  session.workingPhase = 'processing';
  session.workingTools.clear();
  touchSessionActivity(session, now);
}

export function completeAgentIslandSessionWithoutAttention(
  state: AgentIslandState,
  sessionId: string,
  now: number,
  options: { preserveAttention: boolean },
): boolean {
  const session = state.sessions.get(sessionId);
  if (!session) return false;

  session.running = false;
  session.pendingInteractionIds.clear();
  clearPendingInteractionMetadata(session);
  session.permissionRequestId = null;
  session.permissionCanAllowForSession = false;
  session.currentToolUseId = null;
  session.toolDetailUntil = null;
  session.detailSource = null;
  completeAgentIslandSession(state, session, now, {
    suppressAttention: true,
    preserveAttention: options.preserveAttention,
  });

  if (canDropIdleSession(session, now)) {
    if (isUnreadTerminalLedger(session)) syncRemoteUnreadTerminal(state, session);
    state.sessions.delete(sessionId);
    removeQueuedTransientReveal(state, sessionId);
  }
  return true;
}

export function markAgentIslandSessionAttention(
  state: AgentIslandState,
  sessionId: string,
): boolean {
  const session = state.sessions.get(sessionId);
  if (!session || session.unread || session.sourceDeviceId !== null) return false;
  session.unread = true;
  syncRemoteUnreadTerminal(state, session);
  return true;
}

export function hasAgentIslandSessionAttention(
  state: AgentIslandState,
  sessionId: string,
): boolean {
  if (state.remoteUnreadTerminals.has(sessionId)) return true;
  const session = state.sessions.get(sessionId);
  return session ? session.unread || isAttentionSession(session) : false;
}

function forgetAgentIslandSession(state: AgentIslandState, sessionId: string): void {
  state.sessions.delete(sessionId);
  if (state.visibleSessionIds.delete(sessionId) && state.visibleSessionId === sessionId) {
    state.visibleSessionId = state.visibleSessionIds.values().next().value ?? null;
  }
  removeQueuedTransientReveal(state, sessionId);
  if (state.pendingFocusSessionId === sessionId) {
    state.pendingFocusSessionId = null;
    state.pendingFocusDismissOnAck = false;
    state.pendingFocusUntil = null;
  }
}

export function removeAgentIslandSession(state: AgentIslandState, sessionId: string): void {
  state.turnInboxPolicies.delete(sessionId);
  clearRemoteUnreadTerminal(state, sessionId);
  forgetAgentIslandSession(state, sessionId);
}

export type AgentIslandDeviceSessionEventKind = 'done' | 'error' | 'needs-reply';

export interface AgentIslandDeviceSessionEvent {
  sessionId: string;
  deviceId: string;
  title: string | null;
  deviceName: string | null;
  kind: AgentIslandDeviceSessionEventKind;
}

export interface AgentIslandDeviceSessionSyncResult {
  changed: boolean;
  /** 本次首次出现的条目(连接时补发 / 范围刚扩大):只进列表,不弹出、不响铃。 */
  baselineSessionIds: string[];
  /** 本次观察到的真实状态跃迁,供关闭灵动岛时的桌面通知使用。 */
  events: AgentIslandDeviceSessionEvent[];
}

const DEVICE_SESSION_INTERACTION_ID = 'device-session-interaction';

export function isAgentIslandDeviceSession(state: AgentIslandState, sessionId: string): boolean {
  return (state.sessions.get(sessionId)?.sourceDeviceId ?? null) !== null;
}

/**
 * 用其它设备任务的完整镜像覆盖岛上的设备条目(输入已按侧栏「任务范围」裁剪)。
 *
 * 只有观察到的跃迁(running / needs-interaction → completed / error,或进入
 * needs-interaction)才弹出并产出通知事件;首次出现的条目按当前状态静默挂上,
 * 避免连接设备或切换范围时把对方已有的未读一次性弹出来。
 */
export function syncAgentIslandDeviceSessions(
  state: AgentIslandState,
  inputs: readonly AgentIslandRemoteSessionInput[],
  now: number,
  /** Display identity of a remote companion chat; must return a stable object per identity. */
  resolveCompanion: (input: AgentIslandRemoteSessionInput) => AgentIslandCompanionSnapshot | null = () => null,
): AgentIslandDeviceSessionSyncResult {
  const result: AgentIslandDeviceSessionSyncResult = { changed: false, baselineSessionIds: [], events: [] };
  const incoming = new Map(inputs.map((input) => [input.sessionId, input]));
  for (const [sessionId, session] of [...state.sessions]) {
    if (session.sourceDeviceId === null) continue;
    if (incoming.get(sessionId)?.deviceId === session.sourceDeviceId) continue;
    forgetAgentIslandSession(state, sessionId);
    result.changed = true;
  }
  for (const input of inputs) {
    const existing = state.sessions.get(input.sessionId);
    // 同一 id 已是本机任务时以本机事件流为准。
    if (existing && existing.sourceDeviceId === null) continue;
    const previous = existing ? existing.phase : null;
    const wasSidebarHidden = existing?.sidebarHidden === true;
    const wasSuppressed = existing ? isSessionDisplaySuppressed(state, existing) : false;
    const session = existing ?? getOrCreateSession(state, { sessionId: input.sessionId }, now);
    if (!existing) {
      session.sourceDeviceId = input.deviceId;
      result.baselineSessionIds.push(input.sessionId);
      result.changed = true;
    }
    if (applyDeviceSessionMeta(session, input, resolveCompanion(input))) result.changed = true;
    const waitingForCompletionNotification = session.pendingDeviceCompletionNotification === true;
    const transition = applyDeviceSessionPhase(state, session, input, previous, now);
    if (
      existing
      && wasSidebarHidden
      && session.sidebarHidden !== true
      && wasSuppressed
      && !isSessionDisplaySuppressed(state, session)
      && previous === input.phase
    ) {
      // Un-hiding in the sidebar brings back an existing unread/waiting task silently.
      result.baselineSessionIds.push(input.sessionId);
    }
    if (input.phase === 'completed') {
      const observedCompletion = transition.event === 'done' || waitingForCompletionNotification;
      session.pendingDeviceCompletionNotification = input.completionNotification === 'pending' && observedCompletion;
      if (input.completionNotification) transition.event = null;
      else if (waitingForCompletionNotification) transition.event = 'done';
    } else {
      session.pendingDeviceCompletionNotification = false;
    }
    if (transition.changed) result.changed = true;
    if (transition.event) {
      result.events.push({
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        title: input.title,
        deviceName: input.deviceName,
        kind: transition.event,
      });
    }
  }
  return result;
}

function normalizeRemoteAgentKind(kind: string | null | undefined): string {
  const trimmed = kind?.trim();
  if (!trimmed) return 'agent';
  if (isDbEngineKind(trimmed)) return dbToMakerEngineKind(trimmed);
  return trimmed;
}

function applyDeviceSessionMeta(
  session: AgentIslandSessionState,
  input: AgentIslandRemoteSessionInput,
  companion: AgentIslandCompanionSnapshot | null,
): boolean {
  // A companion's home folder on that computer is not a project; its group is the context.
  const project = companion
    ? companion.groupName ?? null
    : projectNameForSession(input);
  const projectName = [project, input.deviceName].filter(Boolean).join(' · ') || null;
  const agentKind = normalizeRemoteAgentKind(input.agentKind);
  const providerId = input.providerId ?? null;
  const sidebarHidden = input.sidebarHidden === true;
  const changed = session.title !== input.title
    || session.sourceCompletionToken !== input.completionToken
    || session.companion !== companion
    || session.projectName !== projectName
    || session.agentKind !== agentKind
    || session.providerId !== providerId
    || (session.sidebarHidden === true) !== sidebarHidden;
  session.title = input.title;
  session.sourceCompletionToken = input.completionToken;
  session.companion = companion;
  session.projectName = projectName;
  session.agentKind = agentKind;
  session.providerId = providerId;
  session.sidebarHidden = sidebarHidden || undefined;
  return changed;
}

function applyDeviceSessionPhase(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  input: AgentIslandRemoteSessionInput,
  previous: AgentIslandSessionPhase | null,
  now: number,
): { changed: boolean; event: AgentIslandDeviceSessionEventKind | null } {
  const observed = previous === 'running' || previous === 'needs-interaction';
  switch (input.phase) {
    case 'running': {
      const workingPhase = readWorkingPhase(input.workingPhase) ?? 'thinking';
      const entering = previous !== 'running' || !session.running;
      if (entering) {
        clearDeviceSessionInteraction(session);
        markSessionRunning(state, session, now);
        session.phase = 'running';
        session.sortActivityAt = now;
      }
      const detail = normalizeRemoteActivityText(input.detail, input.summaryFormat);
      const changed = entering || session.detail !== detail || session.workingPhase !== workingPhase;
      session.workingPhase = workingPhase;
      session.detail = detail;
      session.detailSource = detail ? 'status' : null;
      if (changed) touchSessionActivity(session, now);
      return { changed, event: null };
    }
    case 'needs-interaction': {
      const entering = previous !== 'needs-interaction';
      const previousInteractionKind = session.interactionKind;
      const previousDetail = session.detail;
      if (entering) {
        clearDeviceSessionInteraction(session);
        markSessionRunning(state, session, now);
        session.pendingInteractionIds.add(DEVICE_SESSION_INTERACTION_ID);
        session.phase = 'needs-interaction';
        session.interactionKind = input.interactionKind;
        touchSessionActivity(session, now);
        if (previous !== null) {
          if (!isSessionDisplaySuppressed(state, session)) {
            deferActiveTransientReveal(state, 'queued');
          }
          requestAttentionReveal(state, session, now, AGENT_ISLAND_REVEAL_DWELL_MS);
        } else {
          // 首次出现时已在等待:按「已收起」挂进列表,不自动展开交互卡。
          session.interactionRevealDismissed = true;
        }
      }
      const changed = entering
        || previousInteractionKind !== input.interactionKind
        || previousDetail !== input.detail;
      session.interactionKind = input.interactionKind;
      session.detail = input.detail;
      session.detailSource = 'interaction';
      if (
        !entering
        && previousInteractionKind !== input.interactionKind
        && input.interactionKind === 'ask_user_question'
        && !isSessionDisplaySuppressed(state, session)
      ) {
        session.interactionRevealDismissed = false;
        deferActiveTransientReveal(state, 'queued');
        requestAttentionReveal(state, session, now, AGENT_ISLAND_REVEAL_DWELL_MS);
        syncVisibleInteractionSuppression(state, now);
      }
      if (entering) syncVisibleInteractionSuppression(state, now);
      return { changed, event: entering && previous !== null ? 'needs-reply' : null };
    }
    case 'completed': {
      const silent = input.completionNotification === 'silent';
      if (previous === 'completed' && (!silent || session.completionNotification === 'silent')) {
        return { changed: mirrorDeviceSessionSummary(session, input, state.strings.done), event: null };
      }
      clearDeviceSessionInteraction(session);
      session.running = false;
      touchSessionActivity(session, now);
      // 先换掉上一轮的摘要,且必须先于 complete:有摘要可显示时就不再补「完成」占位。
      session.activityLines = [];
      mirrorDeviceSessionSummary(session, input, state.strings.done);
      // 对方设备已经仲裁过终态,这里不再套本机「报错后的配对 done」保护。
      session.completionAllowedAfterTerminalError = true;
      completeAgentIslandSession(state, session, now, observed && !silent
        ? { suppressAttention: false, preserveAttention: false }
        : { suppressAttention: true, preserveAttention: true });
      return { changed: true, event: observed && !silent ? 'done' : null };
    }
    case 'error': {
      if (previous === 'error') return { changed: false, event: null };
      clearDeviceSessionInteraction(session);
      session.running = false;
      session.phase = 'error';
      session.detail = input.detail;
      session.detailSource = input.detail ? 'status' : null;
      session.completedUntil = null;
      touchSessionActivity(session, now);
      if (observed) {
        session.errorUntil = now + AGENT_ISLAND_ERROR_DWELL_MS;
        requestAttentionReveal(state, session, now, AGENT_ISLAND_ERROR_REVEAL_DWELL_MS, { forceUnread: true });
      } else {
        session.unread = true;
      }
      return { changed: true, event: observed ? 'error' : null };
    }
  }
}

/**
 * 设备任务不同步对话,只带对方岛上算好的一行摘要,不带消息角色。记成状态行(不冒充
 * 回复):完成卡片取它当文案,连续更新原地替换;没有摘要时才退回「完成」。
 */
function mirrorDeviceSessionSummary(session: AgentIslandSessionState, input: AgentIslandRemoteSessionInput, fallback: string): boolean {
  const text = normalizeRemoteActivityText(input.detail, input.summaryFormat) || fallback;
  const last = session.activityLines.at(-1);
  if (last?.kind === 'status' && last.text === text) return false;
  appendNormalizedActivityLine(session, 'status', text);
  return true;
}

function clearDeviceSessionInteraction(session: AgentIslandSessionState): void {
  // 与本机交互撤销同口径:等待交互的注意力随交互结束一起放下。
  if (session.pendingInteractionIds.size > 0) session.unread = false;
  session.pendingInteractionIds.clear();
  clearPendingInteractionMetadata(session);
  session.interactionKind = undefined;
  session.visibleInteractionSuppressedUntil = null;
  session.interactionRevealDismissed = false;
  if (session.detailSource === 'interaction') {
    session.detail = '';
    session.detailSource = null;
  }
}

/**
 * 会话**进程**关闭:落下运行态,但保留仍需展示的通知条目。
 *
 * 为什么不能直接删:临时会话调度(非 heartbeat、非 persistentSession)在 run 终态之后
 * 立刻 closeSession(`scheduler-host/runner.ts` 的 fire finally),而完成卡片本该在岛上
 * 停留数秒。直接删条目会让刚弹出的卡片当场消失 —— 而且不是被别的内容顶掉,是整条记录
 * 没了,用户看到的就是「弹了一下就收起」。通知是**已发生事件的记录**,生命周期不该绑在
 * agent session 句柄上。
 *
 * 判据复用 `isSessionVisible`:仍需在岛上展示(TTL 内的未读终态 / dwell 未走完 /
 * 有 pending 交互)就留着。过了岛面 TTL 的未读终态会先写入独立账本再删岛 state;
 * 若岛条目已经不在(TTL 已 prune / 仅剩账本),close 不得再清账本 —— 远程绿/红点
 * 要等到真正已读。
 *
 * 会话被归档 / 删除、或 Orca worker 被策略清除时**不走这里** —— 那些语义是「这条记录
 * 不该再存在」,继续用 `removeAgentIslandSession` 硬删。
 */
export function closeAgentIslandSessionPreservingUnread(
  state: AgentIslandState,
  sessionId: string,
  now: number,
): void {
  const session = state.sessions.get(sessionId);
  if (!session) {
    // 岛面已 prune,独立账本仍可能挂着未读。进程关闭不等于已读。
    return;
  }
  // 进程已经没了,运行态必须落下来,否则 pill 会一直转着 working 动画。
  // 插件引擎的后台工作也随进程结束,不能在下一帧被 resumeAgentIslandBackgroundWork 点亮回来。
  session.running = false;
  session.backgroundWork = false;
  session.backgroundWorkSignal = false;
  session.currentToolUseId = null;
  session.toolDetailUntil = null;
  // pending 交互随进程一起失效(service 侧同时会 deletePermissionRequestsForSession)。
  // 留着会让用户对着一张永远不会被响应的审批卡片点按钮。岛条目可以丢,但旧的
  // completed/error 账本不是这次审批,进程关闭不等于已读。
  if (session.pendingInteractionIds.size > 0) {
    if (state.remoteUnreadTerminals.has(sessionId)) {
      forgetAgentIslandSession(state, sessionId);
      return;
    }
    removeAgentIslandSession(state, sessionId);
    return;
  }
  if (isSessionVisible(session, now)) return;
  if (isUnreadTerminalLedger(session)) {
    syncRemoteUnreadTerminal(state, session);
    forgetAgentIslandSession(state, sessionId);
    return;
  }
  if (state.remoteUnreadTerminals.has(sessionId)) {
    forgetAgentIslandSession(state, sessionId);
    return;
  }
  removeAgentIslandSession(state, sessionId);
}

export function requestAgentIslandSessionFocus(
  state: AgentIslandState,
  sessionId: string,
  now: number,
): boolean {
  const nextSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
  if (!nextSessionId) return false;
  // Closing a completion notification is immediate feedback, not a read ack.
  // Keep navigation tracking below so a loading window can still open the task.
  let completionDismissed = false;
  const isCompletion = state.sessions.get(nextSessionId)?.phase === 'completed';
  if (isCompletion) {
    // The manual list exposes the whole queue; a single card only disposes itself.
    completionDismissed = dismissTransientReveals(
      state,
      state.lastDisplayPolicy === 'manualExpanded' ? undefined : nextSessionId,
    );
    completionDismissed = collapseAgentIslandToCompact(state, now) || completionDismissed;
  }
  if (state.visibleSessionIds.has(nextSessionId)) {
    const dismissed = dismissFocusedSessionReveal(state, nextSessionId, now);
    const collapsed = collapseAgentIslandToCompact(state, now);
    state.pendingFocusSessionId = null;
    state.pendingFocusDismissOnAck = false;
    state.pendingFocusUntil = null;
    return completionDismissed || dismissed || collapsed;
  }
  const previousSessionId = state.pendingFocusSessionId;
  const previousUntil = state.pendingFocusUntil;
  state.pendingFocusSessionId = nextSessionId;
  state.pendingFocusDismissOnAck = !isCompletion;
  state.pendingFocusUntil = now + AGENT_ISLAND_FOCUS_VERIFY_TIMEOUT_MS;
  return completionDismissed || previousSessionId !== state.pendingFocusSessionId || previousUntil !== state.pendingFocusUntil;
}

export function isAgentIslandPendingFocusAck(
  state: AgentIslandState,
  sessionId: string | readonly string[] | null,
  now = Date.now(),
): boolean {
  if (!state.pendingFocusSessionId || !state.pendingFocusUntil || state.pendingFocusUntil <= now) return false;
  return normalizeVisibleSessionIds(sessionId).includes(state.pendingFocusSessionId);
}

export function dismissAgentIslandActiveReveal(state: AgentIslandState, now: number): boolean {
  // Explicit outside clicks have a shorter guard than automatic mouse-leave collapse.
  const clickProtectedUntil = state.expandedProtectUntil === null ? null
    : state.expandedProtectUntil - AGENT_ISLAND_EXPANDED_MIN_DWELL_MS + AGENT_ISLAND_OUTSIDE_CLICK_PROTECTION_MS;
  if (clickProtectedUntil !== null && clickProtectedUntil > now
    && (hasActiveTransientReveal(state, now) || hasActiveBlockingReveal(state, now))) {
    return false;
  }
  const dismissedTransientReveal = dismissPublishedTransientReveal(state);
  const dismissedBlockingReveal = dismissPublishedBlockingReveal(state, now);
  if (dismissedTransientReveal || dismissedBlockingReveal) {
    const collapsed = applyAgentIslandDismiss(state, now);
    return dismissedTransientReveal || dismissedBlockingReveal || collapsed;
  }
  if (isExpandedProtected(state, now)) {
    state.protectedDismissPending = true;
    state.hoverIntentAt = null;
    state.collapseAt = state.expandedProtectUntil;
    state.hoverCooldownUntil = state.expandedProtectUntil;
    return true;
  }
  return applyAgentIslandDismiss(state, now);
}

function applyAgentIslandDismiss(state: AgentIslandState, now: number): boolean {
  let changed = false;
  state.hoverIntentAt = null;
  state.protectedDismissPending = false;
  if (state.hoverDisplayId !== null) {
    state.hoverDisplayId = null;
    changed = true;
  }
  if (state.isMouseInMenuBarZone) {
    state.isMouseInMenuBarZone = false;
    changed = true;
  }
  if (state.isMouseInExpandedPanel) {
    state.isMouseInExpandedPanel = false;
    changed = true;
  }
  if (state.hoverExpanded) {
    state.hoverExpanded = false;
    changed = true;
  }
  if (state.collapseAt !== null) {
    state.collapseAt = null;
    changed = true;
  }
  state.hoverCooldownUntil = now + AGENT_ISLAND_HOVER_SHORT_COOLDOWN_MS;

  return changed;
}

export function pruneAgentIslandSessions(state: AgentIslandState, now: number): void {
  updateHoverLifecycle(state, now);
  updateToolDetailLifecycle(state, now);
  updateMessagePreviewLifecycle(state, now);
  updateFocusVerificationLifecycle(state, now);
  const preserveExpiredTransient = isPointerInsideIsland(state) || state.hoverExpanded || isCollapsePending(state, now);
  for (const [sessionId, session] of state.sessions.entries()) {
    // 其它设备的任务不按岛面 TTL 删除:展示面已按 isSessionVisible 隐藏,删掉反而会在
    // 下一次同步时被当作新条目重新出现。
    if (session.sourceDeviceId !== null) continue;
    if (!canDropIdleSession(session, now, preserveExpiredTransient)) continue;
    // 过了岛面 TTL 的未读终态先写入独立账本,再删岛 state。远程绿/红点订账本,
    // 不再跟完整 AgentIslandSessionState(含活动文本)绑在一起。
    if (isUnreadTerminalLedger(session)) syncRemoteUnreadTerminal(state, session);
    state.sessions.delete(sessionId);
    removeQueuedTransientReveal(state, sessionId);
  }
}

export function buildAgentIslandDisplayState(
  state: AgentIslandState,
  now: number,
  companionChats: readonly AgentIslandCompanionChatProjection[] = [],
): AgentIslandDisplayState {
  pruneAgentIslandSessions(state, now);
  updateHoverLifecycle(state, now);
  const manualExpanded = state.hoverExpanded
    || (
      !isHoverExpansionSuppressedByReminder(state, now)
      && (state.isMouseInExpandedPanel || isCollapsePending(state, now))
    );
  promoteNextTransientReveal(state, now, manualExpanded);
  const sortedSessions = visibleOverviewSessions(state, now, companionChats);
  const activeTransient = getActiveTransientSession(state, now);
  const orderedSessions = orderSessionsForCurrentSurface(
    state,
    orderSessionsForAutomaticReveal(sortedSessions, activeTransient, manualExpanded),
    manualExpanded,
    now,
  );
  const decision = buildDisplayDecision(state, orderedSessions, manualExpanded, now);
  const current = decision.surface.current;
  const mode = decision.mode;
  const notchStatus = getNotchStatus(current, mode);
  const displayPolicy = decision.displayPolicy;
  const surfaceOrderedSessions = orderSessionsForDecisionSurface(decision, orderedSessions);
  const displaySessions = getDisplaySessionsForSurface(decision, surfaceOrderedSessions);
  const displaySurface = getDisplaySurface(decision);
  updateExpandedProtection(state, mode, displayPolicy, displaySurface, current?.sessionId ?? null, now);
  const layoutMode = getLayoutMode(notchStatus);
  const pointerInside = isPointerInsideIsland(state);
  const shadowVisible = shouldShowShadow(current, manualExpanded, pointerInside);
  const pillSnapshot = buildPillSnapshot(surfaceOrderedSessions, current);
  // List priority must not consume a newer hint's dwell behind an older waiting
  // task. Compare reveal starts (card durations can predate enabling subtle mode),
  // then card generations for events arriving in the same clock tick.
  const reminder = state.subtleReminders && mode === 'compact'
    ? orderedSessions.filter((session) => session.revealUntil !== null && session.revealUntil > now
      && !shouldSmartSuppressSession(state, session)
      && !(isBlockingSession(session) && isBlockingRevealSuppressed(state, session)))
      .sort((a, b) => revealStartedAt(b) - revealStartedAt(a) || b.revealSequence - a.revealSequence)[0]
    : undefined;

  return {
    visible: true,
    mode,
    notchStatus,
    displayPolicy,
    displaySurface,
    layoutMode,
    appFocused: state.appFocused,
    // A visible reminder can belong to a different task than the compact current.
    // Its sound must not inherit that task's dismissed/suppressed presentation.
    smartSuppressed: decision.smartSuppressed && !reminder,
    shadowVisible,
    currentSessionId: current?.sessionId ?? null,
    expandedDisplayId: displayPolicy === 'manualExpanded' ? state.hoverDisplayId : null,
    pillSnapshot,
    sessions: displaySessions.map((session) => toSnapshot(session)),
    totalCount: displaySessions.length,
    measuredContentHeight: state.measuredContentHeight,
    ...(reminder?.revealUntil ? { compactReminder: { phase: reminder.phase, until: reminder.revealUntil } } : {}),
    ...createDefaultAgentIslandDisplayConfig(),
    updatedAt: now,
  };
}

function revealStartedAt(session: AgentIslandSessionState): number {
  return (session.revealUntil ?? 0) - (session.queuedRevealDwellMs ?? AGENT_ISLAND_REVEAL_DWELL_MS);
}

export interface AgentIslandCompanionChatProjection {
  sessionId: string;
  deviceId: string | null;
  companion: AgentIslandCompanionSnapshot;
  visible: boolean;
  unread: boolean;
  lastMessageAt: number;
  preview: string;
  token: string;
}

/** The same candidates counted by the pill, before its current-card/list clipping. */
export function buildAgentIslandTaskOverview(
  state: AgentIslandState,
  now: number,
  companionChats: readonly AgentIslandCompanionChatProjection[] = [],
): AgentIslandSessionSnapshot[] {
  return visibleOverviewSessions(state, now, companionChats).map(toSnapshot);
}

/**
 * 本机在灵动岛计数里的那一份，供手机灵动岛按电脑累加：与本机岛面同口径（免打扰、
 * Orca Worker、过了岛面 TTL 的旧未读都不算），只是去掉其它设备的镜像和群聊，
 * 那些由各自的电脑或手机自己的群聊入口上报，避免重复计数。
 */
export function buildLocalAgentIslandTaskOverview(
  state: AgentIslandState,
  now: number,
  companionChats: readonly AgentIslandCompanionChatProjection[] = [],
): AgentIslandSessionSnapshot[] {
  // Desktop 侧栏筛选/隐藏是本机视图偏好，不能影响手机灵动岛收到的本机任务计数。
  return visibleOverviewSessions(state, now, companionChats, { applySidebarVisibility: false })
    .filter((session) => session.sourceDeviceId === null && !session.groupChat)
    .map(toSnapshot);
}

function visibleOverviewSessions(
  state: AgentIslandState,
  now: number,
  companionChats: readonly AgentIslandCompanionChatProjection[],
  options: { applySidebarVisibility?: boolean } = {},
): AgentIslandSessionState[] {
  return projectCompanionChats(state, companionChats)
    .filter((session) => shouldDisplaySession(
      state, session, now,
      isPointerInsideIsland(state) || state.hoverExpanded || isCollapsePending(state, now),
      options,
    ))
    .sort((a, b) => compareSessionsForDisplay(state, a, b, now));
}

/** Group cards use the existing transient queue, but server read state alone retires them. */
export function syncAgentIslandGroupChat(
  state: AgentIslandState, groupId: string, input: AgentIslandGroupChatInput | null,
  avatars: AgentIslandCompanionSnapshot[], mentionLabel: string, now: number,
): void {
  const sessionId = groupChatIslandId(groupId);
  if (!input) { removeAgentIslandSession(state, sessionId); return; }
  const session = getOrCreateSession(state, { sessionId }, now);
  const previous = session.groupChat;
  session.groupChat = { input, avatars, mentionLabel: input.mentioned ? mentionLabel : undefined,
    lastAlertAt: previous?.lastAlertAt ?? null, lastAlertMention: previous?.lastAlertMention ?? false };
  session.title = input.name;
  session.detail = input.preview;
  session.phase = 'completed';
  session.completionNotification = 'silent';
  session.unread = true;
  session.sortActivityAt = input.lastMessageAt;
  session.lastActivityAt = input.lastMessageAt;
}

export function revealAgentIslandGroupChat(state: AgentIslandState, groupId: string, now: number): void {
  const session = state.sessions.get(groupChatIslandId(groupId));
  const chat = session?.groupChat;
  if (!session || !chat) return;
  // Same-group bursts replace content in place. A new mention may break the quiet window.
  if (chat.lastAlertAt !== null && now - chat.lastAlertAt < 30_000
    && (!chat.input.mentioned || chat.lastAlertMention)) return;
  chat.lastAlertAt = now;
  chat.lastAlertMention = chat.input.mentioned;
  // An @ replaces the content of a visible group card without restarting its dwell.
  if (state.activeTransientSessionId === session.sessionId && session.revealUntil !== null && session.revealUntil > now) return;
  // A pointer already on the island must not receive a surprise automatic reveal later.
  if (!isPointerInsideIsland(state) && !state.hoverExpanded) enqueueTransientReveal(state, session, now, AGENT_ISLAND_REVEAL_DWELL_MS);
}

/** Chat read positions own reply attention; the runtime still owns errors and interactions.
 * Reconstruct only the display, so old replies never become new completions, sounds or relay events.
 */
function projectCompanionChats(
  state: AgentIslandState,
  chats: readonly AgentIslandCompanionChatProjection[],
): AgentIslandSessionState[] {
  const sessions = new Map(state.sessions);
  for (const chat of chats) {
    const live = sessions.get(chat.sessionId);
    if (!chat.visible) {
      // Visibility hides restored replies, not a live run, interaction or error.
      if (live?.phase === 'completed') sessions.delete(chat.sessionId);
      continue;
    }
    if (!live && !chat.unread) continue;
    const session = live ? { ...live } : createSession({ sessionId: chat.sessionId }, chat.lastMessageAt);
    if (!live) {
      session.phase = 'completed';
      session.sourceDeviceId = chat.deviceId;
      session.detail = chat.preview;
      session.detailSource = null;
      session.completionNotification = 'silent';
    }
    session.companion = chat.companion;
    session.title = chat.companion.name;
    session.companionChat = { unread: chat.unread, token: chat.token };
    if (session.phase === 'completed') {
      session.unread = chat.unread;
      // A read chat leaves the island immediately, including the old completion dwell.
      if (!chat.unread) {
        sessions.delete(chat.sessionId);
        continue;
      }
    }
    sessions.set(chat.sessionId, session);
  }
  return [...sessions.values()];
}

/**
 * 侧栏活动广播专用:对**全部**已跟踪 session 生成 per-session 活动快照,不经灵动岛
 * 展示面(getDisplaySessionsForSurface)过滤。
 *
 * 为什么不用 buildAgentIslandDisplayState 的 displaySessions:展示面在岛显示
 * transient 完成/错误卡时只保留本次提醒的会话,会过滤掉其它未读/运行中/等待中的
 * 会话;而 renderer 的 agentIslandActivity store 把每次 payload 当**整体替换**,用过滤
 * 后的子集会把这些会话从活动 map 里丢掉、卡片回退陈旧 summary,直到岛面切换
 * (PR #246 review)。侧栏卡片按 sessionId 各取所需,故这里取 state.sessions 全集。
 *
 * 仅做读取映射;session 的增删与过期裁剪由 buildAgentIslandDisplayState 负责,调用方
 * 应在其后调用本函数(此时 state.sessions 已裁剪)。过了岛面 TTL 的未读终态已迁到
 * remoteUnreadTerminals,这里把账本补进快照,远程侧栏才能继续看到绿/红点。
 */
export function buildAllSessionActivitySnapshots(
  state: AgentIslandState,
): AgentIslandSessionSnapshot[] {
  // 其它设备的任务不进入本机活动快照:否则会被 relay 当作本机任务再推给控制端。
  const snapshots = Array.from(state.sessions.values())
    .filter((session) => session.sourceDeviceId === null && !session.groupChat)
    .map((session) => toSnapshot(session));
  const seen = new Set(snapshots.map((snapshot) => snapshot.sessionId));
  for (const unread of state.remoteUnreadTerminals.values()) {
    if (seen.has(unread.sessionId)) continue;
    snapshots.push(toRemoteUnreadSnapshot(unread));
    seen.add(unread.sessionId);
  }
  for (const [sessionId, { policy, at }] of state.turnInboxPolicies) {
    if (seen.has(sessionId)) continue;
    snapshots.push({ ...toRemoteUnreadSnapshot({ sessionId, phase: 'completed', lastActivityAt: at }), attention: false });
  }
  return snapshots.map(snapshot => {
    const policy = state.turnInboxPolicies.get(snapshot.sessionId)?.policy;
    return snapshot.phase === 'completed' && policy ? { ...snapshot, turnInboxPolicy: policy } : snapshot;
  });
}

/** Same local activity and unread ledger as the sidebar, without projecting chat previews or activity lines. */
export function readSessionActivityFlags(state: AgentIslandState, ids: Iterable<string>) {
  const flags = new Map<string, Pick<AgentIslandSessionSnapshot, 'phase' | 'attention'>>();
  for (const id of ids) {
    const session = state.sessions.get(id);
    if (session?.sourceDeviceId === null && !session.groupChat) {
      flags.set(id, { phase: session.phase, attention: isAttentionSession(session) });
    } else {
      const unread = state.remoteUnreadTerminals.get(id);
      if (unread) flags.set(id, { phase: unread.phase, attention: true });
    }
  }
  return flags;
}

/**
 * 其它设备任务在岛上的镜像，按与本机任务相同的快照口径读出。只供本进程内的消费方
 * (如键盘状态灯)使用，绝不能并入 {@link buildAllSessionActivitySnapshots} 的 relay 载荷。
 */
export function buildDeviceSessionActivitySnapshots(
  state: AgentIslandState,
): AgentIslandSessionSnapshot[] {
  return Array.from(state.sessions.values())
    .filter((session) => session.sourceDeviceId !== null && !session.groupChat)
    .map((session) => toSnapshot(session));
}

export function getNextAgentIslandTimerAt(state: AgentIslandState, now: number): number | null {
  let next: number | null = null;
  for (const value of [
    state.hoverIntentAt,
    state.collapseAt,
    state.hoverCooldownUntil && isPointerInsideIsland(state) ? state.hoverCooldownUntil : null,
    pendingFocusNavigationExpiresAt(state),
    state.expandedProtectUntil && state.protectedDismissPending ? state.expandedProtectUntil : null,
  ]) {
    if (value && value > now && (next === null || value < next)) {
      next = value;
    }
  }
  for (const session of state.sessions.values()) {
    for (const value of [
      session.completedUntil,
      session.errorUntil,
      session.revealUntil,
      session.visibleInteractionSuppressedUntil,
      session.toolDetailUntil,
      session.messagePreview?.until,
      unreadIslandTtlAt(session),
      completedRetentionDeadlineAt(session),
    ]) {
      if (value && value > now && (next === null || value < next)) {
        next = value;
      }
    }
  }
  return next;
}

function updateHoverLifecycle(state: AgentIslandState, now: number): void {
  if (state.layoutDragActive) return;
  if (state.hoverIntentAt && state.hoverIntentAt <= now) {
    if ((!state.hoverCooldownUntil || state.hoverCooldownUntil <= now)
      && !isHoverExpansionSuppressedByReminder(state, now)) {
      state.hoverExpanded = state.isMouseInMenuBarZone || state.isMouseInExpandedPanel;
      state.collapseAt = null;
    }
    state.hoverIntentAt = null;
  }
  if (state.collapseAt && state.collapseAt <= now) {
    if (isExpandedProtected(state, now)) {
      state.collapseAt = state.expandedProtectUntil;
      state.protectedDismissPending = true;
    } else if (state.protectedDismissPending) {
      applyAgentIslandDismiss(state, now);
    } else {
      state.collapseAt = null;
      state.hoverExpanded = false;
      state.hoverDisplayId = null;
      state.protectedDismissPending = false;
    }
  }
}

function isHoverExpansionSuppressedByReminder(state: AgentIslandState, now: number): boolean {
  // Subtle reminders have no expanded card whose hover would replace its content.
  if (state.hoverExpanded || state.subtleReminders) return false;
  if (hasBlockingSession(state, now)) return true;
  const activeTransient = getActiveTransientSession(state, now);
  return Boolean(activeTransient && !shouldSmartSuppressSession(state, activeTransient));
}

function updateExpandedProtection(
  state: AgentIslandState,
  mode: AgentIslandDisplayState['mode'],
  displayPolicy: AgentIslandDisplayPolicy,
  surface: AgentIslandDisplaySurface,
  sessionId: string | null,
  now: number,
): void {
  const expandedIdentityChanged = state.lastDisplayMode === 'expanded'
    && (
      state.lastDisplayPolicy !== displayPolicy
      || state.lastDisplaySurface !== surface
      || state.lastDisplaySessionId !== sessionId
    );
  if (mode === 'expanded' && (state.lastDisplayMode !== 'expanded' || expandedIdentityChanged)) {
    state.expandedProtectUntil = now + AGENT_ISLAND_EXPANDED_MIN_DWELL_MS;
    state.protectedDismissPending = false;
  }
  if (mode !== 'expanded' && state.lastDisplayMode === 'expanded') {
    state.expandedProtectUntil = null;
    state.protectedDismissPending = false;
  }
  state.lastDisplayMode = mode;
  state.lastDisplayPolicy = displayPolicy;
  state.lastDisplaySurface = surface;
  state.lastDisplaySessionId = sessionId;
}

function isExpandedProtected(state: AgentIslandState, now: number): boolean {
  return Boolean(state.expandedProtectUntil && state.expandedProtectUntil > now);
}

function updateToolDetailLifecycle(state: AgentIslandState, now: number): void {
  for (const session of state.sessions.values()) {
    if (session.currentToolUseId || !session.toolDetailUntil || session.toolDetailUntil > now) continue;
    session.toolDetailUntil = null;
    if (session.phase === 'running') {
      session.detail = '';
      session.detailSource = null;
    }
  }
}

function clearToolDetail(session: AgentIslandSessionState): void {
  if (session.detailSource !== 'tool') return;
  session.currentToolUseId = null;
  session.toolDetailUntil = null;
  session.detail = '';
  session.detailSource = null;
}

function updateMessagePreviewLifecycle(state: AgentIslandState, now: number): void {
  for (const session of state.sessions.values()) {
    while (session.messagePreview && session.messagePreview.until <= now) {
      const nextLine = session.messagePreviewQueue.shift();
      session.messagePreview = nextLine
        ? { line: nextLine, until: now + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS }
        : null;
    }
  }
}

function completionRevealDwellMs(session: AgentIslandSessionState, now: number): number {
  const remainingPreviewMs = session.messagePreview
    ? Math.max(0, session.messagePreview.until - now)
      + session.messagePreviewQueue.length * AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS
    : 0;
  return Math.max(AGENT_ISLAND_COMPLETION_REVEAL_DWELL_MS, remainingPreviewMs + AGENT_ISLAND_REVEAL_DWELL_MS);
}

function pendingFocusNavigationExpiresAt(state: AgentIslandState): number | null {
  return state.pendingFocusUntil === null
    ? null
    : state.pendingFocusUntil - AGENT_ISLAND_FOCUS_VERIFY_TIMEOUT_MS + AGENT_ISLAND_FOCUS_NAVIGATION_TIMEOUT_MS;
}

function updateFocusVerificationLifecycle(state: AgentIslandState, now: number): void {
  const expiresAt = pendingFocusNavigationExpiresAt(state);
  if (expiresAt === null || expiresAt > now) return;
  // Allow slow renderer loading, but do not let an abandoned navigation turn a
  // much later ordinary visit into an acknowledgement of the old island click.
  state.pendingFocusSessionId = null;
  state.pendingFocusDismissOnAck = false;
  state.pendingFocusUntil = null;
}

function markSessionRunning(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
): void {
  if (!session.running) {
    // 新一轮真正换卡:被点击的旧卡随之失效(记账 / 样式事件不走这条路)。
    replaceAgentIslandCard(session, now);
    session.startedAt = now;
  }
  session.completionNotification = undefined;
  session.running = true;
  session.completedUntil = null;
  session.completedAt = null;
  session.errorUntil = null;
  session.completionAllowedAfterTerminalError = false;
  session.revealUntil = null;
  if (session.pendingInteractionIds.size === 0) {
    session.interactionRevealDismissed = false;
  }
  session.deferredReveal = false;
  session.deferredRevealReason = null;
  session.queuedRevealDwellMs = null;
  // Keep prior unread attention through a new running turn. The flag only
  // surfaces for completed/error sessions, and scheduler silence may arrive
  // after the running transition needs to snapshot that prior attention.
  removeQueuedTransientReveal(state, session.sessionId);
}

function completeAgentIslandSession(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
  options: { suppressAttention: boolean; preserveAttention: boolean },
): void {
  // Failed turns deliberately keep their trailing status Done + done so usage
  // and cost accounting can close. Those bookkeeping events must not replace
  // the user-visible terminal error. The caller snapshots whether this specific
  // terminal error belongs to a verified flow that intentionally pairs a done.
  if (session.phase === 'error' && !session.completionAllowedAfterTerminalError) return;

  // 旧卡被真正的完成替换才换身份;失败 turn 的收尾记账 done / 重复 done 保留同一张
  // 卡,不得驱逐被点击的那张(review P1)。
  if (session.phase !== 'completed') replaceAgentIslandCard(session, now);
  if (session.phase !== 'completed') session.completedAt = now;
  session.phase = 'completed';
  session.completionNotification = options.suppressAttention ? 'silent' : undefined;
  session.interactionKind = undefined;
  session.interactionRevealDismissed = false;
  session.detail = '';
  session.detailSource = null;
  appendCompletionPlaceholderIfNeeded(session, state.strings);
  session.errorUntil = null;
  session.completionAllowedAfterTerminalError = false;

  if (options.suppressAttention) {
    session.completedUntil = null;
    session.revealUntil = null;
    session.deferredReveal = false;
    session.deferredRevealReason = null;
    session.queuedRevealDwellMs = null;
    session.unread = options.preserveAttention;
    syncRemoteUnreadTerminal(state, session);
    removeQueuedTransientReveal(state, session.sessionId);
    if (state.activeTransientSessionId === session.sessionId) {
      state.activeTransientSessionId = null;
    }
    return;
  }

  session.completedUntil = now + AGENT_ISLAND_COMPLETION_DWELL_MS;
  requestAttentionReveal(state, session, now, completionRevealDwellMs(session, now));
  syncRemoteUnreadTerminal(state, session);
}

function requestAttentionReveal(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
  dwellMs: number,
  options: { forceUnread?: boolean } = {},
): void {
  if (state.subtleReminders) dwellMs = AGENT_ISLAND_SUBTLE_REMINDER_MS;
  session.unread = options.forceUnread === true || !shouldSmartSuppressSession(state, session);
  session.queuedRevealDwellMs = dwellMs;
  if (session.phase === 'needs-interaction') {
    session.revealSequence = ++agentIslandRevealSequence;
    session.revealUntil = now + dwellMs;
    session.deferredReveal = false;
    session.deferredRevealReason = null;
    return;
  }
  if (shouldSmartSuppressSession(state, session)) {
    deferSessionReveal(state, session, 'visible-session');
    return;
  }
  enqueueTransientReveal(state, session, now, dwellMs);
}

function enqueueTransientReveal(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
  dwellMs: number,
): void {
  if (state.subtleReminders) dwellMs = AGENT_ISLAND_SUBTLE_REMINDER_MS;
  session.queuedRevealDwellMs = dwellMs;
  // 静音或受侧栏规则抑制的完成 / 错误卡不揭示：它不该在岛面上出现，也不该带提示音。
  // 活动快照与未读账本另路，不影响事件摄取。
  if (isSessionDisplaySuppressed(state, session)) {
    session.revealUntil = null;
    session.deferredReveal = false;
    session.deferredRevealReason = null;
    removeQueuedTransientReveal(state, session.sessionId);
    return;
  }
  removeQueuedTransientReveal(state, session.sessionId);
  session.revealSequence = ++agentIslandRevealSequence;
  if (state.activeTransientSessionId === session.sessionId) {
    session.revealUntil = now + dwellMs;
    session.deferredReveal = false;
    session.deferredRevealReason = null;
    return;
  }

  const active = getActiveTransientSession(state, now);
  if (active) {
    state.transientRevealQueue.push(session.sessionId);
    session.revealUntil = null;
    session.deferredReveal = true;
    session.deferredRevealReason = 'queued';
    return;
  }

  state.activeTransientSessionId = session.sessionId;
  session.revealUntil = now + dwellMs;
  session.deferredReveal = false;
  session.deferredRevealReason = null;
}

function promoteNextTransientReveal(
  state: AgentIslandState,
  now: number,
  manualExpanded: boolean,
): void {
  const active = getActiveTransientSession(state, now);
  if (active) return;

  if (state.activeTransientSessionId) {
    const expired = state.sessions.get(state.activeTransientSessionId);
    if (expired) {
      expired.revealUntil = null;
      if (expired.deferredRevealReason !== 'queued') {
        expired.deferredReveal = false;
        expired.deferredRevealReason = null;
      }
    }
    state.activeTransientSessionId = null;
  }

  if (manualExpanded || (!state.subtleReminders
    && (hasBlockingSession(state, now) || hasDisplayableDismissedBlockingSession(state, now)))) return;

  while (state.transientRevealQueue.length > 0) {
    const nextSessionId = state.transientRevealQueue.shift();
    if (!nextSessionId) continue;
    const next = state.sessions.get(nextSessionId);
    if (!next || !isSessionVisible(next, now)) continue;
    if (isSessionDisplaySuppressed(state, next)) continue;
    if (shouldSmartSuppressSession(state, next)) {
      deferSessionReveal(state, next, 'visible-session');
      continue;
    }
    state.activeTransientSessionId = next.sessionId;
    const dwellMs = state.subtleReminders
      ? AGENT_ISLAND_SUBTLE_REMINDER_MS
      : (next.queuedRevealDwellMs ?? AGENT_ISLAND_REVEAL_DWELL_MS);
    next.queuedRevealDwellMs = dwellMs;
    next.revealUntil = now + dwellMs;
    next.deferredReveal = false;
    next.deferredRevealReason = null;
    return;
  }
}

function getActiveTransientSession(state: AgentIslandState, now: number): AgentIslandSessionState | null {
  const activeSessionId = state.activeTransientSessionId;
  if (!activeSessionId) return null;
  const active = state.sessions.get(activeSessionId);
  if (!active?.revealUntil || active.revealUntil <= now) return null;
  // 静音或受侧栏规则抑制的任务即使被排成 active transient 也不上展示面：否则它会绕开
  // shouldDisplaySession 的过滤被 prepend 回列表（完成/错误卡 + 提示音）。
  if (isSessionDisplaySuppressed(state, active)) return null;
  return active;
}

function deferActiveTransientReveal(
  state: AgentIslandState,
  reason: AgentIslandSessionState['deferredRevealReason'],
): void {
  // Compact hints coexist with waiting tasks. Restarting the old hint on the
  // next render would give it a newer start time than the incoming interaction.
  if (state.subtleReminders) return;
  const activeSessionId = state.activeTransientSessionId;
  if (!activeSessionId) return;
  const active = state.sessions.get(activeSessionId);
  state.activeTransientSessionId = null;
  if (!active?.revealUntil) return;
  active.revealUntil = null;
  active.deferredReveal = active.unread;
  active.deferredRevealReason = active.unread ? reason : null;
  if (active.unread) {
    state.transientRevealQueue = [
      active.sessionId,
      ...state.transientRevealQueue.filter((sessionId) => sessionId !== active.sessionId),
    ];
  }
}

function dismissPublishedTransientReveal(state: AgentIslandState): boolean {
  if (state.lastDisplayMode !== 'expanded' || state.lastDisplayPolicy !== 'transient') return false;
  if (!state.lastDisplaySessionId) return false;
  return dismissTransientReveals(state, state.lastDisplaySessionId);
}

function dismissTransientReveals(state: AgentIslandState, onlySessionId?: string): boolean {
  const transientSessionIds = [
    state.activeTransientSessionId,
    ...state.transientRevealQueue,
  ].filter((sessionId): sessionId is string => Boolean(sessionId)
    && (onlySessionId === undefined || sessionId === onlySessionId));

  if (transientSessionIds.length === 0) return false;

  if (state.activeTransientSessionId && transientSessionIds.includes(state.activeTransientSessionId)) {
    state.activeTransientSessionId = null;
  }
  state.transientRevealQueue = state.transientRevealQueue.filter((sessionId) => !transientSessionIds.includes(sessionId));

  let changed = false;
  for (const sessionId of transientSessionIds) {
    const session = state.sessions.get(sessionId);
    if (!session) continue;
    if (session.revealUntil !== null) {
      session.revealUntil = null;
      changed = true;
    }
    if (session.deferredReveal !== session.unread) {
      session.deferredReveal = session.unread;
      changed = true;
    }
    const nextReason = session.unread ? 'manual-dismiss' : null;
    if (session.deferredRevealReason !== nextReason) {
      session.deferredRevealReason = nextReason;
      changed = true;
    }
  }

  return changed || transientSessionIds.length > 0;
}

function hasActiveTransientReveal(state: AgentIslandState, now: number): boolean {
  return Boolean(getActiveTransientSession(state, now));
}

function dismissPublishedBlockingReveal(state: AgentIslandState, now: number): boolean {
  if (state.lastDisplaySurface !== 'interactionCard') return false;
  const session = getActiveBlockingReveal(state, now);
  if (!session) return false;
  if (state.lastDisplaySessionId !== session.sessionId) return false;
  let changed = false;
  if (!session.interactionRevealDismissed) {
    session.interactionRevealDismissed = true;
    changed = true;
  }
  if (session.revealUntil !== null) {
    session.revealUntil = null;
    changed = true;
  }
  return changed;
}

function hasActiveBlockingReveal(state: AgentIslandState, now: number): boolean {
  return getActiveBlockingReveal(state, now) !== null;
}

function getActiveBlockingReveal(state: AgentIslandState, now: number): AgentIslandSessionState | null {
  return Array.from(state.sessions.values())
    .filter((session) => isBlockingSession(session) && !isBlockingRevealSuppressed(state, session))
    // 静音或受侧栏规则抑制的任务不上岛面，也不能占着「当前阻塞卡」的位：否则这里会选中它，随后
    // dismissPublishedBlockingReveal 发现 id 与真实展示卡不一致而拒绝 dismiss，
    // 用户点岛外只收起 hover，确认卡一直展开。和 hasBlockingSession 同一集合。
    .filter((session) => !isSessionDisplaySuppressed(state, session))
    .sort((a, b) => compareSessionsForDisplay(state, a, b, now))[0] ?? null;
}

function deferSessionReveal(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  reason: AgentIslandSessionState['deferredRevealReason'],
): void {
  session.revealUntil = null;
  session.deferredReveal = session.unread;
  session.deferredRevealReason = session.unread ? reason : null;
  if (state.activeTransientSessionId === session.sessionId) {
    state.activeTransientSessionId = null;
  }
  removeQueuedTransientReveal(state, session.sessionId);
}

function suppressRevealForVisibleSession(state: AgentIslandState, now: number): void {
  for (const visibleSessionId of state.visibleSessionIds) {
    const session = state.sessions.get(visibleSessionId);
    if (!session?.revealUntil || session.revealUntil <= now) continue;
    deferSessionReveal(state, session, 'visible-session');
  }
}

function syncVisibleInteractionSuppression(state: AgentIslandState, now: number): void {
  for (const session of state.sessions.values()) {
    if (!isBlockingSession(session) || isPermissionApprovalSession(session)) {
      session.visibleInteractionSuppressedUntil = null;
      continue;
    }
    const visibleAndFocused = state.appFocused && state.visibleSessionIds.has(session.sessionId);
    if (!visibleAndFocused) {
      session.visibleInteractionSuppressedUntil = null;
      continue;
    }
    if (session.visibleInteractionSuppressedUntil === null) {
      session.visibleInteractionSuppressedUntil = now + AGENT_ISLAND_COMPLETION_DWELL_MS;
    }
  }
}

function removeQueuedTransientReveal(state: AgentIslandState, sessionId: string): void {
  if (state.activeTransientSessionId === sessionId) {
    state.activeTransientSessionId = null;
  }
  state.transientRevealQueue = state.transientRevealQueue.filter((queuedSessionId) => queuedSessionId !== sessionId);
}

function shouldSmartSuppressSession(state: AgentIslandState, session: AgentIslandSessionState): boolean {
  if (isPermissionApprovalSession(session)) return false;
  return state.appFocused && state.visibleSessionIds.has(session.sessionId);
}

function hasBlockingSession(state: AgentIslandState, now: number): boolean {
  for (const session of state.sessions.values()) {
    if (!isBlockingSession(session)) continue;
    // 静音或受侧栏规则抑制的任务不占阻塞态仲裁:它本来就不上岛面,也不该挡住其它任务的卡片提升
    // 与悬停展开。和 shouldDisplaySession 用同一个抑制判定。
    if (isSessionDisplaySuppressed(state, session)) continue;
    if (isBlockingRevealInactive(state, session, now)) continue;
    return true;
  }
  return false;
}

function hasDisplayableDismissedBlockingSession(state: AgentIslandState, now: number): boolean {
  for (const session of state.sessions.values()) {
    if (
      isBlockingSession(session)
      && session.interactionRevealDismissed
      && shouldDisplaySession(state, session, now)
    ) {
      return true;
    }
  }
  return false;
}

function isBlockingRevealSuppressed(
  state: AgentIslandState,
  session: AgentIslandSessionState,
): boolean {
  return session.interactionRevealDismissed || shouldSmartSuppressSession(state, session);
}

function isBlockingRevealInactive(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
): boolean {
  return session.interactionRevealDismissed || isVisibleInteractionSuppressed(state, session, now);
}

function isPointerInsideIsland(state: AgentIslandState): boolean {
  return state.isMouseInMenuBarZone || state.isMouseInExpandedPanel;
}

function isCollapsePending(state: AgentIslandState, now: number): boolean {
  return Boolean(state.collapseAt && state.collapseAt > now);
}

function orderSessionsForCurrentSurface(
  state: AgentIslandState,
  sortedSessions: AgentIslandSessionState[],
  manualExpanded: boolean,
  now: number,
): AgentIslandSessionState[] {
  if (!manualExpanded) {
    state.expandedSessionOrder = null;
    return sortedSessions;
  }

  if (!state.expandedSessionOrder) {
    state.expandedSessionOrder = sortedSessions.map((session) => session.sessionId);
    return sortedSessions;
  }

  const rank = new Map(state.expandedSessionOrder.map((sessionId, index) => [sessionId, index]));
  const hasGroupRows = sortedSessions.some(session => session.groupChat);
  const ordered = sortedSessions.slice().sort((a, b) => {
    // With chat rows present, only an actionable task may jump ahead under the pointer.
    // Compare one consistent rank for all pairs, including newly arrived rows.
    const priorityDelta = hasGroupRows
      ? Number(isWaitingSession(b, now)) - Number(isWaitingSession(a, now))
      : islandDisplayPriorityRank(state, a, now) - islandDisplayPriorityRank(state, b, now);
    if (priorityDelta !== 0) return priorityDelta;
    const aRank = rank.get(a.sessionId);
    const bRank = rank.get(b.sessionId);
    if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
    if (aRank !== undefined) return -1;
    if (bRank !== undefined) return 1;
    return 0;
  });
  state.expandedSessionOrder = ordered.map((session) => session.sessionId);
  return ordered;
}

function orderSessionsForAutomaticReveal(
  sortedSessions: AgentIslandSessionState[],
  activeTransient: AgentIslandSessionState | null,
  manualExpanded: boolean,
): AgentIslandSessionState[] {
  activeTransient = sortedSessions.find(session => session.sessionId === activeTransient?.sessionId) ?? null;
  if (manualExpanded || !activeTransient || sortedSessions.some(isBlockingSession)) return sortedSessions;
  return [
    activeTransient,
    ...sortedSessions.filter((session) => session.sessionId !== activeTransient.sessionId),
  ];
}

function buildDisplayDecision(
  state: AgentIslandState,
  orderedSessions: AgentIslandSessionState[],
  manualExpanded: boolean,
  now: number,
): AgentIslandDisplayDecision {
  const current = orderedSessions[0] ?? null;
  if (manualExpanded) {
    return {
      intent: { kind: 'manualExpand', sessionId: current?.sessionId ?? null },
      surface: { kind: 'manualExpanded', current },
      mode: 'expanded',
      displayPolicy: 'manualExpanded',
      smartSuppressed: Boolean(current?.deferredReveal),
      manualExpanded: true,
      autoReveal: false,
    };
  }

  if (!current) {
    return {
      intent: { kind: 'closed' },
      surface: { kind: 'closed', current: null },
      mode: 'compact',
      displayPolicy: 'closed',
      smartSuppressed: false,
      manualExpanded: false,
      autoReveal: false,
    };
  }

  const blocking = orderedSessions.find(isBlockingSession) ?? null;
  const blockingSmartSuppressed = blocking ? isBlockingRevealSuppressed(state, blocking) : false;
  if (!state.subtleReminders && blocking && !blockingSmartSuppressed) {
    return {
      intent: { kind: 'blocking', sessionId: blocking.sessionId },
      surface: { kind: 'blocking', current: blocking },
      mode: 'expanded',
      displayPolicy: 'blocking',
      smartSuppressed: false,
      manualExpanded: false,
      autoReveal: Boolean(blocking.revealUntil && blocking.revealUntil > now),
    };
  }

  const activeId = getActiveTransientSession(state, now)?.sessionId;
  const activeTransient = orderedSessions.find(session => session.sessionId === activeId);
  if (!state.subtleReminders && activeTransient && !shouldSmartSuppressSession(state, activeTransient)) {
    return {
      intent: { kind: 'transient', sessionId: activeTransient.sessionId },
      surface: { kind: 'transient', current: activeTransient },
      mode: 'expanded',
      displayPolicy: 'transient',
      smartSuppressed: false,
      manualExpanded: false,
      autoReveal: true,
    };
  }

  const compactCurrent = current;
  const stableCompactCurrent = selectStableCompactCurrent(state, orderedSessions, compactCurrent, now);
  const compactSmartSuppressed = Boolean(stableCompactCurrent.deferredReveal)
    || (isBlockingSession(stableCompactCurrent) && isBlockingRevealSuppressed(state, stableCompactCurrent));
  return {
    intent: stableCompactCurrent.deferredReveal
      ? { kind: 'deferredReveal', sessionId: stableCompactCurrent.sessionId }
      : { kind: 'peek', sessionId: stableCompactCurrent.sessionId },
    surface: { kind: 'peek', current: stableCompactCurrent },
    mode: 'compact',
    displayPolicy: getCompactDisplayPolicy(stableCompactCurrent),
    smartSuppressed: compactSmartSuppressed,
    manualExpanded: false,
    autoReveal: false,
  };
}

function selectStableCompactCurrent(
  state: AgentIslandState,
  orderedSessions: AgentIslandSessionState[],
  candidate: AgentIslandSessionState,
  now: number,
): AgentIslandSessionState {
  const previous = state.compactCurrentSessionId
    ? orderedSessions.find((session) => session.sessionId === state.compactCurrentSessionId) ?? null
    : null;

  if (
    previous?.running
    && candidate.running
    && previous.sessionId !== candidate.sessionId
    && state.compactCurrentUntil
    && state.compactCurrentUntil > now
  ) {
    return previous;
  }

  state.compactCurrentSessionId = candidate.sessionId;
  state.compactCurrentUntil = candidate.running
    ? now + AGENT_ISLAND_COMPACT_CURRENT_MIN_DWELL_MS
    : null;
  return candidate;
}

function orderSessionsForDecisionSurface(
  decision: AgentIslandDisplayDecision,
  orderedSessions: AgentIslandSessionState[],
): AgentIslandSessionState[] {
  if (decision.surface.kind !== 'peek') return orderedSessions;
  const currentId = decision.surface.current.sessionId;
  if (orderedSessions[0]?.sessionId === currentId) return orderedSessions;
  const current = orderedSessions.find((session) => session.sessionId === currentId);
  if (!current) return orderedSessions;
  return [
    current,
    ...orderedSessions.filter((session) => session.sessionId !== currentId),
  ];
}

function getDisplaySurface(
  decision: AgentIslandDisplayDecision,
): AgentIslandDisplaySurface {
  if (decision.mode !== 'expanded') return 'collapsed';
  switch (decision.surface.kind) {
    case 'manualExpanded':
      return 'sessionList';
    case 'blocking':
      return 'interactionCard';
    case 'transient':
      return 'completionCard';
    default:
      return 'collapsed';
  }
}

function getDisplaySessionsForSurface(
  decision: AgentIslandDisplayDecision,
  orderedSessions: AgentIslandSessionState[],
): AgentIslandSessionState[] {
  if (decision.surface.kind !== 'transient') return orderedSessions;
  // Automatic notifications show only the active reveal; unread history stays
  // available in the manual list and queued notifications get their own turn.
  return [decision.surface.current];
}

// 徽标里「运行中」与「需要关注」互斥:等用户回答的任务只算需要关注,不重复计入运行中。
function isBadgeRunningSession(session: AgentIslandSessionState): boolean {
  return session.phase === 'running' && !isAttentionSession(session);
}

function isBlockingSession(session: AgentIslandSessionState): boolean {
  return session.phase === 'needs-interaction' || session.pendingInteractionIds.size > 0;
}

function applyVerifiedFocusIfMatched(
  state: AgentIslandState,
  now: number,
): boolean {
  // A route report can arrive before the expiry timer gets a chance to run.
  updateFocusVerificationLifecycle(state, now);
  const focusedSessionId = state.pendingFocusSessionId;
  if (!focusedSessionId || !state.visibleSessionIds.has(focusedSessionId)) return false;
  const dismissOnAck = state.pendingFocusDismissOnAck;
  state.pendingFocusSessionId = null;
  state.pendingFocusDismissOnAck = false;
  state.pendingFocusUntil = null;
  // Completion clicks already closed their notification. A delayed navigation
  // must not close a newer reveal or a list the user has since reopened.
  if (!dismissOnAck) return false;
  const dismissed = dismissFocusedSessionReveal(state, focusedSessionId, now);
  const collapsed = collapseAgentIslandToCompact(state, now);
  return dismissed || collapsed;
}

function dismissFocusedSessionReveal(
  state: AgentIslandState,
  sessionId: string,
  now: number,
): boolean {
  if (state.lastDisplaySessionId !== sessionId) return false;
  let changed = false;
  if (state.lastDisplayPolicy === 'transient') {
    changed = dismissPublishedTransientReveal(state) || changed;
  }
  if (state.lastDisplaySurface === 'interactionCard') {
    changed = dismissPublishedBlockingReveal(state, now) || changed;
  }
  return changed;
}

function normalizeVisibleSessionIds(sessionId: string | readonly string[] | null): string[] {
  const rawSessionIds = Array.isArray(sessionId) ? sessionId : [sessionId];
  const normalized: string[] = [];
  for (const raw of rawSessionIds) {
    const next = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    if (next && !normalized.includes(next)) {
      normalized.push(next);
    }
  }
  return normalized;
}

function collapseAgentIslandToCompact(state: AgentIslandState, now: number): boolean {
  const changed = state.hoverExpanded
    || state.isMouseInMenuBarZone
    || state.isMouseInExpandedPanel
    || state.hoverDisplayId !== null
    || state.hoverIntentAt !== null
    || state.collapseAt !== null;
  state.isMouseInMenuBarZone = false;
  state.isMouseInExpandedPanel = false;
  state.hoverDisplayId = null;
  state.hoverIntentAt = null;
  state.hoverExpanded = false;
  state.collapseAt = null;
  state.hoverCooldownUntil = now + AGENT_ISLAND_HOVER_SHORT_COOLDOWN_MS;
  return changed;
}

function getNotchStatus(
  current: AgentIslandSessionState | null,
  mode: AgentIslandDisplayState['mode'],
): AgentIslandNotchStatus {
  if (mode === 'expanded') return 'expanded';
  return current ? 'peek' : 'closed';
}

function getCompactDisplayPolicy(current: AgentIslandSessionState): AgentIslandDisplayPolicy {
  if (current.phase === 'needs-interaction') return 'blocking';
  if (current.phase === 'completed' || current.phase === 'error') return 'transient';
  return 'peek';
}

function getLayoutMode(notchStatus: AgentIslandNotchStatus): AgentIslandLayoutMode {
  return notchStatus === 'expanded' ? 'normal' : 'compact';
}

function shouldShowShadow(
  current: AgentIslandSessionState | null,
  manualExpanded: boolean,
  pointerInside: boolean,
): boolean {
  return manualExpanded
    || pointerInside
    || Boolean(current && (current.pendingInteractionIds.size > 0 || current.phase === 'needs-interaction'));
}

function buildPillSnapshot(
  sessions: AgentIslandSessionState[],
  current: AgentIslandSessionState | null,
): AgentIslandPillSnapshot {
  let runningSessionCount = 0;
  let pendingInteractionCount = 0;
  let unreadCompletedCount = 0;
  let deferredRevealCount = 0;
  let attentionCount = 0;
  for (const session of sessions) {
    if (isBadgeRunningSession(session)) runningSessionCount += 1;
    if (isBlockingSession(session)) pendingInteractionCount += 1;
    if (session.unread && (session.phase === 'completed' || session.phase === 'error')) {
      unreadCompletedCount += 1;
    }
    if (session.deferredReveal) deferredRevealCount += 1;
    if (isAttentionSession(session)) attentionCount += 1;
  }
  return {
    priorityId: current?.sessionId ?? null,
    priorityStatus: current?.phase ?? 'idle',
    priorityMicroTitle: current ? pillTitle(current, 'micro') : '',
    priorityCompactTitle: current ? pillTitle(current, 'compact') : '',
    sessionCount: sessions.length,
    runningSessionCount,
    pendingInteractionCount,
    unreadCompletedCount,
    deferredRevealCount,
    attentionCount,
  };
}

function pillTitle(session: AgentIslandSessionState, mode: 'micro' | 'compact'): string {
  // A companion is named by its owner; never filter it like a generic agent title.
  const title = normalizeInlineText(session.companion?.name ?? '')
    || meaningfulSessionTitle(session)
    || session.projectName
    || latestUserActivityTitle(session)
    || session.sessionId.slice(0, 8);
  return truncateInlineText(title, mode === 'micro' ? 18 : AGENT_ISLAND_COMPACT_TITLE_MAX_LENGTH);
}

function compactDetailForSession(session: AgentIslandSessionState): string {
  if (session.phase === 'running' && session.reconnectStatus) {
    return truncateInlineText(session.reconnectStatus, AGENT_ISLAND_COMPACT_DETAIL_MAX_LENGTH);
  }
  const messagePreview = messagePreviewTextForSession(session);
  if (messagePreview) return truncateInlineText(messagePreview, AGENT_ISLAND_COMPACT_DETAIL_MAX_LENGTH);

  const detail = normalizeInlineText(session.detail);
  if (detail && !isGenericRunningStatusDetail(detail)) {
    return truncateInlineText(detail, AGENT_ISLAND_COMPACT_DETAIL_MAX_LENGTH);
  }

  const activity = session.activityLines
    .slice()
    .reverse()
    .find((line) => line.kind === 'assistant' || line.kind === 'status' || line.kind === 'tool');
  if (activity) return truncateInlineText(activity.text, AGENT_ISLAND_COMPACT_DETAIL_MAX_LENGTH);

  const userActivity = session.activityLines
    .slice()
    .reverse()
    .find((line) => line.kind === 'user');
  if (userActivity) return truncateInlineText(userActivity.text, AGENT_ISLAND_COMPACT_DETAIL_MAX_LENGTH);

  return detail ? truncateInlineText(detail, AGENT_ISLAND_COMPACT_DETAIL_MAX_LENGTH) : '';
}

/**
 * 同步给其它设备的完成摘要:只取本轮(最后一条用户消息之后)的最后一条回复。驻留中的
 * 用户提问、「完成」占位、工具状态和上一轮的回复都不算结果;没有回复时给空串,由接收端
 * 用自己的语言显示「完成」。
 */
export function completedReplySummary(
  snapshot: Pick<AgentIslandSessionSnapshot, 'activityLines'>,
): string {
  for (const line of snapshot.activityLines.slice().reverse()) {
    if (line.kind === 'user') break;
    if (line.kind === 'assistant') {
      return truncateInlineText(line.text, AGENT_ISLAND_COMPACT_DETAIL_MAX_LENGTH);
    }
  }
  return '';
}

function messagePreviewTextForSession(session: AgentIslandSessionState): string | null {
  if (session.phase === 'needs-interaction' || session.phase === 'error') return null;
  const line = session.messagePreview?.line;
  if (!line || (line.kind !== 'user' && line.kind !== 'assistant')) return null;
  return line.text || null;
}

function isGenericRunningStatusDetail(detail: string): boolean {
  const normalized = normalizeInlineText(detail)
    .toLowerCase()
    .replace(/\.+$/g, '')
    .trim();
  return normalized === 'generating'
    || normalized === 'thinking'
    || normalized === 'running'
    || normalized === 'still running';
}

function meaningfulSessionTitle(session: AgentIslandSessionState): string | null {
  const title = normalizeInlineText(session.title ?? '');
  if (!title) return null;
  const normalized = title.toLowerCase();
  if (normalized === 'new maker' || normalized === 'untitled') return null;
  if (normalized === 'codex' || normalized === 'claude' || normalized === 'claude code' || normalized === 'agent') {
    return null;
  }
  return title;
}

function latestUserActivityTitle(session: AgentIslandSessionState): string | null {
  const latestUserLine = session.activityLines
    .slice()
    .reverse()
    .find((line) => line.kind === 'user');
  if (!latestUserLine) return null;
  const text = latestUserLine.text;
  if (!text) return null;
  return text.slice(0, 72);
}

function getOrCreateSession(
  state: AgentIslandState,
  meta: AgentIslandSessionMeta,
  now: number,
): AgentIslandSessionState {
  let session = state.sessions.get(meta.sessionId);
  if (session) return session;
  session = createSession(meta, now);
  state.sessions.set(meta.sessionId, session);
  return session;
}

function createSession(meta: AgentIslandSessionMeta, now: number): AgentIslandSessionState {
  return {
    sessionId: meta.sessionId,
    title: meta.title?.trim() || null,
    companion: null,
    projectName: projectNameForSession(meta),
    detail: '',
    detailSource: null,
    reconnectStatus: null,
    currentToolUseId: null,
    toolDetailUntil: null,
    phase: 'running',
    workingPhase: 'thinking',
    workingTools: new Map(),
    agentKind: meta.agentKind ?? 'agent',
    providerId: meta.providerId,
    pendingInteractionIds: new Set(),
    pendingInteractionKinds: new Map(),
    pendingInteractionDetails: new Map(),
    pendingPermissionCanAllowForSession: new Map(),
    permissionRequestId: null,
    permissionCanAllowForSession: false,
    running: false,
    completedUntil: null,
    errorUntil: null,
    completionAllowedAfterTerminalError: false,
    completedAt: null,
    revealUntil: null,
    visibleInteractionSuppressedUntil: null,
    interactionRevealDismissed: false,
    deferredReveal: false,
    deferredRevealReason: null,
    queuedRevealDwellMs: null,
    revealSequence: 0,
    unread: false,
    activityLines: [],
    activitySeq: 0,
    assistantStreamLineId: null,
    assistantStream: createActivityTextStreamState(),
    messagePreview: null,
    messagePreviewQueue: [],
    startedAt: now,
    sortActivityAt: now,
    lastActivityAt: now,
    activityGeneration: nextActivityGeneration(),
    sourceDeviceId: null,
  };
}

function cloneSession(session: AgentIslandSessionState): AgentIslandSessionState {
  return {
    ...session,
    workingTools: new Map(session.workingTools),
    pendingInteractionIds: new Set(session.pendingInteractionIds),
    pendingInteractionKinds: new Map(session.pendingInteractionKinds),
    pendingInteractionDetails: new Map(session.pendingInteractionDetails),
    pendingPermissionCanAllowForSession: new Map(session.pendingPermissionCanAllowForSession),
    activityLines: session.activityLines.map((line) => ({ ...line })),
    assistantStream: cloneActivityTextStreamState(session.assistantStream),
    messagePreview: session.messagePreview
      ? {
          line: { ...session.messagePreview.line },
          until: session.messagePreview.until,
        }
      : null,
    messagePreviewQueue: session.messagePreviewQueue.map((line) => ({ ...line })),
  };
}

function clearPendingInteractionMetadata(session: AgentIslandSessionState): void {
  session.pendingInteractionKinds.clear();
  session.pendingInteractionDetails.clear();
  session.pendingPermissionCanAllowForSession.clear();
}

function restorePendingPermissionAction(session: AgentIslandSessionState): void {
  let requestId: string | null = null;
  for (const [pendingRequestId, kind] of session.pendingInteractionKinds.entries()) {
    if (kind === 'permission') {
      requestId = pendingRequestId;
      break;
    }
  }
  session.permissionRequestId = requestId;
  session.permissionCanAllowForSession = requestId
    ? session.pendingPermissionCanAllowForSession.get(requestId) === true
    : false;
  if (requestId) {
    session.detail = session.pendingInteractionDetails.get(requestId) ?? session.detail;
    session.detailSource = 'interaction';
  }
}

function restorePendingInteractionKind(session: AgentIslandSessionState): void {
  if (session.permissionRequestId !== null) {
    session.interactionKind = 'permission';
    return;
  }
  let kind: AgentIslandInteractionKind | undefined;
  for (const pendingKind of session.pendingInteractionKinds.values()) {
    kind = pendingKind;
  }
  session.interactionKind = kind;
}

function applyMeta(session: AgentIslandSessionState, meta: AgentIslandSessionMeta): void {
  const previousAgentKind = session.agentKind;
  if (meta.agentKind) session.agentKind = meta.agentKind;
  if (meta.providerId !== undefined) {
    session.providerId = meta.providerId;
  } else if (meta.agentKind && previousAgentKind !== 'agent' && meta.agentKind !== previousAgentKind) {
    session.providerId = undefined;
  }
  const title = meta.title?.trim();
  if (title) session.title = title;
  if (meta.companion !== undefined) session.companion = meta.companion;
  if (session.companion) {
    // A companion's working directory is its private home, not a project the user chose.
    session.projectName = session.companion.groupName ?? null;
  } else if (meta.workingDir !== undefined || meta.projectDir !== undefined || meta.workspaceKind !== undefined) {
    session.projectName = projectNameForSession(meta);
  }
}

function toSnapshot(session: AgentIslandSessionState): AgentIslandSessionSnapshot {
  const reconnectStatus = session.phase === 'running' ? session.reconnectStatus : null;
  const completionToken = agentIslandCompletionToken(session);
  return {
    ...(session.phase === 'completed' && session.completionNotification ? { completionNotification: session.completionNotification } : {}),
    ...(session.groupChat ? { groupChat: { avatars: session.groupChat.avatars, mentionLabel: session.groupChat.mentionLabel } } : {}),
    sessionId: session.sessionId,
    title: session.companion?.name || session.title || session.projectName || session.sessionId.slice(0, 8),
    ...(completionToken ? { completionToken } : {}),
    ...(session.companion ? { companion: session.companion } : {}),
    projectName: session.projectName,
    detail: reconnectStatus ?? session.detail,
    compactDetail: compactDetailForSession(session),
    messagePreview: session.messagePreview?.line ?? null,
    phase: session.phase,
    workingPhase: session.running && session.phase === 'running' ? session.workingPhase : undefined,
    agentKind: session.agentKind,
    ...(session.agentKind === 'acp' && isAntigravityProviderId(session.providerId)
      ? { vendorIcon: 'antigravity' as const }
      : {}),
    interactionKind: session.interactionKind,
    permissionAction: session.permissionRequestId
      ? {
          requestId: session.permissionRequestId,
          canAllowForSession: session.permissionCanAllowForSession,
        }
      : null,
    attention: isAttentionSession(session),
    activityLines: session.activityLines,
    startedAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
  };
}

function isAttentionSession(session: AgentIslandSessionState): boolean {
  if (session.companionChat?.unread) return true;
  if (session.pendingInteractionIds.size > 0 || session.phase === 'needs-interaction') return true;
  return session.unread && (session.phase === 'completed' || session.phase === 'error');
}

function isIslandRelevantEvent(event: AgentEvent): boolean {
  return event.type === 'compact_boundary'
    || event.type === 'thinking'
    || event.type === 'status'
    || event.type === 'text'
    || event.type === 'tool_use'
    || event.type === 'tool_result'
    || event.type === 'done'
    || event.type === 'error';
}

function isQuestionInteractionSession(session: AgentIslandSessionState): boolean {
  if (session.phase !== 'needs-interaction') return false;
  if (session.interactionKind === 'ask_user_question') return true;
  for (const kind of session.pendingInteractionKinds.values()) {
    if (kind === 'ask_user_question') return true;
  }
  return false;
}

function isSidebarHiddenAllowedOnIsland(session: AgentIslandSessionState): boolean {
  // 左侧栏隐藏/筛选排除的任务：运行中与提问允许上岛，等待查看（completed）与等待处理（error / 非提问交互）不上岛。
  if (session.phase === 'running' && session.pendingInteractionIds.size === 0) return true;
  return isQuestionInteractionSession(session);
}

function isSessionSidebarHidden(state: AgentIslandState, session: AgentIslandSessionState): boolean {
  if (session.groupChat || session.companionChat) return false;
  return session.sourceDeviceId !== null
    ? session.sidebarHidden === true
    : state.sidebarHiddenSessionIds.has(session.sessionId);
}

function isSessionDisplaySuppressed(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  options: { applySidebarVisibility?: boolean } = {},
): boolean {
  if (state.displaySuppressedSessionIds.has(session.sessionId)) return true;
  if (options.applySidebarVisibility === false) return false;
  return isSessionSidebarHidden(state, session) && !isSidebarHiddenAllowedOnIsland(session);
}

function shouldDisplaySession(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
  preserveExpiredTransient = false,
  options: { applySidebarVisibility?: boolean } = {},
): boolean {
  // 「消息免打扰」与侧栏显示规则只从展示面排除:任务仍在岛面以外的所有面(侧栏实时活动、
  // 等待交互态、远端活动镜像)照常可见,所以这里是过滤而不是把条目从 state 里删掉。
  if (isSessionDisplaySuppressed(state, session, options)) return false;
  return isSessionVisible(session, now, preserveExpiredTransient)
    && !isVisibleInteractionSuppressed(state, session, now);
}

/**
 * 标记某个任务的岛面展示是否被抑制(当前只用于「消息免打扰」/ Worker 策略)。返回是否有变化。
 * 抑制只影响 displayState 与提示音,不动 state.sessions。
 */
export function setAgentIslandSessionDisplaySuppressed(
  state: AgentIslandState,
  sessionId: string,
  suppressed: boolean,
): boolean {
  const had = state.displaySuppressedSessionIds.has(sessionId);
  if (had === suppressed) return false;
  if (suppressed) state.displaySuppressedSessionIds.add(sessionId);
  else state.displaySuppressedSessionIds.delete(sessionId);
  return true;
}

/**
 * 标记某个本机任务是否被左侧任务栏显示规则隐藏。只影响展示面（运行中与提问仍可上岛），
 * 不动 `state.sessions` 与活动快照。
 */
export function setAgentIslandSessionSidebarHidden(
  state: AgentIslandState,
  sessionId: string,
  hidden: boolean,
): boolean {
  const had = state.sidebarHiddenSessionIds.has(sessionId);
  if (had === hidden) return false;
  if (hidden) state.sidebarHiddenSessionIds.add(sessionId);
  else state.sidebarHiddenSessionIds.delete(sessionId);
  return true;
}

/** 供 service 在切换免打扰 / 侧栏隐藏时判断某个会话在展示面上是否处于被抑制态。 */
export function isAgentIslandSessionDisplaySuppressed(
  state: AgentIslandState,
  sessionId: string,
): boolean {
  const session = state.sessions.get(sessionId);
  if (!session) return state.displaySuppressedSessionIds.has(sessionId);
  return isSessionDisplaySuppressed(state, session);
}

function isUnreadTerminalLedger(
  session: AgentIslandSessionState,
): session is AgentIslandSessionState & { phase: 'completed' | 'error' } {
  return !session.groupChat && session.unread && (session.phase === 'completed' || session.phase === 'error');
}

function syncRemoteUnreadTerminal(state: AgentIslandState, session: AgentIslandSessionState): void {
  // 账本只服务本机任务的对外 relay;其它设备的任务由它自己的设备负责未读。
  if (session.sourceDeviceId !== null) return;
  if (isUnreadTerminalLedger(session)) {
    state.remoteUnreadTerminals.set(session.sessionId, {
      ...(session.phase === 'completed' && session.completionNotification ? { completionNotification: session.completionNotification } : {}),
      sessionId: session.sessionId,
      phase: session.phase,
      lastActivityAt: session.lastActivityAt,
    });
    return;
  }
  // 新一轮 running / 等待交互不是已读。App badge 镜像会给 live session 打 unread,
  // 但不能据此把还没被看到的旧 completed/error 账本清掉。真正变成新的终态时,
  // 再按当前 unread 覆盖或清除。
  if (session.running || session.phase === 'needs-interaction' || session.pendingInteractionIds.size > 0) {
    return;
  }
  clearRemoteUnreadTerminal(state, session.sessionId);
}

function clearRemoteUnreadTerminal(state: AgentIslandState, sessionId: string): void {
  state.remoteUnreadTerminals.delete(sessionId);
}

function unreadIslandTtlAt(session: AgentIslandSessionState): number | null {
  if (!isUnreadTerminalLedger(session)) return null;
  return terminalRetentionAt(session);
}

/** 终态条目在岛面的保留截止时刻。完成按首次完成时间算一天,报错沿用短 TTL。 */
function terminalRetentionAt(session: AgentIslandSessionState): number {
  const completedDeadline = completedRetentionDeadlineAt(session);
  if (completedDeadline !== null) return completedDeadline;
  return session.lastActivityAt + AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS;
}

/** 群聊 / 伙伴对话卡片不是任务完成态,不受「完成保留一天」规则约束。 */
function isRetentionScopedCompletedSession(session: AgentIslandSessionState): boolean {
  return !session.groupChat && !session.companionChat && session.phase === 'completed';
}

/**
 * 完成条目的保留截止时刻。已读卡片也要走这个截止刷新:否则用户停在岛内时
 * preserveExpiredTransient 会一直留着卡片,却没有事件触发第二天的 prune。
 */
function completedRetentionDeadlineAt(session: AgentIslandSessionState): number | null {
  if (!isRetentionScopedCompletedSession(session)) return null;
  return (session.completedAt ?? session.lastActivityAt) + AGENT_ISLAND_COMPLETED_RETENTION_MS;
}

function isCompletedSessionExpired(session: AgentIslandSessionState, now: number): boolean {
  const deadline = completedRetentionDeadlineAt(session);
  return deadline !== null && now >= deadline;
}

function toRemoteUnreadSnapshot(unread: AgentIslandRemoteUnreadTerminal): AgentIslandSessionSnapshot {
  return {
    ...(unread.completionNotification ? { completionNotification: unread.completionNotification } : {}),
    sessionId: unread.sessionId,
    title: unread.sessionId.slice(0, 8),
    projectName: null,
    detail: '',
    compactDetail: '',
    messagePreview: null,
    phase: unread.phase,
    agentKind: 'claude-code',
    interactionKind: undefined,
    permissionAction: null,
    attention: true,
    activityLines: [],
    startedAt: unread.lastActivityAt,
    lastActivityAt: unread.lastActivityAt,
  };
}

function isUnreadTerminalWithinIslandTtl(session: AgentIslandSessionState, now: number): boolean {
  return isUnreadTerminalLedger(session) && now < terminalRetentionAt(session);
}

/**
 * 不再展示的条目可以从 state 删掉 —— 除非插件引擎的后台工作信号还开着。信号只在变化时发一次,
 * 删掉条目就丢了它;留到发布后由 resumeAgentIslandBackgroundWork 接管为运行中。只管删,不管展示:
 * 静默完成等不可见条目照旧不上岛面。
 */
function canDropIdleSession(
  session: AgentIslandSessionState,
  now: number,
  preserveExpiredTransient = false,
): boolean {
  return !session.backgroundWorkSignal && !isSessionVisible(session, now, preserveExpiredTransient);
}

function isSessionVisible(session: AgentIslandSessionState, now: number, preserveExpiredTransient = false): boolean {
  // 完成超过一天的条目不再展示;这一条压过悬停展开与 preserveExpiredTransient,
  // 避免旧完成卡片被用户一悬停就重新捞回岛面。
  if (isCompletedSessionExpired(session, now)) return false;
  if (session.groupChat) return true;
  if (session.companionChat?.unread) return true;
  if (session.pendingInteractionIds.size > 0) return true;
  if (session.running) return true;
  // 岛面只在 TTL 内展示未读终态;过了 TTL prune 会把岛 state 删掉,未读迁到
  // remoteUnreadTerminals 给远程侧栏 / 已读回执。
  if (isUnreadTerminalWithinIslandTtl(session, now)) return true;
  if (session.completedUntil && session.completedUntil > now) return true;
  if (session.errorUntil && session.errorUntil > now) return true;
  // 不复活已过 TTL 的 unread 条目：preserveExpiredTransient 仅用于短 dwell 窗口内到期的
  // 非 unread 项（用户悬停时平滑体验），不应让 4h 前就应清理的陈旧 unread 重新出现。
  if (
    preserveExpiredTransient &&
    (session.phase === 'completed' || session.phase === 'error') &&
    !isUnreadTerminalLedger(session)
  )
    return true;
  return false;
}

function isVisibleInteractionSuppressed(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
): boolean {
  return isBlockingSession(session)
    && !isPermissionApprovalSession(session)
    && state.appFocused
    && state.visibleSessionIds.has(session.sessionId)
    && session.visibleInteractionSuppressedUntil !== null
    && session.visibleInteractionSuppressedUntil <= now;
}

function isPermissionApprovalSession(session: AgentIslandSessionState): boolean {
  return session.interactionKind === 'permission' && session.permissionRequestId !== null;
}

function compareSessionsForDisplay(
  state: AgentIslandState,
  a: AgentIslandSessionState,
  b: AgentIslandSessionState,
  now: number,
): number {
  const rankDelta = islandDisplayPriorityRank(state, a, now) - islandDisplayPriorityRank(state, b, now);
  if (rankDelta !== 0) return rankDelta;
  const activityDelta = b.sortActivityAt - a.sortActivityAt;
  if (activityDelta !== 0) return activityDelta;
  return b.startedAt - a.startedAt;
}

function isWaitingSession(session: AgentIslandSessionState, now: number): boolean {
  return (
    session.pendingInteractionIds.size > 0
    || session.phase === 'needs-interaction'
    || (session.phase === 'error' && (isUnreadTerminalWithinIslandTtl(session, now) || (session.errorUntil !== null && session.errorUntil > now)))
  );
}

function isUnreadCompletedSession(session: AgentIslandSessionState, now: number): boolean {
  if (session.groupChat) return true;
  return session.phase === 'completed' && (isUnreadTerminalWithinIslandTtl(session, now) || (session.completedUntil !== null && session.completedUntil > now));
}

function isTransientlyPinnedSession(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
): boolean {
  return (
    state.activeTransientSessionId === session.sessionId
    && session.revealUntil !== null
    && session.revealUntil > now
  );
}

/**
 * 岛上展示序 = 与侧栏共用的活任务档位,再叠一层「刚完成短暂置顶」。
 * 数字越小越靠前。短暂置顶只压过完成未读 / 运行中,压不过等你处理(含出错)。
 */
function islandDisplayPriorityRank(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
): number {
  const live = liveTaskPriorityRank({
    waiting: isWaitingSession(session, now),
    unread: isUnreadCompletedSession(session, now),
    running: session.running,
  });
  if (session.groupChat?.input.mentioned) return LIVE_TASK_PRIORITY.waiting + 0.25;
  if (isTransientlyPinnedSession(state, session, now) && live > LIVE_TASK_PRIORITY.waiting) {
    return LIVE_TASK_PRIORITY.waiting + 0.5;
  }
  return live;
}

function detailForInteraction(
  request: AgentIslandInteractionRequest,
  wording: ToolRowWording,
): string {
  if (request.kind === 'plugin_setup' || request.kind === 'input_handoff') return request.detail;
  if (request.kind === 'permission') {
    // 权限确认:requireCommandVisible 保证用户批准的真实命令始终可见。
    return formatIslandToolDetail(request.toolName, request.input, { wording, requireCommandVisible: true }, {
      description: request.description,
      displayName: request.displayName,
    }) || request.displayName || request.toolName || '';
  }
  if (request.kind === 'plan_review') return '';
  return request.questions[0]?.header || request.questions[0]?.question || '';
}

function toolUseIdsFromEvent(event: AgentEvent): string[] {
  const data = asRecord(event.data);
  if (!data) return [];
  const toolUseIds = data.toolUseIds;
  if (Array.isArray(toolUseIds)) {
    return toolUseIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  }
  if (typeof data.toolUseId === 'string' && data.toolUseId.length > 0) return [data.toolUseId];
  return typeof data.id === 'string' && data.id.length > 0 ? [data.id] : [];
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function lastPathSegment(value: string): string {
  const trimmed = stripTrailingPathSeparators(value.trim());
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? trimmed;
}

function appendActivityLine(
  session: AgentIslandSessionState,
  kind: AgentIslandActivityLineKind,
  rawText: string,
): AgentIslandActivityLine | null {
  return appendNormalizedActivityLine(session, kind, normalizeActivityText(rawText));
}

/** Activity lines are already display text; do not parse literal code a second time. */
function appendNormalizedActivityLine(
  session: AgentIslandSessionState,
  kind: AgentIslandActivityLineKind,
  text: string,
): AgentIslandActivityLine | null {
  if (!text) return null;
  const previous = session.activityLines.at(-1);
  if (previous && previous.kind === kind && kind !== 'user' && kind !== 'assistant') {
    const line = { ...previous, text };
    session.activityLines = [
      ...session.activityLines.slice(0, -1),
      line,
    ];
    return line;
  }
  session.activitySeq += 1;
  const line = { id: String(session.activitySeq), kind, text };
  session.activityLines = [
    ...session.activityLines,
    line,
  ].slice(-AGENT_ISLAND_ACTIVITY_MAX_LINES);
  return line;
}

function applyAssistantTextLine(
  session: AgentIslandSessionState,
  rawText: string,
  isFinal: boolean,
): AgentIslandActivityLine | null {
  const text = isFinal
    ? normalizeActivityText(rawText)
    : appendActivityTextStream(session.assistantStream, rawText);
  if (!text) {
    const lineId = session.assistantStreamLineId;
    if (lineId) {
      session.activityLines = session.activityLines.filter(line => line.id !== lineId);
      if (session.messagePreview?.line.id === lineId) session.messagePreview = null;
      session.messagePreviewQueue = session.messagePreviewQueue.filter(line => line.id !== lineId);
      session.assistantStreamLineId = null;
    }
    if (isFinal) {
      clearAssistantStream(session);
    }
    return null;
  }

  const existingLineId = session.assistantStreamLineId;
  if (existingLineId) {
    const existingIndex = session.activityLines.findIndex((line) => line.id === existingLineId);
    if (existingIndex >= 0) {
      const line = { ...session.activityLines[existingIndex], text };
      session.activityLines = [
        ...session.activityLines.slice(0, existingIndex),
        line,
        ...session.activityLines.slice(existingIndex + 1),
      ];
      replaceMessagePreviewLine(session, line);
      if (isFinal) {
        clearAssistantStream(session);
      }
      return line;
    }
  }

  const line = appendNormalizedActivityLine(session, 'assistant', text);
  if (!line) return null;
  if (isFinal) {
    clearAssistantStream(session);
  } else {
    session.assistantStreamLineId = line.id;
  }
  return line;
}

function replaceMessagePreviewLine(session: AgentIslandSessionState, line: AgentIslandActivityLine): void {
  if (session.messagePreview?.line.id === line.id) {
    session.messagePreview = { ...session.messagePreview, line };
  }
  session.messagePreviewQueue = session.messagePreviewQueue.map((queued) =>
    queued.id === line.id ? line : queued
  );
}

function clearAssistantStream(session: AgentIslandSessionState): void {
  session.assistantStreamLineId = null;
  session.assistantStream = createActivityTextStreamState();
}

function enqueueMessagePreview(
  session: AgentIslandSessionState,
  line: AgentIslandActivityLine,
  now: number,
): void {
  if (line.kind !== 'user' && line.kind !== 'assistant') return;
  if (!session.messagePreview || session.messagePreview.until <= now) {
    session.messagePreview = { line, until: now + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS };
    return;
  }
  session.messagePreviewQueue.push(line);
}

function appendCompletionPlaceholderIfNeeded(session: AgentIslandSessionState, strings: AgentIslandStrings): void {
  const last = session.activityLines.at(-1);
  if (!last || last.kind === 'user' || last.kind === 'tool') {
    appendActivityLine(session, 'status', strings.done);
  }
}

function assistantTextFromEvent(event: AgentEvent): string | null {
  const data = asRecord(event.data);
  return typeof data?.text === 'string' ? data.text : null;
}

function normalizeInlineText(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ');
}

function formatReconnectStatus(template: string, attempt: number, maxAttempts: number): string {
  return template
    .replaceAll('{{attempt}}', String(attempt))
    .replaceAll('{{maxAttempts}}', String(maxAttempts));
}

function formatIslandRetryStatus(state: AgentIslandState, data: ReturnType<typeof asRecord>): string | null {
  const message = typeof data?.message === 'string' ? data.message : '';
  // The active-turn guard already admitted this non-terminal event. Keep
  // the explicit transport marker even if its last diagnostic was a 401.
  const reconnect = parseReconnectAttemptMessage(message);
  if (reconnect) {
    return formatReconnectStatus(state.strings.networkReconnecting, reconnect.attempt, reconnect.maxAttempts);
  }
  const reason = typeof data?.reason === 'string' ? data.reason : undefined;
  const retry = readModelRequestRetry(data);
  if (!retry && data?.willRetry === true) return null;
  const counts = modelRetryCounts(retry?.attempt, retry?.maxAttempts);
  const rateLimit = parseTerminalRateLimitRetryProgress(message, reason)
    ?? (reason === TERMINAL_RATE_LIMIT_RETRY_REASON ? counts : null);
  if (rateLimit) return formatReconnectStatus(state.retryStrings.rateLimit, rateLimit.attempt, rateLimit.maxAttempts);
  const status = typeof data?.errorStatus === 'number' ? data.errorStatus : undefined;
  const codexErrorInfo = typeof data?.codexErrorInfo === 'string' ? data.codexErrorInfo : undefined;
  const overload = parseOverloadRetryProgress(message);
  if (overload || (retry && (reason === UPSTREAM_OVERLOAD_REASON || parseOverloadError(message, status, codexErrorInfo)))) {
    const progress = overload ?? counts;
    return progress
      ? formatReconnectStatus(state.retryStrings.overload, progress.attempt, progress.maxAttempts)
      : state.retryStrings.overloadWithoutCount;
  }
  return retry ? formatModelRecoveryAction({ recoveryAction: 'retry', ...retry }, true, () => state.retryStrings.retrying) : null;
}

function truncateInlineText(text: string, maxLength: number): string {
  const normalized = normalizeInlineText(text);
  const chars = Array.from(normalized);
  if (chars.length <= maxLength) return normalized;
  return `${chars.slice(0, Math.max(0, maxLength - 3)).join('')}...`;
}

function projectNameForSession(meta: Pick<AgentIslandSessionMeta, 'workingDir' | 'projectDir' | 'workspaceKind'>): string | null {
  if (meta.workspaceKind === 'dialogue') return null;
  const trimmed = sessionProjectDirectory(meta)?.trim();
  if (!trimmed) return null;
  const normalized = stripTrailingPathSeparators(trimmed);
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1) ?? normalized;
  if (looksLikeManagedDialogueDir(name)) return null;
  return name;
}

function looksLikeManagedDialogueDir(name: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name)
    || /^[a-z0-9]{24,}$/i.test(name);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function hasSessionScopedPermissionSuggestion(suggestions?: readonly unknown[]): boolean {
  if (!Array.isArray(suggestions)) return false;
  return suggestions.some((suggestion) =>
    !!suggestion
    && typeof suggestion === 'object'
    && !Array.isArray(suggestion)
    && (suggestion as Record<string, unknown>).destination === 'session'
  );
}
