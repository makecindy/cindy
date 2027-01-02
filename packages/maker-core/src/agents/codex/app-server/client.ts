import { stripCodexHttpDiagnosticTrailer } from '@cindy/maker-shared/error-redaction';
import type { Logger } from '../../../interfaces/logger.js';
import {
  JSONRPC_ERROR_CODE,
  Method,
  type ClientInfo,
  type IncomingMessage,
  type InitializeCapabilities,
  type InitializeParams,
  type InitializeResponse,
  type JsonRpcErrorObject,
  type JsonRpcId,
} from './protocol.js';
import { isCodexResponseTimingLine, parseCodexResponseTiming, type CodexResponseTiming } from './response-timing.js';
import { normalizeRustTracingLine, parseRustTracingEvent, readRustTracingField, type RustTracingEvent } from './rust-tracing.js';
import type { BoundedLineReader, RequestDelivery, Transport } from './transport.js';

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const OVERSIZED_ENVELOPE_PEEK_CHARS = 4_096;
const MAX_STDERR_LOG_CHARS = 2_000;

function validateTurnEncoding(method: string) {
  return (key: string, value: unknown) => {
    const invalidKey = !key.isWellFormed();
    const text = invalidKey ? key : value;
    if (typeof text === 'string' && !text.isWellFormed()) {
      const field = invalidKey ? 'field name' : key === 'text' ? 'text' : 'params';
      const offset = text.search(/[\uD800-\uDFFF]/u);
      throw new TypeError(`Codex ${method}: invalid Unicode in ${field} at UTF-16 offset ${offset}`);
    }
    return value;
  };
}

export class AppServerMessageTooLargeError extends Error {
  constructor(
    public readonly method: string,
    public readonly length: number,
    public readonly limit: number,
  ) {
    super(`codex app-server ${method} response exceeds maxLineBytes (${length} > ${limit})`);
    this.name = 'AppServerMessageTooLargeError';
  }
}

export interface OversizedNotification {
  method: string;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  itemType?: string;
  itemStatus?: string;
  turn?: Record<string, unknown>;
  length: number;
}

interface OversizedEnvelope extends Partial<Omit<OversizedNotification, 'length'>> {
  id?: JsonRpcId;
}

type EnvelopeScope = 'message' | 'params' | 'item' | 'turn';

const ENVELOPE_MEMBER_RE = /\s*"((?:[^"\\]|\\.)*)"\s*:\s*/y;
const ENVELOPE_SCALAR_RE = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const ENVELOPE_SEPARATOR_RE = /\s*([,}])/y;
const ENVELOPE_PARAMS_END_RE = /\}\s*(?:,\s*"emittedAtMs"\s*:\s*-?(?:0|[1-9]\d*)\s*)?\}\s*$/;

function recordEnvelopeMember(
  envelope: OversizedEnvelope,
  scope: EnvelopeScope,
  key: string,
  raw: string,
): void {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return;
  }
  if (scope === 'message') {
    if (key === 'id' && (typeof value === 'number' || typeof value === 'string')) envelope.id = value;
    else if (key === 'method' && typeof value === 'string') envelope.method = value;
    return;
  }
  if (typeof value !== 'string') return;
  if (scope === 'params') {
    if (key === 'threadId') envelope.threadId ??= value;
    else if (key === 'turnId') envelope.turnId ??= value;
  } else if (scope === 'turn') {
    if (key === 'id') envelope.turnId ??= value;
  } else if (key === 'id') {
    envelope.itemId = value;
  } else if (key === 'type') {
    envelope.itemType = value;
  } else if (key === 'status') {
    envelope.itemStatus = value;
  }
}

function readEnvelopeMembers(text: string, envelope: OversizedEnvelope): void {
  let pos = text.search(/\S/);
  if (pos < 0 || text[pos] !== '{') return;
  pos += 1;
  const scopes: EnvelopeScope[] = ['message'];
  for (;;) {
    const current = scopes[scopes.length - 1]!;
    ENVELOPE_MEMBER_RE.lastIndex = pos;
    const member = ENVELOPE_MEMBER_RE.exec(text);
    if (!member) return;
    pos = ENVELOPE_MEMBER_RE.lastIndex;
    const key = member[1]!;
    const nested = current === 'message' && key === 'params'
      ? 'params'
      : current === 'params' && (key === 'item' || key === 'turn')
        ? key
        : null;
    if (nested && text[pos] === '{') {
      scopes.push(nested);
      if (nested === 'turn') envelope.turn ??= {};
      pos += 1;
      continue;
    }
    ENVELOPE_SCALAR_RE.lastIndex = pos;
    const scalar = ENVELOPE_SCALAR_RE.exec(text);
    if (!scalar) return;
    ENVELOPE_SEPARATOR_RE.lastIndex = ENVELOPE_SCALAR_RE.lastIndex;
    let separator = ENVELOPE_SEPARATOR_RE.exec(text);
    if (!separator) return;
    pos = ENVELOPE_SEPARATOR_RE.lastIndex;
    recordEnvelopeMember(envelope, current, key, scalar[0]);
    while (separator[1] === '}') {
      scopes.pop();
      if (scopes.length === 0) return;
      ENVELOPE_SEPARATOR_RE.lastIndex = pos;
      separator = ENVELOPE_SEPARATOR_RE.exec(text);
      if (!separator) return;
      pos = ENVELOPE_SEPARATOR_RE.lastIndex;
    }
  }
}

function readTrailingMembers(line: string, scope: 'params' | 'turn'): Record<string, unknown> | null {
  const tail = line.slice(-OVERSIZED_ENVELOPE_PEEK_CHARS);
  const paramsEnd = ENVELOPE_PARAMS_END_RE.exec(tail);
  if (!paramsEnd) return null;
  let body = tail.slice(0, paramsEnd.index);
  if (scope === 'turn') {
    body = body.trimEnd();
    if (!body.endsWith('}')) return null;
    body = body.slice(0, -1);
  }
  for (let pos = body.indexOf(',"'); pos !== -1; pos = body.indexOf(',"', pos + 1)) {
    try {
      const members: unknown = JSON.parse(`{${body.slice(pos + 1)}}`);
      if (members && typeof members === 'object') return members as Record<string, unknown>;
    } catch {
    }
  }
  return null;
}

function peekOversizedEnvelope(line: string): OversizedEnvelope {
  const envelope: OversizedEnvelope = {};
  readEnvelopeMembers(line.slice(0, OVERSIZED_ENVELOPE_PEEK_CHARS), envelope);
  if (envelope.turn) {
    Object.assign(envelope.turn, readTrailingMembers(line, 'turn'));
  } else if (envelope.threadId === undefined || envelope.turnId === undefined) {
    const params = readTrailingMembers(line, 'params');
    if (typeof params?.threadId === 'string') envelope.threadId ??= params.threadId;
    if (typeof params?.turnId === 'string') envelope.turnId ??= params.turnId;
  }
  return envelope;
}

export class AppServerResponseError extends Error {
  readonly detail: string;
  readonly code: number;
  readonly data: unknown;

  constructor(readonly method: string, error: JsonRpcErrorObject) {
    super(`codex app-server ${method} error ${error.code}: ${error.message}`);
    this.detail = error.message;
    this.code = error.code;
    this.data = error.data;
  }
}

export function codexThreadStartupRejection(error: unknown): 'model-not-found' | 'http-not-found' | undefined {
  if (!(error instanceof Error) || !(error.cause instanceof AppServerResponseError)) return;
  const rpc = error.cause;
  if (rpc.method !== Method.ThreadStart && rpc.method !== Method.ThreadResume) return;
  const data = rpc.data;
  const hasModelCode = (value: unknown): boolean => isRecord(value) && (
    value.code === 'model_not_found' || (isRecord(value.error) && value.error.code === 'model_not_found')
  );
  if (hasModelCode(data) || (isRecord(data) && data.codexErrorInfo === 'modelNotFound')) return 'model-not-found';
  const detail = rpc.detail.trim();
  if (/^model_not_found(?:\s*:|$)/i.test(detail)) return 'model-not-found';
  const status = /^(?:unexpected status|HTTP)\s+(?:(404)(?:\s+not found)?|400(?:\s+bad request)?)\s*:\s*/i.exec(detail);
  const body = (status ? stripCodexHttpDiagnosticTrailer(detail.slice(status[0].length)) : detail).trim();
  if (body.startsWith('{')) {
    try {
      if (hasModelCode(JSON.parse(body))) return 'model-not-found';
    } catch {}
  }
  if (status?.[1] || /^(?:unexpected status\s+|HTTP\s+)?404(?:\s*(?::[ \t]*)?not found)?[.\s]*$/i.test(detail)) {
    return 'http-not-found';
  }
}

export class AppServerRequestTimeoutError extends Error {
  constructor(
    public readonly method: string,
    public readonly timeoutMs: number,
    detail?: string,
  ) {
    super(`codex app-server ${method} timed out after ${timeoutMs}ms${detail ? ` (${detail})` : ''}`);
    this.name = 'AppServerRequestTimeoutError';
  }
}

export interface RequestProgressDeadline {
  lastProgressAt(): number | null;
  lastApprovalAt?(): number | undefined;
  idleMs: number;
  maxMs: number;
  describe?(): string;
}

const MAX_ABANDONED_REQUEST_TOMBSTONES = 128;
const MAX_TRACKED_CREDENTIAL_GENERATIONS = 512;
const MAX_PENDING_TURN_STARTS_PER_THREAD = 32;
const MAX_UNBOUND_TURN_STARTS_PER_THREAD = 32;

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function turnCredentialKey(threadId: string, turnId: string): string {
  return `${threadId}\0${turnId}`;
}

function extractTurnIdFromContainer(value: unknown): string | undefined {
  return isRecord(value) && isRecord(value.turn) ? readNonEmptyString(value.turn.id) : undefined;
}

function extractThreadIdFromContainer(value: unknown): string | undefined {
  return isRecord(value) && isRecord(value.thread) ? readNonEmptyString(value.thread.id) : undefined;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value as K | undefined;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function resolveUniformGeneration(
  values: Iterable<string | null>,
): { found: true; value: string | null } | { found: false } {
  let hasValue = false;
  let uniform: string | null = null;
  for (const value of values) {
    if (!hasValue) {
      hasValue = true;
      uniform = value;
      continue;
    }
    if (value !== uniform) {
      return { found: false };
    }
  }
  return hasValue ? { found: true, value: uniform } : { found: false };
}
function normalizeStderrLine(line: string): string {
  if (line.length <= MAX_STDERR_LOG_CHARS) return line;
  const omitted = line.length - MAX_STDERR_LOG_CHARS;
  return `${line.slice(0, MAX_STDERR_LOG_CHARS)}... [truncated ${omitted} chars]`;
}

const NORMALIZE_ORPHAN_OUTPUT_RE =
  /^Orphan (?:function call|custom tool call|tool search) output for call id:\s*\S+$/;

const DELETE_FAILURE_RE = /^fail to delete session(?::\s*|$)/i;
const ALREADY_CLOSED_SESSION_RE =
  /^(?:(?:unexpected server response:\s*)?(?:DELETE returned\s+)?(?:HTTP\s+)?(?:404(?::?\s+(?:Not Found|Unknown session|Session not found))?|410(?::?\s+(?:Gone|Unknown session|Session (?:not found|expired|retired|closed|gone)))?)|Unknown session|Session not found)$/i;
const CLOSED_CONNECTION_RE = /^(?:connection refused|channel closed|broken pipe|connection reset(?: by peer)?)(?: \(os error \d+\))?$/i;
const SERVICE_CLOSE_RE = /^(?:fail to close sink|failed to close session)(?::\s*|$)/i;
const CLOSED_SERVICE_RE = /^(?:channel closed|broken pipe)(?: \(os error \d+\))?$/i;

function hasNoExtraTracingFields(event: RustTracingEvent): boolean {
  const keys = Object.keys(event.fields);
  return event.format === 'text'
    ? keys.length === 0
    : keys.length === 1 && keys[0] === 'message';
}

function isBenignCodexStderrNoise(event: RustTracingEvent, closing: boolean): boolean {
  const { target, message } = event;
  if (target === 'codex_core::context_manager::normalize' || target === 'codex_core::util') {
    return hasNoExtraTracingFields(event) && NORMALIZE_ORPHAN_OUTPUT_RE.test(message);
  }
  const details = [readRustTracingField(event, 'e'), readRustTracingField(event, 'error')]
    .filter((value) => value !== undefined);

  if (target === 'rmcp::transport::streamable_http_client') {
    const failure = DELETE_FAILURE_RE.exec(message);
    if (failure) {
      const inlineReason = message.slice(failure[0].length);
      const reasons = inlineReason ? [inlineReason, ...details] : details;
      return reasons.length > 0 && reasons.every((reason) =>
        typeof reason === 'string' &&
        (ALREADY_CLOSED_SESSION_RE.test(reason.trim()) || (closing && CLOSED_CONNECTION_RE.test(reason.trim()))),
      );
    }
    return details.length === 0 && (
      /^Server does not support delete session\b/i.test(message) ||
      (closing && /^session cleanup timed out after\b/i.test(message))
    );
  }

  if (closing && target === 'rmcp::service') {
    const failure = SERVICE_CLOSE_RE.exec(message);
    if (!failure) return false;
    const inlineReason = message.slice(failure[0].length);
    const reasons = inlineReason ? [inlineReason, ...details] : details;
    return reasons.length > 0 && reasons.every((reason) =>
      typeof reason === 'string' && CLOSED_SERVICE_RE.test(reason.trim()),
    );
  }

  if (details.length > 0) return false;

  if (target === 'rmcp::transport::worker') {
    if (/^worker quit with reason:\s*(?:ClientClosed|Cancelled)\b/.test(message)) return true;
    if (!closing) return false;
    return (
      /^worker quit with reason:\s*(?:TransportClosed|HandlerTerminated|StreamClosed)\b/.test(message) ||
      /^worker quit with fatal:\s*(?:Transport (?:channel |\[[^\r\n\]]+\]\s*(?:channel )?)?(?:is )?closed|Channel closed)\b/i.test(
        message,
      )
    );
  }

  return closing && (target === 'codex_rmcp_client' || target.startsWith('codex_rmcp_client::')) &&
    /^Could not schedule remote MCP server process termination on drop\b/i.test(message);
}

export function classifyStderrLine(
  line: string,
  opts?: { closing?: boolean },
): 'debug' | 'warn' | 'error' {
  const plain = normalizeRustTracingLine(line);
  return classifyStderrEvent(plain, parseRustTracingEvent(plain), opts?.closing === true);
}

function classifyStderrEvent(
  plain: string,
  event: RustTracingEvent | undefined,
  closing: boolean,
): 'debug' | 'warn' | 'error' {
  if (!plain) return 'debug';
  if (event) {
    if (isBenignCodexStderrNoise(event, closing)) return 'debug';
    if (event.level === 'ERROR') return 'error';
    if (event.level === 'WARN') return 'warn';
  }
  if (/\b(warn|warning)\b/i.test(plain)) return 'warn';
  if (
    /\b(error|fatal|panic|panicked|exception|unhandled|aborted|stack backtrace)\b/i.test(plain) ||
    /^error:/i.test(plain)
  ) {
    return 'error';
  }
  return 'debug';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function classifyAuthDiagnosticReason(diagnostic: string): string {
  if (/app_session_terminated|Your session has ended/i.test(diagnostic)) {
    return 'app_session_terminated';
  }
  if (/token_invalidated|authentication token has been invalidated/i.test(diagnostic)) {
    return 'token_invalidated';
  }
  if (
    /token_revoked|authentication token has been revoked|refresh token (?:was|has been) revoked/i.test(
      diagnostic,
    )
  ) {
    return 'token_revoked';
  }
  if (/refresh token (?:was|has been) already used|refresh_token.*already used/i.test(diagnostic)) {
    return 'refresh_token_reused';
  }

  return 'token_invalidated';
}

export function detectAuthInvalidationReason(
  error: JsonRpcErrorObject,
  method?: string,
): string | null {
  const data = isRecord(error.data) ? error.data : null;
  const hasStructuredAuthSignal =
    (data?.reason === 'cloudRequirements' || data?.reason === 'cloudConfigBundle') &&
    (data?.errorCode === 'Auth' || data?.action === 'relogin');
  const isTextualConfigLoadRefreshFailure =
    !hasStructuredAuthSignal &&
    /failed to load configuration:/i.test(error.message) &&
    /access token could not be refreshed/i.test(error.message);
  const isAccountAuthRpc =
    method === Method.AccountRateLimitsRead ||
    method === Method.AccountRateLimitResetCreditConsume;
  const isCorrelatedAccountAuthFailure =
    isAccountAuthRpc &&
    /\b401\b|Unauthorized/i.test(error.message) &&
    /token_revoked|token_invalidated|refresh token (?:was|has been) revoked|refresh token was already used|refresh_token.*already used/i.test(
      error.message,
    );
  if (
    !hasStructuredAuthSignal &&
    !isTextualConfigLoadRefreshFailure &&
    !isCorrelatedAccountAuthFailure
  ) {
    return null;
  }

  const nestedError = isRecord(data?.error) ? data.error : null;
  const diagnostic = [
    error.message,
    typeof data?.message === 'string' ? data.message : '',
    typeof data?.detail === 'string' ? data.detail : '',
    typeof data?.code === 'string' ? data.code : '',
    typeof nestedError?.message === 'string' ? nestedError.message : '',
    typeof nestedError?.code === 'string' ? nestedError.code : '',
  ].join('\n');

  return classifyAuthDiagnosticReason(diagnostic);
}

const NOTIFICATION_UNAUTHORIZED_INVALIDATION_RE =
  /token_revoked|token_invalidated|authentication token has been (?:revoked|invalidated)|refresh token (?:was|has been) (?:revoked|already used)|refresh_token.*already used|app_session_terminated|Your session has ended/i;

export function detectNotificationAuthInvalidationReason(
  method: string,
  params: unknown,
): string | null {
  if (!isRecord(params)) return null;
  let err: unknown = null;
  if (method === 'error') {
    err = params.error;
  } else if (method === 'turn/completed') {
    const turn = isRecord(params.turn) ? params.turn : null;
    if (turn?.status !== 'failed') return null;
    err = turn.error;
  } else {
    return null;
  }
  if (!isRecord(err)) return null;
  const diagnostic = [
    typeof err.message === 'string' ? err.message : '',
    typeof err.additionalDetails === 'string' ? err.additionalDetails : '',
  ].filter(Boolean).join('\n');
  if (!diagnostic) return null;
  const isRefreshFailure = /Your access token could not be refreshed/i.test(diagnostic);
  const isUnauthorizedInvalidation =
    err.codexErrorInfo === 'unauthorized' &&
    NOTIFICATION_UNAUTHORIZED_INVALIDATION_RE.test(diagnostic);
  if (!isRefreshFailure && !isUnauthorizedInvalidation) return null;
  return classifyAuthDiagnosticReason(diagnostic);
}

export interface AppServerClientOptions {
  createTransport: () => Transport;
  logger: Logger;
  maxLineBytes?: number;
  onOversizedNotification?: (notification: OversizedNotification) => boolean;
  onResponseTiming?: (timing: CodexResponseTiming) => void;
  onTransportError?: (err: Error) => void;
  onExitConfirmed?: () => void;
  onAuthInvalidated?: (
    reason: string,
    context?: { credentialGeneration?: string | null },
  ) => void;
  captureCredentialGeneration?: () => string | null;
}

export type NotificationHandler = (params: unknown) => void | Promise<void>;
export type ServerRequestHandler = (
  params: unknown,
  meta: { id: JsonRpcId; method: string },
) => Promise<unknown>;

interface PendingTurnStart {
  requestId: JsonRpcId;
  credentialGeneration: string | null;
  turnId?: string;
  timedOut?: boolean;
  completed?: boolean;
}

interface TurnCredentialRecord {
  generation: string | null;
  completed: boolean;
}

interface ThreadCredentialState {
  pendingTurnStarts: PendingTurnStart[];
  unboundTurnGenerations: Array<string | null>;
  activeTurnGenerations: Map<string, string | null>;
  lastKnownGeneration?: string | null;
  inheritedFromParent: boolean;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  method: string;
  threadId?: string;
  credentialGeneration?: string | null;
  timeoutId: ReturnType<typeof setTimeout> | null;
  delivery?: RequestDelivery;
}

export class AppServerClient {
  private readonly logger: Logger;
  private readonly maxLineBytes: number;
  private readonly onOversizedNotification?: AppServerClientOptions['onOversizedNotification'];
  private readonly onResponseTiming?: AppServerClientOptions['onResponseTiming'];
  private readonly onTransportError?: (err: Error) => void;
  private readonly onExitConfirmed?: () => void;
  private readonly onAuthInvalidated?: AppServerClientOptions['onAuthInvalidated'];
  private readonly captureCredentialGeneration?: () => string | null;
  private authInvalidatedFired = false;

  private readonly createTransport: () => Transport;
  private transport: Transport | null = null;
  private started = false;

  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly abandonedRequestTombstones = new Map<
    JsonRpcId,
    { reason: 'write-failed' | 'timed-out'; method: string; threadId?: string; credentialGeneration?: string | null }
  >();
  private readonly notificationHandlers = new Map<string, NotificationHandler>();
  private readonly requestHandlers = new Map<string, ServerRequestHandler>();

  private initialized = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private startCredentialGeneration: string | null | undefined = undefined;
  private readonly threadCredentials = new Map<string, ThreadCredentialState>();
  private readonly turnCredentialGenerations = new Map<string, TurnCredentialRecord>();

  constructor(opts: AppServerClientOptions) {
    if (typeof opts.createTransport !== 'function') {
      throw new Error('AppServerClient: createTransport factory is required');
    }
    this.createTransport = opts.createTransport;
    this.logger = opts.logger.child('codex-app-server');
    this.maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.onOversizedNotification = opts.onOversizedNotification;
    this.onResponseTiming = opts.onResponseTiming;
    this.onTransportError = opts.onTransportError;
    this.onExitConfirmed = opts.onExitConfirmed;
    this.onAuthInvalidated = opts.onAuthInvalidated;
    this.captureCredentialGeneration = opts.captureCredentialGeneration;
  }

  start(): void {
    if (this.started) {
      throw new Error('AppServerClient: already started');
    }
    if (this.closed) {
      throw new Error('AppServerClient: cannot start after close()');
    }
    this.started = true;
    this.startCredentialGeneration = this.readCredentialGeneration();
    const transport: Transport & Partial<BoundedLineReader> = this.createTransport();
    this.transport = transport;
    if (transport.readBoundedLines) {
      transport.readBoundedLines((line, originalBytes) => this.handleLine(line, originalBytes), {
        maxBytes: this.maxLineBytes,
        peekChars: OVERSIZED_ENVELOPE_PEEK_CHARS,
      });
    } else {
      transport.onLine((line) => this.handleLine(line));
    }
    transport.onStderr?.((line) => this.handleStderrLine(line));
    transport.onClose((info) => this.handleTransportClose(info.reason));
    transport.onExitConfirmed?.(() => {
      try {
        this.onExitConfirmed?.();
      } catch {
      }
    });
  }

  async initialize(
    clientInfo: ClientInfo,
    capabilities?: InitializeCapabilities,
  ): Promise<InitializeResponse> {
    if (!this.started) {
      throw new Error('AppServerClient: must start() before initialize()');
    }
    if (this.closed) {
      throw new Error('AppServerClient: cannot initialize after close()');
    }
    if (this.initialized) {
      throw new Error('AppServerClient: already initialized');
    }
    const params: InitializeParams = { clientInfo, capabilities };
    const response = await this.request<InitializeResponse>(Method.Initialize, params);
    this.initialized = true;
    this.logger.info('initialized', {
      userAgent: response.userAgent,
      codexHome: response.codexHome,
      platformOs: response.platformOs,
    });
    return response;
  }

  async sampleResumeStack(): Promise<string[]> {
    return await this.transport?.sampleResumeStack?.() ?? [];
  }

  nativeSqliteInitializationFailed(): boolean {
    return !this.initialized && this.transport?.nativeSqliteInitializationFailed?.() === true;
  }

  async close(opts?: { reason?: string; throwOnTransportError?: boolean }): Promise<void> {
    if (!this.closePromise) {
      this.closed = true;
      const reason = opts?.reason ?? 'AppServerClient.close()';
      const closePromise = Promise.resolve().then(() => this.transport?.close(reason)).catch((error) => {
        if (this.closePromise === closePromise) this.closePromise = null;
        this.logger.warn('transport.close threw', { message: (error as Error).message });
        throw error;
      });
      this.closePromise = closePromise;

      const err = new Error(`codex app-server closed: ${reason}`);
      for (const [, pending] of this.pending) {
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        pending.reject(err);
      }
      this.pending.clear();
      this.abandonedRequestTombstones.clear();
      this.threadCredentials.clear();
      this.turnCredentialGenerations.clear();
    }
    try {
      await this.closePromise;
    } catch (error) {
      if (opts?.throwOnTransportError) throw error;
    }
  }

  request<R = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; extendWhileProgress?: RequestProgressDeadline; delivery?: RequestDelivery },
  ): Promise<R> {
    if (this.closed) {
      return Promise.reject(new Error(`AppServerClient.request(${method}) after close()`));
    }
    if (!this.transport) {
      return Promise.reject(new Error(`AppServerClient.request(${method}): not started`));
    }
    const transport = this.transport;
    const id = this.nextId++;
    let payload: string;
    try {
      const validate = method === Method.TurnStart || method === Method.TurnSteer ? validateTurnEncoding(method) : undefined;
      payload = JSON.stringify({ id, method, params }, validate);
    } catch (error) {
      return Promise.reject(error);
    }
    const credentialGeneration = this.readCredentialGeneration();
    const requestThreadId = isRecord(params) ? readNonEmptyString(params.threadId) : undefined;
    const timeoutMs = opts?.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    ) {
      return Promise.reject(
        new Error(`AppServerClient.request(${method}): timeoutMs must be a positive finite number`),
      );
    }
    return new Promise<R>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve: resolve as (v: unknown) => void,
        reject,
        method,
        threadId: requestThreadId,
        credentialGeneration,
        timeoutId: null,
        delivery: opts?.delivery,
      };
      this.pending.set(id, pending);
      if (credentialGeneration !== undefined && method === Method.TurnStart && requestThreadId) {
        this.recordPendingTurnStart(requestThreadId, id, credentialGeneration);
      } else if (credentialGeneration !== undefined && method === Method.ThreadResume && requestThreadId) {
        this.recordThreadBootstrapGeneration(requestThreadId, credentialGeneration);
      }
      if (timeoutMs !== undefined) {
        const progress = opts?.extendWhileProgress;
        const startedAt = Date.now();
        let extended = false;
        const expire = (): void => {
          if (this.pending.get(id) !== pending) return;
          if (progress) {
            const now = Date.now();
            let last: number | null = null;
            let approvalAt: number | undefined;
            try {
              last = progress.lastProgressAt();
              approvalAt = progress.lastApprovalAt?.();
            } catch {
              last = null;
            }
            const idleLeft = last === null ? 0 : progress.idleMs - (now - last);
            const capLeft = progress.maxMs - (now - startedAt);
            const approvalLeft = approvalAt !== undefined && approvalAt >= startedAt && approvalAt <= now
              ? progress.idleMs - (now - approvalAt) : 0;
            const remaining = Math.max(Math.min(idleLeft, capLeft), approvalLeft);
            if (remaining > 0) {
              extended = true;
              pending.timeoutId = setTimeout(expire, remaining);
              pending.timeoutId.unref?.();
              return;
            }
          }
          this.pending.delete(id);
          if (method === Method.TurnStart && requestThreadId) {
            this.markPendingTurnStartTimedOut(requestThreadId, id);
          }
          this.rememberAbandonedRequest(id, 'timed-out', method, credentialGeneration, requestThreadId);
          let detail: string | undefined;
          try {
            detail = progress?.describe?.();
          } catch {
            detail = undefined;
          }
          reject(new AppServerRequestTimeoutError(method, extended ? Date.now() - startedAt : timeoutMs, detail));
        };
        pending.timeoutId = setTimeout(expire, timeoutMs);
        pending.timeoutId.unref?.();
      }
      transport.writeLine(payload, opts?.delivery).then(undefined, (err: Error) => {
        if (this.pending.get(id) !== pending) return;
        this.pending.delete(id);
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        if (method === Method.TurnStart && requestThreadId) {
          this.removePendingTurnStart(requestThreadId, id);
        }
        this.rememberAbandonedRequest(id, 'write-failed', method, credentialGeneration, requestThreadId);
        reject(err);
      });
    });
  }

  onNotification(method: string, handler: NotificationHandler): void {
    if (this.notificationHandlers.has(method)) {
      this.logger.warn('overwriting notification handler', { method });
    }
    this.notificationHandlers.set(method, handler);
  }

  setRequestHandler(method: string, handler: ServerRequestHandler): void {
    if (this.requestHandlers.has(method)) {
      this.logger.warn('overwriting request handler', { method });
    }
    this.requestHandlers.set(method, handler);
  }

  private handleLine(line: string, bytes = Buffer.byteLength(line)): void {
    if (bytes > this.maxLineBytes) {
      this.handleOversizedLine(line, bytes);
      return;
    }
    if (!line) return;

    let msg: IncomingMessage;
    try {
      msg = JSON.parse(line) as IncomingMessage;
    } catch {
      this.logger.warn('invalid JSON line', { bytes });
      return;
    }

    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      this.logger.warn('invalid incoming message envelope');
      return;
    }

    if ('id' in msg && 'method' in msg) {
      void this.dispatchServerRequest(msg);
      return;
    }
    if ('id' in msg && 'result' in msg) {
      this.dispatchResponse(msg.id, msg.result, null);
      return;
    }
    if ('id' in msg && 'error' in msg) {
      this.dispatchResponse(msg.id, null, msg.error);
      return;
    }
    if ('method' in msg) {
      void this.dispatchNotification(msg.method, (msg as { params?: unknown }).params);
      return;
    }
    this.logger.warn('unrecognized incoming message', { bytes });
  }

  private handleOversizedLine(line: string, length: number): void {
    const limit = this.maxLineBytes;
    const { id, method, ...scope } = peekOversizedEnvelope(line);
    if (id !== undefined && method !== undefined) {
      this.logger.warn('oversized server request rejected', { method, id, length, limit });
      this.sendErrorResponse(id, {
        code: JSONRPC_ERROR_CODE.INVALID_REQUEST,
        message: `${method} request exceeds client line limit (${length} > ${limit})`,
      });
      return;
    }
    if (id !== undefined) {
      const pending = this.pending.get(id);
      const method = pending?.method ?? this.abandonedRequestTombstones.get(id)?.method;
      this.logger.warn('oversized response dropped', { id, method, length, limit });
      this.abandonedRequestTombstones.delete(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.reject(new AppServerMessageTooLargeError(pending.method, length, limit));
      return;
    }
    if (method !== undefined && this.dropOversizedNotification({ method, ...scope, length })) {
      const { threadId, turnId, itemId, itemType } = scope;
      this.logger.warn('oversized notification dropped', { method, threadId, turnId, itemId, itemType, length, limit });
      return;
    }
    const err = new Error(`codex app-server NDJSON line exceeds maxLineBytes (${length} > ${limit})`);
    this.logger.error(err.message, { method, length });
    this.handleTransportFailure(err);
  }

  private dropOversizedNotification(notification: OversizedNotification): boolean {
    if (!this.notificationHandlers.has(notification.method)) return true;
    if (!this.onOversizedNotification) return false;
    try {
      return this.onOversizedNotification(notification) === true;
    } catch (e) {
      this.logger.error('onOversizedNotification handler threw', {
        method: notification.method,
        message: (e as Error).message,
      });
      return false;
    }
  }

  private handleStderrLine(line: string): void {
    const plain = normalizeRustTracingLine(line);
    const event = parseRustTracingEvent(plain);
    if (isCodexResponseTimingLine(plain, event)) {
      const timing = event && parseCodexResponseTiming(event);
      if (timing && this.onResponseTiming) {
        try {
          this.onResponseTiming(timing);
        } catch {
          this.logger.error('onResponseTiming handler threw');
        }
      }
      return;
    }
    const logLine = normalizeStderrLine(line);
    const level = classifyStderrEvent(plain, event, this.closed);
    this.logger[level]('stderr', { line: logLine });
  }

  private handleTransportClose(reason: string): void {
    const wasExternalClose = this.closed;
    this.logger.info('transport closed', { reason, wasExternalClose });
    if (wasExternalClose) return;
    this.handleTransportFailure(new Error(`codex app-server transport closed: ${reason}`));
  }

  private dispatchResponse(id: JsonRpcId, result: unknown, error: JsonRpcErrorObject | null): void {
    const pending = this.pending.get(id);
    if (!pending) {
      const abandoned = this.abandonedRequestTombstones.get(id);
      if (abandoned !== undefined) {
        this.abandonedRequestTombstones.delete(id);
        if (abandoned.reason === 'timed-out') {
          this.logger.debug('late response for timed-out request', {
            id,
            method: abandoned.method,
            hasError: error !== null,
          });
        } else {
          this.logger.warn('late response for request with failed write', {
            id,
            method: abandoned.method,
            hasError: error !== null,
          });
        }
        if (abandoned.method === Method.TurnStart && abandoned.threadId) {
          if (error) {
            this.removePendingTurnStart(abandoned.threadId, id);
          } else if (abandoned.reason === 'timed-out' && abandoned.credentialGeneration !== undefined) {
            this.recordTurnStartResponse(abandoned.threadId, id, result, abandoned.credentialGeneration);
          }
        }
        if (error) {
          this.notifyAuthInvalidated(
            error,
            abandoned.method,
            abandoned.credentialGeneration,
          );
        }
        return;
      }
      this.logger.warn('response for unknown id', { id });
      return;
    }
    this.pending.delete(id);
    if (pending.delivery) pending.delivery.awaitingReply = false;
    if (pending.timeoutId) clearTimeout(pending.timeoutId);
    if (error) {
      if (pending.method === Method.TurnStart && pending.threadId) {
        this.removePendingTurnStart(pending.threadId, id);
      }
      this.notifyAuthInvalidated(error, pending.method, pending.credentialGeneration);
      pending.reject(new AppServerResponseError(pending.method, error));
      return;
    }
    if (pending.credentialGeneration !== undefined) {
      if (pending.method === Method.TurnStart && pending.threadId) {
        this.recordTurnStartResponse(pending.threadId, id, result, pending.credentialGeneration);
      } else if (
        pending.method === Method.ThreadStart ||
        pending.method === Method.ThreadResume ||
        pending.method === Method.ThreadFork
      ) {
        const threadId = extractThreadIdFromContainer(result) ?? pending.threadId;
        if (threadId) {
          this.recordThreadBootstrapGeneration(threadId, pending.credentialGeneration);
        }
      }
    }
    pending.resolve(result);
  }

  private rememberAbandonedRequest(
    id: JsonRpcId,
    reason: 'write-failed' | 'timed-out',
    method: string,
    credentialGeneration?: string | null,
    threadId?: string,
  ): void {
    this.abandonedRequestTombstones.set(id, { reason, method, threadId, credentialGeneration });
    while (this.abandonedRequestTombstones.size > MAX_ABANDONED_REQUEST_TOMBSTONES) {
      const oldestId = this.abandonedRequestTombstones.keys().next().value as JsonRpcId | undefined;
      if (oldestId === undefined) break;
      this.abandonedRequestTombstones.delete(oldestId);
    }
  }

  private getOrCreateThreadCredentialState(threadId: string): ThreadCredentialState {
    const existing = this.threadCredentials.get(threadId);
    if (existing) {
      setBoundedMapEntry(this.threadCredentials, threadId, existing, MAX_TRACKED_CREDENTIAL_GENERATIONS);
      return existing;
    }
    const created: ThreadCredentialState = {
      pendingTurnStarts: [],
      unboundTurnGenerations: [],
      activeTurnGenerations: new Map(),
      inheritedFromParent: false,
    };
    setBoundedMapEntry(this.threadCredentials, threadId, created, MAX_TRACKED_CREDENTIAL_GENERATIONS);
    return created;
  }

  private collectThreadInFlightGenerations(state: ThreadCredentialState): Array<string | null> {
    return [
      ...state.activeTurnGenerations.values(),
      ...state.pendingTurnStarts.map((entry) => entry.credentialGeneration),
      ...state.unboundTurnGenerations,
    ];
  }

  private getUnclaimedPendingTurnStarts(state: ThreadCredentialState): PendingTurnStart[] {
    return state.pendingTurnStarts.filter((entry) => entry.turnId === undefined);
  }

  private syncThreadLastKnownGeneration(state: ThreadCredentialState, generation: string | null): void {
    const inFlight = this.collectThreadInFlightGenerations(state);
    if (inFlight.length === 0) {
      state.lastKnownGeneration = generation;
      return;
    }
    const uniform = resolveUniformGeneration(inFlight);
    if (uniform.found) {
      state.lastKnownGeneration = uniform.value;
    }
  }

  private recordPendingTurnStart(
    threadId: string,
    requestId: JsonRpcId,
    credentialGeneration: string | null,
  ): void {
    const state = this.getOrCreateThreadCredentialState(threadId);
    state.inheritedFromParent = false;
    state.pendingTurnStarts.push({ requestId, credentialGeneration });
    while (state.pendingTurnStarts.length > MAX_PENDING_TURN_STARTS_PER_THREAD) {
      state.pendingTurnStarts.shift();
    }
  }

  private markPendingTurnStartTimedOut(threadId: string, requestId: JsonRpcId): void {
    const state = this.threadCredentials.get(threadId);
    if (!state) return;
    const entry = state.pendingTurnStarts.find((item) => item.requestId === requestId);
    if (entry) entry.timedOut = true;
  }

  private removePendingTurnStart(threadId: string, requestId: JsonRpcId): void {
    const state = this.threadCredentials.get(threadId);
    if (!state) return;
    const index = state.pendingTurnStarts.findIndex((item) => item.requestId === requestId);
    if (index !== -1) state.pendingTurnStarts.splice(index, 1);
  }

  private recordThreadBootstrapGeneration(threadId: string, credentialGeneration: string | null): void {
    const state = this.getOrCreateThreadCredentialState(threadId);
    if (this.collectThreadInFlightGenerations(state).length === 0) {
      state.lastKnownGeneration = credentialGeneration;
      state.inheritedFromParent = false;
    }
  }

  private recordTurnStartResponse(
    threadId: string,
    requestId: JsonRpcId,
    result: unknown,
    credentialGeneration: string | null,
  ): void {
    const state = this.getOrCreateThreadCredentialState(threadId);
    state.inheritedFromParent = false;
    const pendingIndex = state.pendingTurnStarts.findIndex((item) => item.requestId === requestId);
    const pendingEntry = pendingIndex !== -1 ? state.pendingTurnStarts.splice(pendingIndex, 1)[0] : undefined;
    const responseTurnId = extractTurnIdFromContainer(result);
    const resolvedTurnId = responseTurnId ?? pendingEntry?.turnId;
    if (resolvedTurnId) {
      const key = turnCredentialKey(threadId, resolvedTurnId);
      const existing = this.turnCredentialGenerations.get(key);
      const completed =
        existing?.completed === true ||
        (pendingEntry?.completed === true && pendingEntry.turnId === resolvedTurnId);
      setBoundedMapEntry(
        this.turnCredentialGenerations,
        key,
        { generation: credentialGeneration, completed },
        MAX_TRACKED_CREDENTIAL_GENERATIONS,
      );
      if (completed) {
        state.activeTurnGenerations.delete(resolvedTurnId);
      } else {
        setBoundedMapEntry(
          state.activeTurnGenerations,
          resolvedTurnId,
          credentialGeneration,
          MAX_TRACKED_CREDENTIAL_GENERATIONS,
        );
      }
      this.syncThreadLastKnownGeneration(state, credentialGeneration);
      return;
    }
    state.unboundTurnGenerations.push(credentialGeneration);
    while (state.unboundTurnGenerations.length > MAX_UNBOUND_TURN_STARTS_PER_THREAD) {
      state.unboundTurnGenerations.shift();
    }
    this.syncThreadLastKnownGeneration(state, credentialGeneration);
  }

  private recordThreadStarted(params: unknown): void {
    if (!isRecord(params) || !isRecord(params.thread)) return;
    const childThreadId = readNonEmptyString(params.thread.id);
    const parentThreadId = readNonEmptyString(params.thread.parentThreadId);
    if (!childThreadId || !parentThreadId || childThreadId === parentThreadId) return;
    if (this.threadCredentials.has(childThreadId)) return;
    const parent = this.threadCredentials.get(parentThreadId);
    if (!parent) return;
    const parentInFlight = this.collectThreadInFlightGenerations(parent);
    let inherited: string | null | undefined;
    if (parentInFlight.length > 0) {
      const uniform = resolveUniformGeneration(parentInFlight);
      if (uniform.found) inherited = uniform.value;
    } else {
      inherited = parent.lastKnownGeneration;
    }
    if (inherited === undefined) return;
    setBoundedMapEntry(
      this.threadCredentials,
      childThreadId,
      {
        pendingTurnStarts: [],
        unboundTurnGenerations: [],
        activeTurnGenerations: new Map(),
        lastKnownGeneration: inherited,
        inheritedFromParent: true,
      },
      MAX_TRACKED_CREDENTIAL_GENERATIONS,
    );
  }

  private recordTurnStarted(params: unknown): void {
    if (!isRecord(params)) return;
    const threadId = readNonEmptyString(params.threadId);
    const turnId = readNonEmptyString(params.turnId) ?? extractTurnIdFromContainer(params);
    if (!threadId || !turnId) return;
    const key = turnCredentialKey(threadId, turnId);
    const existing = this.turnCredentialGenerations.get(key);
    if (existing) {
      if (!existing.completed) {
        const state = this.getOrCreateThreadCredentialState(threadId);
        setBoundedMapEntry(
          state.activeTurnGenerations,
          turnId,
          existing.generation,
          MAX_TRACKED_CREDENTIAL_GENERATIONS,
        );
      }
      return;
    }
    const state = this.threadCredentials.get(threadId);
    if (!state) return;
    const unclaimed = this.getUnclaimedPendingTurnStarts(state);
    if (unclaimed.length > 0) {
      const uniform = resolveUniformGeneration(unclaimed.map((entry) => entry.credentialGeneration));
      if (!uniform.found) return;
      const target = unclaimed.find((entry) => !entry.timedOut) ?? unclaimed[0];
      if (!target) return;
      target.turnId = turnId;
      setBoundedMapEntry(
        this.turnCredentialGenerations,
        key,
        { generation: uniform.value, completed: false },
        MAX_TRACKED_CREDENTIAL_GENERATIONS,
      );
      setBoundedMapEntry(
        state.activeTurnGenerations,
        turnId,
        uniform.value,
        MAX_TRACKED_CREDENTIAL_GENERATIONS,
      );
      return;
    }
    if (state.unboundTurnGenerations.length > 0) {
      const uniform = resolveUniformGeneration(state.unboundTurnGenerations);
      if (!uniform.found) return;
      state.unboundTurnGenerations.shift();
      setBoundedMapEntry(
        this.turnCredentialGenerations,
        key,
        { generation: uniform.value, completed: false },
        MAX_TRACKED_CREDENTIAL_GENERATIONS,
      );
      setBoundedMapEntry(
        state.activeTurnGenerations,
        turnId,
        uniform.value,
        MAX_TRACKED_CREDENTIAL_GENERATIONS,
      );
      return;
    }
    if (state.inheritedFromParent && state.lastKnownGeneration !== undefined) {
      setBoundedMapEntry(
        this.turnCredentialGenerations,
        key,
        { generation: state.lastKnownGeneration, completed: false },
        MAX_TRACKED_CREDENTIAL_GENERATIONS,
      );
      setBoundedMapEntry(
        state.activeTurnGenerations,
        turnId,
        state.lastKnownGeneration,
        MAX_TRACKED_CREDENTIAL_GENERATIONS,
      );
    }
  }

  private recordTurnCompleted(params: unknown): void {
    if (!isRecord(params)) return;
    const threadId = readNonEmptyString(params.threadId);
    const turnId = readNonEmptyString(params.turnId) ?? extractTurnIdFromContainer(params);
    if (!threadId || !turnId) return;
    const key = turnCredentialKey(threadId, turnId);
    const existing = this.turnCredentialGenerations.get(key);
    const state = this.threadCredentials.get(threadId);
    if (existing) {
      setBoundedMapEntry(
        this.turnCredentialGenerations,
        key,
        { generation: existing.generation, completed: true },
        MAX_TRACKED_CREDENTIAL_GENERATIONS,
      );
      if (state) {
        state.activeTurnGenerations.delete(turnId);
        this.syncThreadLastKnownGeneration(state, existing.generation);
      }
      return;
    }
    if (!state) return;
    const unclaimed = this.getUnclaimedPendingTurnStarts(state);
    if (unclaimed.length > 0) {
      const target = unclaimed.find((entry) => !entry.timedOut) ?? unclaimed[0];
      if (target) {
        target.turnId = turnId;
        target.completed = true;
      }
      const uniform = resolveUniformGeneration(unclaimed.map((entry) => entry.credentialGeneration));
      if (uniform.found) {
        setBoundedMapEntry(
          this.turnCredentialGenerations,
          key,
          { generation: uniform.value, completed: true },
          MAX_TRACKED_CREDENTIAL_GENERATIONS,
        );
        this.syncThreadLastKnownGeneration(state, uniform.value);
      }
      return;
    }
    if (state.unboundTurnGenerations.length > 0) {
      const uniform = resolveUniformGeneration(state.unboundTurnGenerations);
      state.unboundTurnGenerations.shift();
      if (uniform.found) {
        setBoundedMapEntry(
          this.turnCredentialGenerations,
          key,
          { generation: uniform.value, completed: true },
          MAX_TRACKED_CREDENTIAL_GENERATIONS,
        );
        this.syncThreadLastKnownGeneration(state, uniform.value);
      }
    }
  }

  private resolveNotificationCredentialGeneration(
    _method: string,
    params: unknown,
  ): string | null | undefined {
    if (!this.captureCredentialGeneration) return undefined;
    const threadId = isRecord(params) ? readNonEmptyString(params.threadId) : undefined;
    const turnId = isRecord(params)
      ? (readNonEmptyString(params.turnId) ?? extractTurnIdFromContainer(params))
      : undefined;
    if (threadId && turnId) {
      const exact = this.turnCredentialGenerations.get(turnCredentialKey(threadId, turnId));
      if (exact) return exact.generation;
      const thread = this.threadCredentials.get(threadId);
      if (thread) {
        const pendingOrUnbound = resolveUniformGeneration([
          ...this.getUnclaimedPendingTurnStarts(thread).map((entry) => entry.credentialGeneration),
          ...thread.unboundTurnGenerations,
        ]);
        if (pendingOrUnbound.found) return pendingOrUnbound.value;
        if (
          thread.inheritedFromParent &&
          thread.pendingTurnStarts.length === 0 &&
          thread.unboundTurnGenerations.length === 0 &&
          thread.activeTurnGenerations.size === 0 &&
          thread.lastKnownGeneration !== undefined
        ) {
          return thread.lastKnownGeneration;
        }
      }
      return this.startCredentialGeneration;
    }
    if (turnId) {
      const suffix = `\0${turnId}`;
      const matches: Array<string | null> = [];
      for (const [key, record] of this.turnCredentialGenerations) {
        if (key.endsWith(suffix)) matches.push(record.generation);
      }
      const uniform = resolveUniformGeneration(matches);
      return uniform.found ? uniform.value : this.startCredentialGeneration;
    }
    if (threadId) {
      const thread = this.threadCredentials.get(threadId);
      if (thread) {
        const inFlight = this.collectThreadInFlightGenerations(thread);
        if (inFlight.length > 0) {
          const uniform = resolveUniformGeneration(inFlight);
          return uniform.found ? uniform.value : this.startCredentialGeneration;
        }
        if (thread.lastKnownGeneration !== undefined) {
          return thread.lastKnownGeneration;
        }
      }
      return this.startCredentialGeneration;
    }
    return this.startCredentialGeneration;
  }

  private readCredentialGeneration(): string | null | undefined {
    if (!this.captureCredentialGeneration) return undefined;
    try {
      return this.captureCredentialGeneration();
    } catch (error) {
      this.logger.warn('credential generation capture failed', {
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private fireAuthInvalidated(reason: string, credentialGeneration?: string | null): void {
    if (this.authInvalidatedFired || !this.onAuthInvalidated) return;
    this.authInvalidatedFired = true;
    try {
      if (credentialGeneration === undefined) {
        this.onAuthInvalidated(reason);
      } else {
        this.onAuthInvalidated(reason, { credentialGeneration });
      }
    } catch (e) {
      this.logger.warn('onAuthInvalidated handler threw', { message: (e as Error).message });
    }
  }

  private notifyAuthInvalidated(
    error: JsonRpcErrorObject,
    method?: string,
    credentialGeneration?: string | null,
  ): void {
    const authInvalidationReason = detectAuthInvalidationReason(error, method);
    if (!authInvalidationReason) return;
    this.fireAuthInvalidated(authInvalidationReason, credentialGeneration);
  }

  private async dispatchNotification(method: string, params: unknown): Promise<void> {
    if (method === 'thread/started') {
      this.recordThreadStarted(params);
    } else if (method === 'turn/started') {
      this.recordTurnStarted(params);
    }
    const notificationAuthReason = detectNotificationAuthInvalidationReason(method, params);
    if (notificationAuthReason) {
      this.fireAuthInvalidated(
        notificationAuthReason,
        this.resolveNotificationCredentialGeneration(method, params),
      );
    }
    if (method === 'turn/completed') {
      this.recordTurnCompleted(params);
    }
    const handler = this.notificationHandlers.get(method);
    if (!handler) {
      this.logger.debug('unhandled notification', { method });
      return;
    }
    try {
      await handler(params);
    } catch (e) {
      this.logger.error('notification handler threw', {
        method,
        message: (e as Error).message,
      });
    }
  }

  private async dispatchServerRequest(msg: { id: JsonRpcId; method: string; params?: unknown }): Promise<void> {
    const handler = this.requestHandlers.get(msg.method);
    if (!handler) {
      this.sendErrorResponse(msg.id, {
        code: JSONRPC_ERROR_CODE.METHOD_NOT_FOUND,
        message: `no handler registered for ${msg.method}`,
      });
      return;
    }
    try {
      const result = await handler(msg.params, { id: msg.id, method: msg.method });
      this.sendSuccessResponse(msg.id, result);
    } catch (e) {
      const err = e as Error & { code?: number; data?: unknown };
      this.sendErrorResponse(msg.id, {
        code: typeof err.code === 'number' ? err.code : JSONRPC_ERROR_CODE.INTERNAL_ERROR,
        message: err.message,
        data: err.data,
      });
    }
  }

  private sendSuccessResponse(id: JsonRpcId, result: unknown): void {
    if (this.closed || !this.transport) return;
    const payload = JSON.stringify({ id, result: result ?? {} });
    this.transport.writeLine(payload).catch((err: Error) => {
      this.logger.warn('write success response failed', { id, message: err.message });
    });
  }

  private sendErrorResponse(id: JsonRpcId, error: JsonRpcErrorObject): void {
    if (this.closed || !this.transport) return;
    const payload = JSON.stringify({ id, error });
    this.transport.writeLine(payload).catch((err: Error) => {
      this.logger.warn('write error response failed', { id, message: err.message });
    });
  }

  private handleTransportFailure(err: Error): void {
    if (this.onTransportError) {
      try {
        this.onTransportError(err);
      } catch (e) {
        this.logger.error('onTransportError handler threw', { message: (e as Error).message });
      }
    }
    void this.close({ reason: `transport failure: ${err.message}` });
  }
}
