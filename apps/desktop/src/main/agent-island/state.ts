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
  acpHarnessKeyFromProviderId,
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
import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import { DEFAULT_TOOL_ROW_WORDING, type ToolRowWording } from '@cindy/maker-shared/message-presentation';
import { isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import {
  isSessionErrorAttentionExpired,
  SESSION_ERROR_ATTENTION_TTL_MS,
} from '@cindy/maker-shared/session-activity';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';

import { dbToMakerEngineKind, isDbEngineKind } from '../../shared/agentKindConversion';
import { sliceByCodePoints } from '../../shared/codePointSlice.js';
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
  type AgentIslandSessionVendorIcon,
} from '../../shared/agentIsland.js';

export type AgentIslandInteractionRequest =
  | InteractionRequest
  | { kind: 'plugin_setup'; requestId: string; detail: string }
  | { kind: 'issue_confirm'; requestId: string; detail: string }
  | { kind: 'input_handoff'; requestId: string; detail: string };

export const AGENT_ISLAND_COMPLETION_DWELL_MS = 5_000;
export const AGENT_ISLAND_ERROR_DWELL_MS = 12_000;
export const AGENT_ISLAND_REVEAL_DWELL_MS = 5_000;
const AGENT_ISLAND_SUBTLE_REMINDER_MS = 3_000;
export const AGENT_ISLAND_COMPLETION_REVEAL_DWELL_MS = 8_000;
export const AGENT_ISLAND_ERROR_REVEAL_DWELL_MS = 12_000;
export const AGENT_ISLAND_EXPANDED_MIN_DWELL_MS = 1_000;
const AGENT_ISLAND_OUTSIDE_CLICK_PROTECTION_MS = 300;
export const AGENT_ISLAND_HOVER_EXPAND_DELAY_MS = 500;
export const AGENT_ISLAND_MOUSE_LEAVE_COLLAPSE_DELAY_MS = 150;
export const AGENT_ISLAND_HOVER_SHORT_COOLDOWN_MS = 300;
export const AGENT_ISLAND_TOOL_DETAIL_LINGER_MS = 2_000;
const AGENT_ISLAND_THINKING_PROGRESS_STEP_MS = 1_000;
export const AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS = 1_600;
export const AGENT_ISLAND_FOCUS_VERIFY_TIMEOUT_MS = 1_500;
const AGENT_ISLAND_FOCUS_NAVIGATION_TIMEOUT_MS = 60_000;
export const AGENT_ISLAND_COMPLETED_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS = SESSION_ERROR_ATTENTION_TTL_MS;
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

export type AgentIslandPluginEngineBrandLookup = (
  harnessKey: string,
) => { ghostId?: string | null; name: string; harnessBrand?: unknown } | undefined;

interface AgentIslandSessionMeta {
  sessionId: string;
  agentKind?: string;
  providerId?: string | null;
  workingDir?: string | null;
  projectDir?: string | null;
  title?: string | null;
  workspaceKind?: string | null;
  companion?: AgentIslandCompanionSnapshot | null;
}

interface ApplyAgentIslandEventOptions {
  suppressCompletionAttention?: boolean;
  preserveCompletionAttention?: boolean;
  retainQuietCompletion?: boolean;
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

type AgentIslandIdleSnapshot = Pick<
  AgentIslandSessionState,
  | 'phase' | 'unread' | 'startedAt' | 'completedAt' | 'errorOccurredAt' | 'lastActivityAt' | 'detail' | 'detailSource'
  | 'completionNotification' | 'manualCompletionToken' | 'activityGeneration'
>;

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
  pendingPermissionSessionScopes: Map<string, string>;
  permissionRequestId: string | null;
  permissionCanAllowForSession: boolean;
  running: boolean;
  backgroundWork?: boolean;
  backgroundWorkSignal?: boolean;
  idleBeforeInteraction?: AgentIslandIdleSnapshot;
  completedUntil: number | null;
  errorUntil: number | null;
  errorOccurredAt: number | null;
  completionAllowedAfterTerminalError: boolean;
  completedAt: number | null;
  revealUntil: number | null;
  visibleInteractionSuppressedUntil: number | null;
  interactionRevealDismissed: boolean;
  deferredReveal: boolean;
  deferredRevealReason: 'visible-session' | 'app-focus' | 'queued' | 'manual-dismiss' | null;
  queuedRevealDwellMs: number | null;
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
  sortActivityAt: number;
  lastActivityAt: number;
  activityGeneration: number;
  sourceDeviceId: string | null;
  sourceCompletionToken?: string;
  manualCompletionToken?: string;
  sidebarHidden?: boolean;
  companionChat?: { unread: boolean; token: string };
}

const completionTokenEpoch = randomUUID();

export function agentIslandCompletionToken(session: AgentIslandSessionState): string | undefined {
  if (session.groupChat) return undefined;
  if (session.phase !== 'completed') return undefined;
  if (session.companionChat) return session.companionChat.unread ? session.companionChat.token : undefined;
  if (session.sourceDeviceId) return session.sourceCompletionToken;
  if (session.manualCompletionToken) return session.manualCompletionToken;
  return `${completionTokenEpoch}:${session.activityGeneration}`;
}

export interface AgentIslandUserPromptRollbackToken {
  sessionId: string;
  session: AgentIslandSessionState | null;
}

export interface AgentIslandState {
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
  toolWording: ToolRowWording;
  describeSessionScope: (suggestions: readonly unknown[]) => string | null;
  lookupPluginEngine: AgentIslandPluginEngineBrandLookup;
  remoteUnreadTerminals: Map<string, AgentIslandRemoteUnreadTerminal>;
  turnInboxPolicies: Map<string, { policy: 'silent' | 'notify'; at: number }>;
  displaySuppressedSessionIds: Set<string>;
  sidebarHiddenSessionIds: Set<string>;
}

export interface AgentIslandRemoteUnreadTerminal {
  completionToken?: string;
  completionNotification?: 'silent';
  manual?: boolean;
  sessionId: string;
  phase: 'completed' | 'error';
  lastActivityAt: number;
}

let agentIslandActivityGeneration = 0;
let agentIslandRevealSequence = 0;

function nextActivityGeneration(): number {
  return ++agentIslandActivityGeneration;
}

function touchSessionActivity(session: AgentIslandSessionState, now: number): void {
  session.lastActivityAt = now;
}

function markSessionError(session: AgentIslandSessionState, now: number): void {
  session.running = false;
  session.phase = 'error';
  session.manualCompletionToken = undefined;
  session.errorOccurredAt = now;
}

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
    describeSessionScope: () => null,
    lookupPluginEngine: () => undefined,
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
  state.displaySuppressedSessionIds = fresh.displaySuppressedSessionIds;
  state.sidebarHiddenSessionIds = fresh.sidebarHiddenSessionIds;
}

export function setAgentIslandStrings(state: AgentIslandState, strings: AgentIslandStrings, retryStrings?: AgentIslandRetryStrings): void {
  state.strings = { ...strings };
  if (retryStrings) state.retryStrings = retryStrings;
}

export function setAgentIslandToolWording(state: AgentIslandState, wording: ToolRowWording): void {
  state.toolWording = wording;
}

export function setAgentIslandSessionScopeDescriber(
  state: AgentIslandState,
  describe: AgentIslandState['describeSessionScope'],
): void {
  state.describeSessionScope = describe;
}

export function setAgentIslandPluginEngineBrandLookup(
  state: AgentIslandState,
  lookup: AgentIslandPluginEngineBrandLookup,
): void {
  state.lookupPluginEngine = lookup;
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

export function dismissAgentIslandRollbackInteraction(
  state: AgentIslandState,
  token: AgentIslandUserPromptRollbackToken,
  requestId: string,
  now: number,
): void {
  if (!token.session) return;
  const sessions = new Map([[token.sessionId, token.session]]);
  dismissPendingInteraction({ ...state, sessions }, token.session, requestId, now, { requirePending: true });
  token.session = sessions.get(token.sessionId) ?? null;
}

export function rollbackAgentIslandUserPrompt(
  state: AgentIslandState,
  token: AgentIslandUserPromptRollbackToken,
): void {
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
  if (isTurnContinuationBoundaryEvent(event)) return false;
  const parentToolUseId = asRecord(event.data)?.parentToolUseId;
  const foreground = event.turnScope !== 'background' && !(typeof parentToolUseId === 'string' && isSubagentParentToolUseId(parentToolUseId));
  if (event.type === 'thinking' && !foreground) return false;
  const isRetryNotice = event.type === 'error' && !isTerminalAgentErrorEvent(event);
  if (isRetryNotice && (!foreground || !state.sessions.get(meta.sessionId)?.running)) return false;
  const assistantText = event.type === 'text' ? assistantTextFromEvent(event) : null;
  if (event.type === 'text' && !assistantText) return false;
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
    if (!session.running) return false;
    const hasContent = Boolean(assistantTextFromEvent(event)?.trim());
    if (session.workingPhase?.startsWith('reviewing-')) {
      if (!hasContent || now < session.lastActivityAt + AGENT_ISLAND_THINKING_PROGRESS_STEP_MS) return false;
      touchSessionActivity(session, now);
      return true;
    }
    const recovered = session.reconnectStatus !== null && hasContent;
    if (session.workingPhase === 'thinking' && !recovered) {
      if (!hasContent || now < session.lastActivityAt + AGENT_ISLAND_THINKING_PROGRESS_STEP_MS) return false;
      touchSessionActivity(session, now);
      return true;
    }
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
          retainQuietCompletion: options.retainQuietCompletion === true,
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
    for (const [requestId, kind] of [...session.pendingInteractionKinds.entries()]) {
      if (kind === 'ask_user_question' || kind === 'plan_review' || kind === 'input_handoff' || kind === 'issue_confirm') continue;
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
      retainQuietCompletion: options.retainQuietCompletion === true,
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
    markSessionError(session, now);
    session.completedAt = null;
    session.interactionKind = undefined;
    session.pendingInteractionIds.clear();
    clearPendingInteractionMetadata(session);
    session.permissionRequestId = null;
    session.permissionCanAllowForSession = false;
    session.interactionRevealDismissed = false;
    session.currentToolUseId = null;
    session.toolDetailUntil = null;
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
    requestAttentionReveal(state, session, now, AGENT_ISLAND_ERROR_REVEAL_DWELL_MS, { forceUnread: true });
    syncRemoteUnreadTerminal(state, session);
    replaceAgentIslandCard(session, now);
    return true;
  }

  return true;
}

export function canResolveOnAgentIsland(request: Extract<InteractionRequest, { kind: 'permission' }>): boolean {
  return request.toolName !== 'cindy.group.avatar';
}

export function applyAgentIslandInteractionRequest(
  state: AgentIslandState,
  meta: AgentIslandSessionMeta,
  request: AgentIslandInteractionRequest,
  now: number,
): void {
  const opensOutsideTurn = state.sessions.has(meta.sessionId)
    || request.kind === 'plugin_setup' || request.kind === 'input_handoff' || request.kind === 'issue_confirm';
  const session = getOrCreateSession(state, meta, now);
  applyMeta(session, meta);
  session.reconnectStatus = null;
  const hadPendingInteraction = session.pendingInteractionIds.size > 0;
  const alreadyWaitingOutsideTurn = !session.running && (hadPendingInteraction || session.phase === 'needs-interaction');
  session.pendingInteractionIds.add(request.requestId);
  session.pendingInteractionKinds.set(request.requestId, request.kind);
  session.pendingInteractionDetails.set(request.requestId, detailForInteraction(request, state.toolWording));
  if (!alreadyWaitingOutsideTurn) {
    const idleBeforeInteraction = session.running
      ? session.idleBeforeInteraction
      : opensOutsideTurn ? captureIdleSnapshot(session) : undefined;
    markSessionRunning(state, session, now);
    session.idleBeforeInteraction = idleBeforeInteraction;
  }
  session.completionAllowedAfterTerminalError = false;
  const activateRequest = request.kind !== 'permission' || session.permissionRequestId === null;
  if (request.kind === 'permission') {
    const canAllowForSession = hasSessionScopedPermissionSuggestion(request.suggestions);
    if (canResolveOnAgentIsland(request)) session.pendingPermissionCanAllowForSession.set(request.requestId, canAllowForSession);
    else session.pendingPermissionCanAllowForSession.delete(request.requestId);
    const sessionScope = canAllowForSession
      ? state.describeSessionScope(request.suggestions?.filter(isSessionScopedPermissionSuggestion) ?? []) : null;
    if (sessionScope) session.pendingPermissionSessionScopes.set(request.requestId, sessionScope);
    else session.pendingPermissionSessionScopes.delete(request.requestId);
    if (activateRequest) {
      session.permissionRequestId = request.requestId;
      session.permissionCanAllowForSession = canAllowForSession;
    }
  } else {
    session.permissionRequestId = null;
    session.permissionCanAllowForSession = false;
    session.pendingPermissionCanAllowForSession.delete(request.requestId);
    session.pendingPermissionSessionScopes.delete(request.requestId);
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
  session.pendingPermissionSessionScopes.delete(requestId);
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
  const preserveErrorUnread = session.phase === 'error' && session.unread;
  if (!preserveErrorUnread) {
    session.revealUntil = null;
    session.deferredReveal = false;
    session.deferredRevealReason = null;
    session.queuedRevealDwellMs = null;
  }
  session.unread = preserveErrorUnread;
  if (session.idleBeforeInteraction) {
    const idle = session.idleBeforeInteraction;
    session.idleBeforeInteraction = undefined;
    session.running = false;
    const stillUnread = idle.unread && state.remoteUnreadTerminals.has(session.sessionId);
    Object.assign(session, idle, stillUnread ? {} : { unread: false });
    if (stillUnread) {
      syncRemoteUnreadTerminal(state, session);
      return;
    }
  }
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
  if (preserveErrorUnread) return;
  if (options.pruneIfIdle === false) return;
  if (session.backgroundWorkSignal) {
    if (session.phase === 'needs-interaction') {
      session.phase = 'completed';
      session.completedAt = session.completedAt ?? now;
    }
    return;
  }
  state.sessions.delete(session.sessionId);
}

export type AgentIslandSessionReadAckResult = 'cleared' | 'noop' | 'not-found' | 'error-immune' | 'stale-token';

export function getAgentIslandCompletionToken(
  state: AgentIslandState,
  sessionId: string,
): string | undefined {
  const session = state.sessions.get(sessionId);
  if (session && session.sourceDeviceId === null && !session.groupChat) {
    if (session.phase === 'completed' && session.unread) {
      return agentIslandCompletionToken(session);
    }
    return undefined;
  }
  const unread = state.remoteUnreadTerminals.get(sessionId);
  if (unread?.phase === 'completed') return unread.completionToken;
  return undefined;
}

export function readAgentIslandUnreadTerminalStamp(
  state: AgentIslandState,
  sessionId: string,
): string | null {
  const session = state.sessions.get(sessionId);
  if (!session || session.sourceDeviceId !== null || !isUnreadTerminalLedger(session)) return null;
  return `${session.phase}:${session.activityGeneration}`;
}

export function isAgentIslandManualUnread(
  state: AgentIslandState,
  sessionId: string,
): boolean {
  const session = state.sessions.get(sessionId);
  if (session && session.sourceDeviceId === null && !session.groupChat) {
    return session.phase === 'completed' && session.unread && Boolean(session.manualCompletionToken);
  }
  const unread = state.remoteUnreadTerminals.get(sessionId);
  return unread?.phase === 'completed' && unread.manual === true;
}

export function acknowledgeAgentIslandSessionRead(
  state: AgentIslandState,
  sessionId: string,
  now: number,
  options: {
    source?: 'passive' | 'explicit';
    expectedCompletionToken?: string;
    allowUnversionedManualUnread?: boolean;
  } = {},
): AgentIslandSessionReadAckResult {
  const session = state.sessions.get(sessionId);
  let unread = state.remoteUnreadTerminals.get(sessionId);
  if (unread && isExpiredErrorUnreadTerminal(unread, now)) {
    clearRemoteUnreadTerminal(state, sessionId);
    unread = undefined;
  }
  if (session && isExpiredErrorSession(session, now) && session.unread) {
    session.unread = false;
  }
  if (options.expectedCompletionToken) {
    const currentToken = getAgentIslandCompletionToken(state, sessionId);
    if (currentToken && currentToken !== options.expectedCompletionToken) {
      return 'stale-token';
    }
    if (!currentToken && (unread?.phase === 'error' || (session?.phase === 'error' && session.unread))) {
      return 'stale-token';
    }
  } else if (
    options.allowUnversionedManualUnread !== true &&
    isAgentIslandManualUnread(state, sessionId)
  ) {
    return 'stale-token';
  }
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
  session.manualCompletionToken = undefined;
  clearRemoteUnreadTerminal(state, sessionId);
  session.deferredReveal = false;
  session.deferredRevealReason = null;
  session.revealUntil = null;
  removeQueuedTransientReveal(state, sessionId);
  if (session.phase === 'completed') session.completedUntil = null;
  if (session.phase === 'error') session.errorUntil = null;

  if (session.sourceDeviceId === null && canDropIdleSession(session, now)) {
    state.sessions.delete(sessionId);
    return 'cleared';
  }

  return wasUnread || hadDeferredReveal || hadReveal || hadCompletionDwell || hadErrorDwell
    ? 'cleared'
    : 'noop';
}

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
  options: { preserveAttention: boolean; retainQuietCompletion?: boolean },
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
    retainQuietCompletion: options.retainQuietCompletion,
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

export function markAgentIslandSessionManualUnread(
  state: AgentIslandState,
  sessionId: string,
  now: number,
  options: { completionToken?: string; hydrateOnly?: boolean } = {},
): { marked: boolean; completionToken?: string } {
  if (!sessionId) return { marked: false };
  const session = state.sessions.get(sessionId);
  if (session && session.sourceDeviceId === null) {
    if (
      session.groupChat ||
      session.running ||
      session.phase === 'needs-interaction' ||
      session.pendingInteractionIds.size > 0
    ) {
      return { marked: false };
    }
    if (session.phase === 'error' && session.unread && !isExpiredErrorSession(session, now)) {
      return { marked: false };
    }
    if (options.hydrateOnly && session.unread) {
      return { marked: false };
    }
    const token = options.completionToken ?? `manual:${randomUUID()}`;
    session.phase = 'completed';
    session.unread = true;
    session.manualCompletionToken = token;
    session.completionNotification = 'silent';
    session.lastActivityAt = now;
    session.completedAt = now;
    session.completedUntil = null;
    session.errorUntil = null;
    session.errorOccurredAt = null;
    session.revealUntil = null;
    session.deferredReveal = false;
    session.deferredRevealReason = null;
    session.activityGeneration = nextActivityGeneration();
    syncRemoteUnreadTerminal(state, session);
    return { marked: true, completionToken: token };
  }
  const existingUnread = state.remoteUnreadTerminals.get(sessionId);
  if (existingUnread && existingUnread.phase === 'error' && !isExpiredErrorUnreadTerminal(existingUnread, now)) {
    return { marked: false };
  }
  if (options.hydrateOnly && existingUnread) {
    return { marked: false };
  }
  const token = options.completionToken ?? `manual:${randomUUID()}`;
  state.remoteUnreadTerminals.set(sessionId, {
    sessionId,
    phase: 'completed',
    lastActivityAt: now,
    completionToken: token,
    completionNotification: 'silent',
    manual: true,
  });
  return { marked: true, completionToken: token };
}

export function hydrateAgentIslandManualUnread(
  state: AgentIslandState,
  entries: Iterable<[string, { markedAt: number; completionToken: string }]>,
  now: number,
): boolean {
  let changed = false;
  for (const [sessionId, entry] of entries) {
    const result = markAgentIslandSessionManualUnread(state, sessionId, entry.markedAt || now, {
      completionToken: entry.completionToken,
      hydrateOnly: true,
    });
    if (result.marked) changed = true;
  }
  return changed;
}

export function hasAgentIslandSessionAttention(
  state: AgentIslandState,
  sessionId: string,
  now?: number,
): boolean {
  const unread = state.remoteUnreadTerminals.get(sessionId);
  if (unread && !(now !== undefined && isExpiredErrorUnreadTerminal(unread, now))) return true;
  const session = state.sessions.get(sessionId);
  if (!session) return false;
  if (now !== undefined && isExpiredErrorSession(session, now)) return false;
  return session.unread || isAttentionSession(session);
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
  baselineSessionIds: string[];
  events: AgentIslandDeviceSessionEvent[];
}

const DEVICE_SESSION_INTERACTION_ID = 'device-session-interaction';

export function isAgentIslandDeviceSession(state: AgentIslandState, sessionId: string): boolean {
  return (state.sessions.get(sessionId)?.sourceDeviceId ?? null) !== null;
}

export function syncAgentIslandDeviceSessions(
  state: AgentIslandState,
  inputs: readonly AgentIslandRemoteSessionInput[],
  now: number,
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
    || (session.providerId ?? null) !== providerId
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
      session.activityLines = [];
      mirrorDeviceSessionSummary(session, input, state.strings.done);
      session.completionAllowedAfterTerminalError = true;
      completeAgentIslandSession(state, session, now, observed && !silent
        ? { suppressAttention: false, preserveAttention: false }
        : { suppressAttention: true, preserveAttention: true });
      return { changed: true, event: observed && !silent ? 'done' : null };
    }
    case 'error': {
      if (previous === 'error') return { changed: false, event: null };
      clearDeviceSessionInteraction(session);
      markSessionError(session, now);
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

function mirrorDeviceSessionSummary(session: AgentIslandSessionState, input: AgentIslandRemoteSessionInput, fallback: string): boolean {
  const text = normalizeRemoteActivityText(input.detail, input.summaryFormat) || fallback;
  const last = session.activityLines.at(-1);
  if (last?.kind === 'status' && last.text === text) return false;
  appendNormalizedActivityLine(session, 'status', text);
  return true;
}

function clearDeviceSessionInteraction(session: AgentIslandSessionState): void {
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

export function closeAgentIslandSessionPreservingUnread(
  state: AgentIslandState,
  sessionId: string,
  now: number,
): void {
  const session = state.sessions.get(sessionId);
  if (!session) {
    return;
  }
  session.running = false;
  session.backgroundWork = false;
  session.backgroundWorkSignal = false;
  session.currentToolUseId = null;
  session.toolDetailUntil = null;
  const existingUnread = state.remoteUnreadTerminals.get(sessionId);
  if (existingUnread && isExpiredErrorUnreadTerminal(existingUnread, now)) {
    clearRemoteUnreadTerminal(state, sessionId);
  }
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
    if (isExpiredErrorSession(session, now)) {
      if (state.remoteUnreadTerminals.get(sessionId)?.phase === 'error') {
        clearRemoteUnreadTerminal(state, sessionId);
      }
      removeAgentIslandSession(state, sessionId);
      return;
    }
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
  let completionDismissed = false;
  const isCompletion = state.sessions.get(nextSessionId)?.phase === 'completed';
  if (isCompletion) {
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
    if (session.sourceDeviceId !== null) continue;
    if (!canDropIdleSession(session, now, preserveExpiredTransient)) continue;
    if (isUnreadTerminalLedger(session)) {
      if (isExpiredErrorSession(session, now)) {
        if (state.remoteUnreadTerminals.get(sessionId)?.phase === 'error') {
          clearRemoteUnreadTerminal(state, sessionId);
        }
      } else {
        syncRemoteUnreadTerminal(state, session);
      }
    }
    state.sessions.delete(sessionId);
    removeQueuedTransientReveal(state, sessionId);
  }
  for (const [sessionId, unread] of state.remoteUnreadTerminals.entries()) {
    if (!isExpiredErrorUnreadTerminal(unread, now)) continue;
    state.remoteUnreadTerminals.delete(sessionId);
    const live = state.sessions.get(sessionId);
    if (live && live.sourceDeviceId === null && isExpiredErrorSession(live, now) && live.unread) {
      live.unread = false;
    }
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
    smartSuppressed: decision.smartSuppressed && !reminder,
    shadowVisible,
    currentSessionId: current?.sessionId ?? null,
    expandedDisplayId: displayPolicy === 'manualExpanded' ? state.hoverDisplayId : null,
    pillSnapshot,
    sessions: displaySessions.map((session) => toSnapshot(session, state.lookupPluginEngine)),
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

export function buildAgentIslandTaskOverview(
  state: AgentIslandState,
  now: number,
  companionChats: readonly AgentIslandCompanionChatProjection[] = [],
  restoredUnread: readonly AgentIslandSessionSnapshot[] = [],
): AgentIslandSessionSnapshot[] {
  return visibleOverviewSessions(state, now, companionChats, {}, restoredUnread)
    .map((session) => toSnapshot(session, state.lookupPluginEngine));
}

function toRestoredUnreadSession(row: AgentIslandSessionSnapshot): AgentIslandSessionState {
  return {
    ...createSession({ sessionId: row.sessionId, agentKind: row.agentKind, title: row.title }, row.lastActivityAt),
    phase: 'completed', unread: true, completedAt: row.lastActivityAt, completionNotification: 'silent',
    manualCompletionToken: row.completionToken,
  };
}

export function buildLocalAgentIslandTaskOverview(
  state: AgentIslandState,
  now: number,
  companionChats: readonly AgentIslandCompanionChatProjection[] = [],
): AgentIslandSessionSnapshot[] {
  return visibleOverviewSessions(state, now, companionChats, { applySidebarVisibility: false })
    .filter((session) => session.sourceDeviceId === null && !session.groupChat)
    .map((session) => toSnapshot(session, state.lookupPluginEngine));
}

export function buildRestoredUnreadTaskOverview(state: AgentIslandState, now: number): AgentIslandSessionSnapshot[] {
  return Array.from(state.remoteUnreadTerminals.values())
    .filter((unread) => !state.sessions.has(unread.sessionId) && (unread.phase === 'completed'
      ? unread.lastActivityAt + AGENT_ISLAND_COMPLETED_RETENTION_MS > now
      : !isExpiredErrorUnreadTerminal(unread, now)))
    .map(toRemoteUnreadSnapshot);
}

function visibleOverviewSessions(
  state: AgentIslandState,
  now: number,
  companionChats: readonly AgentIslandCompanionChatProjection[],
  options: { applySidebarVisibility?: boolean } = {},
  restoredUnread: readonly AgentIslandSessionSnapshot[] = [],
): AgentIslandSessionState[] {
  const projected = projectCompanionChats(state, companionChats);
  const ids = new Set(projected.map((session) => session.sessionId));
  return [...projected, ...restoredUnread.filter((row) => !ids.has(row.sessionId)).map(toRestoredUnreadSession)]
    .filter((session) => shouldDisplaySession(
      state, session, now,
      isPointerInsideIsland(state) || state.hoverExpanded || isCollapsePending(state, now),
      options,
    ))
    .sort((a, b) => compareSessionsForDisplay(state, a, b, now));
}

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
  if (chat.lastAlertAt !== null && now - chat.lastAlertAt < 30_000
    && (!chat.input.mentioned || chat.lastAlertMention)) return;
  chat.lastAlertAt = now;
  chat.lastAlertMention = chat.input.mentioned;
  if (state.activeTransientSessionId === session.sessionId && session.revealUntil !== null && session.revealUntil > now) return;
  if (!isPointerInsideIsland(state) && !state.hoverExpanded) enqueueTransientReveal(state, session, now, AGENT_ISLAND_REVEAL_DWELL_MS);
}

function projectCompanionChats(
  state: AgentIslandState,
  chats: readonly AgentIslandCompanionChatProjection[],
): AgentIslandSessionState[] {
  const sessions = new Map(state.sessions);
  for (const chat of chats) {
    const live = sessions.get(chat.sessionId);
    if (!chat.visible) {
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
      if (!chat.unread) {
        sessions.delete(chat.sessionId);
        continue;
      }
    }
    sessions.set(chat.sessionId, session);
  }
  return [...sessions.values()];
}

export function buildAllSessionActivitySnapshots(
  state: AgentIslandState,
  now?: number,
): AgentIslandSessionSnapshot[] {
  const snapshots = Array.from(state.sessions.values())
    .filter((session) => session.sourceDeviceId === null && !session.groupChat)
    .map((session) => {
      const snapshot = toSnapshot(session, state.lookupPluginEngine);
      if (now !== undefined && isExpiredErrorSession(session, now)) {
        return { ...snapshot, attention: false };
      }
      return snapshot;
    });
  const seen = new Set(snapshots.map((snapshot) => snapshot.sessionId));
  for (const unread of state.remoteUnreadTerminals.values()) {
    if (seen.has(unread.sessionId)) continue;
    if (now !== undefined && isExpiredErrorUnreadTerminal(unread, now)) continue;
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

export function readSessionActivityFlags(
  state: AgentIslandState,
  ids: Iterable<string>,
  now?: number,
) {
  const flags = new Map<string, Pick<AgentIslandSessionSnapshot, 'phase' | 'attention'>>();
  for (const id of ids) {
    const session = state.sessions.get(id);
    if (session?.sourceDeviceId === null && !session.groupChat) {
      const expiredError = now !== undefined && isExpiredErrorSession(session, now);
      flags.set(id, { phase: session.phase, attention: expiredError ? false : isAttentionSession(session) });
    } else {
      const unread = state.remoteUnreadTerminals.get(id);
      if (unread && !(now !== undefined && isExpiredErrorUnreadTerminal(unread, now))) {
        flags.set(id, { phase: unread.phase, attention: true });
      }
    }
  }
  return flags;
}

export function buildDeviceSessionActivitySnapshots(
  state: AgentIslandState,
): AgentIslandSessionSnapshot[] {
  return Array.from(state.sessions.values())
    .filter((session) => session.sourceDeviceId !== null && !session.groupChat)
    .map((session) => toSnapshot(session, state.lookupPluginEngine));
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
  for (const unread of state.remoteUnreadTerminals.values()) {
    if (unread.phase !== 'error') continue;
    const value = unread.lastActivityAt + SESSION_ERROR_ATTENTION_TTL_MS;
    if (value > now && (next === null || value < next)) {
      next = value;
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
  state.pendingFocusSessionId = null;
  state.pendingFocusDismissOnAck = false;
  state.pendingFocusUntil = null;
}

function captureIdleSnapshot(session: AgentIslandSessionState): AgentIslandIdleSnapshot {
  return {
    phase: session.phase,
    unread: session.unread,
    startedAt: session.startedAt,
    completedAt: session.completedAt,
    errorOccurredAt: session.errorOccurredAt,
    lastActivityAt: session.lastActivityAt,
    detail: session.detail,
    detailSource: session.detailSource,
    completionNotification: session.completionNotification,
    manualCompletionToken: session.manualCompletionToken,
    activityGeneration: session.activityGeneration,
  };
}

function markSessionRunning(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
): void {
  if (!session.running) {
    replaceAgentIslandCard(session, now);
    session.startedAt = now;
  }
  session.completionNotification = undefined;
  session.manualCompletionToken = undefined;
  session.idleBeforeInteraction = undefined;
  session.running = true;
  session.completedUntil = null;
  session.completedAt = null;
  session.errorUntil = null;
  session.errorOccurredAt = null;
  session.completionAllowedAfterTerminalError = false;
  session.revealUntil = null;
  if (session.pendingInteractionIds.size === 0) {
    session.interactionRevealDismissed = false;
  }
  session.deferredReveal = false;
  session.deferredRevealReason = null;
  session.queuedRevealDwellMs = null;
  removeQueuedTransientReveal(state, session.sessionId);
}

function completeAgentIslandSession(
  state: AgentIslandState,
  session: AgentIslandSessionState,
  now: number,
  options: { suppressAttention: boolean; preserveAttention: boolean; retainQuietCompletion?: boolean },
): void {
  if (session.phase === 'error' && !session.completionAllowedAfterTerminalError) return;

  if (session.phase !== 'completed') replaceAgentIslandCard(session, now);
  if (session.phase !== 'completed') session.completedAt = now;
  session.phase = 'completed';
  if (!options.suppressAttention || !options.preserveAttention) {
    session.manualCompletionToken = undefined;
  }
  session.completionNotification = options.suppressAttention ? 'silent' : undefined;
  session.interactionKind = undefined;
  session.interactionRevealDismissed = false;
  session.detail = '';
  session.detailSource = null;
  appendCompletionPlaceholderIfNeeded(session, state.strings);
  session.errorUntil = null;
  session.errorOccurredAt = null;
  session.completionAllowedAfterTerminalError = false;

  if (options.suppressAttention) {
    session.completedUntil = options.retainQuietCompletion ? now + AGENT_ISLAND_COMPLETION_DWELL_MS : null;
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
  if (isSessionDisplaySuppressed(state, active)) return null;
  return active;
}

function deferActiveTransientReveal(
  state: AgentIslandState,
  reason: AgentIslandSessionState['deferredRevealReason'],
): void {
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
  return [decision.surface.current];
}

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
  updateFocusVerificationLifecycle(state, now);
  const focusedSessionId = state.pendingFocusSessionId;
  if (!focusedSessionId || !state.visibleSessionIds.has(focusedSessionId)) return false;
  const dismissOnAck = state.pendingFocusDismissOnAck;
  state.pendingFocusSessionId = null;
  state.pendingFocusDismissOnAck = false;
  state.pendingFocusUntil = null;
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
  return sliceByCodePoints(text, 72);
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
    pendingPermissionSessionScopes: new Map(),
    permissionRequestId: null,
    permissionCanAllowForSession: false,
    running: false,
    completedUntil: null,
    errorUntil: null,
    errorOccurredAt: null,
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
    pendingPermissionSessionScopes: new Map(session.pendingPermissionSessionScopes),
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
  session.pendingPermissionSessionScopes.clear();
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
    session.projectName = session.companion.groupName ?? null;
  } else if (meta.workingDir !== undefined || meta.projectDir !== undefined || meta.workspaceKind !== undefined) {
    session.projectName = projectNameForSession(meta);
  }
}

function resolveAgentIslandSessionVendorIcon(
  agentKind: string,
  providerId: string | null | undefined,
  lookupPluginEngine: AgentIslandPluginEngineBrandLookup,
): AgentIslandSessionVendorIcon | undefined {
  if (agentKind !== 'acp' || !providerId) return undefined;
  const normalizedProviderId = providerId.trim();
  if (!normalizedProviderId) return undefined;
  const baseProviderId = normalizedProviderId.replace(/:account:[^:]+$/i, '');
  const harnessKey = acpHarnessKeyFromProviderId(baseProviderId);
  const engine = harnessKey ? lookupPluginEngine(harnessKey) : undefined;
  return isAntigravityEngine({
    ghostId: engine?.ghostId,
    providerId: normalizedProviderId,
    name: engine?.name ?? '',
    harnessBrand: engine?.harnessBrand,
  })
    ? 'antigravity'
    : undefined;
}

function toSnapshot(
  session: AgentIslandSessionState,
  lookupPluginEngine: AgentIslandPluginEngineBrandLookup,
): AgentIslandSessionSnapshot {
  const reconnectStatus = session.phase === 'running' ? session.reconnectStatus : null;
  const completionToken = agentIslandCompletionToken(session);
  const sessionScope = session.permissionRequestId
    ? session.pendingPermissionSessionScopes.get(session.permissionRequestId) : undefined;
  const vendorIcon = resolveAgentIslandSessionVendorIcon(
    session.agentKind,
    session.providerId,
    lookupPluginEngine,
  );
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
    ...(vendorIcon ? { vendorIcon } : {}),
    interactionKind: session.interactionKind,
    permissionAction: session.permissionRequestId && isPermissionApprovalSession(session)
      ? {
          requestId: session.permissionRequestId,
          canAllowForSession: session.permissionCanAllowForSession,
          ...(sessionScope ? { sessionScope } : {}),
        }
      : null,
    attention: isAttentionSession(session),
    activityLines: session.activityLines,
    startedAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
    ...(session.phase === 'error' && session.errorOccurredAt !== null ? { errorOccurredAt: session.errorOccurredAt } : {}),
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
  if (isSessionDisplaySuppressed(state, session, options)) return false;
  return isSessionVisible(session, now, preserveExpiredTransient)
    && !isVisibleInteractionSuppressed(state, session, now);
}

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

export function isAgentIslandSessionDisplaySuppressed(
  state: AgentIslandState,
  sessionId: string,
): boolean {
  const session = state.sessions.get(sessionId);
  if (!session) return state.displaySuppressedSessionIds.has(sessionId);
  return isSessionDisplaySuppressed(state, session);
}

function isExpiredErrorSession(session: AgentIslandSessionState, now: number): boolean {
  return session.phase === 'error' && session.errorOccurredAt !== null
    && isSessionErrorAttentionExpired(session.errorOccurredAt, now);
}

function isExpiredErrorUnreadTerminal(unread: AgentIslandRemoteUnreadTerminal, now: number): boolean {
  return unread.phase === 'error' && isSessionErrorAttentionExpired(unread.lastActivityAt, now);
}

function isUnreadTerminalLedger(
  session: AgentIslandSessionState,
): session is AgentIslandSessionState & { phase: 'completed' | 'error' } {
  return !session.groupChat && session.unread && (session.phase === 'completed' || session.phase === 'error');
}

function syncRemoteUnreadTerminal(state: AgentIslandState, session: AgentIslandSessionState): void {
  if (session.sourceDeviceId !== null) return;
  if (isUnreadTerminalLedger(session)) {
    const completionToken = session.phase === 'completed' ? agentIslandCompletionToken(session) : undefined;
    state.remoteUnreadTerminals.set(session.sessionId, {
      ...(completionToken ? { completionToken } : {}),
      ...(session.phase === 'completed' && session.completionNotification ? { completionNotification: session.completionNotification } : {}),
      ...(session.manualCompletionToken ? { manual: true } : {}),
      sessionId: session.sessionId,
      phase: session.phase,
      lastActivityAt: session.phase === 'error' ? (session.errorOccurredAt ?? session.lastActivityAt) : session.lastActivityAt,
    });
    return;
  }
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

function terminalRetentionAt(session: AgentIslandSessionState): number {
  const completedDeadline = completedRetentionDeadlineAt(session);
  if (completedDeadline !== null) return completedDeadline;
  return (session.errorOccurredAt ?? session.lastActivityAt) + AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS;
}

function isRetentionScopedCompletedSession(session: AgentIslandSessionState): boolean {
  return !session.groupChat && !session.companionChat && session.phase === 'completed';
}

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
    ...(unread.completionToken ? { completionToken: unread.completionToken } : {}),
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
    ...(unread.phase === 'error' ? { errorOccurredAt: unread.lastActivityAt } : {}),
  };
}

function isUnreadTerminalWithinIslandTtl(session: AgentIslandSessionState, now: number): boolean {
  return isUnreadTerminalLedger(session) && now < terminalRetentionAt(session);
}

function canDropIdleSession(
  session: AgentIslandSessionState,
  now: number,
  preserveExpiredTransient = false,
): boolean {
  return !session.backgroundWorkSignal && !isSessionVisible(session, now, preserveExpiredTransient);
}

function isSessionVisible(session: AgentIslandSessionState, now: number, preserveExpiredTransient = false): boolean {
  if (isCompletedSessionExpired(session, now)) return false;
  if (session.groupChat) return true;
  if (session.companionChat?.unread) return true;
  if (session.pendingInteractionIds.size > 0) return true;
  if (session.running) return true;
  if (isUnreadTerminalWithinIslandTtl(session, now)) return true;
  if (session.completedUntil && session.completedUntil > now) return true;
  if (session.errorUntil && session.errorUntil > now) return true;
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
  return session.interactionKind === 'permission' && session.permissionRequestId !== null
    && session.pendingPermissionCanAllowForSession.has(session.permissionRequestId);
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
  if (request.kind === 'plugin_setup' || request.kind === 'input_handoff' || request.kind === 'issue_confirm') return request.detail;
  if (request.kind === 'permission') {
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
  return suggestions.some(isSessionScopedPermissionSuggestion);
}

function isSessionScopedPermissionSuggestion(suggestion: unknown): boolean {
  return !!suggestion
    && typeof suggestion === 'object'
    && !Array.isArray(suggestion)
    && (suggestion as Record<string, unknown>).destination === 'session';
}
