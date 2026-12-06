import type {
  VoiceCallHandoffDelivery,
  VoiceCallLiveSessionState,
} from '@cindy/maker-core';
import type { AgentRequestReceipt } from '../../shared/forwardedRequest.js';
import type { SessionActivityTransition } from '@cindy/maker-shared/session-activity';

export type VoiceTaskAuthorizationGuard = {
  validate(): Promise<void>;
  assertCurrent(): void;
};

export type VoiceTaskDispatchInput = {
  targetSessionId: string;
  clientId: string;
  message: string;
  persistedContent: string;
  autoReviewUserText: AgentRequestReceipt;
  resumeWithStoredPermissionMode: true;
  authorizationGuard: VoiceTaskAuthorizationGuard;
  delivery?: VoiceCallHandoffDelivery;
};

export type VoiceTaskDispatchResult = {
  ok: boolean;
  delivery?: 'started' | 'queued' | 'steered' | 'already-active';
  queuedMessageId?: string;
  queuePosition?: number;
  activeTurnRunning?: boolean;
  canSteer?: boolean;
  activeTurnClientId?: string;
  reason?: string;
};

export type VoiceSessionStopResult = {
  ok: boolean;
  status:
    | 'stopped'
    | 'waiting_for_safe_point'
    | 'unconfirmed'
    | 'no_active_turn'
    | 'unsupported'
    | 'failed';
  /** False when the stop request is pending a safe point or could not be confirmed yet. */
  confirmed?: boolean;
  reason?: string;
};

export type VoiceSessionQueueAction = 'steer' | 'move' | 'update' | 'cancel';

export type VoiceSessionQueueManageInput = {
  targetSessionId: string;
  action: VoiceSessionQueueAction;
  queuedMessageId: string;
  message?: string;
  position?: number;
  authorizationGuard: VoiceTaskAuthorizationGuard;
};

export type VoiceSessionQueueManageResult = {
  ok: boolean;
  action: VoiceSessionQueueAction;
  queuedMessageId: string;
  delivery?: 'steered' | 'queued';
  position?: number;
  activeTurnClientId?: string;
  reason?: string;
};

export type VoiceTaskListView = 'inbox' | 'working' | 'needs_attention' | 'snoozed' | 'all';

export type VoiceTaskListItem = {
  id: string;
  title: string;
  kind: 'task' | 'companion';
  project?: string;
  section: 'inbox' | 'working' | 'snoozed' | 'archived' | null;
  phase: string;
  attention: boolean;
  isCurrent?: boolean;
  action?: string;
  preview?: string;
};

export type VoiceTaskListResult = {
  ok: boolean;
  view: VoiceTaskListView;
  totalMatching: number;
  counts: {
    inbox: number;
    working: number;
    needsAttention: number;
  };
  tasks: VoiceTaskListItem[];
  /** Present and `false` only when `query` matched nothing but the view is non-empty. */
  queryMatched?: boolean;
  /** Compact fallback sample of tasks in `view` when `queryMatched` is `false`. */
  recentInView?: VoiceTaskListItem[];
  reason?: string;
};

export type VoiceOpenTaskResult = {
  ok: boolean;
  sessionId: string;
  title?: string;
  reason?: string;
};

export type VoiceSessionController = {
  subscribeActivity?(listener: (transition: SessionActivityTransition) => void): (() => void) | undefined;
  getState(targetSessionId: string): Promise<VoiceCallLiveSessionState | null>;
  dispatch(input: VoiceTaskDispatchInput): Promise<VoiceTaskDispatchResult>;
  stopTurn(input: {
    targetSessionId: string;
    authorizationGuard: VoiceTaskAuthorizationGuard;
  }): Promise<VoiceSessionStopResult>;
  manageQueue(input: VoiceSessionQueueManageInput): Promise<VoiceSessionQueueManageResult>;
  listTasks?(input: {
    view?: VoiceTaskListView;
    query?: string;
    limit?: number;
    currentSessionId?: string;
  }): Promise<VoiceTaskListResult>;
  openTask?(input: {
    targetSessionId: string;
    authorizationGuard: VoiceTaskAuthorizationGuard;
  }): Promise<VoiceOpenTaskResult>;
};

type Dispatch = (input: Omit<VoiceTaskDispatchInput, 'delivery'>) => Promise<{ ok: boolean }>;

let dispatch: Dispatch | undefined;
let sessionController: VoiceSessionController | undefined;
let readMemory: ((botId: string) => Promise<string>) | undefined;
let readUserMemory: (() => Promise<string>) | undefined;
let readUserName: (() => string) | undefined;

/** Reverse dependency: use the canonical task queue, never create another executor. */
export function setVoiceTaskDispatch(value: Dispatch): void {
  dispatch = value;
}
/** Reverse dependency: canonical session inspection, steering, stop, and queue control. */
export function setVoiceSessionController(value: VoiceSessionController | undefined): void {
  sessionController = value;
}
export function setVoiceCallMemoryReader(value: (botId: string) => Promise<string>): void {
  readMemory = value;
}
export function setVoiceCallUserMemoryReader(value: () => Promise<string>): void {
  readUserMemory = value;
}
export function setVoiceCallUserNameReader(value: () => string): void {
  readUserName = value;
}
export async function readVoiceCallMemory(botId: string): Promise<string> {
  return (await readMemory?.(botId)) ?? '';
}
export async function readVoiceCallUserMemory(): Promise<string> {
  return (await readUserMemory?.()) ?? '';
}
export function readVoiceCallUserName(): string {
  return readUserName?.().trim() ?? '';
}
export async function dispatchVoiceTask(input: Parameters<Dispatch>[0]): Promise<boolean> {
  if (!dispatch) return false;
  return (await dispatch(input)).ok;
}
export async function dispatchVoiceTaskWithReceipt(
  input: VoiceTaskDispatchInput,
): Promise<VoiceTaskDispatchResult> {
  if (sessionController) {
    return sessionController.dispatch(input);
  }
  const ok = await dispatchVoiceTask(input);
  return { ok };
}
export async function readVoiceSessionState(
  targetSessionId: string,
): Promise<VoiceCallLiveSessionState | null> {
  if (!sessionController) return null;
  return sessionController.getState(targetSessionId);
}
export function subscribeVoiceSessionActivity(listener: (transition: SessionActivityTransition) => void): (() => void) | undefined {
  return sessionController?.subscribeActivity?.(listener);
}
export async function stopVoiceSessionTurn(input: {
  targetSessionId: string;
  authorizationGuard: VoiceTaskAuthorizationGuard;
}): Promise<VoiceSessionStopResult> {
  if (!sessionController) {
    return { ok: false, status: 'failed', reason: 'SESSION_CONTROL_UNAVAILABLE' };
  }
  return sessionController.stopTurn(input);
}
export async function manageVoiceSessionQueue(
  input: VoiceSessionQueueManageInput,
): Promise<VoiceSessionQueueManageResult> {
  if (!sessionController) {
    return {
      ok: false,
      action: input.action,
      queuedMessageId: input.queuedMessageId,
      reason: 'SESSION_CONTROL_UNAVAILABLE',
    };
  }
  return sessionController.manageQueue(input);
}
export async function listVoiceTasks(input: {
  view?: VoiceTaskListView;
  query?: string;
  limit?: number;
  currentSessionId?: string;
}): Promise<VoiceTaskListResult> {
  const view = input.view ?? 'all';
  if (!sessionController?.listTasks) {
    return {
      ok: false,
      view,
      totalMatching: 0,
      counts: { inbox: 0, working: 0, needsAttention: 0 },
      tasks: [],
      reason: 'TASK_LIST_UNAVAILABLE',
    };
  }
  return sessionController.listTasks(input);
}
export async function openVoiceTask(input: {
  targetSessionId: string;
  authorizationGuard: VoiceTaskAuthorizationGuard;
}): Promise<VoiceOpenTaskResult> {
  if (!sessionController?.openTask) {
    return {
      ok: false,
      sessionId: input.targetSessionId,
      reason: 'OPEN_TASK_UNAVAILABLE',
    };
  }
  return sessionController.openTask(input);
}
