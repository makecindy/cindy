import { createHash } from 'node:crypto';
import type { AgentEvent } from '@cindy/maker-core';
import {
  ACP_ACTION_REQUIRED_REASON,
  ACP_POLICY_REFUSAL_REASON,
  isAccountUsageLimitReachedText,
  isProviderSafetyRefusalError,
  parseAgentErrorCode,
  PROVIDER_SAFETY_REFUSAL_REASON,
} from '@cindy/maker-shared/error-redaction';
import { isMemberBudgetPaused } from '../../shared/providerShareBudget.js';
import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { isBillingDepletionError, isClaudeUsageLimitMessage } from '../../shared/usageLimitRecovery.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { buildSessionDeepLink } from '../sessionDeepLink.js';
import type { BotAuthorizationInputGuard } from './botAuthorizationService.js';
import { isModelGroupConnectionOutOfCredit } from './botCandidateRecovery.js';
import { botGroupRuntimeFailureCode } from './botGroupRuntimeFailure.js';
import { readTaskResponsibilities } from './botTaskResponsibility.js';
import type { ProductTurnFailureOwner } from './productTurnFailureOwner.js';
import { resolveProductTerminalOutcome } from './sessionTurnActivityTracker.js';
import { runTaskActionRequest } from './taskActionAuthorization.js';
import { waitForPendingTeammateTaskCreation } from './teammateRefusalReceipt.js';

export type ChildTaskTerminalFailureKind = 'model-unavailable' | 'quota-exceeded';

export function readSavedChildTaskFailureKind(value: unknown): ChildTaskTerminalFailureKind | null | undefined {
  if (value === null || value === 'model-unavailable' || value === 'quota-exceeded') return value;
}

export const CHILD_TASK_FAILURE_CLIENT_ID_PREFIX = 'child-task-failure:';

const MODEL_UNAVAILABLE_CODES = new Set([
  'MODEL_UNAVAILABLE',
  'NO_MODEL',
  'NO_AVAILABLE_MODEL',
  'MODEL_NOT_FOUND',
  'BOT_MODEL_REQUIRED',
  'MODEL_REQUIRED',
  'REMOTE_AGENT_MODEL_UNAVAILABLE',
  'BOT_CREATION_MODEL_UNAVAILABLE',
  'PROVIDER_ROUTE_UNAVAILABLE',
  'MODEL_SELECTION_UNAVAILABLE',
]);

const MODEL_UNAVAILABLE_TEXT_RE =
  /\bmodel_not_found\b|model.{0,80}(?:not found|does not exist|unavailable)/i;

const BRACKETED_ERROR_CODE_RE = /\[([A-Z][A-Z0-9_]{2,64})\]/g;

const ACCOUNT_LIMIT_TAG_RE =
  /\[(?:REMOTE_AGENT_GROUP_USAGE_LIMIT|SUBSCRIPTION_(?:ACCOUNT|POOL_MODEL)_LIMITED)\]/i;

interface RawErrorShape {
  code?: unknown;
  reason?: unknown;
  sdkError?: unknown;
  message?: unknown;
  result?: unknown;
  errorStatus?: unknown;
  status?: unknown;
  codexErrorInfo?: unknown;
  usageLimit?: unknown;
  modelAccessDenied?: unknown;
  providerGroupUsageLimit?: unknown;
  error?: { message?: unknown; code?: unknown };
}

function asRecord(value: unknown): RawErrorShape | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RawErrorShape)
    : null;
}

function collectErrorText(error: unknown, data: RawErrorShape | null): string {
  const parts = [
    data?.message,
    data?.error?.message,
    data?.result,
    data?.sdkError,
    data?.reason,
    data?.code,
    data?.error?.code,
    error instanceof Error ? error.message : typeof error === 'string' ? error : undefined,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return parts.join('\n');
}

export function classifyChildTaskTerminalFailure(error: unknown): ChildTaskTerminalFailureKind | null {
  if (error == null) return null;
  const data = asRecord(error);
  if (data?.reason === ACP_ACTION_REQUIRED_REASON || data?.reason === ACP_POLICY_REFUSAL_REASON) return null;
  const text = collectErrorText(error, data);
  const reason = typeof data?.reason === 'string' ? data.reason : '';
  const sdkError = typeof data?.sdkError === 'string' ? data.sdkError : '';
  if (
    reason === PROVIDER_SAFETY_REFUSAL_REASON ||
    data?.codexErrorInfo === 'cyberPolicy' ||
    data?.codexErrorInfo === 'misalignmentPolicyViolation' ||
    sdkError === 'content_filter' ||
    (text.length > 0 && isProviderSafetyRefusalError(text, reason || undefined))
  ) {
    return null;
  }
  const normalizedForGroupCode =
    data && typeof data.message !== 'string' && typeof data.result === 'string'
      ? { ...data, message: data.result }
      : error;
  const groupCode = botGroupRuntimeFailureCode(normalizedForGroupCode);
  const parsedError = parseAgentErrorCode(text);
  const errorStatus =
    typeof data?.errorStatus === 'number'
      ? data.errorStatus
      : typeof data?.status === 'number'
        ? data.status
        : undefined;
  if (
    groupCode === 'QUOTA_EXCEEDED' ||
    (parsedError?.code === 'PLUGIN_ENGINE_POOL_UNAVAILABLE' && parsedError.fallback.split('\n', 1)[0] === 'quota') ||
    isBillingDepletionError(normalizedForGroupCode) ||
    isModelGroupConnectionOutOfCredit({
      message: text,
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(sdkError ? { sdkError } : {}),
      ...(reason ? { reason } : {}),
    }) ||
    reason === 'acp-usage-limit' ||
    Boolean(data?.providerGroupUsageLimit) ||
    (text.length > 0 && (
      isAccountUsageLimitReachedText(text) ||
      isClaudeUsageLimitMessage(text) ||
      ACCOUNT_LIMIT_TAG_RE.test(text) ||
      isMemberBudgetPaused(text)
    ))
  ) {
    return 'quota-exceeded';
  }
  const parsedCode = parsedError?.code;
  const rawCode = typeof data?.code === 'string' ? data.code.trim().toUpperCase() : undefined;
  const hasBracketedModelCode = text.length > 0
    && [...text.matchAll(BRACKETED_ERROR_CODE_RE)].some((match) => MODEL_UNAVAILABLE_CODES.has(match[1]!));
  if (
    groupCode === 'MODEL_UNAVAILABLE' ||
    reason === 'model_unavailable' ||
    reason === 'user_model_access_denied' ||
    sdkError === 'model_not_found' ||
    sdkError === 'user_model_access_denied' ||
    (parsedCode !== undefined && MODEL_UNAVAILABLE_CODES.has(parsedCode)) ||
    (rawCode !== undefined && MODEL_UNAVAILABLE_CODES.has(rawCode)) ||
    hasBracketedModelCode ||
    (text.length > 0 && MODEL_UNAVAILABLE_TEXT_RE.test(text))
  ) {
    return 'model-unavailable';
  }
  return null;
}

export function classifyChildTaskTerminalEventFailure(
  event: AgentEvent,
): ChildTaskTerminalFailureKind | null {
  const outcome = resolveProductTerminalOutcome(event);
  const eventReason = asRecord(event.data)?.reason;
  if (outcome.status !== 'error' || eventReason === ACP_ACTION_REQUIRED_REASON || eventReason === ACP_POLICY_REFUSAL_REASON) return null;
  return (
    classifyChildTaskTerminalFailure(event.data) ??
    (outcome.diagnostic ? classifyChildTaskTerminalFailure(outcome.diagnostic) : null)
  );
}

export type ChildTaskFailureExecutionKey =
  | { readonly instanceId: string; readonly generation: number }
  | { readonly undispatchedClientId: string };

export function childTaskFailureClientId(
  childId: string,
  execution: ChildTaskFailureExecutionKey,
): string {
  const key = 'undispatchedClientId' in execution
    ? [childId, 'undispatched', execution.undispatchedClientId]
    : [childId, execution.instanceId, execution.generation];
  return CHILD_TASK_FAILURE_CLIENT_ID_PREFIX + createHash('sha256').update(JSON.stringify(key)).digest('hex');
}

function childTaskFailureMessage(
  kind: ChildTaskTerminalFailureKind,
  link: string,
): string {
  const reason = kind === 'model-unavailable'
    ? '当前模型不可用且自动恢复未成功。'
    : '当前模型额度已耗尽且自动恢复未成功。';
  return `你创建的子任务已停止。${reason}此回执仅供知悉。\n${link}`;
}

export interface ChildTaskFailureReceiptSendInput {
  targetSessionId: string;
  clientId: string;
  message: string;
  authorizationGuard: BotAuthorizationInputGuard;
}

async function resolveChildTaskFailureRecipient(
  db: Pick<DbClient, 'queryOne'>,
  root: string,
  childId: string,
  guards: {
    isSharedTask?: (sessionId: string) => boolean;
    isBotShadowed?: (botId: string) => boolean;
  },
): Promise<string | null> {
  if (guards.isSharedTask?.(childId)) return null;
  const child = await db.queryOne<{ origin: string }>(`
    SELECT created_by_session AS origin FROM sessions
    WHERE id = ? AND source = 'desktop' AND status = 'active' AND hidden_at IS NULL
      AND orca_role IS NULL AND orca_remote_lead IS NULL AND remote_host_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM bot_session_links WHERE session_id = sessions.id)
  `, [childId]);
  const origin = parseSessionCreatedBy(child?.origin);
  if (!origin || origin.deviceId || origin.sessionId === childId) return null;
  if (guards.isSharedTask?.(origin.sessionId)) return null;

  const openerKind = await db.queryOne<{ source: string; hasBotLink: number }>(`
    SELECT s.source AS source,
      CASE WHEN EXISTS (SELECT 1 FROM bot_session_links WHERE session_id = s.id) THEN 1 ELSE 0 END AS hasBotLink
    FROM sessions s
    WHERE s.id = ?
  `, [origin.sessionId]);
  if (!openerKind) return null;

  if (origin.botId || openerKind.source === 'bot' || openerKind.hasBotLink === 1) {
    const recipient = await db.queryOne<{ id: string; botId: string }>(`
      SELECT target.id, b.id AS botId FROM bot_profiles b
      JOIN bot_session_links opener ON opener.bot_id = b.id AND opener.session_id = ?
      JOIN sessions source ON source.id = opener.session_id
      JOIN bot_session_links canonical ON canonical.bot_id = b.id AND canonical.session_id = b.canonical_session_id
      JOIN sessions target ON target.id = canonical.session_id
      WHERE b.status = 'active' AND canonical.role = 'canonical' AND canonical.archived_at IS NULL
        AND opener.role IN ('canonical', 'thread', 'group', 'channel', 'routine', 'collab') AND opener.archived_at IS NULL
        AND (source.source = 'bot' OR opener.role = 'collab') AND source.status = 'active' AND source.remote_host_id IS NULL
        AND target.source = 'bot' AND target.status = 'active' AND target.remote_host_id IS NULL
    `, [origin.sessionId]);
    if (!recipient || (origin.botId && origin.botId !== recipient.botId)) return null;
    if (guards.isBotShadowed?.(recipient.botId) || guards.isSharedTask?.(recipient.id)) return null;
    const creation = waitForPendingTeammateTaskCreation(childId);
    const isAuthorized = async () => {
      const entry = (await readTaskResponsibilities(root, recipient.botId))[childId];
      return entry?.created === true && entry.responsible !== false;
    };
    if (await isAuthorized()) return recipient.id;
    if (!creation) return null;
    await creation;
    return (await isAuthorized()) ? recipient.id : null;
  }

  const desktopOpener = await db.queryOne<{ id: string }>(`
    SELECT id FROM sessions
    WHERE id = ? AND source = 'desktop' AND status = 'active' AND hidden_at IS NULL
      AND remote_host_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM bot_session_links WHERE session_id = sessions.id)
  `, [origin.sessionId]);
  if (!desktopOpener) return null;
  return desktopOpener.id;
}

export async function deliverChildTaskFailureReceipt(
  input: {
    sessionId: string;
    failureKind: ChildTaskTerminalFailureKind;
    execution: ChildTaskFailureExecutionKey;
  },
  deps: {
    db: Pick<DbClient, 'queryOne'>;
    root: string;
    deviceId: string;
    isSharedTask?: (sessionId: string) => boolean;
    isBotShadowed?: (botId: string) => boolean;
    assertCurrent(): void;
    send(input: ChildTaskFailureReceiptSendInput): Promise<{ ok: boolean }>;
  },
): Promise<boolean> {
  deps.assertCurrent();
  const recipient = () => resolveChildTaskFailureRecipient(deps.db, deps.root, input.sessionId, {
    isSharedTask: deps.isSharedTask,
    isBotShadowed: deps.isBotShadowed,
  });
  const targetSessionId = await recipient();
  deps.assertCurrent();
  if (!targetSessionId) return false;
  const validate = async () => {
    deps.assertCurrent();
    if (await recipient() !== targetSessionId) throw new Error('CREATOR_CHANGED');
    deps.assertCurrent();
  };
  const link = buildSessionDeepLink(input.sessionId, { deviceId: deps.deviceId });
  const result = await runTaskActionRequest(() => deps.send({
    targetSessionId,
    clientId: childTaskFailureClientId(input.sessionId, input.execution),
    message: childTaskFailureMessage(input.failureKind, link),
    authorizationGuard: { validate, assertCurrent: deps.assertCurrent },
  }));
  if (!result.ok) throw new Error('RECEIPT_UNAVAILABLE');
  return true;
}

export interface DeferredChildTaskFailureEntry<Db = unknown> {
  readonly owner: ProductTurnFailureOwner;
  readonly failureKind: ChildTaskTerminalFailureKind;
  readonly recoveryLease: object;
  readonly db: Db;
}

export function createDeferredChildTaskFailureTracker<Db = unknown>() {
  const pending = new Map<string, DeferredChildTaskFailureEntry<Db>>();
  return {
    defer(sessionId: string, entry: DeferredChildTaskFailureEntry<Db>): void {
      pending.set(sessionId, entry);
    },
    take(sessionId: string): DeferredChildTaskFailureEntry<Db> | undefined {
      const entry = pending.get(sessionId);
      if (entry) pending.delete(sessionId);
      return entry;
    },
    clear(sessionId: string): void {
      pending.delete(sessionId);
    },
    clearAll(): void {
      pending.clear();
    },
  };
}
