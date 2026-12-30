import { AsyncLocalStorage } from 'node:async_hooks';
import { isMissingBotModelError } from '../../shared/ipc-errors.js';

export type CompanionApi = <T>(route: string, method?: string, data?: unknown, actorId?: string) => Promise<T>;

const companionRequestGuards = new AsyncLocalStorage<(() => void) | undefined>();

export function currentCompanionRequestGuard(): (() => void) | undefined {
  return companionRequestGuards.getStore();
}

export function withoutCompanionRequestGuard<T>(run: () => T): T {
  return companionRequestGuards.run(undefined, run);
}

export function withCompanionRequestGuard<T>(assertCurrent: (() => void) | undefined, run: () => Promise<T>): Promise<T> {
  if (!assertCurrent) return run();
  const outer = companionRequestGuards.getStore();
  const combined = outer && outer !== assertCurrent ? () => { outer(); assertCurrent(); } : assertCurrent;
  combined();
  return companionRequestGuards.run(combined, run);
}

export const companionAutomationRestoreIssues = ['agent-location', 'bound-model-selection', 'configuration'] as const;
export type CompanionAutomationRestoreIssue = typeof companionAutomationRestoreIssues[number];

export type CompanionAutomationRestoreResult = CompanionAutomationRestoreIssue | 'retired-review';

export class CompanionAvatarSyncError extends Error {}

export interface CompanionLog {
  warn: (message: string, meta?: Record<string, unknown>) => void;
  info?: (message: string, meta?: Record<string, unknown>) => void;
}

export function chatRejection(error: unknown, status: number, code: string): Record<string, unknown> | null {
  if (!(error instanceof Error) || error.message !== code) return null;
  if ((error as { status?: unknown }).status !== status) return null;
  const details = (error as { details?: unknown }).details;
  return details && typeof details === 'object' && !Array.isArray(details) ? details as Record<string, unknown> : {};
}

export function errorCode(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 80) : 'UNKNOWN';
}

const STRUCTURED_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const MODEL_UNAVAILABLE_CODES = new Set(['PROVIDER_ROUTE_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'BOT_MODEL_REQUIRED']);

export function structuredErrorCode(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const reason = (error as { reason?: unknown }).reason;
  if (typeof reason === 'string' && STRUCTURED_ERROR_CODE.test(reason)) return reason;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && STRUCTURED_ERROR_CODE.test(code)) return code;
  return null;
}

export function isCompanionModelUnavailableError(error: unknown): boolean {
  if (isMissingBotModelError(error)) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'SessionModelUnavailableError') return true;
  const structured = structuredErrorCode(error);
  return structured !== null && MODEL_UNAVAILABLE_CODES.has(structured);
}

export function isOversizedMemoryRestoreError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'shard-too-large') return true;
  if (code !== undefined && code !== 'INVALID_PARAMS') return false;
  const prefix = '[INVALID_PARAMS] ';
  const message = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
  const tag = 'memory:shard-too-large';
  return message === tag || message.startsWith(`${tag} `);
}

const TRANSPORT_CODES = /^(REQUEST_TIMEOUT|CHAT_ENDPOINT_UNAVAILABLE|ECONN\w*|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE)$/;
export function isUnreachable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number') return status >= 500 || status === 408 || status === 429;
  const code = (error as { code?: unknown }).code;
  return TRANSPORT_CODES.test(error.message) || (typeof code === 'string' && TRANSPORT_CODES.test(code));
}

const TRANSIENT_ATTACHMENT = /^(MEDIA_DOWNLOAD_FAILED|OWNER_CHANGED|fetch failed|net::ERR_\w+)$/;
const SIGNED_URL_FAILURE = /^MEDIA_(UPLOAD|DOWNLOAD)_FAILED$/;
export function isTransientAttachmentFailure(error: unknown): boolean {
  if (isUnreachable(error)) return true;
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number') return SIGNED_URL_FAILURE.test(error.message) && (status === 401 || status === 403);
  return TRANSIENT_ATTACHMENT.test(error.message) || error.name === 'TimeoutError' || error.name === 'AbortError';
}
