import { AUTO_REVIEW_LEAD_REVOKED, createAutoReviewIntentProjection, type AutoReviewUserIntent, type OrcaLeadRevocation } from '@cindy/maker-shared/auto-review-intent';
import { adaptAutoReviewToExecutionSubject, evaluateAutoReviewPolicy } from '@cindy/maker-shared/execution-policy';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { EngineKind, UserMessage } from '../../types/common.js';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, MAIN_OWNED_SEND_CONTEXT, type SendOptions } from '../base-agent.js';

import {
  MAX_AUTO_REVIEW_ACTION_TEXT_CHARS,
  MAX_AUTO_REVIEW_STATIC_TEXT_CHARS,
  reviewAction,
  type LinkedRead,
  type ReviewableAction,
  type ReviewVerdict,
} from './auto-review.js';

export type AutoReviewDecision = {
  verdict: 'allow' | 'block' | 'ask';
  reason?: string;
  policyReason?: true;
  hostReason?: true;
  returned?: true;
  unavailable?: boolean;
  unavailableReason?: 'no_available_model' | 'quota_exhausted';
};

export const AUTO_REVIEW_UNAVAILABLE_CODE = 'AUTO_REVIEW_UNAVAILABLE';
export const AUTO_REVIEW_NO_AVAILABLE_MODEL_CODE = 'AUTO_REVIEW_NO_AVAILABLE_MODEL';
export const AUTO_REVIEW_UNAVAILABLE_QUOTA_CODE = 'AUTO_REVIEW_UNAVAILABLE_QUOTA';
const AUTO_REVIEW_UNAVAILABLE_QUOTA_TEXT =
  'An automatic review provider has exhausted its quota. Check its usage or billing, '
  + 'or customize Auxiliary models in Settings on the computer running the Agent. '
  + 'Actions that need review still require your confirmation.';
const AUTO_REVIEW_NO_AVAILABLE_MODEL_TEXT =
  'No automatic review model is available. On the computer running the Agent, '
  + 'enable and connect a review provider in Model providers, or customize Auxiliary models in Settings. '
  + 'Actions that need review still require your confirmation.';

const AUTO_REVIEW_UNAVAILABLE_FALLBACK_TEXT =
  'Auto-review could not reach a decision, so this action needs your '
  + 'confirmation. Switch this task to Full access if you would rather not be interrupted. '
  + 'That mode is higher risk.';

export function isAutoReviewUnavailableNotice(message: unknown): boolean {
  return typeof message === 'string'
    && (message.startsWith(`[${AUTO_REVIEW_UNAVAILABLE_CODE}]`)
      || isAutoReviewNoAvailableModelNotice(message)
      || isAutoReviewQuotaExhaustedNotice(message));
}

export function isAutoReviewQuotaExhaustedNotice(message: unknown): boolean {
  return typeof message === 'string' && message.startsWith(`[${AUTO_REVIEW_UNAVAILABLE_QUOTA_CODE}]`);
}

export function isAutoReviewNoAvailableModelNotice(message: unknown): boolean {
  return typeof message === 'string' && message.startsWith(`[${AUTO_REVIEW_NO_AVAILABLE_MODEL_CODE}]`);
}

export function createAutoReviewUnavailableNotice(
  emit: (message: string) => void,
): { notify(decision?: AutoReviewDecision): void; reset(): void } {
  let sent = false;
  return {
    notify(decision): void {
      if (sent) return;
      sent = true;
      emit(decision?.unavailable === true && decision.unavailableReason === 'quota_exhausted'
        ? `[${AUTO_REVIEW_UNAVAILABLE_QUOTA_CODE}] ${AUTO_REVIEW_UNAVAILABLE_QUOTA_TEXT}`
        : decision?.unavailable === true && decision.unavailableReason === 'no_available_model'
        ? `[${AUTO_REVIEW_NO_AVAILABLE_MODEL_CODE}] ${AUTO_REVIEW_NO_AVAILABLE_MODEL_TEXT}`
        : `[${AUTO_REVIEW_UNAVAILABLE_CODE}] ${AUTO_REVIEW_UNAVAILABLE_FALLBACK_TEXT}`);
    },
    reset(): void {
      sent = false;
    },
  };
}

export const AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT =
  'Automatic review could not finish, so this action needs your confirmation.';

export const AUTO_REVIEW_UNAVAILABLE_METADATA_KEY = 'autoReviewUnavailable';

export const AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE = 'AUTO_REVIEW_CONFIRM_UNDELIVERED';

const AUTO_REVIEW_CONFIRM_UNDELIVERED_FALLBACK_TEXT =
  'Automatic review was unavailable, and the confirmation request was not completed. '
  + 'This is not a user rejection — do not retry the same action as if the user declined.';

export function isAutoReviewConfirmUndeliveredNotice(message: unknown): boolean {
  return typeof message === 'string'
    && message.startsWith(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`);
}

export function createAutoReviewConfirmUndeliveredNotice(
  emit: (message: string) => void,
): { notify(): void; reset(): void } {
  let sent = false;
  return {
    notify(): void {
      if (sent) return;
      sent = true;
      emit(
        `[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}] ${AUTO_REVIEW_CONFIRM_UNDELIVERED_FALLBACK_TEXT}`,
      );
    },
    reset(): void {
      sent = false;
    },
  };
}

export const SYSTEM_PERMISSION_DENIAL_REASONS: ReadonlySet<string> = new Set([
  'no_interaction_resolver',
  'no_resolver_attached',
  'no_interaction_route',
  'no_listener_attached',
  'interaction_resolver_error',
  'resolver_threw',
  'approval_timeout',
  'interaction_handler_failed',
  'interaction_timeout',
  'hook_interaction_timeout',
  'timeout',
  'stale_turn',
  'stale_route',
  'duplicate_request_id',
  'session_closed',
  'session_aborted',
  'session_cleanup',
  'session_disposed',
  'session disposed',
  'session_replaced',
  'owner_changed',
  'interaction_route_released',
  'hook_turn_terminal',
  'turn_terminal',
  'not_renderable',
  'headless_interaction_unavailable',
  'no_card',
  'rich_output_not_supported',
  'replaced_by_new_request',
  'wecom_interaction_disconnected',
  'wecom_interaction_timeout',
  'wecom_interaction_send_failed',
  'wecom_interaction_cancelled_by_stop',
  'wechat_interaction_timeout',
  'wechat_interaction_send_failed',
  'wechat_binding_stopped',
  'wechat_user_stopped',
  'dingtalk_interaction_timeout_or_cancelled',
  'desktop_confirmation_not_installed',
  'imessage_owner_not_connected',
  'interaction_unavailable',
  'host_interaction_unavailable',
  'overload_retry',
  'maintenance_claim_expired',
  'user_stop',
  'turn_idle_reconcile',
  'orca_disable',
  'session_running_race',
  'turn_not_dispatched',
  'unattended_permission_blocked',
  'hidden_session_interaction_unavailable',
]);

export const SYSTEM_PERMISSION_DENIAL_PREFIXES: readonly string[] = Object.freeze([
  'card send failed:',
  'pending failed:',
  'text interaction failed:',
  'register failed:',
  'permission_mode_changed_to_',
  'plan_mode_',
  'wecom_interaction_',
  'wechat_interaction_',
]);

export function isSystemPermissionDenialReason(reason: unknown): boolean {
  if (typeof reason !== 'string' || reason.length === 0) return false;
  if (SYSTEM_PERMISSION_DENIAL_REASONS.has(reason)) return true;
  return SYSTEM_PERMISSION_DENIAL_PREFIXES.some((prefix) => reason.startsWith(prefix));
}

export function isPermissionConfirmationTimeoutReason(reason: unknown): reason is string {
  return isSystemPermissionDenialReason(reason)
    && (reason === 'timeout' || (reason as string).endsWith('_timeout'));
}

export const PERMISSION_CONFIRMATION_TIMEOUT_GUIDANCE = 'No one confirmed it before the confirmation timed out; the user did not reject it. Do not retry the same call automatically. Use an approach that does not need confirmation, or tell the user this step needs their confirmation.';

export const PERMISSION_UNATTENDED_BLOCKED_GUIDANCE = 'This scheduled run is unattended and an earlier permission confirmation timed out or had no approval channel; the user did not reject it. Do not retry interactive permission calls in this run. Use a non-interactive path or stop and report which permission is needed.';

export const PERMISSION_HIDDEN_SESSION_INTERACTION_GUIDANCE = 'This task is running in the background without an interactive approval surface; the user did not reject it. Do not retry interactive permission calls. Use a non-interactive path or report which permission is needed.';

const USER_DENIAL_PLACEHOLDER_REASONS: ReadonlySet<string> = new Set([
  'user denied',
  'user_denied',
  'wechat_user_denied',
  'wecom_user_denied',
  'dingtalk_user_denied',
]);

function isUserDenialPlaceholderReason(reason: string | undefined): boolean {
  return reason !== undefined && USER_DENIAL_PLACEHOLDER_REASONS.has(reason.toLowerCase());
}

export function formatPermissionDenial(source: 'auto' | 'user' | 'system', reason?: string): string {
  const label = source === 'auto' ? 'Cindy Auto-review denied this tool call'
    : source === 'user' ? 'User denied this tool call via Cindy'
      : 'Cindy could not approve this tool call';
  const trimmed = reason?.trim();
  if (source === 'user' && isUserDenialPlaceholderReason(trimmed)) return `${label}.`;
  if (source === 'system' && trimmed === 'unattended_permission_blocked') {
    return `${label} (${trimmed}). ${PERMISSION_UNATTENDED_BLOCKED_GUIDANCE}`;
  }
  if (source === 'system' && trimmed === 'hidden_session_interaction_unavailable') {
    return `${label} (${trimmed}). ${PERMISSION_HIDDEN_SESSION_INTERACTION_GUIDANCE}`;
  }
  if (source === 'system' && isPermissionConfirmationTimeoutReason(trimmed)) {
    return `${label} (${trimmed!.slice(0, 240)}). ${PERMISSION_CONFIRMATION_TIMEOUT_GUIDANCE}`;
  }
  const detail = trimmed?.slice(0, 240);
  return detail ? `${label}: ${detail}` : `${label}.`;
}

export function isAutoReviewUnavailableMetadata(
  metadata: Record<string, unknown> | undefined,
): boolean {
  return metadata?.[AUTO_REVIEW_UNAVAILABLE_METADATA_KEY] === true;
}

export function annotatePermissionRequestForUnavailableReview<
  T extends {
    kind: 'permission';
    description?: string;
    metadata?: Record<string, unknown>;
  },
>(req: T, reason?: string): T {
  const { autoReviewUnavailableReason: _previousReason, ...metadata } = req.metadata ?? {};
  return {
    ...req,
    description: AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT,
    metadata: {
      ...metadata,
      [AUTO_REVIEW_UNAVAILABLE_METADATA_KEY]: true,
      ...(reason === AUTO_REVIEW_UNAVAILABLE_QUOTA_TEXT ? { autoReviewUnavailableReason: 'quota_exhausted' } : {}),
    },
  };
}

export const AUTO_REVIEW_REASON_METADATA_KEY = 'autoReviewReason';

export function autoReviewReasonFromMetadata(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const reason = metadata?.[AUTO_REVIEW_REASON_METADATA_KEY];
  return typeof reason === 'string' && reason.trim() ? reason.trim() : undefined;
}

export function annotatePermissionRequestForAutoReview<
  T extends {
    kind: 'permission';
    description?: string;
    metadata?: Record<string, unknown>;
  },
>(req: T, review: { unavailable?: boolean; reason?: string } | undefined): T {
  if (review?.unavailable) return annotatePermissionRequestForUnavailableReview(req, review.reason);
  const reason = review?.reason?.trim().slice(0, MAX_AUTO_REVIEW_REASON_CHARS);
  if (!reason) return req;
  return { ...req, metadata: { ...req.metadata, [AUTO_REVIEW_REASON_METADATA_KEY]: reason } };
}

export function describeLinkedReads<
  T extends {
    kind: 'permission';
    description?: string;
    metadata?: Record<string, unknown>;
  },
>(req: T, linkedReads: readonly LinkedRead[]): T {
  if (linkedReads.length === 0) return req;
  const locations = linkedReads
    .map(({ path, resolvedPath }) => [path, resolvedPath]
      .filter((value) => value !== undefined)
      .map((value) => value.replaceAll('\r', '\\r').replaceAll('\n', '\\n')).join(' \u2192 '))
    .join('\n');
  return isAutoReviewUnavailableMetadata(req.metadata)
    ? {
        ...req,
        description: [locations, req.description].filter(Boolean).join('\n\n'),
        metadata: { ...req.metadata, imSourceDescription: locations },
      }
    : { ...req, description: [req.description, locations].filter(Boolean).join('\n') };
}

export interface AutoReviewRequest {
  sessionId?: string;
  agentKind: EngineKind;
  providerId?: string | null;
  model: string;
  userIntent: AutoReviewUserIntent;
  precedingBlockedActions?: readonly ReviewableAction[];
  agentContext?: AutoReviewAgentContext;
  subagentCall?: true;
  confirmEachCall?: true;
  authorizationContext?: {
    requesterAuthority: 'owner' | 'guest' | 'unknown';
    source: 'group' | 'direct';
  };
  verifiedOrcaTeam?: {
    active: true;
    workerCount?: number;
    runningWorkerCount?: number;
    doneWorkerCount?: number;
    revision: string;
  };
  verifiedOrcaWorkerRoute?: {
    executionDeviceConfirmed: true;
    modelSourceConfirmed: true;
    revision: string;
  };
  orcaLeadAuthorization?: {
    revision: string;
    revoked: boolean;
  };
  delegatedTask?: {
    source: 'approved-plugin';
    pluginId: string;
    role: 'coordinator' | 'worker';
    task: string;
    workingDir: string;
    authorizationRevision: string;
  };
  authorizationError?: string;
  action: ReviewableAction;
  workspaceRoots: string[];
  writableRoots?: string[];
  platform: NodeJS.Platform;
}

export interface AutoReviewDirectAsk {
  cause: 'action_too_large' | 'lead_authorization_revoked' | 'review_timeout' | 'review_failed' | 'authorization_check_failed';
  stage?: 'prepare' | 'evaluate' | 'recheck';
  error?: unknown;
}

export type AutoReviewDelegate = ((request: AutoReviewRequest) => Promise<AutoReviewDecision | null>) & {
  prepareRequest?: (request: AutoReviewRequest) => Promise<AutoReviewRequest>;
  reportDirectAsk?: (request: AutoReviewRequest, ask: AutoReviewDirectAsk) => void;
  hasQueuedWorkerUserInput?: (sessionId: string) => boolean;
};

export async function withAutoReviewContext(
  request: AutoReviewRequest,
  delegate: AutoReviewDelegate | undefined,
  evaluate: (prepared: AutoReviewRequest) => Promise<AutoReviewDecision>,
  finalize: (decision: AutoReviewDecision, prepared: AutoReviewRequest) => AutoReviewDecision = decision => decision,
): Promise<AutoReviewDecision> {
  let stage: NonNullable<AutoReviewDirectAsk['stage']> = 'prepare';
  try {
    const prepared = delegate?.prepareRequest ? await delegate.prepareRequest(request) : request;
    if (prepared.authorizationError) {
      return { verdict: 'block', reason: prepared.authorizationError, policyReason: true };
    }
    const fingerprint = JSON.stringify(prepared);
    stage = 'evaluate';
    const decision = await evaluate(prepared);
    stage = 'recheck';
    if (delegate?.prepareRequest) {
      const current = await delegate.prepareRequest(request);
      if (current.authorizationError || JSON.stringify(current) !== fingerprint) {
        return {
          verdict: 'block',
          reason: 'Delegated authorization changed; retry against the current scope.',
          policyReason: true,
        };
      }
    }
    if (decision.verdict === 'allow' && request.sessionId
      && request.action.kind !== 'read' && request.action.kind !== 'session-state'
      && delegate?.hasQueuedWorkerUserInput?.(request.sessionId)) {
      return finalize({ verdict: 'ask' }, prepared);
    }
    return finalize(decision, prepared);
  } catch (error) {
    delegate?.reportDirectAsk?.(request, { cause: 'authorization_check_failed', stage, error });
    return {
      verdict: 'ask',
      unavailable: true,
      reason: 'Host could not verify the current authorization; this action needs your confirmation.',
      policyReason: true,
    };
  }
}

export function toolAutoReviewAction(
  toolName: string,
  input: unknown,
  context?: string,
  executionEvidence?: unknown,
): ReviewableAction {
  const evidence = executionEvidence && typeof executionEvidence === 'object'
    ? executionEvidence as Record<string, unknown> : undefined;
  const action = evidence?.action && typeof evidence.action === 'object'
    ? evidence.action as Record<string, unknown> : evidence;
  if (action?.kind === 'file-write') {
    input = undefined;
  }
  return { kind: 'other', description: JSON.stringify({ toolName, input, context, executionEvidence }) };
}

export { MAX_AUTO_REVIEW_ACTION_TEXT_CHARS } from './auto-review.js';
const MAX_AUTO_REVIEW_REASON_CHARS = 240;
export interface AutoReviewTimeoutPolicy {
  requestTimeoutMs: number;
  delegateTimeoutMs: number;
}

export const DEFAULT_AUTO_REVIEW_TIMEOUT_POLICY: Readonly<AutoReviewTimeoutPolicy> = Object.freeze({
  requestTimeoutMs: 12_000,
  delegateTimeoutMs: 13_000,
});

export const AUTO_REVIEW_RETRY_ATTEMPTS = 3;
export const AUTO_REVIEW_RETRY_BACKOFF_MS: readonly number[] = Object.freeze([100, 200]);

export const AUTO_REVIEW_MAX_REQUEST_TIMEOUT_MS = 30_000;

export const AUTO_REVIEW_RETRY_SCHEDULING_SLACK_MS = 2_000;

export function autoReviewRetryBudgetMs(
  requestTimeoutMs: number,
  attempts: number = AUTO_REVIEW_RETRY_ATTEMPTS,
): number {
  const backoffTotal = AUTO_REVIEW_RETRY_BACKOFF_MS
    .slice(0, Math.max(0, attempts - 1))
    .reduce((sum, ms) => sum + ms, 0);
  return requestTimeoutMs * attempts + backoffTotal;
}

const AUTO_REVIEW_DELEGATE_HARD_CEILING_MS =
  autoReviewRetryBudgetMs(AUTO_REVIEW_MAX_REQUEST_TIMEOUT_MS)
  + AUTO_REVIEW_RETRY_SCHEDULING_SLACK_MS * 2;

export function getAutoReviewDelegateHardCeilingMs(): number {
  return AUTO_REVIEW_DELEGATE_HARD_CEILING_MS;
}
const AUTO_REVIEW_TIMEOUT = Symbol('auto-review-timeout');

function linkedReadsTextLength(linkedReads: readonly LinkedRead[] | undefined): number {
  return linkedReads?.reduce((total, read) => total + (read.path?.length ?? 0) + read.resolvedPath.length, 0) ?? 0;
}

export function getAutoReviewActionTextLength(action: ReviewableAction): number {
  switch (action.kind) {
    case 'exec':
      return action.command.length + (action.cwd?.length ?? 0) + linkedReadsTextLength(action.linkedReads);
    case 'read':
      return (action.path?.length ?? 0) + linkedReadsTextLength(action.linkedReads);
    case 'file-write':
      return (action.path?.length ?? 0) + (action.resolvedPath?.length ?? 0)
        + (action.resolvedWritableRoots?.reduce((total, root) => total + root.length, 0) ?? 0);
    case 'network':
      return (action.target?.length ?? 0) + (action.operation?.length ?? 0)
        + (action.request?.length ?? 0);
    case 'other':
      return action.description?.length ?? 0;
    default:
      return 0;
  }
}

export type LocalAutoReviewTier = Exclude<ReviewVerdict, 'prompt'> | 'needs-review';

export function classifyLocalAutoReviewTier(
  request: AutoReviewRequest,
): LocalAutoReviewTier {
  if (getAutoReviewActionTextLength(request.action) > MAX_AUTO_REVIEW_STATIC_TEXT_CHARS) return 'needs-review';
  const verdict = reviewAction(
    request.action,
    request.workspaceRoots,
    { platform: request.platform, writableRoots: request.writableRoots,
      allowWorkspaceWrites: request.orcaLeadAuthorization?.revoked !== true },
  );
  return verdict === 'prompt' ? 'needs-review' : verdict;
}

function missingReviewEvidence(action: ReviewableAction): string | null {
  switch (action.kind) {
    case 'file-write':
      return action.path?.trim()
        ? null
        : 'File-write review needs a concrete destination path.';
    case 'exec':
      return action.command.trim()
        ? null
        : 'Command review needs concrete command text.';
    case 'network':
      return action.target?.trim()
        ? null
        : 'Network review needs a concrete destination or query.';
    case 'other':
      if (!action.description?.trim()) return 'Unknown actions cannot be reviewed without concrete action details.';
      return fileChangeWithoutPaths(action.description)
        ? 'File-change review needs concrete paths.'
        : null;
    default:
      return null;
  }
}

function fileChangeWithoutPaths(description: string): boolean {
  let envelope: unknown;
  try { envelope = JSON.parse(description); } catch { return false; }
  if (!envelope || typeof envelope !== 'object') return false;
  const { toolName, input } = envelope as { toolName?: unknown; input?: unknown };
  if (toolName !== 'file_change') return false;
  const changes = input && typeof input === 'object' ? (input as { changes?: unknown }).changes : undefined;
  const paths = Array.isArray(changes)
    ? changes.map((change) => (change && typeof change === 'object' ? (change as { path?: unknown }).path : undefined))
    : changes && typeof changes === 'object' ? Object.keys(changes) : [];
  return !paths.some((path) => typeof path === 'string' && path.trim().length > 0);
}

function oversizedReviewEvidence(action: ReviewableAction): string | null {
  return getAutoReviewActionTextLength(action) > MAX_AUTO_REVIEW_ACTION_TEXT_CHARS
    ? 'This action is too large for automatic review in full, so it needs your confirmation.'
    : null;
}

export async function resolveAutoReviewDecision(
  request: AutoReviewRequest,
  delegate: AutoReviewDelegate | undefined,
  hostAutoApprove = false,
  hostShortcutOnly = false,
): Promise<AutoReviewDecision> {
  const leadAuthorizationRevoked = request.orcaLeadAuthorization?.revoked === true;
  const reviewSubject = adaptAutoReviewToExecutionSubject({
    authorizationContext: request.authorizationContext,
    delegatedTaskSource: request.delegatedTask?.source,
    sessionId: request.sessionId,
  });
  const reviewPolicy = evaluateAutoReviewPolicy(reviewSubject, {
    leadAuthorizationRevoked,
    hasAuthorizationError: Boolean(request.authorizationError),
    hasDelegatedTaskScope: Boolean(request.delegatedTask),
  });
  if (hostAutoApprove && reviewPolicy.allowFastApprove) return { verdict: 'allow' };
  if (hostShortcutOnly) return { verdict: 'ask' };
  const oversizedEvidenceReason = oversizedReviewEvidence(request.action);
  if (oversizedEvidenceReason) {
    delegate?.reportDirectAsk?.(request, { cause: 'action_too_large' });
    return { verdict: 'ask', reason: oversizedEvidenceReason, policyReason: true };
  }
  const localTier = classifyLocalAutoReviewTier(request);
  if (localTier === 'auto-approve' && reviewPolicy.allowLocalTierFastApprove) return { verdict: 'allow' };
  const missingEvidenceReason = missingReviewEvidence(request.action);
  if (missingEvidenceReason) {
    return {
      verdict: 'block',
      reason: missingEvidenceReason,
      policyReason: true,
    };
  }
  if (leadAuthorizationRevoked) {
    delegate?.reportDirectAsk?.(request, { cause: 'lead_authorization_revoked' });
    return { verdict: 'ask' };
  }
  if (!delegate) {
    return {
      verdict: 'ask',
      reason: 'Automatic review is unavailable, so this action needs your confirmation.',
      policyReason: true,
      unavailable: true,
    };
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const decision = await Promise.race([
      delegate(request),
      new Promise<typeof AUTO_REVIEW_TIMEOUT>((resolve) => {
        timeout = setTimeout(
          () => resolve(AUTO_REVIEW_TIMEOUT),
          AUTO_REVIEW_DELEGATE_HARD_CEILING_MS,
        );
      }),
    ]);
    if (decision === AUTO_REVIEW_TIMEOUT) delegate.reportDirectAsk?.(request, { cause: 'review_timeout' });
    if (
      decision !== AUTO_REVIEW_TIMEOUT
      && (
        decision?.verdict === 'allow'
        || decision?.verdict === 'block'
        || decision?.verdict === 'ask'
      )
    ) {
      if (decision.verdict === 'ask' && decision.unavailable === true
        && (decision.unavailableReason === 'no_available_model' || decision.unavailableReason === 'quota_exhausted')) {
        return {
          verdict: 'ask', unavailable: true, unavailableReason: decision.unavailableReason,
          reason: decision.unavailableReason === 'quota_exhausted'
            ? AUTO_REVIEW_UNAVAILABLE_QUOTA_TEXT : AUTO_REVIEW_NO_AVAILABLE_MODEL_TEXT,
        };
      }
      const reason = typeof decision.reason === 'string'
        ? decision.reason.trim().slice(0, MAX_AUTO_REVIEW_REASON_CHARS)
        : '';
      const hostAuthored = decision.hostReason === true;
      return {
        verdict: decision.verdict,
        ...(reason ? { reason } : {}),
        ...(hostAuthored ? { policyReason: true } : {}),
      };
    }
  } catch (error) {
    delegate.reportDirectAsk?.(request, { cause: 'review_failed', error });
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  return {
    verdict: 'ask',
    reason: 'Automatic review could not complete, so this action needs your confirmation.',
    policyReason: true,
    unavailable: true,
  };
}

export type { AutoReviewUserIntent, AutoReviewUserReferences } from '@cindy/maker-shared/auto-review-intent';
const intentProjection = createAutoReviewIntentProjection();
const compactCurrentUserIntent = intentProjection.compact;
function userIntentText(content: UserMessage['content']): string {
  return (typeof content === 'string'
    ? content
    : content
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('\n')).trim();
}

export function extractAutoReviewUserIntent(content: UserMessage['content']): string {
  return compactCurrentUserIntent(userIntentText(content));
}

function leadAuthorizationRevoked(intent: AutoReviewUserIntent | undefined): intent is Exclude<AutoReviewUserIntent, string> & { [AUTO_REVIEW_LEAD_REVOKED]: OrcaLeadRevocation } {
  return typeof intent === 'object' && intent[AUTO_REVIEW_LEAD_REVOKED] !== undefined;
}

export function normalizeAutoReviewUserIntent(intent: AutoReviewUserIntent): AutoReviewUserIntent {
  if (!leadAuthorizationRevoked(intent)) return intentProjection.normalize(intent);
  return {
    earlierUserMessages: [],
    currentUserMessage: '',
    [AUTO_REVIEW_LEAD_REVOKED]: intent[AUTO_REVIEW_LEAD_REVOKED],
  };
}

function withCurrentAttachments(
  intent: AutoReviewUserIntent,
  content: UserMessage['content'],
): AutoReviewUserIntent {
  if (typeof content === 'string' || intent === '' || leadAuthorizationRevoked(intent)) return intent;
  const { references } = intentProjection.splitReferences(intent);
  if (references?.attachments) return intent;
  const images = content.filter((block) => block.type === 'image').length;
  const files = content.filter((block) => block.type === 'file').length;
  return images + files > 0
    ? intentProjection.withReferences(intent, { ...references, attachments: { images, files } })
    : intent;
}

function delegatedAuthorizationMessages(intent: AutoReviewUserIntent | undefined): string[] {
  if (intent === undefined) return [];
  if (typeof intent === 'string') return intent.trim() ? [intent] : [];
  return [...intent.earlierUserMessages, intent.currentUserMessage].filter((message) => message.trim().length > 0);
}

function restoredExtendsLiveAuthorization(
  previous: AutoReviewUserIntent | undefined,
  restored: AutoReviewUserIntent,
): boolean {
  const live = delegatedAuthorizationMessages(previous);
  if (live.length === 0) return false;
  const latest = delegatedAuthorizationMessages(restored);
  return live.length < latest.length && live.every((message, index) => message === latest[index]);
}

export function appendAutoReviewUserIntent(previous: AutoReviewUserIntent | undefined, content: UserMessage['content'], sendOpts?: SendOptions): AutoReviewUserIntent {
  const restored = sendOpts?.[AUTO_REVIEW_USER_INTENT];
  const channelReferences = sendOpts?.[MAIN_OWNED_SEND_CONTEXT]?.autoReviewReferences;
  const sourceContent = sendOpts?.[AUTO_REVIEW_SOURCE_CONTENT] ?? content;
  const attachReferences = (intent: AutoReviewUserIntent): AutoReviewUserIntent => channelReferences
    ? intentProjection.withReferences(intent, channelReferences)
    : withCurrentAttachments(intent, typeof content === 'string' ? sourceContent : content);
  if (sendOpts?.[AUTO_REVIEW_DELEGATED_CONTINUATION]) {
    if (leadAuthorizationRevoked(restored)) return restored;
    if (leadAuthorizationRevoked(previous)) return previous;
    if (restored !== undefined && restoredExtendsLiveAuthorization(previous, restored)) {
      return attachReferences(normalizeAutoReviewUserIntent(restored));
    }
    if (previous !== undefined) return normalizeAutoReviewUserIntent(previous);
  }
  if (restored !== undefined) return attachReferences(normalizeAutoReviewUserIntent(restored));
  const latest = userIntentText(sendOpts?.[MAIN_OWNED_SEND_CONTEXT]?.rawChannelText ?? sourceContent);
  const hasAttachments = channelReferences
    ? channelReferences.attachments !== undefined
    : Array.isArray(sourceContent) && sourceContent.some((block) => block.type === 'image' || block.type === 'file');
  return attachReferences(intentProjection.append(previous, latest, hasAttachments));
}

export function isAutoReviewNewUserInput(sendOpts?: SendOptions): boolean {
  return !sendOpts?.[AUTO_REVIEW_DELEGATED_CONTINUATION];
}

export interface AutoReviewAgentContext {
  lastReplyToUser?: string;
  statedPurpose?: string;
}

export const MAX_AUTO_REVIEW_AGENT_CONTEXT_CHARS = 2_000;

const MAX_AGENT_TEXT_WINDOW_CHARS = 32_000;

function tailOf(text: string): string {
  const trimmed = redactSensitiveText(text).trim();
  return trimmed.length <= MAX_AUTO_REVIEW_AGENT_CONTEXT_CHARS
    ? trimmed
    : `…${trimmed.slice(-(MAX_AUTO_REVIEW_AGENT_CONTEXT_CHARS - 1))}`;
}

export function createAutoReviewAgentTextTracker() {
  let explanation = '';
  let afterTool = false;
  let lastReplyToUser = '';
  let textSinceInput = false;
  return {
    observe(event: { type: string; data?: unknown; turnScope?: string; agentMeta?: Record<string, unknown> | null }): void {
      if (event.turnScope === 'background' || event.agentMeta?.parentUuid || event.agentMeta?.parentToolUseId) return;
      if (event.type === 'tool_use') { afterTool = true; return; }
      if (event.type !== 'text') return;
      const data = event.data && typeof event.data === 'object' ? event.data as { text?: unknown; isFinal?: unknown; runtimeActivity?: unknown } : {};
      if (typeof data.text !== 'string' || data.runtimeActivity === 'snapshot') return;
      if (afterTool || data.isFinal === true) explanation = '';
      afterTool = false;
      textSinceInput = true;
      explanation = (explanation + data.text).slice(-MAX_AGENT_TEXT_WINDOW_CHARS);
    },
    beginUserInput(): void {
      if (textSinceInput) lastReplyToUser = explanation;
      textSinceInput = false;
      explanation = '';
      afterTool = false;
    },
    snapshot(toolDescription?: unknown, mainScope = true): AutoReviewAgentContext | undefined {
      const purpose = [typeof toolDescription === 'string' ? toolDescription.slice(-MAX_AGENT_TEXT_WINDOW_CHARS).trim() : '', mainScope ? explanation.trim() : '']
        .filter(Boolean).join('\n');
      const context = {
        ...(lastReplyToUser.trim() ? { lastReplyToUser: tailOf(lastReplyToUser) } : {}),
        ...(purpose ? { statedPurpose: tailOf(purpose) } : {}),
      };
      return Object.keys(context).length ? context : undefined;
    },
  };
}

export function sameAutoReviewAuthority(
  previous: AutoReviewRequest['authorizationContext'] | null | undefined,
  next: AutoReviewRequest['authorizationContext'] | null | undefined,
): boolean {
  const prevRole = previous?.requesterAuthority ?? 'owner';
  const nextRole = next?.requesterAuthority ?? 'owner';
  if (prevRole === 'owner' && nextRole === 'owner') return true;
  return JSON.stringify(previous ?? null) === JSON.stringify(next ?? null);
}

export const AUTO_REVIEW_RETURN_GUIDANCE =
  'Not run. Use a safer way, or finish the rest and tell the user what needs their approval.';
const AUTO_REVIEW_CONSECUTIVE_RETURNS = 2;
const AUTO_REVIEW_TOTAL_RETURNS = 10;

function returnableReviewReason(request: AutoReviewRequest, decision: AutoReviewDecision): string | undefined {
  const reason = decision.reason?.trim();
  if (decision.verdict !== 'ask' || !reason || decision.policyReason || decision.unavailable
    || request.confirmEachCall) return undefined;
  const policy = evaluateAutoReviewPolicy(adaptAutoReviewToExecutionSubject({
    authorizationContext: request.authorizationContext,
    delegatedTaskSource: request.delegatedTask?.source,
    sessionId: request.sessionId,
  }), {
    leadAuthorizationRevoked: request.orcaLeadAuthorization?.revoked === true,
    hasAuthorizationError: Boolean(request.authorizationError),
    hasDelegatedTaskScope: Boolean(request.delegatedTask),
  });
  if (!policy.allowFastApprove || policy.userIntentAuthority !== 'owner'
    || classifyLocalAutoReviewTier(request) === 'prompt-each-time') return undefined;
  const available = MAX_AUTO_REVIEW_REASON_CHARS - AUTO_REVIEW_RETURN_GUIDANCE.length - 1;
  return `${reason.length > available ? `${reason.slice(0, available - 1)}…` : reason} ${AUTO_REVIEW_RETURN_GUIDANCE}`;
}

export function createAutoReviewActionContext() {
  let blocked: ReviewableAction[] = [];
  let preceding: readonly ReviewableAction[] = [];
  let consecutiveReturns = 0;
  let totalReturns = 0;
  const record = (action: ReviewableAction, decision: AutoReviewDecision): void => {
    if (decision.verdict !== 'block' || getAutoReviewActionTextLength(action) > MAX_AUTO_REVIEW_STATIC_TEXT_CHARS) return;
    const snapshot = JSON.parse(JSON.stringify(action)) as ReviewableAction;
    const key = JSON.stringify(snapshot);
    blocked = [...blocked.filter((item) => JSON.stringify(item) !== key), snapshot].slice(-3);
    while (blocked.length && JSON.stringify(blocked).length > MAX_AUTO_REVIEW_STATIC_TEXT_CHARS) blocked.shift();
  };
  return {
    advance(sameAuthority: boolean, newUserInput = true): void {
      preceding = sameAuthority ? blocked : [];
      blocked = [];
      if (!newUserInput) return;
      consecutiveReturns = 0;
      totalReturns = 0;
    },
    record,
    settle(
      request: AutoReviewRequest,
      decision: AutoReviewDecision,
      hostAutoApprove = false,
    ): AutoReviewDecision {
      let settled = decision;
      if (decision.verdict === 'allow') {
        if (consecutiveReturns > 0 && !hostAutoApprove
          && classifyLocalAutoReviewTier(request) !== 'auto-approve') consecutiveReturns = 0;
      } else if (consecutiveReturns < AUTO_REVIEW_CONSECUTIVE_RETURNS && totalReturns < AUTO_REVIEW_TOTAL_RETURNS) {
        const reason = returnableReviewReason(request, decision);
        if (reason) {
          consecutiveReturns += 1;
          totalReturns += 1;
          settled = { verdict: 'block', reason, returned: true };
        }
      }
      record(request.action, settled);
      return settled;
    },
    get precedingBlockedActions(): readonly ReviewableAction[] { return preceding; },
  };
}

export function composeAutoReviewIntentWithApprovedPlan(
  currentUserIntent: AutoReviewUserIntent,
  approvedPlan: string,
): AutoReviewUserIntent {
  const plan = approvedPlan.trim();
  if (!plan) return normalizeAutoReviewUserIntent(currentUserIntent);
  return appendAutoReviewUserIntent(currentUserIntent, `Approved plan:\n${plan}`);
}

export function composeAutoReviewIntentWithClarification(
  currentUserIntent: AutoReviewUserIntent,
  clarifications: readonly { question?: string; answer?: string }[],
): AutoReviewUserIntent {
  const lines = clarifications
    .map(({ question, answer }) => {
      const q = (question ?? '').trim();
      const a = (answer ?? '').trim();
      if (!a) return '';
      return q ? `- ${q} → ${a}` : `- ${a}`;
    })
    .filter(Boolean);
  if (lines.length === 0) return normalizeAutoReviewUserIntent(currentUserIntent);
  return appendAutoReviewUserIntent(currentUserIntent, `Clarifications:\n${lines.join('\n')}`);
}
