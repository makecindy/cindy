import type { CreatePluginPageTask, UpdatePluginPageTask } from '@cindy/plugin-protocol';
export type { PluginPageTaskView } from '@cindy/plugin-protocol';
import type { MessageSourcePluginRelay } from '@cindy/maker-shared/message-source';
import type { PluginMessageAttachment } from './pluginAttachments.js';
/**
 * Optional `tasks.send` relay: where the plugin says this IM message came from. Display and
 * `[消息来源]` context only; the Host still stamps the plugin as the sender, never a grant.
 */
export type PluginTaskMessageRelay = MessageSourcePluginRelay;
/** Ordinary Session API. Task data stays on the plugin host; execution may be remote. */
export interface PluginTaskRoute {
  /** Omitted = plugin host; a paired computer or share:<id> selects remote Agent execution. */
  agentDeviceId?: string;
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  effort: string;
  fastMode: boolean | 'ultrafast';
  /** Optional smart route id; concrete fields above always remain populated as fallback for legacy callers. */
  modelGroup?: string;
}
/** Same location vocabulary as an explicit route: a paired computer id or share:<id>; never 'local'. */
export function isPluginTaskAgentDeviceId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) && value !== 'local';
}

/** The saved model fields that decide what runs where; every other field is a preference. */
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
  // Empty effort means the remote catalog default, exactly like an explicit route with ''.
  return JSON.stringify([agentKind, route.providerId ?? '', route.model ?? '', route.effort ?? '', fastMode, route.modelGroup ?? '']);
}

/**
 * A process that cannot revalidate a remote catalog may still keep an already-saved route:
 * the same computer and the same complete model choice, with only other preferences edited.
 * Anything that changes where or what runs is a new remote choice and fails closed.
 */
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
  /** Independent Plan Mode; the stored permission remains available after it ends. */
  planModeEnabled?: boolean;
  /**
   * Background task: omitted from the task list, search, notifications and Agent Island.
   * Only plugins declaring `agent.hiddenTasks` can set it; the user can still open or
   * reveal it from the plugin detail page. The task service always returns a boolean;
   * the field is optional only for Host-internal readers that predate it.
   */
  hidden?: boolean;
}
/** Plugin detail page「后台任务」row (Desktop-only IPC; never sent to the plugin sandbox). */
export interface PluginBackgroundTask {
  taskId: string;
  title: string;
  status: 'active' | 'archived';
  /** Last activity, unix ms. */
  updatedAt: number;
  /** A turn is running in this Desktop process. */
  running: boolean;
}
export interface PluginTaskRun {
  runId: string;
  taskId: string;
  inputMessageId: string;
  status: PluginTaskRunStatus;
  acceptedAt: number;
  /** Opaque Host invocation correlation; never a permission grant. */
  invocationId?: string;
  acceptedConfig: PluginTaskRoute;
  execution?: { instanceId: string; generation: number };
  /** Host-observed retry input aliases; never supplied by the plugin. */
  inputClientIds?: string[];
  outputMessageId?: string;
  completedAt?: number;
  error?: string;
  usage: { status: 'unavailable'; reason: string };
  /**
   * getRun only (capabilities().runPreview): the assistant text block currently streaming in this
   * run's live execution. Partial, may reset after a tool call, never the final output; never stored.
   */
  preview?: { text: string };
  /**
   * capabilities().followUps: present when `send` asked for follow-ups (and on every follow-up run).
   * `tasks` counts the tasks this run's turn opened with `send_to_session`; when one of them sends
   * word back, that turn in this task is a follow-up run until `until` (unix ms).
   */
  followUps?: { tasks: number; until?: number };
  /**
   * A follow-up run: a task that run `followUpOf` opened sent word back into this task. The Host
   * started it, not the plugin: the turn's answer belongs where that run's request came from.
   * `NO_REPLY` as the whole answer means nothing is to be delivered.
   */
  followUpOf?: string;
}
/** How long tasks a run opened can still send word back as follow-up runs. */
export const PLUGIN_TASK_FOLLOW_UP_MS = 7 * 24 * 60 * 60_000;
/** UTF-16 chars kept from the start of a streaming preview. */
export const PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS = 32_768;
export interface PluginTeamPlan {
  concurrency: number | null;
  /** Plugin-authored scope, authenticated by Host registration; never user-authored intent. */
  task?: string;
  items: Array<{label: string; workingDir: string; route: PluginTaskRoute; task?: string}>;
}
/**
 * Worker permission a plugin may set for its own team in startTeam. It applies to that team only
 * and never rewrites the user's global Worker preference; Full access needs a Full access coordinator.
 */
export const PLUGIN_TEAM_WORKER_PERMISSION_MODES = ['auto', 'bypassPermissions'] as const;
export type PluginTeamWorkerPermissionMode = (typeof PLUGIN_TEAM_WORKER_PERMISSION_MODES)[number];
export function isPluginTeamWorkerPermissionMode(value: unknown): value is PluginTeamWorkerPermissionMode {
  return value === 'auto' || value === 'bypassPermissions';
}
/** UTF-16 JSON characters, including escaping; reject rather than truncate scope. */
export const PLUGIN_TEAM_PLAN_MAX_JSON_CHARS = 1_048_576;
export const PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS = PLUGIN_TEAM_PLAN_MAX_JSON_CHARS + 65_536;
export function isPluginTeamPlanWithinBudget(plan: unknown): boolean {
  try {
    const json = JSON.stringify(plan);
    return typeof json === 'string' && json.length <= PLUGIN_TEAM_PLAN_MAX_JSON_CHARS;
  } catch { return false; }
}
/**
 * A plugin's own setting for one IM conversation, on top of the shared IM project settings
 * (capabilities().imProjectOverrides). Omitted fields follow the project. The directory always
 * follows the project; a permission looser than the project's needs a Host confirmation grant.
 */
export interface PluginImProjectOverride {
  route?: PluginTaskRoute;
  permissionMode?: PluginTaskPermissionMode;
  /** Opaque id returned by confirmImPermission; only meaningful for this plugin and project. */
  permissionGrant?: string;
}
/** Display label the plugin shows in Cindy's confirmation; never an identity or a grant. */
export const PLUGIN_IM_CONVERSATION_LABEL_MAX_CHARS = 120;
export type PluginTaskRequest = (
  | ({ type: 'tasks-request'; kind: 'createPage' } & CreatePluginPageTask)
  | ({ type: 'tasks-request'; kind: 'updatePage' } & UpdatePluginPageTask)
  | { type: 'tasks-request'; kind: 'capabilities' | 'models' | 'imProjects' }
  /** Current shared settings of one project, i.e. what "follow IM" resolves to now. */
  | { type: 'tasks-request'; kind: 'imProjectConfig'; imProject: string }
  /** Cindy's own dialog; a plugin page cannot draw or click it. Required only to loosen. */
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
      /** Optional active tool-call context; Host resolves its task and checks plugin ownership. */
      callId?: string;
      requestKey: string;
      title?: string;
      /** Opt in to Host naming after the first accepted message; omit title. */
      autoTitle?: boolean;
      /** Shared IM project: chat or a directory returned by imProjects. Requires agent.targets. */
      imProject?: string;
      /** Only with imProject; this conversation's own model and permission. */
      imOverride?: PluginImProjectOverride;
      route?: PluginTaskRoute;
      /** New task only; the plugin's Host card ceiling applies only when enabled. */
      permissionMode?: PluginTaskPermissionMode;
      isolatedWorkspace?: boolean;
      /** Requires `agent.hiddenTasks`; creates the task as a background task. */
      hidden?: boolean;
    }
  | { type: 'tasks-request'; kind: 'setHidden'; taskId: string; hidden: boolean }
  /** Archive this plugin's own idle task; the user can unarchive it from the task list or plugin page. */
  | { type: 'tasks-request'; kind: 'archive'; taskId: string }
  | { type: 'tasks-request'; kind: 'list'; after?: string; limit?: number }
  | { type: 'tasks-request'; kind: 'get'; taskId: string }
  | { type: 'tasks-request'; kind: 'startTeam'; taskId: string; workerPermissionMode?: PluginTeamWorkerPermissionMode }
  | { type: 'tasks-request'; kind: 'getTeam'; taskId: string }
  | { type: 'tasks-request'; kind: 'setTeamPlan'; taskId: string; plan: PluginTeamPlan }
  | { type: 'tasks-request'; kind: 'releaseWorker'; taskId: string; workerId: string; completedAt: number }
  | { type: 'tasks-request'; kind: 'requestWriteAccess'; taskId: string; mode?: 'acceptEdits' | 'auto' | 'bypassPermissions' }
  | { type: 'tasks-request'; kind: 'readMessages'; taskId: string; progressForRun?: string; after?: string; limit?: number }
  | {
      type: 'tasks-request';
      kind: 'send';
      taskId: string;
      requestKey: string;
      expectedRevision: number;
      text: string;
      /** Supplementary material, collapsed in the conversation but sent to the Agent. */
      context?: string;
      /** The message's own images, audio/video or files; shown with it. `text` may be '' when present. */
      attachments?: PluginMessageAttachment[];
      /** Model-only references (for example group history); never shown or saved with the message. */
      contextAttachments?: PluginMessageAttachment[];
      /** Optional Host-issued parent invocation; correlation only, not execution authority. */
      invocationId?: string;
      /** Optional IM relay context (capabilities().messageRelay); rendered as an IM card. */
      relay?: PluginTaskMessageRelay;
      /**
       * capabilities().followUps: word sent back by tasks this turn opens becomes follow-up runs of
       * this task, whose answers the plugin delivers where this message came from. Only `true`.
       */
      followUps?: true;
    }
  | { type: 'tasks-request'; kind: 'getRun'; runId: string }
  | { type: 'tasks-request'; kind: 'listRuns'; taskId: string; after?: string; limit?: number }
  | { type: 'tasks-request'; kind: 'cancel'; runId: string; requestKey: string }
) & { /** Opaque page origin; never a permission grant. */ mobilePageId?: string };
export type PluginTaskResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      error: { code: string; message: string; retryable: boolean };
    };
