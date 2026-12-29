import type { CreatePluginPageTask, UpdatePluginPageTask } from '@cindy/plugin-protocol';
export type { PluginImBindingView, PluginPageTaskView } from '@cindy/plugin-protocol';
import type { MessageSourcePluginRelay } from '@cindy/maker-shared/message-source';
import type { PluginMessageAttachment } from './pluginAttachments.js';
import type { BotImPluginPairingCandidate, BotImPluginStatusKind } from './botImConnection.js';
export type PluginTaskMessageRelay = MessageSourcePluginRelay;
export interface PluginTaskRoute {
  agentDeviceId?: string;
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  effort: string;
  fastMode: boolean | 'ultrafast';
  modelGroup?: string;
}
export function isPluginTaskAgentDeviceId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) && value !== 'local';
}

export interface PluginTaskSavedModelRoute {
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  modelGroup?: string | null;
  agentDeviceId?: string | null;
}

function normalizedSavedModelRoute(route: PluginTaskSavedModelRoute): string {
  const agentKind = route.agentKind === 'claude-code' ? 'cc' : route.agentKind ?? '';
  const fastMode = route.fastMode === 'ultrafast' ? 'ultrafast' : route.fastMode === true ? 'fast' : '';
  return JSON.stringify([agentKind, route.providerId ?? '', route.model ?? '', route.effort ?? '', fastMode, route.modelGroup ?? '']);
}

export function isUnchangedSavedRemotePluginTaskRoute(
  previous: PluginTaskSavedModelRoute | null | undefined,
  next: PluginTaskSavedModelRoute | null | undefined,
): boolean {
  if (!previous || !next) return false;
  if (!isPluginTaskAgentDeviceId(next.agentDeviceId) || previous.agentDeviceId !== next.agentDeviceId) return false;
  if (!previous.agentKind || !previous.providerId || !previous.model) return false;
  return normalizedSavedModelRoute(previous) === normalizedSavedModelRoute(next);
}
export const PLUGIN_TASK_PERMISSION_MODES = ['ask', 'auto', 'bypassPermissions'] as const;
export type PluginTaskPermissionMode = (typeof PLUGIN_TASK_PERMISSION_MODES)[number];
export function isPluginTaskPermissionMode(value: unknown): value is PluginTaskPermissionMode {
  return typeof value === 'string' && (PLUGIN_TASK_PERMISSION_MODES as readonly string[]).includes(value);
}
export function isPluginTaskPermissionAllowed(taskMode: unknown, configuredMode: unknown, planModeEnabled = false): boolean {
  const rank = (mode: unknown) => mode === 'plan' ? 0 : (mode === 'ask' || mode === 'default') ? 1 : mode === 'acceptEdits' ? 2 : mode === 'auto' ? 3 : mode === 'bypassPermissions' ? 4 : -1;
  const task = rank(taskMode);
  return !planModeEnabled && task >= 0 && task <= Math.max(0, rank(configuredMode));
}
export function pluginTaskCreatePermissionModes(
  showTaskPreferences: boolean | undefined,
  configuredMode: unknown,
): PluginTaskPermissionMode[] {
  const validCeiling = typeof configuredMode === 'string'
    && ((PLUGIN_TASK_PERMISSION_MODES as readonly string[]).includes(configuredMode)
      || configuredMode === 'plan' || configuredMode === 'acceptEdits');
  const ceiling = validCeiling ? configuredMode : 'ask';
  return PLUGIN_TASK_PERMISSION_MODES.filter(mode => showTaskPreferences === false || isPluginTaskPermissionAllowed(mode, ceiling));
}
export const PLUGIN_TASK_PERMISSION_EXCEEDED_REASON = 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY' as const;
export type PluginTaskErrorReason = typeof PLUGIN_TASK_PERMISSION_EXCEEDED_REASON;
export interface PluginTaskErrorDetails {
  reason?: PluginTaskErrorReason;
  requiredPermissionMode?: PluginTaskPermissionMode;
}
export function pluginTaskErrorDetails(value: unknown): PluginTaskErrorDetails {
  if (!value || typeof value !== 'object') return {};
  const record = value as { reason?: unknown; requiredPermissionMode?: unknown };
  return {
    ...(record.reason === PLUGIN_TASK_PERMISSION_EXCEEDED_REASON ? { reason: record.reason } : {}),
    ...(isPluginTaskPermissionMode(record.requiredPermissionMode) ? { requiredPermissionMode: record.requiredPermissionMode } : {}),
  };
}
export type PluginTaskRunStatus =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'reconciling';
export interface PluginTaskView {
  taskId: string;
  title: string;
  status: 'active' | 'archived' | 'deleted';
  revision: number;
  resolvedConfig: PluginTaskRoute;
  workingDir?: string;
  workspaceKind?: 'project' | 'dialogue';
  permissionMode?: string;
  planModeEnabled?: boolean;
  hidden?: boolean;
}
export interface PluginBackgroundTask {
  taskId: string;
  title: string;
  status: 'active' | 'archived';
  updatedAt: number;
  running: boolean;
}
export interface PluginTaskRun {
  runId: string;
  taskId: string;
  inputMessageId: string;
  status: PluginTaskRunStatus;
  acceptedAt: number;
  invocationId?: string;
  acceptedConfig: PluginTaskRoute;
  execution?: { instanceId: string; generation: number };
  inputClientIds?: string[];
  outputMessageId?: string;
  completedAt?: number;
  error?: string;
  usage: { status: 'unavailable'; reason: string };
  preview?: { text: string };
  followUps?: { tasks: number; until?: number };
  followUpOf?: string;
}
export const PLUGIN_TASK_FOLLOW_UP_MS = 7 * 24 * 60 * 60_000;
export const PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS = 32_768;
export interface PluginTeamPlan {
  concurrency: number | null;
  task?: string;
  items: Array<{label: string; workingDir: string; route: PluginTaskRoute; task?: string}>;
}
export const PLUGIN_TEAM_WORKER_PERMISSION_MODES = ['auto', 'bypassPermissions'] as const;
export type PluginTeamWorkerPermissionMode = (typeof PLUGIN_TEAM_WORKER_PERMISSION_MODES)[number];
export function isPluginTeamWorkerPermissionMode(value: unknown): value is PluginTeamWorkerPermissionMode {
  return value === 'auto' || value === 'bypassPermissions';
}
export const PLUGIN_TEAM_PLAN_MAX_JSON_CHARS = 1_048_576;
export const PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS = PLUGIN_TEAM_PLAN_MAX_JSON_CHARS + 65_536;
export function isPluginTeamPlanWithinBudget(plan: unknown): boolean {
  try {
    const json = JSON.stringify(plan);
    return typeof json === 'string' && json.length <= PLUGIN_TEAM_PLAN_MAX_JSON_CHARS;
  } catch { return false; }
}
export interface PluginImProjectOverride {
  route?: PluginTaskRoute;
  permissionMode?: PluginTaskPermissionMode;
  permissionGrant?: string;
}

export interface PluginImLaneRef {
  botId: string;
  routeKey: string;
}

export interface PluginImLaneView extends PluginImLaneRef {
  sessionId: string;
  title: string;
  target: 'channel' | 'canonical';
  chatType: 'direct' | 'group';
  isOwnerLane: boolean;
  revision: number;
  routeOverride?: PluginTaskRoute;
  permissionMode?: PluginTaskPermissionMode;
}

export type PluginImLaneRequest =
  | { kind: 'listBindings' }
  | { kind: 'setPairingCandidates'; candidates: BotImPluginPairingCandidate[] }
  | { kind: 'reportStatus'; botId: string; status: BotImPluginStatusKind; detail?: string }
  | (PluginImLaneRef & {
      kind: 'ensureLane';
      senderId?: string;
      chatType: 'direct' | 'group';
      title?: string;
      target?: 'channel' | 'canonical';
      routeOverride?: PluginImProjectOverride;
      permissionMode?: PluginTaskPermissionMode;
    })
  | { kind: 'listLanes'; botId: string }
  | (PluginImLaneRef & { kind: 'archiveLane' | 'resetLane'; expectedRevision: number })
  | (PluginImLaneRef & { kind: 'setLaneModel'; expectedRevision: number; route: PluginTaskRoute | 'plugin-default' });

export type PluginImLaneRequestOf<K extends PluginImLaneRequest['kind']> = Extract<PluginImLaneRequest, { kind: K }>
  | (K extends 'archiveLane' | 'resetLane' ? PluginImLaneRef & { kind: K; expectedRevision: number } : never);
export const PLUGIN_IM_CONVERSATION_LABEL_MAX_CHARS = 120;
export type PluginTaskRequest = (
  | ({ type: 'tasks-request' } & PluginImLaneRequest)
  | ({ type: 'tasks-request'; kind: 'createPage' } & CreatePluginPageTask)
  | ({ type: 'tasks-request'; kind: 'updatePage' } & UpdatePluginPageTask)
  | { type: 'tasks-request'; kind: 'capabilities' | 'models' | 'imProjects' }
  | { type: 'tasks-request'; kind: 'imProjectConfig'; imProject: string }
  | {
      type: 'tasks-request';
      kind: 'confirmImPermission';
      imProject: string;
      permissionMode: PluginTaskPermissionMode;
      conversation: { label: string; kind: 'group' | 'direct' };
    }
  | { type: 'tasks-request'; kind: 'followImProject'; taskId: string; expectedRevision: number; imProject: string; imOverride?: PluginImProjectOverride }
  | { type: 'tasks-request'; kind: 'setModel'; taskId: string; expectedRevision: number; route: PluginTaskRoute | 'plugin-default' }
  | {
      type: 'tasks-request';
      kind: 'create';
      callId?: string;
      requestKey: string;
      title?: string;
      autoTitle?: boolean;
      imProject?: string;
      imOverride?: PluginImProjectOverride;
      route?: PluginTaskRoute;
      permissionMode?: PluginTaskPermissionMode;
      isolatedWorkspace?: boolean;
      hidden?: boolean;
    }
  | { type: 'tasks-request'; kind: 'setHidden'; taskId: string; hidden: boolean }
  | { type: 'tasks-request'; kind: 'open'; taskId: string }
  | { type: 'tasks-request'; kind: 'archive'; taskId: string }
  | { type: 'tasks-request'; kind: 'list'; after?: string; limit?: number }
  | { type: 'tasks-request'; kind: 'get'; taskId: string }
  | { type: 'tasks-request'; kind: 'startTeam'; taskId: string; workerPermissionMode?: PluginTeamWorkerPermissionMode }
  | { type: 'tasks-request'; kind: 'getTeam'; taskId: string; includeArchived?: boolean }
  | { type: 'tasks-request'; kind: 'setTeamPlan'; taskId: string; plan: PluginTeamPlan }
  | { type: 'tasks-request'; kind: 'releaseWorker'; taskId: string; workerId: string; completedAt: number }
  | { type: 'tasks-request'; kind: 'requestWriteAccess'; taskId: string; mode?: 'acceptEdits' | 'auto' | 'bypassPermissions' }
  | { type: 'tasks-request'; kind: 'readMessages'; taskId: string; lane?: PluginImLaneRef; progressForRun?: string; after?: string; limit?: number }
  | {
      type: 'tasks-request';
      kind: 'send';
      taskId: string;
      lane?: PluginImLaneRef;
      requestKey: string;
      expectedRevision: number;
      text: string;
      context?: string;
      attachments?: PluginMessageAttachment[];
      contextAttachments?: PluginMessageAttachment[];
      invocationId?: string;
      relay?: PluginTaskMessageRelay;
      followUps?: true;
    }
  | { type: 'tasks-request'; kind: 'getRun'; runId: string; lane?: PluginImLaneRef }
  | { type: 'tasks-request'; kind: 'listRuns'; taskId: string; lane?: PluginImLaneRef; after?: string; limit?: number }
  | { type: 'tasks-request'; kind: 'cancel'; runId: string; lane?: PluginImLaneRef; requestKey: string }
) & { mobilePageId?: string };
export type PluginTaskResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      error: { code: string; message: string; retryable: boolean } & PluginTaskErrorDetails;
    };
