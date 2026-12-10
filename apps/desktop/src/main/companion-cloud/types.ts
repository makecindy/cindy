export type CompanionApi = <T>(route: string, method?: string, data?: unknown, actorId?: string) => Promise<T>;

export const companionAutomationRestoreIssues = ['agent-location', 'bound-model-selection', 'configuration'] as const;
export type CompanionAutomationRestoreIssue = typeof companionAutomationRestoreIssues[number];

export type CompanionAutomationRestoreResult = CompanionAutomationRestoreIssue | 'retired-review';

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

export function isOversizedMemoryRestoreError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ((error as { code?: unknown }).code === 'shard-too-large') return true;
  return /\b(?:memory:)?shard-too-large\b/.test(error.message);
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
