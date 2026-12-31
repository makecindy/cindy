import { attachmentSummary, type AttachmentSummary } from './teammateAttachmentRefs.js';
import type { DirectGroupAttachmentBinding } from './chatServerGroupAttachmentsCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { ToolCallAuthorizer } from '@cindy/mcps';
import { isTeammateManagementWriteAction } from '@cindy/mcps/teammate-management';
import { DB_RPC_CANCELLED, DB_TRANSPORT_NOT_SENT, isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { sanitizeQueuedMessageForPersistence } from '../../shared/agentInputQueue.js';
import { DEFAULT_LOCALE, modernLocaleOf, type SupportedLocale } from '../../shared/locale.js';
import type { DispatchReceiptStatus } from './dispatchReceipt.js';

type Call = Parameters<ToolCallAuthorizer>[0];
type Decision = Awaited<ReturnType<ToolCallAuthorizer>>;

export const TASK_ACTION_TOOLS: ReadonlySet<string> = new Set([
  'create_teammate',
  'delete_teammate',
  'move_teammate_home',
  'set_teammate_project',
  'configure_teammate_imessage_group',
  'remove_teammate_personal_skill',
  'send_to_session',
  'steer_session',
  'stop_session_turn',
  'control_session',
  'set_session_runtime',
  'set_session_context_window',
  'set_session_tool_catalog',
  'set_app_default_model',
  'update_app_settings',
  'import_theme_package',
  'set_model_configuration',
  'configure_model_provider',
  'set_provider_share_member_status',
  'set_provider_share_model_access',
  'configure_provider_group',
  'configure_provider_policy',
  'manage_custom_routes',
  'configure_model_connection',
  'manage_media_guide',
  'reset_app_settings',
  'update_session_queued_message',
  'cancel_session_queued_message',
  'steer_session_queued_message',
  'move_session_queued_message',
  'hold_session_queued_message',
  'release_session_queue_hold',
  'archive_sessions',
  'unarchive_sessions',
  'complete_sessions',
  'open_session',
  'pin_sessions',
  'unpin_sessions',
  'snooze_sessions',
  'delete_session',
  'fork_session',
  'rewind_session',
  'export_session',
  'import_session',
  'rename_sessions',
  'move_session',
  'hibernate_task_worktree',
  'manage_session_prs',
  'create_shared_task_invitation',
  'request_remote_control',
  'start_ai_virtual_display',
  'stop_ai_virtual_display',
  'move_window_to_ai_virtual_display',
  'wake_machine',
  'send_group_message',
  'reply_group_thread',
  'set_group_reaction',
  'set_group_avatar',
]);

export function isProjectAccessAction(tool: string | undefined, args: unknown): boolean {
  if (tool === 'create_project') return true;
  if (tool !== 'update_project_info') return false;
  const input = args as { field?: unknown; value?: unknown } | null;
  if (!input || input.field !== 'profile') return false;
  return !!input.value && typeof input.value === 'object' && 'directories' in input.value;
}

export const ORCA_TASK_ACTION_TOOLS: ReadonlySet<string> = new Set([
  'start_team',
  'create_worker',
  'create_workers',
  'switch_focus',
  'send_to_worker',
  'interrupt_worker',
  'update_queued_message',
  'cancel_queued_message',
  'merge_queued_messages',
  'steer_queued_message',
  'move_queued_message',
  'hold_queued_message',
  'release_queue_hold',
  'idle_worker',
  'end_team',
  'archive_worker',
  'set_worker_runtime',
]);

export interface TaskActionDispatchReceipt {
  targetSessionId: string;
  status?: DispatchReceiptStatus;
  receiptRoute?: true;
}

export interface TaskActionScope {
  getUiLocale?(): SupportedLocale;
  key: string;
  ownerInput: boolean;
  delegated: boolean;
  deniedReason?: string;
  dispatchReceipt?: TaskActionDispatchReceipt;
  assertCurrent(): Promise<void>;
  assertCurrentSync?(): void;
  assertDeliveryCurrent?(): Promise<void>;
  rewindBoundary?<T>(sessionId: string, clientId: string, phase: 'stop' | 'native-close', operation: () => T | Promise<T>): Promise<T>;
  rewindTarget?: { sessionId: string; clientId: string };
  startRewind?(): void;
  finishRewind?(): void;
}

interface ActionContext {
  sessionId?: string;
  caller?: Extract<NonNullable<Call['caller']>, { kind: 'plugin' }>;
  tool: string;
  fingerprint: string;
  assertCurrent(): Promise<void>;
  assertCurrentSync?(): void;
  assertDeliveryCurrent(): Promise<void>;
  rewindBoundary?: TaskActionScope['rewindBoundary'];
  rewindTarget?: TaskActionScope['rewindTarget'];
  dispatchReceipt?: TaskActionDispatchReceipt;
}
const actionContext = new AsyncLocalStorage<ActionContext>();
export function taskActionCallerKey(): string | undefined {
  const current = actionContext.getStore();
  return current?.caller ? `plugin:${current.caller.pluginId}`
    : current?.sessionId ? `task:${current.sessionId}` : undefined;
}
export const TASK_ACTION_INPUT_GUARD = Symbol('task-action-input-guard');
export const LOCAL_TASK_ACTION_DELIVERY_BASELINE = Symbol('local-task-action-delivery-baseline');
export const LOCAL_TASK_ACTION_INPUT_AUTH = Symbol('local-task-action-input-auth');
const TASK_ACTION_RAW_DELIVERY_GUARD = Symbol('task-action-raw-delivery-guard');

export interface LocalTaskActionDeliveryBaseline {
  readonly senderSessionId: string;
  readonly senderClearedAt: number | null;
  readonly senderClearBoundaryMs: number | null;
  readonly senderBotId?: string;
  readonly orcaTeam?: {
    readonly teamId: string;
    readonly workerSessionId: string;
  };
}

export interface PersistedLocalTaskActionAuth extends LocalTaskActionDeliveryBaseline {
  readonly textDigest: string;
}

type TaskActionDeliveryCallbacks = {
  onSettled?: () => Promise<void>;
  onRecordedDispatchRejected?: () => void;
  [LOCAL_TASK_ACTION_DELIVERY_BASELINE]?: LocalTaskActionDeliveryBaseline;
};
export type TaskActionDeliveryGuard = (() => Promise<void>) & TaskActionDeliveryCallbacks & {
  assertSenderCurrent?: () => void;
};
type BoundLocalTaskActionAuth = {
  readonly target: string;
  readonly clientId: string;
  readonly auth: PersistedLocalTaskActionAuth;
};
type GuardedInput = AgentInputQueuedMessage & {
  [TASK_ACTION_INPUT_GUARD]?: ((target: string, item: AgentInputQueuedMessage) => Promise<void>) & TaskActionDeliveryCallbacks & {
    [TASK_ACTION_RAW_DELIVERY_GUARD]?: TaskActionDeliveryGuard;
  };
  [LOCAL_TASK_ACTION_INPUT_AUTH]?: BoundLocalTaskActionAuth;
};

export function tagLocalTaskActionDeliveryGuard<T extends TaskActionDeliveryGuard>(
  guard: T,
  baseline: LocalTaskActionDeliveryBaseline,
): T {
  const normalized: LocalTaskActionDeliveryBaseline = {
    senderSessionId: baseline.senderSessionId,
    senderClearedAt: baseline.senderClearedAt,
    senderClearBoundaryMs: baseline.senderClearBoundaryMs,
    ...(baseline.senderBotId ? { senderBotId: baseline.senderBotId } : {}),
    ...(baseline.orcaTeam
      ? {
          orcaTeam: {
            teamId: baseline.orcaTeam.teamId,
            workerSessionId: baseline.orcaTeam.workerSessionId,
          },
        }
      : {}),
  };
  guard[LOCAL_TASK_ACTION_DELIVERY_BASELINE] = normalized;
  return guard;
}

export function copyLocalTaskActionDeliveryBaseline<T extends TaskActionDeliveryGuard>(
  target: T,
  source: TaskActionDeliveryGuard | undefined,
): T {
  const baseline = source?.[LOCAL_TASK_ACTION_DELIVERY_BASELINE];
  if (baseline) tagLocalTaskActionDeliveryGuard(target, baseline);
  return target;
}

export function copyTaskActionDeliveryCallbacks<T extends TaskActionDeliveryGuard>(
  target: T,
  source: TaskActionDeliveryGuard | undefined,
): T {
  if (source?.onSettled) target.onSettled = source.onSettled;
  if (source?.onRecordedDispatchRejected) target.onRecordedDispatchRejected = source.onRecordedDispatchRejected;
  return target;
}

export function preserveLocalTaskActionDeliveryGuard<T extends TaskActionDeliveryGuard>(
  target: T,
  source: TaskActionDeliveryGuard | undefined,
): T {
  return copyTaskActionDeliveryCallbacks(copyLocalTaskActionDeliveryBaseline(target, source), source);
}

export function clearLocalTaskActionInputAuth(item: AgentInputQueuedMessage): void {
  Reflect.deleteProperty(item, LOCAL_TASK_ACTION_INPUT_AUTH);
}

function digestFileSummary(
  files: AgentInputQueuedMessage['files'] | AgentInputQueuedMessage['contextFiles'],
) {
  return files?.map((file) => [
    file.id,
    file.name,
    file.path,
    file.ext,
    file.size,
    file.category,
    file.mimeType,
    file.url ?? null,
  ]) ?? null;
}

type LocalTaskActionDigestFormat = 'current' | 'legacy-group-reply-flag-slot';

function digestOriginSummary(
  origin: AgentInputQueuedMessage['origin'],
  format: LocalTaskActionDigestFormat,
) {
  if (!origin) return null;
  if (origin.kind === 'session') {
    if (format === 'legacy-group-reply-flag-slot') {
      return [
        'session',
        origin.senderSessionId,
        origin.senderBotId ?? null,
        origin.displayText ?? null,
        origin.groupThread ?? null,
        origin.groupRequest ?? null,
        origin.groupReplyUnavailable === true ? true : null,
        origin.pluginReply ?? null,
        ...(origin.dispatchReceipt ? [['dispatch-receipt', origin.dispatchReceipt.status ?? null]] : []),
      ];
    }
    return [
      'session',
      origin.senderSessionId,
      origin.senderBotId ?? null,
      origin.displayText ?? null,
      origin.groupThread ?? null,
      origin.groupRequest ?? null,
      origin.pluginReply ?? null,
      ...(origin.dispatchReceipt ? [['dispatch-receipt', origin.dispatchReceipt.status ?? null]] : []),
      ...(origin.groupReplyUnavailable === true ? [['group-reply-unavailable']] : []),
    ];
  }
  if (origin.kind === 'orca') {
    return [
      'orca',
      origin.senderLabel,
      origin.senderSessionId ?? null,
    ];
  }
  return ['scheduler', origin.scheduleId, origin.runId ?? null];
}

function hasUnpersistableChatImagePayload(item: AgentInputQueuedMessage): boolean {
  return (item.chatMessage?.images ?? []).some(
    (image) => !!image && typeof image === 'object' && 'base64' in image,
  );
}

function digestChatMessageSummary(chatMessage: AgentInputQueuedMessage['chatMessage']) {
  if (!chatMessage) return null;
  return [
    chatMessage.clientId,
    chatMessage.role,
    chatMessage.content,
    chatMessage.images?.filter((image) => !('base64' in image)) ?? null,
    chatMessage.files ?? null,
    chatMessage.quotesEncoded ?? null,
    chatMessage.agentReferences ?? null,
    chatMessage.pastedTextRanges ?? null,
    chatMessage.slashCommandRanges ?? null,
  ];
}

export function localTaskActionAuthDigest(
  targetSessionId: string,
  item: AgentInputQueuedMessage,
  baseline: LocalTaskActionDeliveryBaseline,
): string {
  return digestLocalTaskAction(targetSessionId, sanitizeQueuedMessageForPersistence(item), baseline, 'current');
}

function digestLocalTaskAction(
  targetSessionId: string,
  stable: AgentInputQueuedMessage,
  baseline: LocalTaskActionDeliveryBaseline,
  format: LocalTaskActionDigestFormat,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        targetSessionId,
        stable.clientId,
        stable.text,
        [
          baseline.senderSessionId,
          baseline.senderClearedAt,
          baseline.senderClearBoundaryMs,
          baseline.senderBotId ?? null,
          baseline.orcaTeam ? [baseline.orcaTeam.teamId, baseline.orcaTeam.workerSessionId] : null,
        ],
        stable.persistedContent,
        stable.sessionRefs ?? null,
        stable.sessionRefDevices ?? null,
        stable.mentions ?? null,
        stable.agentReferences ?? null,
        digestChatMessageSummary(stable.chatMessage),
        digestOriginSummary(stable.origin, format),
        digestFileSummary(stable.files),
        digestFileSummary(stable.contextFiles),
        stable.autoReviewUserText ?? null,
        stable.silent === true,
        stable.toolsDisabled === true,
        stable.feishuCardReply ?? null,
        stable.feishuGuestScope ?? null,
        stable.sharedTaskAuthor ?? null,
      ]),
    )
    .digest('hex');
}

function isNonEmptyBoundedString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function isNullableNonNegativeFiniteNumber(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

const LOCAL_TASK_ACTION_AUTH_KEYS: ReadonlySet<string> = new Set([
  'senderSessionId',
  'senderClearedAt',
  'senderClearBoundaryMs',
  'senderBotId',
  'orcaTeam',
  'textDigest',
]);

export function isPersistedLocalTaskActionAuth(value: unknown): value is PersistedLocalTaskActionAuth {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!LOCAL_TASK_ACTION_AUTH_KEYS.has(key)) return false;
  }
  if (!isNonEmptyBoundedString(record.senderSessionId) || record.senderSessionId.includes('::')) {
    return false;
  }
  if (!isNullableNonNegativeFiniteNumber(record.senderClearedAt)) return false;
  if (!isNullableNonNegativeFiniteNumber(record.senderClearBoundaryMs)) return false;
  if (record.senderBotId !== undefined && !isNonEmptyBoundedString(record.senderBotId)) {
    return false;
  }
  if (record.orcaTeam !== undefined) {
    if (!record.orcaTeam || typeof record.orcaTeam !== 'object' || Array.isArray(record.orcaTeam)) {
      return false;
    }
    const team = record.orcaTeam as Record<string, unknown>;
    const teamKeys = Object.keys(team);
    if (
      teamKeys.length !== 2
      || !isNonEmptyBoundedString(team.teamId)
      || !isNonEmptyBoundedString(team.workerSessionId)
    ) {
      return false;
    }
  }
  return typeof record.textDigest === 'string' && /^[a-f0-9]{64}$/.test(record.textDigest);
}

export function isLocalTaskActionRestorableItem(item: AgentInputQueuedMessage): boolean {
  return item.taskActionRequiresAuthorization === true
    && !item.clientId.startsWith('remote-task-action:')
    && !item.sourcePlugin
    && !item.botTaskCoordination
    && !(item.origin?.kind === 'session' && item.origin.senderSessionId.includes('::'))
    && !(item.origin?.kind === 'orca' && item.origin.senderSessionId?.includes('::'));
}

function isPersistableLocalTaskActionItem(item: AgentInputQueuedMessage): boolean {
  return isLocalTaskActionRestorableItem(item) && !hasUnpersistableChatImagePayload(item);
}

export function restoreLocalTaskActionAuth(
  target: string,
  item: AgentInputQueuedMessage,
  auth: unknown,
): PersistedLocalTaskActionAuth | undefined {
  if (!isPersistedLocalTaskActionAuth(auth) || !isLocalTaskActionRestorableItem(item)) return undefined;
  const stable = sanitizeQueuedMessageForPersistence(item);
  const textDigest = digestLocalTaskAction(target, stable, auth, 'current');
  if (auth.textDigest === textDigest) return auth;
  const { origin } = stable;
  if (
    origin?.kind !== 'session'
    || auth.textDigest !== digestLocalTaskAction(target, stable, auth, 'legacy-group-reply-flag-slot')
  ) return undefined;
  return { ...auth, textDigest };
}

export function readPersistedLocalTaskActionAuth(
  target: string,
  item: AgentInputQueuedMessage,
): PersistedLocalTaskActionAuth | undefined {
  const bound = (item as GuardedInput)[LOCAL_TASK_ACTION_INPUT_AUTH];
  if (!bound || !isPersistableLocalTaskActionItem(item)) return undefined;
  if (
    bound.target !== target
    || bound.clientId !== item.clientId
    || bound.auth.textDigest !== localTaskActionAuthDigest(target, item, bound.auth)
  ) {
    return undefined;
  }
  return bound.auth;
}

const denied = (errorCode = 'TASK_ACTION_AUTHORIZATION_REQUIRED', reason?: string): Decision => ({
  ok: false,
  errorCode,
  message:
    'The host could not admit this action for the current turn. Prepare the target, action and content for the owner instead of retrying.'
    + (reason ? ` Reason: ${reason}` : ''),
});


export const HELPER_AUTOMATION_ACTION_TOOLS: ReadonlySet<string> = new Set([
  'schedule_set_pre_run_hook',
  'set_teammate_capability', 'set_bot_capability',
]);

export const SCHEDULER_TASK_ACTION_TOOLS: ReadonlySet<string> = new Set([
  'schedule_create', 'schedule_update', 'schedule_delete', 'schedule_run_now',
  'schedule_pause', 'schedule_resume', 'schedule_set_pre_run_hook',
  'schedule_webhook_release', 'schedule_webhook_restore',
]);

export interface TaskActionConfirmation {
  server: string;
}

export function taskActionFingerprint(call: Pick<Call, 'tool' | 'args'>): string {
  return createHash('sha256')
    .update(JSON.stringify([call.tool, call.args]))
    .digest('hex');
}

const confirmationAttachments = new WeakMap<object, AttachmentSummary>();
const directAttachmentContext = new AsyncLocalStorage<DirectGroupAttachmentBinding>();
const pendingDirectAttachmentBindings = new WeakMap<
  object,
  {
    fingerprint: string;
    binding?: DirectGroupAttachmentBinding;
    assertCurrent?: () => void | Promise<void>;
  }
>();

export function getConfirmationAttachments(input: unknown) {
  return input && typeof input === 'object' ? confirmationAttachments.get(input) : undefined;
}

export function getConfirmedDirectAttachmentBinding(): DirectGroupAttachmentBinding | undefined {
  return directAttachmentContext.getStore();
}

export function hasGroupAttachments(call: Call): boolean {
  if (call.tool !== 'send_group_message' && call.tool !== 'reply_group_thread') return false;
  const refs = (call.args as Record<string, unknown>)?.attachment_refs;
  return refs !== undefined && (!Array.isArray(refs) || refs.length > 0);
}

export function hasDirectGroupAttachments(call: Call): boolean {
  if (call.tool !== 'send_group_message' && call.tool !== 'reply_group_thread') return false;
  const items = (call.args as Record<string, unknown>)?.attachments;
  return items !== undefined && (!Array.isArray(items) || items.length > 0);
}

export type DirectGroupAttachmentSummarizer = (
  sessionId: string,
  thread: boolean,
  args: Record<string, unknown>,
) => Promise<
  | {
      ok: true;
      summary: AttachmentSummary;
      binding?: DirectGroupAttachmentBinding;
      assertCurrent?: () => void | Promise<void>;
    }
  | { ok: false; errorCode: string; message?: string }
>;

type TaskActionCapture = TaskActionScope | null
  | { rejected: Extract<Decision, { ok: false }> }
  | { scheduledAttachment: TaskActionScope; fingerprint: string };

export function createTaskActionAuthorizer(deps: {
  capture(call: Call): Promise<TaskActionCapture>;
  confirm(sessionId: string, tool: string, args: unknown): Promise<boolean>;
  summarizeDirectGroupAttachments?: DirectGroupAttachmentSummarizer;
}): ToolCallAuthorizer {
  return async (call) => {
    const protectedAction =
      call.server === 'cindy_helper'
        ? TASK_ACTION_TOOLS.has(call.tool) ||
          isProjectAccessAction(call.tool, call.args) ||
          isTeammateManagementWriteAction(call.tool, call.args) ||
          HELPER_AUTOMATION_ACTION_TOOLS.has(call.tool) ||
          (call.tool === 'teammate_workspace_migration' &&
            !['preview', 'status'].includes(String((call.args as Record<string, unknown>)?.action)))
        : call.server === 'cindy_scheduler'
          ? SCHEDULER_TASK_ACTION_TOOLS.has(call.tool)
          : call.server === 'cindy_orca' && ORCA_TASK_ACTION_TOOLS.has(call.tool);
    if (
      !protectedAction ||
      (call.tool === 'manage_session_prs' &&
        (call.args as Record<string, unknown>)?.action === 'list') ||
      (call.tool === 'manage_media_guide' &&
        ['get', 'validate'].includes(
          String(
            ((call.args as Record<string, unknown>)?.change as Record<string, unknown>)?.action,
          ),
        )) ||
      ((call.tool === 'configure_provider_group' || call.tool === 'configure_provider_policy' || call.tool === 'manage_custom_routes') &&
        (call.tool === 'configure_provider_group' ? ['get', 'candidates'] : call.tool === 'manage_custom_routes' ? ['list', 'get'] : ['get']).includes(
          String(((call.args as Record<string, unknown>)?.change as Record<string, unknown>)?.action),
        ))
    )
      return { ok: true };
    const captured = await deps.capture(call);
    if (captured && 'rejected' in captured) return captured.rejected;
    const scheduled = captured && 'scheduledAttachment' in captured;
    const scope = scheduled ? captured.scheduledAttachment : captured;
    const refAttached = hasGroupAttachments(call);
    const directAttached = !refAttached && hasDirectGroupAttachments(call);
    if (!scope && !refAttached && !directAttached) return { ok: true };
    if (!call.sessionId) return denied();
    const fingerprint = taskActionFingerprint(call);
    if (scheduled && ((!refAttached && !directAttached) || captured.fingerprint !== fingerprint)) {
      return denied('TASK_ACTION_AUTHORIZATION_EXPIRED');
    }
    if (refAttached) {
      if (!scheduled && scope && !scope.delegated && !scope.ownerInput) return denied(undefined, scope.deniedReason);
      const input = structuredClone(call.args) as Record<string, unknown>;
      const result = await attachmentSummary(call.sessionId, call.tool === 'reply_group_thread', input);
      if (!result.ok) return denied(result.errorCode);
      if (scheduled) {
        const admission = await admitTaskAction(call, captured.scheduledAttachment, fingerprint);
        if (!admission.ok) return admission;
        if (taskActionFingerprint(call) !== fingerprint) return denied('TASK_ACTION_AUTHORIZATION_EXPIRED');
      }
      confirmationAttachments.set(input, result.summary);
      if (!(await deps.confirm(call.sessionId, call.tool, input))) return denied('USER_CANCELLED');
      if (taskActionFingerprint(call) !== fingerprint) return denied();
    } else if (directAttached) {
      if (!scheduled && scope && !scope.delegated && !scope.ownerInput) return denied(undefined, scope.deniedReason);
      if (!deps.summarizeDirectGroupAttachments) return denied('ATTACHMENT_UNAVAILABLE');
      const input = structuredClone(call.args) as Record<string, unknown>;
      const result = await deps.summarizeDirectGroupAttachments(
        call.sessionId,
        call.tool === 'reply_group_thread',
        input,
      );
      if (!result.ok) return denied(result.errorCode, result.message);
      if (scheduled) {
        const admission = await admitTaskAction(call, captured.scheduledAttachment, fingerprint);
        if (!admission.ok) return admission;
        if (taskActionFingerprint(call) !== fingerprint) return denied('TASK_ACTION_AUTHORIZATION_EXPIRED');
      }
      confirmationAttachments.set(input, result.summary);
      if (!(await deps.confirm(call.sessionId, call.tool, input))) return denied('USER_CANCELLED');
      if (taskActionFingerprint(call) !== fingerprint) return denied();
      if (result.assertCurrent) {
        try {
          await result.assertCurrent();
        } catch {
          return denied('TASK_ACTION_AUTHORIZATION_EXPIRED');
        }
      }
      if (result.binding || result.assertCurrent) {
        pendingDirectAttachmentBindings.set(call, {
          fingerprint,
          ...(result.binding ? { binding: result.binding } : {}),
          ...(result.assertCurrent ? { assertCurrent: result.assertCurrent } : {}),
        });
      }
    } else if (scope && !scope.delegated) {
      if (!scope.ownerInput) return denied(undefined, scope.deniedReason);
      if (!(await deps.confirm(call.sessionId, call.tool, structuredClone(call.args))))
        return denied('USER_CANCELLED');
    }
    if (scope) return admitTaskAction(call, scope, fingerprint);
    if (directAttached && pendingDirectAttachmentBindings.has(call)) {
      let consumed = false;
      return {
        ok: true,
        async run<T>(operation: () => Promise<T>): Promise<T> {
          if (consumed || fingerprint !== taskActionFingerprint(call))
            throw new TaskActionAuthorizationError();
          consumed = true;
          const pending = pendingDirectAttachmentBindings.get(call);
          pendingDirectAttachmentBindings.delete(call);
          if (!pending || pending.fingerprint !== fingerprint) throw new TaskActionAuthorizationError();
          if (pending.assertCurrent) {
            try {
              await pending.assertCurrent();
            } catch {
              throw new TaskActionAuthorizationError();
            }
          }
          return pending.binding
            ? directAttachmentContext.run(pending.binding, operation)
            : operation();
        },
      };
    }
    return { ok: true };
  };
}

export async function admitTaskAction(
  call: Call,
  scope: TaskActionScope,
  fingerprint = taskActionFingerprint(call),
): Promise<Decision> {
  if (!call.sessionId) return denied();
  try {
    await scope.assertCurrent();
  } catch (error) {
    if (error instanceof Error && error.message === 'HOST_NOT_READY') {
      return { ok: false, errorCode: 'HOST_NOT_READY', message: 'The host is not ready to check this action yet.' };
    }
    if (error instanceof TaskActionAuthorizationError && error.reason)
      return { ok: false, errorCode: error.code, message: error.reason };
    if (isDbTransportOutcomeUnknown(error) || (typeof error === 'object' && error !== null &&
      'code' in error && (error.code === DB_RPC_CANCELLED || error.code === DB_TRANSPORT_NOT_SENT))) {
      const locale = modernLocaleOf(scope.getUiLocale?.() ?? DEFAULT_LOCALE);
      const hints: Partial<Record<SupportedLocale, string>> = {
        'zh-CN': '本次操作未执行。宿主暂时无法校验权限。宿主恢复后，请在新回合根据当时的任务要求和权限重新校验。',
        'zh-TW': '本次操作未執行。宿主暫時無法校驗權限。宿主恢復後，請在新回合根據當時的任務要求和權限重新校驗。',
      };
      return {
        ok: false,
        errorCode: 'HOST_NOT_READY',
        message: hints[locale] ?? 'This action was not executed. The host cannot check its authorization right now. Once the host recovers, recheck in a new turn against the current task instructions and permissions.',
      };
    }
    if (call.server === 'cindy_orca' && call.tool === 'send_to_worker') {
      const locale = modernLocaleOf(scope.getUiLocale?.() ?? DEFAULT_LOCALE);
      const hints: Partial<Record<SupportedLocale, string>> = {
        'zh-CN': '这条消息未发送。请在新回合根据当时的任务要求和权限判断是否仍应发送。',
        'zh-TW': '這則訊息未送出。請在新回合根據當時的任務要求和權限，判斷是否仍應送出。',
      };
      return {
        ok: false,
        errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
        message: hints[locale] ?? 'This message was not sent. In a new turn, use the current task instructions and permissions to decide whether to send it.',
      };
    }
    return denied('TASK_ACTION_AUTHORIZATION_EXPIRED');
  }
  let consumed = false;
  return {
    ok: true,
    async run<T>(operation: () => Promise<T>): Promise<T> {
      if (consumed || fingerprint !== taskActionFingerprint(call))
        throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      consumed = true;
      try {
        scope.startRewind?.();
        await scope.assertCurrent();
        const pendingDirect = pendingDirectAttachmentBindings.get(call);
        if (pendingDirect) {
          pendingDirectAttachmentBindings.delete(call);
          if (pendingDirect.fingerprint !== fingerprint) throw new TaskActionAuthorizationError();
          if (pendingDirect.assertCurrent) {
            try {
              await pendingDirect.assertCurrent();
            } catch {
              throw new TaskActionAuthorizationError();
            }
          }
        }
        const invoke = () => actionContext.run(
          {
            sessionId: call.sessionId!,
            tool: call.tool,
            fingerprint,
            assertCurrent: scope.assertCurrent,
            assertCurrentSync: scope.assertCurrentSync,
            assertDeliveryCurrent: scope.assertDeliveryCurrent ?? scope.assertCurrent,
            rewindBoundary: scope.rewindBoundary,
            rewindTarget: scope.rewindTarget,
            ...(scope.dispatchReceipt ? { dispatchReceipt: { ...scope.dispatchReceipt } } : {}),
          },
          operation,
        );
        const result = pendingDirect?.binding
          ? directAttachmentContext.run(pendingDirect.binding, invoke)
          : invoke();
        return scope.finishRewind ? await result : result;
      } finally { scope.finishRewind?.(); }
    },
  };
}

export function admitPluginTaskAction(call: Call, assertCurrent: () => void, assertDeliveryCurrent = assertCurrent): Decision {
  if (call.caller?.kind !== 'plugin' || call.sessionId !== undefined) return denied();
  const caller = call.caller;
  const fingerprint = taskActionFingerprint(call);
  let consumed = false;
  return {
    ok: true,
    run: async operation => {
      if (consumed || fingerprint !== taskActionFingerprint(call)) throw new TaskActionAuthorizationError();
      consumed = true;
      const assertActive = (guard = assertCurrent) => {
        try { guard(); } catch { throw new TaskActionAuthorizationError(); }
      };
      assertActive();
      return actionContext.run({ caller, tool: call.tool, fingerprint,
        assertCurrent: async () => assertActive(), assertCurrentSync: () => assertActive(),
        assertDeliveryCurrent: async () => assertActive(assertDeliveryCurrent),
      }, operation);
    },
  };
}

export async function assertTaskActionCurrent(rewindSessionId?: string, rewindClientId?: string): Promise<void> {
  const current = actionContext.getStore();
  if (rewindSessionId !== undefined && current?.rewindTarget &&
    (current.rewindTarget.sessionId !== rewindSessionId || current.rewindTarget.clientId !== rewindClientId))
    throw new TaskActionAuthorizationError();
  await current?.assertCurrent();
}

export function runTaskActionRewindBoundary<T>(
  sessionId: string, clientId: string | undefined, phase: 'stop' | 'native-close', operation: () => T | Promise<T>,
): T | Promise<T> {
  const current = actionContext.getStore();
  return current?.rewindBoundary
    ? current.rewindBoundary(sessionId, clientId ?? current.rewindTarget?.clientId ?? '', phase, operation)
    : operation();
}

export function runTaskActionRequest<T>(operation: () => Promise<T>): Promise<T> {
  return actionContext.exit(() => directAttachmentContext.exit(operation));
}

export function runOutsideTaskActionContext<T>(operation: () => T): T {
  return actionContext.exit(() => directAttachmentContext.exit(operation));
}

export function isolateTaskActionAuthorizer(authorize: ToolCallAuthorizer): ToolCallAuthorizer {
  return (call) => runTaskActionRequest(async () => {
    const decision = await authorize(call);
    if (!decision.ok) return decision;
    return {
      ok: true,
      run: <T>(operation: () => Promise<T>) => runTaskActionRequest(() =>
        decision.run ? decision.run(operation) : operation()),
    };
  });
}

export function captureTaskActionGuard(): (() => Promise<void>) | undefined {
  return actionContext.getStore()?.assertCurrent;
}

export class TaskActionAuthorizationError extends Error {
  readonly code = 'TASK_ACTION_AUTHORIZATION_EXPIRED';
  constructor(readonly reason?: string) {
    super('TASK_ACTION_AUTHORIZATION_EXPIRED');
  }
}

const REVOKED_MESSAGES: ReadonlySet<string> = new Set([
  'TASK_ACTION_AUTHORIZATION_EXPIRED',
  'TASK_ACTION_AUTHORIZATION_REQUIRED',
  'OWNER_SCOPE_CHANGED',
]);

export function taskActionRevocationCode(error: unknown): string | undefined {
  if (error instanceof TaskActionAuthorizationError) return 'TASK_ACTION_AUTHORIZATION_EXPIRED';
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'GROUP_AUTHORIZATION_REQUIRED')
    return 'GROUP_AUTHORIZATION_REQUIRED';
  return error instanceof Error && REVOKED_MESSAGES.has(error.message) ? error.message : undefined;
}

export function isTaskActionRevoked(error: unknown): boolean {
  return taskActionRevocationCode(error) !== undefined;
}

export function captureTaskActionSyncGuard(): (() => void) | undefined {
  const current = actionContext.getStore();
  if (!current) return undefined;
  return () => {
    if (!current.assertCurrentSync) throw new TaskActionAuthorizationError();
    current.assertCurrentSync();
  };
}

export function hasTaskActionAuthorization(callerSessionId?: string): boolean {
  const current = actionContext.getStore();
  return !!current && (!callerSessionId || current.sessionId === callerSessionId);
}

export function readTaskActionDispatchReceipt(
  targetSessionId: string | undefined,
  senderSessionId: string | undefined,
): { status?: DispatchReceiptStatus } | undefined {
  const current = actionContext.getStore();
  const receipt = current?.dispatchReceipt;
  if (!receipt || !targetSessionId || !senderSessionId || current.sessionId !== senderSessionId) return undefined;
  if (receipt.targetSessionId !== targetSessionId) return undefined;
  return receipt.status ? { status: receipt.status } : {};
}

export function isTaskActionAdmittedByReceiptRoute(): boolean {
  return actionContext.getStore()?.dispatchReceipt?.receiptRoute === true;
}

export function captureTaskActionDeliveryGuard(): TaskActionDeliveryGuard | undefined {
  return actionContext.getStore()?.assertDeliveryCurrent;
}

export function bindTaskActionInput(
  target: string,
  item: AgentInputQueuedMessage,
  deliveryGuard?: TaskActionDeliveryGuard,
): void {
  const current = actionContext.getStore();
  const validate = deliveryGuard ?? current?.assertDeliveryCurrent;
  if (!validate) return;
  const previous = (item as GuardedInput)[TASK_ACTION_INPUT_GUARD];
  const onSettled = deliveryGuard?.onSettled ?? previous?.onSettled;
  const onRecordedDispatchRejected = deliveryGuard?.onRecordedDispatchRejected ?? previous?.onRecordedDispatchRejected;
  const text = item.text;
  const clientId = item.clientId;
  item.taskActionRequiresAuthorization = true;
  const baseline = (validate as TaskActionDeliveryGuard)[LOCAL_TASK_ACTION_DELIVERY_BASELINE];
  (item as GuardedInput)[TASK_ACTION_INPUT_GUARD] = async (actualTarget, actualItem) => {
    if (actualItem.text !== text || actualItem.clientId !== clientId || actualTarget !== target)
      throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await validate();
  };
  (item as GuardedInput)[TASK_ACTION_INPUT_GUARD]![TASK_ACTION_RAW_DELIVERY_GUARD] = validate as TaskActionDeliveryGuard;
  (item as GuardedInput)[TASK_ACTION_INPUT_GUARD]!.onSettled = onSettled;
  (item as GuardedInput)[TASK_ACTION_INPUT_GUARD]!.onRecordedDispatchRejected = onRecordedDispatchRejected;
  if (baseline && isPersistableLocalTaskActionItem(item)) {
    (item as GuardedInput)[LOCAL_TASK_ACTION_INPUT_AUTH] = {
      target,
      clientId,
      auth: {
        ...baseline,
        textDigest: localTaskActionAuthDigest(target, item, baseline),
      },
    };
  } else {
    Reflect.deleteProperty(item, LOCAL_TASK_ACTION_INPUT_AUTH);
  }
}

export function taskActionInputEditGuard(
  target: string,
  item: AgentInputQueuedMessage,
): TaskActionDeliveryGuard | undefined {
  const guard = (item as GuardedInput)[TASK_ACTION_INPUT_GUARD];
  const raw = guard?.[TASK_ACTION_RAW_DELIVERY_GUARD];
  return raw?.[LOCAL_TASK_ACTION_DELIVERY_BASELINE] && isLocalTaskActionRestorableItem(item)
    ? copyTaskActionDeliveryCallbacks(raw, guard as unknown as TaskActionDeliveryGuard)
    : undefined;
}

export function notifyRecordedTaskActionDispatchRejected(item: AgentInputQueuedMessage): void {
  (item as GuardedInput)[TASK_ACTION_INPUT_GUARD]?.onRecordedDispatchRejected?.();
}

export async function settleTaskActionInput(item: AgentInputQueuedMessage): Promise<void> {
  await (item as GuardedInput)[TASK_ACTION_INPUT_GUARD]?.onSettled?.();
}

export function taskActionInputGuard(
  target: string,
  item: AgentInputQueuedMessage,
): TaskActionDeliveryGuard | undefined {
  const guard = (item as GuardedInput)[TASK_ACTION_INPUT_GUARD];
  if (guard) {
    const wrapped = copyTaskActionDeliveryCallbacks(
      (() => guard(target, item)) as TaskActionDeliveryGuard,
      guard as unknown as TaskActionDeliveryGuard,
    );
    const bound = (item as GuardedInput)[LOCAL_TASK_ACTION_INPUT_AUTH];
    if (
      bound
      && bound.target === target
      && bound.clientId === item.clientId
      && isPersistableLocalTaskActionItem(item)
      && bound.auth.textDigest === localTaskActionAuthDigest(target, item, bound.auth)
    ) {
      const { textDigest: _ignored, ...baseline } = bound.auth;
      tagLocalTaskActionDeliveryGuard(wrapped, baseline);
    }
    return wrapped;
  }
  if (
    item.taskActionRequiresAuthorization ||
    item.clientId.startsWith('remote-task-action:') ||
    (item.origin?.kind === 'session' &&
      item.origin.senderSessionId.includes('::') &&
      !item.botTaskCoordination)
  )
    return async () => {
      throw new Error('TASK_ACTION_AUTHORIZATION_REQUIRED');
    };
  return undefined;
}

export function acceptTaskActionRecoveryCopy(
  original: AgentInputQueuedMessage,
  copy: AgentInputQueuedMessage,
): AgentInputQueuedMessage {
  if (!taskActionInputGuard('', original)) return copy;
  delete copy.taskActionRequiresAuthorization;
  Reflect.deleteProperty(copy, LOCAL_TASK_ACTION_INPUT_AUTH);
  const accepted: NonNullable<GuardedInput[typeof TASK_ACTION_INPUT_GUARD]> = async () => {};
  const originalGuard = (original as GuardedInput)[TASK_ACTION_INPUT_GUARD];
  accepted.onSettled = originalGuard?.onSettled;
  accepted.onRecordedDispatchRejected = originalGuard?.onRecordedDispatchRejected;
  (copy as GuardedInput)[TASK_ACTION_INPUT_GUARD] = accepted;
  return copy;
}

export function combineInputGuards(
  ...guards: Array<(() => Promise<void>) | undefined>
): (() => Promise<void>) | undefined {
  return guards.some(Boolean)
    ? async () => {
        for (const guard of guards) await guard?.();
      }
    : undefined;
}
