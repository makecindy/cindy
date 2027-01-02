import type { BotGroupErrorCode, BotGroupFailure, BotGroupSlowmodeScope } from '../../shared/botGroupChat.js';

export class ChatResponseError extends Error {
  constructor(code: string, readonly status: number, readonly retryAt?: number, readonly details?: unknown,
    readonly serviceRetryAt?: number) { super(code); }
}

export function isSlowmodeLimitedError(error: unknown): boolean {
  return error instanceof ChatResponseError && error.message === 'SLOWMODE_LIMITED';
}

export function readSlowmodeRetryInfo(error: unknown, now = Date.now()): {
  retryAfterMs?: number;
  retryAt?: number;
  slowmodeScope?: BotGroupSlowmodeScope;
} {
  if (!(error instanceof ChatResponseError) || error.message !== 'SLOWMODE_LIMITED') return {};
  const details = error.details && typeof error.details === 'object' && !Array.isArray(error.details)
    ? error.details as Record<string, unknown>
    : undefined;
  const rawScope = details?.scope;
  const slowmodeScope: BotGroupSlowmodeScope | undefined = rawScope === 'topic_post' || rawScope === 'message'
    ? rawScope
    : undefined;
  let retryAt = typeof error.retryAt === 'number' && Number.isFinite(error.retryAt) ? error.retryAt : undefined;
  if (typeof details?.retryAt === 'number' && Number.isFinite(details.retryAt)) {
    retryAt = details.retryAt;
  } else if (typeof details?.retryAt === 'string') {
    const parsed = Date.parse(details.retryAt);
    if (Number.isFinite(parsed)) retryAt = parsed;
  }
  let retryAfterMs = typeof details?.retryAfterMs === 'number' && Number.isFinite(details.retryAfterMs) && details.retryAfterMs > 0
    ? Math.ceil(details.retryAfterMs)
    : undefined;
  if (retryAfterMs === undefined && retryAt !== undefined && retryAt > now) {
    retryAfterMs = Math.ceil(retryAt - now);
  }
  if (retryAt === undefined && retryAfterMs !== undefined) {
    retryAt = now + retryAfterMs;
  }
  return {
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(slowmodeScope ? { slowmodeScope } : {}),
  };
}

export function rateLimitDeadline(error: unknown, fallbackMs: number, now = Date.now()): number | undefined {
  if (!(error instanceof ChatResponseError) || error.status !== 429 || isSlowmodeLimitedError(error)) return undefined;
  return Math.max(now + 1_000, error.retryAt ?? now + fallbackMs);
}

export const CHAT_AUTH_RETRY_MS = 60_000;
export const CHAT_REFRESHABLE_ERROR_CODES = new Set(['TOKEN_EXPIRED', 'INVALID_TOKEN', 'AUTH_REQUIRED']);
export const recoverableAuth = (error: ChatResponseError) => error.status === 401
  && (CHAT_REFRESHABLE_ERROR_CODES.has(error.message) || error.message === 'INVALID_CHAT_RESPONSE');
export const retryableResponse = (error: ChatResponseError) => !isSlowmodeLimitedError(error) && (recoverableAuth(error)
  || error.status >= 500 || [408, 429].includes(error.status));
export const LOCAL_FILE_REFUSALS = new Set(['ATTACHMENT_TOO_LARGE', 'ATTACHMENT_UNAVAILABLE']);
const TRANSIENT_FS_CODES = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EMFILE', 'ENFILE', 'ENOMEM', 'EIO']);
export function fileRefusedHere(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof ChatResponseError) return false;
  if (LOCAL_FILE_REFUSALS.has(error.message)) return true;
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  return typeof syscall === 'string' && typeof code === 'string' && !TRANSIENT_FS_CODES.has(code);
}

export function isPermanentAttachmentUploadError(error: unknown): boolean {
  if (fileRefusedHere(error)) return true;
  const { code, status } = chatErrorDiagnostic(error);
  if (['INVALID_MEDIA_URL', 'ERR_INVALID_URL'].includes(code)) return true;
  if (error instanceof ChatResponseError) {
    if (retryableResponse(error)) return false;
    if (['AUTH_REQUIRED', 'PERMISSION_DENIED', 'NOT_FOUND', 'GROUP_DISSOLVED', 'GROUP_ARCHIVED']
      .includes(chatGroupFailure(error).errorCode)) return false;
    return !['STALE_EXECUTOR', 'STALE_EXECUTION', 'EXECUTION_EXPIRED', 'OPERATION_CONFLICT'].includes(code);
  }
  return code === 'MEDIA_UPLOAD_FAILED' && status !== undefined
    && status >= 400 && status < 500 && ![408, 429].includes(status);
}

export function chatErrorDiagnostic(error: unknown): { code: string; status?: number } {
  const value = error as { code?: unknown; message?: unknown; status?: unknown; name?: unknown } | null;
  const candidate = typeof value?.code === 'string' ? value.code : value?.message;
  const code = typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(candidate)
    ? candidate : value?.name === 'TimeoutError' || value?.name === 'AbortError' ? 'REQUEST_TIMEOUT' : 'UNKNOWN';
  return { code, ...(typeof value?.status === 'number' && Number.isInteger(value.status) ? { status: value.status } : {}) };
}

export function missingGroupCode(code: string): string {
  return code === 'NOT_A_GROUP' ? 'CONVERSATION_NOT_FOUND' : code;
}

export function contentShapes(content: unknown): Array<{ type: string; namespace?: string; schemaRevision?: number }> | undefined {
  if (!Array.isArray(content)) return undefined;
  return content.map(block => {
    const value = block && typeof block === 'object' ? block as Record<string, unknown> : {};
    return { type: typeof value.type === 'string' ? value.type : 'unknown',
      ...(typeof value.namespace === 'string' ? { namespace: value.namespace } : {}),
      ...(typeof value.schemaRevision === 'number' && Number.isInteger(value.schemaRevision)
        ? { schemaRevision: value.schemaRevision } : {}) };
  });
}

const DETAIL_KEY_ALLOWLIST = new Set(['field', 'fields', 'path', 'paths', 'code', 'reason', 'type', 'namespace', 'index', 'expected', 'allowed']);
const DETAIL_KEY = /^[A-Za-z_$][\w$]{0,63}$/;
const DETAIL_PATH = /^[A-Za-z_$][\w$]*(?:\[\d+\])?(?:\.[A-Za-z_$][\w$]*(?:\[\d+\])?)+$/;
const DETAIL_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

export function detailsDiagnostic(details: unknown): unknown {
  const narrow = (value: unknown, depth: number, key: string | null): unknown => {
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') {
      const named = key !== null && DETAIL_KEY_ALLOWLIST.has(key);
      return named && (DETAIL_PATH.test(value) || DETAIL_CODE.test(value)) ? value : `<text:${value.length}>`;
    }
    if (depth >= 3) return undefined;
    if (Array.isArray(value)) {
      const items = value.slice(0, 20).map(item => narrow(item, depth + 1, key)).filter(item => item !== undefined);
      return items.length ? items : undefined;
    }
    if (typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>).slice(0, 20).flatMap(([entryKey, item]) => {
        const narrowed = narrow(item, depth + 1, entryKey);
        return narrowed === undefined || !DETAIL_KEY.test(entryKey) ? [] : [[entryKey, narrowed] as const];
      });
      return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return undefined;
  };
  return narrow(details, 0, null);
}

const REQUEST_FRAMES = new Set(['request', 'api', 'workApi', 'foregroundApi', 'backgroundApi']);
const STACK_FRAME = /^\s*at (?:async )?(?:(?:new )?([\w$.<>]+) \()?(.+?):(\d+):\d+\)?$/;

export function chatRequestCaller(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  const frames: string[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const match = STACK_FRAME.exec(line);
    if (!match) continue;
    const name = match[1]?.split('.').pop() ?? '';
    const file = match[2]!.split(/[\\/]/).pop()!.split('?')[0]!;
    if (match[2]!.startsWith('node:') || REQUEST_FRAMES.has(name) || !/^[\w.$-]+$/.test(file)) continue;
    frames.push(`${/^[\w$<>]*$/.test(name) ? name : ''}@${file}:${match[3]}`);
    if (frames.length === 2) break;
  }
  return frames.length ? frames.join(' < ') : undefined;
}

const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOM_ID_COLLECTIONS = new Set(['messages', 'media', 'plans', 'executions']);

export function chatRouteNonIds(route: string): string[] {
  const [, root, rootId, collection, itemId, nextSegment] = route.split('?')[0]!.split('/');
  const nonIds: string[] = [];
  const inspect = (slot: string, value: string | undefined) => {
    if (value && !CHAT_ID.test(value)) nonIds.push(slot);
  };
  if (root === 'actors' || root === 'conversations') inspect(root, rootId);
  if (root === 'conversations') {
    if (collection === 'messages' && itemId === 'search' && nextSegment === undefined) return nonIds;
    if (collection && ROOM_ID_COLLECTIONS.has(collection)) inspect(collection, itemId);
    if (collection === 'mask' && itemId === 'executions') inspect('executions', nextSegment);
  }
  return nonIds;
}

export function chatGroupFailure(error: unknown): BotGroupFailure {
  const { code: raw, status } = chatErrorDiagnostic(error);
  const code = missingGroupCode(raw);
  let errorCode: BotGroupErrorCode;
  if (['PLAN_OPEN', 'PLAN_CLOSED', 'TURN_ALREADY_STARTED', 'MENTION_UNAVAILABLE', 'ALL_BOTS_MENTION_DISABLED', 'ALL_HUMANS_MENTION_FORBIDDEN', 'MEMBER_LIMIT', 'MEMBER_UNAVAILABLE', 'HOST_NOT_READY',
    'INVALID_ATTACHMENT', 'ATTACHMENT_UNAVAILABLE', 'ATTACHMENT_TOO_LARGE', 'MEDIA_UPLOAD_FAILED',
    'LIFECYCLE_UNAVAILABLE', 'LAST_OWNER', 'AUTH_REQUIRED', 'IMPORT_PENDING', 'REQUEST_TIMEOUT', 'REVISION_CONFLICT', 'QUOTE_UNAVAILABLE',
    'TOPIC_POST_FORBIDDEN', 'THREAD_SHARE_FORBIDDEN', 'TOPIC_ROOT_DELETED', 'MESSAGE_DELETE_FORBIDDEN',
    'SLOWMODE_LIMITED', 'TOPIC_LOCKED', 'TOPIC_LOCK_FORBIDDEN', 'TOPIC_RENAME_FORBIDDEN', 'TOPIC_TITLE_REQUIRED',
    'STOP_OWNERSHIP_UNKNOWN', 'NOTHING_TO_STOP'].includes(code)) errorCode = code as BotGroupErrorCode;
  else if (code === 'CONVERSATION_NOT_FOUND' || code === 'OWNER_CHANGED') errorCode = 'NOT_FOUND';
  else if (['ROLE_REQUIRED', 'ACTOR_NOT_OWNED', 'OWNER_REQUIRED'].includes(code) || status === 403) errorCode = 'PERMISSION_DENIED';
  else if (status === 401) errorCode = 'AUTH_REQUIRED';
  else if (code === 'CHAT_UNAVAILABLE' || code === 'CHAT_ENDPOINT_UNAVAILABLE' || code === 'INVALID_CHAT_ENDPOINT' || ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) errorCode = 'CHAT_UNAVAILABLE';
  else if (code === 'ETIMEDOUT' || code === 'ECONNRESET') errorCode = 'REQUEST_TIMEOUT';
  else if (code.startsWith('FILE_PEER_') || code.startsWith('DEVICE_LINK_')) errorCode = 'ATTACHMENT_UNAVAILABLE';
  else if (['INVALID_MEDIA_URL', 'MEDIA_STORAGE_UNAVAILABLE', 'UPLOAD_QUOTA', 'UPLOAD_MISMATCH', 'MEDIA_NOT_FOUND', 'UPLOAD_EXPIRED'].includes(code)) errorCode = 'MEDIA_UPLOAD_FAILED';
  else if (code === 'ENOENT' || code === 'EACCES') errorCode = 'INVALID_ATTACHMENT';
  else if (code === 'CONVERSATION_DISSOLVED') errorCode = 'GROUP_DISSOLVED';
  else if (code === 'CONVERSATION_ARCHIVED') errorCode = 'GROUP_ARCHIVED';
  else if (code === 'INVALID_INPUT' || code === 'INVALID_PARAMS') errorCode = 'INVALID_PARAMS';
  else errorCode = 'SERVICE_ERROR';
  const slowmode = errorCode === 'SLOWMODE_LIMITED' ? readSlowmodeRetryInfo(error) : {};
  return { ok: false, errorCode, message: errorCode, ...slowmode };
}


const uploadRetryDeadlines = new WeakMap<Error, number>();
export function rememberUploadRetryDeadline(error: Error, deadline: number): void {
  uploadRetryDeadlines.set(error, deadline);
}
export function chatRetryDeadline(error: unknown): number {
  if (!(error instanceof Error)) return 0;
  const deadline = ('serviceRetryAt' in error ? error.serviceRetryAt : undefined)
    ?? ('retryAt' in error ? error.retryAt : undefined);
  return Math.max(uploadRetryDeadlines.get(error) ?? 0,
    typeof deadline === 'number' && Number.isFinite(deadline) ? deadline : 0);
}
