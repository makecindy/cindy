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
  type TurnInterruptParams,
} from './protocol.js';
import { isCodexResponseTimingLine, parseCodexResponseTiming, type CodexResponseTiming } from './response-timing.js';
import { normalizeRustTracingLine, parseRustTracingEvent, readRustTracingField, type RustTracingEvent } from './rust-tracing.js';
import type { BoundedLineReader, Transport, TransportCloseInfo } from './transport.js';

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const OVERSIZED_ENVELOPE_PEEK_CHARS = 4_096;
const MAX_STDERR_LOG_CHARS = 2_000;
const SSH_RECONNECT_WAIT_TIMEOUT_MS = 150_000;
const SSH_TURN_RESTORE_TIMEOUT_MS = 12_000;
const MAX_RECOVERY_THREADS = 16;
const SSH_DISCOVERY_METHODS: ReadonlySet<string> = new Set([Method.SkillsList, Method.ConfigRead]);
const SSH_RECOVERY_DEFERRED_METHODS: ReadonlySet<string> = new Set([
  ...SSH_DISCOVERY_METHODS,
  Method.ThreadStart, Method.ThreadResume, Method.ThreadFork, Method.TurnStart,
  Method.ThreadUnsubscribe,
]);

type RecoveredItem = { id: string; type: string; status?: string; text?: string };
type RecoveredTurn = { id: string; status: string; items: RecoveredItem[] };
type ObservedItem = { completed: boolean; agentMessageText?: string };
type ObservedTurn = {
  id: string;
  startedTools: Set<string>;
  items: Map<string, ObservedItem>;
  restoredItems: Set<string>;
};
type RecoveryMessage = {
  index: number;
  message: { id?: JsonRpcId; method: string; params?: unknown };
};
type RecoverySnapshot = {
  threadId: string;
  turn: RecoveredTurn;
  observed: ObservedTurn;
  snapshotMessageCount: number;
};

function restoresToolStart(item: RecoveredItem): boolean {
  return item.type === 'mcpToolCall' || (item.type === 'commandExecution' && item.status === 'inProgress');
}

function isTerminalRecoveryStatus(status: unknown): boolean {
  return status === 'completed' || status === 'interrupted' || status === 'failed';
}

function agentMessageProgress(method: string, item?: RecoveredItem, delta?: string): string | undefined {
  const text = method === 'item/agentMessage/delta' ? delta
    : (method === 'item/started' || method === 'item/updated') && item?.type === 'agentMessage' ? item.text : undefined;
  return typeof text === 'string' && text ? text : undefined;
}

function alignLegacyAgentMessages(
  { threadId, turn, observed, snapshotMessageCount }: RecoverySnapshot,
  replayMessages: readonly RecoveryMessage[],
): Map<string, string> {
  const messages = turn.items.filter((item) => item.type === 'agentMessage');
  const aliases = new Map<string, string>();
  if (!messages.length || !messages.every(({ id }) => /^item-\d+$/.test(id))) return aliases;

  const bufferedItems = new Map<string, ObservedItem>();
  for (const { index, message } of replayMessages) {
    if (index >= snapshotMessageCount) break;
    const event = message.params as {
      threadId?: string; turnId?: string; item?: RecoveredItem; itemId?: string; delta?: string;
    } | undefined;
    if (event?.threadId !== threadId || event.turnId !== turn.id) continue;
    const id = event.item?.id ?? event.itemId;
    if (!id || observed.items.get(id)?.completed || bufferedItems.get(id)?.completed) continue;
    if (message.method === 'item/completed' && event.item?.type === 'agentMessage') {
      bufferedItems.set(id, { completed: true, agentMessageText: event.item.text });
    } else if (!bufferedItems.has(id)) {
      const prefix = agentMessageProgress(message.method, event.item, event.delta);
      if (prefix !== undefined) bufferedItems.set(id, { completed: false, agentMessageText: prefix });
    }
  }

  const snapshotIds = new Map(messages.map(({ id }, index) => [id, index]));
  let next = 0;
  for (const [id, { completed, agentMessageText }] of observed.items) {
    if (agentMessageText === undefined) continue;
    const item = messages[next];
    const buffered = bufferedItems.get(id);
    const finalText = completed ? agentMessageText : buffered?.completed ? buffered.agentMessageText : undefined;
    const matchesText = typeof item?.text === 'string' && (typeof finalText === 'string'
      ? item.text === finalText
      : item.text.startsWith(agentMessageText));
    if (!item || (item.id !== id && (snapshotIds.has(id) || !matchesText))) {
      if (completed) throw new Error('SSH recovery could not align legacy messages');
      continue;
    }
    aliases.set(item.id, id);
    bufferedItems.delete(id);
    next++;
  }
  for (const [id, { completed, agentMessageText }] of bufferedItems) {
    const index = snapshotIds.get(id);
    if (index !== undefined) {
      if (index < next) throw new Error('SSH recovery could not align legacy messages');
      next = index + 1;
      continue;
    }
    if (typeof agentMessageText !== 'string') continue;
    const matches = messages.slice(next).filter(({ text }) => typeof text === 'string' &&
      (completed ? text === agentMessageText : text.startsWith(agentMessageText)));
    if (matches.length > 1) throw new Error('SSH recovery could not align legacy messages');
    if (matches.length === 1) {
      aliases.set(matches[0].id, id);
      next = messages.indexOf(matches[0], next) + 1;
    }
  }
  return aliases;
}

type RecoveryInterrupt = {
  params: TurnInterruptParams;
  result: ReturnType<typeof Promise.withResolvers<unknown>>;
};
type TransportRecovery = {
  controller: AbortController;
  messages: RecoveryMessage[];
  size: number;
  ownedThreads: ReadonlySet<string>;
  reconnected: boolean;
  streamFailure?: Error;
  replaying?: boolean;
  interrupts: Map<string, RecoveryInterrupt>;
  ready: ReturnType<typeof Promise.withResolvers<Error | undefined>>;
  acknowledgedStarts: Array<{ request: PendingRequest; threadId: string; turnId: string }>;
};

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
    else if (key === 'status' && envelope.turn) envelope.turn.status = value;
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

export function isExactThreadLookupError(error: unknown, message: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; data?: unknown; message?: unknown };
  return candidate.code === -32600 && Object.hasOwn(error, 'data') && candidate.data === undefined
    && candidate.message === message;
}

export function isExactNoRolloutThreadResumeError(error: unknown, threadId: string): boolean {
  return isExactThreadLookupError(error,
    `codex app-server thread/resume error -32600: no rollout found for thread id ${threadId}`);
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

const MAX_WRITE_FAILURE_TOMBSTONES = 128;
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
  if (/refresh token was already used|refresh_token.*already used/i.test(diagnostic)) {
    return 'refresh_token_reused';
  }

  return 'token_invalidated';
}

export interface AppServerClientOptions {
  getSubscribedThreadIds?: () => string[];
  getRecoveryRootThreadId?: (threadId: string) => string | undefined;
  createTransport: () => Transport;
  logger: Logger;
  maxLineBytes?: number;
  onOversizedNotification?: (notification: OversizedNotification) => boolean;
  onResponseTiming?: (timing: CodexResponseTiming) => void;
  onTransportError?: (err: Error) => void;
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

export interface AppServerRequestOptions {
  timeoutMs?: number;
  extendWhileProgress?: RequestProgressDeadline;
  beforeDispatch?: () => void;
  signal?: AbortSignal;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  method: string;
  start?: { threadId: string; turnId?: string };
  credentialGeneration?: string | null;
  timeoutId: ReturnType<typeof setTimeout> | null;
}

export class AppServerClient {
  private readonly logger: Logger;
  private readonly maxLineBytes: number;
  private readonly onOversizedNotification?: AppServerClientOptions['onOversizedNotification'];
  private readonly onResponseTiming?: AppServerClientOptions['onResponseTiming'];
  private readonly onTransportError?: (err: Error) => void;
  private readonly onAuthInvalidated?: AppServerClientOptions['onAuthInvalidated'];
  private readonly captureCredentialGeneration?: () => string | null;
  private authInvalidatedFired = false;

  private readonly createTransport: () => Transport;
  private transport: Transport | null = null;
  private started = false;

  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly writeFailureTombstones = new Map<
    JsonRpcId,
    { method: string; credentialGeneration?: string | null }
  >();
  private readonly notificationHandlers = new Map<string, NotificationHandler>();
  private readonly requestHandlers = new Map<string, ServerRequestHandler>();

  private initialized = false;
  private initializeParams: InitializeParams | undefined;
  private recovery: TransportRecovery | undefined;
  private readonly activeTurns = new Map<string, ObservedTurn>();
  private readonly restoredTerminals = new Map<string, string>();
  private serverRequestsInFlight = 0;
  private readonly getSubscribedThreadIds?: () => string[];
  private readonly getRecoveryRootThreadId?: AppServerClientOptions['getRecoveryRootThreadId'];
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(opts: AppServerClientOptions) {
    if (typeof opts.createTransport !== 'function') {
      throw new Error('AppServerClient: createTransport factory is required');
    }
    this.createTransport = opts.createTransport;
    this.getSubscribedThreadIds = opts.getSubscribedThreadIds;
    this.getRecoveryRootThreadId = opts.getRecoveryRootThreadId;
    this.logger = opts.logger.child('codex-app-server');
    this.maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.onOversizedNotification = opts.onOversizedNotification;
    this.onResponseTiming = opts.onResponseTiming;
    this.onTransportError = opts.onTransportError;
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
    this.attachTransport(this.createTransport());
  }

  private attachTransport(transport: Transport & Partial<BoundedLineReader>): void {
    this.transport = transport;
    const onLine = (line: string, originalBytes?: number) => {
      if (this.transport === transport && !this.closed) this.handleLine(line, originalBytes);
    };
    if (transport.readBoundedLines) {
      transport.readBoundedLines(onLine, {
        maxBytes: this.maxLineBytes,
        peekChars: OVERSIZED_ENVELOPE_PEEK_CHARS,
      });
    } else {
      transport.onLine(onLine);
    }
    transport.onStderr?.((line) => {
      if (this.transport === transport) this.handleStderrLine(line);
    });
    transport.onClose((info) => {
      if (this.transport === transport) this.handleTransportClose(info);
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
    this.initializeParams = params;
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
      const recovery = this.recovery;
      recovery?.controller.abort();
      this.recovery = undefined;
      this.activeTurns.clear();
      this.restoredTerminals.clear();
      const reason = opts?.reason ?? 'AppServerClient.close()';
      const closePromise = Promise.resolve().then(() => this.transport?.close(reason)).catch((error) => {
        if (this.closePromise === closePromise) this.closePromise = null;
        this.logger.warn('transport.close threw', { message: (error as Error).message });
        throw error;
      });
      this.closePromise = closePromise;

      const err = new Error(`codex app-server closed: ${reason}`);
      recovery?.ready.resolve(err);
      for (const { request } of recovery?.acknowledgedStarts ?? []) request.reject(err);
      for (const interrupt of recovery?.interrupts.values() ?? []) interrupt.result.reject(err);
      this.rejectPendingRequests(err);
      this.writeFailureTombstones.clear();
    }
    try {
      await this.closePromise;
    } catch (error) {
      if (opts?.throwOnTransportError) throw error;
    }
  }

  private rejectPendingRequests(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request<R = unknown>(
    method: string,
    params?: unknown,
    opts?: AppServerRequestOptions,
  ): Promise<R> {
    const recovery = this.recovery;
    if (!recovery) return this.sendRequest<R>(method, params, opts);

    if (SSH_RECOVERY_DEFERRED_METHODS.has(method)) return this.requestAfterRecovery<R>(method, params, opts);
    if (recovery.replaying) return this.sendRequest<R>(method, params, opts);

    if (method === Method.TurnInterrupt && params && typeof params === 'object') {
      if (opts?.signal?.aborted) return Promise.reject(opts.signal.reason);
      const { threadId, turnId } = params as Partial<TurnInterruptParams>;
      if (threadId && turnId && recovery.ownedThreads.has(threadId) && this.activeTurns.get(threadId)?.id === turnId) {
        let interrupt = recovery.interrupts.get(threadId);
        if (!interrupt) {
          interrupt = { params: { threadId, turnId }, result: Promise.withResolvers<unknown>() };
          recovery.interrupts.set(threadId, interrupt);
        }
        return interrupt.result.promise as Promise<R>;
      }
    }
    return Promise.reject(new Error('Codex SSH transport is reconnecting'));
  }

  private async requestAfterRecovery<R>(
    method: string, params: unknown, opts?: AppServerRequestOptions,
  ): Promise<R> {
    const timeoutMs = opts?.timeoutMs ?? SSH_RECONNECT_WAIT_TIMEOUT_MS + SSH_TURN_RESTORE_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`AppServerClient.request(${method}): timeoutMs must be a positive finite number`);
    }
    const deadline = Date.now() + timeoutMs;
    while (this.recovery) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new AppServerRequestTimeoutError(method, timeoutMs);
      const signal = opts?.signal;
      signal?.throwIfAborted();
      const { ready } = this.recovery;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: (() => void) | undefined;
      try {
        const error = await Promise.race([
          ready.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new AppServerRequestTimeoutError(method, timeoutMs)), remaining);
            timer.unref?.();
            abort = () => reject(signal?.reason);
            signal?.addEventListener('abort', abort, { once: true });
          }),
        ]);
        if (error) throw error;
      } finally {
        clearTimeout(timer);
        if (abort) signal?.removeEventListener('abort', abort);
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new AppServerRequestTimeoutError(method, timeoutMs);
    return this.sendRequest<R>(method, params, { ...opts, timeoutMs: opts?.timeoutMs === undefined ? undefined : remaining });
  }

  private sendRequest<R>(
    method: string,
    params?: unknown,
    opts?: AppServerRequestOptions,
    onResponse?: () => void,
  ): Promise<R> {
    if (this.recovery?.streamFailure) return Promise.reject(this.recovery.streamFailure);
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
    let credentialGeneration: string | null | undefined;
    try {
      credentialGeneration = this.captureCredentialGeneration?.();
    } catch (error) {
      credentialGeneration = null;
      this.logger.warn('credential generation capture failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const timeoutMs = opts?.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    ) {
      return Promise.reject(
        new Error(`AppServerClient.request(${method}): timeoutMs must be a positive finite number`),
      );
    }
    try {
      opts?.signal?.throwIfAborted();
      opts?.beforeDispatch?.();
    } catch (error) {
      return Promise.reject(error);
    }
    const threadId = method === Method.TurnStart && transport.reconnect
      ? (params as { threadId?: unknown } | undefined)?.threadId : undefined;
    return new Promise<R>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve: (value) => {
          onResponse?.();
          resolve(value as R);
        },
        reject,
        method,
        credentialGeneration,
        ...(typeof threadId === 'string' && threadId ? { start: { threadId } } : {}),
        timeoutId: null,
      };
      this.pending.set(id, pending);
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
      transport.writeLine(payload).then(undefined, (err: Error) => {
        if (this.pending.get(id) !== pending) return;
        this.pending.delete(id);
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        this.rememberWriteFailure(id, method, credentialGeneration);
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
    if (this.recovery?.streamFailure) return;
    if (bytes > this.maxLineBytes) {
      if (this.recovery) {
        this.stopRecoveryInput(this.recovery, new Error('Codex SSH recovery exceeded the line limit'));
      } else {
        this.handleOversizedLine(line, bytes);
      }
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

    if ('method' in msg && this.recovery) {
      const recovery = this.recovery;
      if (bytes > this.maxLineBytes - recovery.size) {
        this.stopRecoveryInput(recovery, new Error('Codex SSH recovery exceeded the buffer limit'));
      } else {
        recovery.size += bytes;
        recovery.messages.push({ index: recovery.messages.length, message: msg });
      }
      return;
    }
    if ('id' in msg && 'method' in msg) {
      this.serverRequestsInFlight++;
      void this.dispatchServerRequest(msg).finally(() => { this.serverRequestsInFlight--; });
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
      this.handleNotification(msg.method, (msg as { params?: unknown }).params);
      return;
    }
    this.logger.warn('unrecognized incoming message', { bytes });
  }

  private handleNotification(method: string, params: unknown): void {
    const trackTurns = this.transport?.reconnect || this.activeTurns.size || this.restoredTerminals.size;
    if (trackTurns && this.observeTurn(method, params)) return;
    void this.dispatchNotification(method, params);
  }

  private handleOversizedLine(line: string, length: number): void {
    const limit = this.maxLineBytes;
    const { id, method, ...scope } = peekOversizedEnvelope(line);
    if (id !== undefined && method !== undefined) {
      this.logger.warn('oversized server request rejected', { method, id, length, limit });
      void this.sendErrorResponse(id, {
        code: JSONRPC_ERROR_CODE.INVALID_REQUEST,
        message: `${method} request exceeds client line limit (${length} > ${limit})`,
      });
      return;
    }
    if (id !== undefined) {
      const pending = this.pending.get(id);
      this.logger.warn('oversized response dropped', { id, method: pending?.method, length, limit });
      this.writeFailureTombstones.delete(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.reject(new AppServerMessageTooLargeError(pending.method, length, limit));
      return;
    }
    if (method === 'turn/completed' && scope.threadId && isTerminalRecoveryStatus(scope.turn?.status) &&
        this.observeTurnCompletion(scope.threadId, scope.turnId)) return;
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

  private handleTransportClose(info: TransportCloseInfo): void {
    const wasExternalClose = this.closed;
    this.logger.info('transport closed', { reason: info.reason, wasExternalClose });
    if (wasExternalClose) return;
    const failure = new Error(`codex app-server transport closed: ${info.reason}`);
    if (this.recovery) {
      if (this.recovery.reconnected) {
        this.stopRecoveryInput(this.recovery, failure);
        return;
      }
      this.recovery.controller.abort();
      this.handleTransportFailure(failure);
      return;
    }
    const transport = this.transport;
    const init = this.initializeParams;
    if (!info.reconnectable || !transport?.reconnect || !init ||
        [...this.writeFailureTombstones.values()].some(({ method }) => !SSH_DISCOVERY_METHODS.has(method)) ||
        this.serverRequestsInFlight ||
        !this.activeTurns.size) {
      this.handleTransportFailure(failure);
      return;
    }
    const roots = new Set(this.getSubscribedThreadIds?.() ?? []);
    const ownedThreads = new Set(roots);
    let ownsActiveTurn = false;
    for (const threadId of this.activeTurns.keys()) {
      const rootId = this.getRecoveryRootThreadId?.(threadId);
      if (roots.has(threadId) || (rootId && roots.has(rootId))) {
        ownedThreads.add(threadId);
        ownsActiveTurn = true;
      }
    }
    if (!ownsActiveTurn || ownedThreads.size > MAX_RECOVERY_THREADS) {
      this.handleTransportFailure(failure);
      return;
    }
    const acknowledgedStarts: TransportRecovery['acknowledgedStarts'] = [];
    for (const request of this.pending.values()) {
      if (SSH_DISCOVERY_METHODS.has(request.method)) continue;
      const start = request.start;
      if (!start?.turnId || !ownedThreads.has(start.threadId)
          || this.activeTurns.get(start.threadId)?.id !== start.turnId) {
        this.handleTransportFailure(failure);
        return;
      }
      acknowledgedStarts.push({ request, threadId: start.threadId, turnId: start.turnId });
    }
    for (const [id, request] of this.pending) {
      this.pending.delete(id);
      if (request.timeoutId) clearTimeout(request.timeoutId);
      if (SSH_DISCOVERY_METHODS.has(request.method)) request.reject(failure);
    }
    const recovery: TransportRecovery = {
      ready: Promise.withResolvers<Error | undefined>(), acknowledgedStarts,
      controller: new AbortController(), messages: [], size: 0, ownedThreads, reconnected: false, interrupts: new Map(),
    };
    this.recovery = recovery;
    void this.recoverTransport(transport, init, recovery).catch((error: unknown) => {
      if (this.closed) return;
      this.handleTransportFailure(recovery.reconnected
        ? recovery.streamFailure ?? failure
        : new Error(
          'Codex SSH did not reconnect; the remote turn status could not be confirmed' +
            (error instanceof Error ? `: ${error.message}` : ''),
          { cause: error },
        ));
    });
  }

  private stopRecoveryInput(recovery: TransportRecovery, error: Error): void {
    if (recovery.streamFailure) return;
    recovery.streamFailure = error;
    this.rejectPendingRequests(error);
    if (!recovery.reconnected) recovery.controller.abort(error);
  }

  private observeTurn(method: string, raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const { threadId, turnId, turn, item, itemId, delta } = raw as {
      threadId?: string; turnId?: string; turn?: { id: string }; item?: RecoveredItem; itemId?: string; delta?: string;
    };
    if (!threadId) return false;
    if (method === 'turn/completed') return this.observeTurnCompletion(threadId, turn?.id);
    const active = this.activeTurns.get(threadId);
    if (method === 'turn/started' && turn?.id && active?.id !== turn.id) {
      if (!active && turn.id !== this.restoredTerminals.get(threadId)) {
        let matchingStart: PendingRequest['start'];
        for (const { start } of this.pending.values()) {
          if (start?.threadId !== threadId) continue;
          if (matchingStart) {
            matchingStart = undefined;
            break;
          }
          matchingStart = start;
        }
        if (matchingStart && !matchingStart.turnId) matchingStart.turnId = turn.id;
      }
      this.recordActiveTurn(threadId, turn.id);
    } else if (active && active.id === turnId && method.startsWith('item/')) {
      const id = item?.id ?? itemId;
      if (id && active.restoredItems.has(id)) return true;
      if ((method === 'item/started' || method === 'item/updated') &&
          (item?.type === 'mcpToolCall' || item?.type === 'commandExecution')) {
        if (method === 'item/started' && active.startedTools.has(item.id)) return true;
        active.startedTools.add(item.id);
      }
      if (id) {
        const agentMessageText = item?.type === 'agentMessage' && typeof item.text === 'string' ? item.text : undefined;
        if (method === 'item/completed') {
          active.items.set(id, { completed: true, agentMessageText });
          active.startedTools.delete(id);
        } else if (!active.items.has(id)) {
          const prefix = agentMessageProgress(method, item, delta);
          if (prefix !== undefined) {
            active.items.set(id, { completed: false, agentMessageText: prefix });
          }
        }
      }
    }
    return false;
  }

  private observeTurnCompletion(threadId: string, turnId?: string): boolean {
    if (!turnId) return false;
    if (this.restoredTerminals.get(threadId) === turnId) return true;
    if (this.activeTurns.get(threadId)?.id === turnId) this.activeTurns.delete(threadId);
    return false;
  }

  private recordActiveTurn(threadId: string, turnId: string): void {
    if (this.activeTurns.get(threadId)?.id === turnId || this.restoredTerminals.get(threadId) === turnId) return;
    this.restoredTerminals.delete(threadId);
    this.activeTurns.set(threadId, { id: turnId, startedTools: new Set(), items: new Map(), restoredItems: new Set() });
  }

  private async recoverTransport(
    previous: Transport,
    init: InitializeParams,
    recovery: TransportRecovery,
  ): Promise<void> {
    const reconnectSignal = AbortSignal.any([
      recovery.controller.signal, AbortSignal.timeout(SSH_RECONNECT_WAIT_TIMEOUT_MS),
    ]);
    const replacement = await previous.reconnect!(reconnectSignal);
    if (reconnectSignal.aborted || this.closed) {
      await replacement.close('Codex SSH recovery was cancelled');
      reconnectSignal.throwIfAborted();
      return;
    }
    recovery.reconnected = true;
    const deadline = Date.now() + SSH_TURN_RESTORE_TIMEOUT_MS;
    const signal = AbortSignal.any([
      recovery.controller.signal, AbortSignal.timeout(SSH_TURN_RESTORE_TIMEOUT_MS),
    ]);
    const request = <R>(method: string, params: unknown, onResponse?: () => void): Promise<R> => {
      signal.throwIfAborted();
      return this.sendRequest<R>(method, params, { timeoutMs: Math.max(1, deadline - Date.now()) }, onResponse);
    };
    this.attachTransport(replacement);
    await request(Method.Initialize, init);
    const snapshots: RecoverySnapshot[] = [];
    let recoveryFailure: Error | undefined;
    const resumedStatus = new Map<string, { waiting: boolean; messageCount: number }>();
    for (const threadId of recovery.ownedThreads) {
      if (signal.aborted || recovery.streamFailure) break;
      const observed = this.activeTurns.get(threadId);
      try {
        let resumeMessageCount = 0;
        const { thread } = await request<{
          thread: { id: string; status: { type: string; activeFlags?: string[] } };
        }>(Method.ThreadResume, { threadId, excludeTurns: true }, () => {
          resumeMessageCount = recovery.messages.length;
        });
        if (thread.id !== threadId || !['active', 'idle'].includes(thread.status.type)) {
          throw new Error('SSH recovery could not prove thread identity');
        }
        resumedStatus.set(threadId, { waiting: Boolean(thread.status.activeFlags?.length), messageCount: resumeMessageCount });
        if (!observed) continue;
        let snapshotMessageCount = 0;
        const { data } = await request<{ data: RecoveredTurn[] }>(Method.ThreadTurnsList, {
          threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
        }, () => {
          snapshotMessageCount = recovery.messages.length;
        });
        const [turn] = data;
        if (!turn || turn.id !== observed.id ||
            (turn.status !== 'inProgress' && !isTerminalRecoveryStatus(turn.status)) ||
            !Array.isArray(turn.items) ||
            turn.items.some((item) => typeof item?.id !== 'string' || typeof item.type !== 'string')) {
          throw new Error('SSH recovery could not find the original Codex turn');
        }
        snapshots.push({ threadId, turn, observed, snapshotMessageCount });
      } catch (error) {
        if (!observed && isExactNoRolloutThreadResumeError(error, threadId)) continue;
        recoveryFailure ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    const settledStops = new Map<string, string>();
    for (const { params, result } of recovery.interrupts.values()) {
      if (signal.aborted || recovery.streamFailure) break;
      const snapshot = snapshots.find(({ threadId }) => threadId === params.threadId);
      if (snapshot?.turn.id !== params.turnId) {
        recoveryFailure ??= new Error('SSH recovery could not confirm the turn to stop');
        continue;
      }
      const alreadyCompleted = () => recovery.messages.some(({ message }) => {
        if (message.method !== 'turn/completed') return false;
        const event = message.params as { threadId?: string; turn?: { id: string; status?: string } } | undefined;
        return event?.threadId === params.threadId && event.turn?.id === params.turnId &&
          isTerminalRecoveryStatus(event.turn.status);
      });
      if (snapshot.turn.status !== 'inProgress' || alreadyCompleted()) {
        result.resolve({});
      } else {
        try {
          result.resolve(await request(Method.TurnInterrupt, params));
        } catch (error) {
          if (!alreadyCompleted()) {
            recoveryFailure ??= error instanceof Error ? error : new Error(String(error));
            continue;
          }
          result.resolve({});
        }
      }
      settledStops.set(params.threadId, params.turnId);
    }
    recovery.controller.signal.throwIfAborted();
    recoveryFailure ??= recovery.streamFailure;
    if (signal.aborted) recoveryFailure ??= new Error('SSH turn recovery timed out', { cause: signal.reason });
    const liveTerminals = new Map<string, string>();
    const outstandingRequests = new Map<JsonRpcId, string>();
    let uncorrelatedRequest = false;
    const replayableMessages = recovery.messages.filter(({ index, message }) => {
      const params = message.params as {
        threadId?: string; turnId?: string; turn?: { id: string; status: string };
        status?: { type: string; activeFlags?: string[] };
        requestId?: JsonRpcId;
      } | undefined;
      const threadId = params?.threadId;
      if ('id' in message) {
        const stoppedTurn = threadId && settledStops.get(threadId);
        if (stoppedTurn && (!params?.turnId || params.turnId === stoppedTurn)) return false;
        const id = message.id;
        if (!threadId || (typeof id !== 'string' && typeof id !== 'number') ||
            (outstandingRequests.has(id) && outstandingRequests.get(id) !== threadId)) {
          uncorrelatedRequest = true;
        } else {
          outstandingRequests.set(id, threadId);
        }
        return false;
      }
      if (message.method === 'serverRequest/resolved' && params?.requestId !== undefined &&
          threadId && outstandingRequests.get(params.requestId) === threadId) {
        outstandingRequests.delete(params.requestId);
      }
      if (message.method === 'thread/status/changed' && threadId) {
        const status = params?.status;
        if (status?.type === 'idle' || (status?.type === 'active' && Array.isArray(status.activeFlags))) {
          const waiting = status.type === 'active' && Boolean(status.activeFlags?.length);
          const prior = resumedStatus.get(threadId);
          if (index >= (prior?.messageCount ?? 0)) {
            resumedStatus.set(threadId, { waiting, messageCount: index + 1 });
          }
          return !waiting;
        }
      }
      const turn = params?.turn;
      if (message.method === 'turn/completed' && threadId && turn &&
          this.activeTurns.get(threadId)?.id === turn.id &&
          recovery.ownedThreads.has(threadId) && isTerminalRecoveryStatus(turn.status)) {
        liveTerminals.set(threadId, turn.id);
      }
      return true;
    });
    const terminalSnapshots = new Set(snapshots.filter(({ turn }) => isTerminalRecoveryStatus(turn.status))
      .map(({ threadId }) => threadId));
    const waitingOnInteraction = [...resumedStatus].some(([threadId, { waiting }]) =>
      waiting && !terminalSnapshots.has(threadId) && !liveTerminals.has(threadId) && !settledStops.has(threadId));
    if (uncorrelatedRequest || outstandingRequests.size || waitingOnInteraction) {
      recoveryFailure ??= new Error('SSH recovery received an interactive server request');
    }
    const aligned = snapshots.flatMap(snapshot => {
      try {
        return [{ ...snapshot, aliases: alignLegacyAgentMessages(snapshot, replayableMessages) }];
      } catch (error) {
        recoveryFailure ??= error instanceof Error ? error : new Error(String(error));
        return [];
      }
    });
    const verifiedLiveTerminals = new Map(aligned
      .filter(({ threadId, turn }) => liveTerminals.get(threadId) === turn.id)
      .map(({ threadId, turn }) => [threadId, turn.id]));
    const deliverable = recoveryFailure ? aligned.filter(({ threadId, turn }) =>
      terminalSnapshots.has(threadId) || verifiedLiveTerminals.get(threadId) === turn.id) : aligned;
    const replayMessages = recoveryFailure ? replayableMessages.filter(({ message }) => {
      const params = message.params as { threadId?: string; turnId?: string; turn?: { id: string } } | undefined;
      if (!params?.threadId) return false;
      const turnId = verifiedLiveTerminals.get(params.threadId);
      return turnId !== undefined && (message.method === 'turn/completed'
        ? params.turn?.id === turnId
        : message.method.startsWith('item/') && params.turnId === turnId);
    }) : replayableMessages;
    recovery.replaying = true;
    for (const { threadId, turn, observed, aliases } of deliverable) {
      for (const item of turn.items) {
        if (item.type === 'userMessage') continue;
        const id = aliases.get(item.id) ?? item.id;
        if (!observed.items.get(id)?.completed) {
          const params = { threadId, turnId: turn.id, item: { ...item, id } };
          if (restoresToolStart(item) && !observed.startedTools.has(id)) {
            this.handleNotification('item/started', params);
          }
          if (item.status === 'inProgress') continue;
          this.handleNotification('item/completed', params);
        }
        observed.restoredItems.add(id);
        observed.restoredItems.add(item.id);
      }
    }
    for (const { message } of replayMessages) this.handleNotification(message.method, message.params);
    for (const { threadId, turn } of deliverable) {
      if (terminalSnapshots.has(threadId) && verifiedLiveTerminals.get(threadId) !== turn.id) {
        this.handleNotification('turn/completed', { threadId, turn });
        if (this.restoredTerminals.size >= MAX_RECOVERY_THREADS) {
          const oldest = this.restoredTerminals.keys().next().value;
          if (oldest !== undefined) this.restoredTerminals.delete(oldest);
        }
        this.restoredTerminals.set(threadId, turn.id);
      }
    }
    recovery.controller.signal.throwIfAborted();
    for (const { request, threadId, turnId } of recovery.acknowledgedStarts) {
      const snapshot = deliverable.find(({ threadId: id, turn }) => id === threadId && turn.id === turnId);
      if (snapshot) request.resolve({ turn: snapshot.turn });
    }
    const failure = recoveryFailure ?? recovery.streamFailure;
    if (failure) throw failure;
    this.recovery = undefined;
    recovery.ready.resolve(undefined);
    this.logger.info('Codex SSH transport recovered', { threadCount: snapshots.length });
  }

  private dispatchResponse(id: JsonRpcId, result: unknown, error: JsonRpcErrorObject | null): void {
    const pending = this.pending.get(id);
    if (!pending) {
      const failedWrite = this.writeFailureTombstones.get(id);
      if (failedWrite !== undefined) {
        this.writeFailureTombstones.delete(id);
        this.logger.warn('late response for request with failed write', {
          id,
          method: failedWrite.method,
          hasError: error !== null,
        });
        if (error) {
          this.notifyAuthInvalidated(
            error,
            failedWrite.method,
            failedWrite.credentialGeneration,
          );
        }
        return;
      }
      this.logger.warn('response for unknown id', { id });
      return;
    }
    this.pending.delete(id);
    if (pending.timeoutId) clearTimeout(pending.timeoutId);
    if (error) {
      this.notifyAuthInvalidated(error, pending.method, pending.credentialGeneration);
      pending.reject(new AppServerResponseError(pending.method, error));
      return;
    }
    if (pending.start && !pending.start.turnId && !this.activeTurns.has(pending.start.threadId)) {
      const turnId = (result as { turn?: { id?: unknown } } | undefined)?.turn?.id;
      if (typeof turnId === 'string' && turnId) this.recordActiveTurn(pending.start.threadId, turnId);
    }
    pending.resolve(result);
  }

  private rememberWriteFailure(
    id: JsonRpcId,
    method: string,
    credentialGeneration?: string | null,
  ): void {
    this.writeFailureTombstones.set(id, { method, credentialGeneration });
    while (this.writeFailureTombstones.size > MAX_WRITE_FAILURE_TOMBSTONES) {
      const oldestId = this.writeFailureTombstones.keys().next().value as JsonRpcId | undefined;
      if (oldestId === undefined) break;
      this.writeFailureTombstones.delete(oldestId);
    }
  }

  private notifyAuthInvalidated(
    error: JsonRpcErrorObject,
    method?: string,
    credentialGeneration?: string | null,
  ): void {
    const authInvalidationReason = detectAuthInvalidationReason(error, method);
    if (this.authInvalidatedFired || !this.onAuthInvalidated || !authInvalidationReason) return;
    this.authInvalidatedFired = true;
    try {
      if (credentialGeneration === undefined) {
        this.onAuthInvalidated(authInvalidationReason);
      } else {
        this.onAuthInvalidated(authInvalidationReason, { credentialGeneration });
      }
    } catch (e) {
      this.logger.warn('onAuthInvalidated handler threw', { message: (e as Error).message });
    }
  }

  private async dispatchNotification(method: string, params: unknown): Promise<void> {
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
      await this.sendErrorResponse(msg.id, {
        code: JSONRPC_ERROR_CODE.METHOD_NOT_FOUND,
        message: `no handler registered for ${msg.method}`,
      });
      return;
    }
    try {
      const result = await handler(msg.params, { id: msg.id, method: msg.method });
      await this.sendSuccessResponse(msg.id, result);
    } catch (e) {
      const err = e as Error & { code?: number; data?: unknown };
      await this.sendErrorResponse(msg.id, {
        code: typeof err.code === 'number' ? err.code : JSONRPC_ERROR_CODE.INTERNAL_ERROR,
        message: err.message,
        data: err.data,
      });
    }
  }

  private async sendSuccessResponse(id: JsonRpcId, result: unknown): Promise<void> {
    if (this.closed || !this.transport) return;
    const payload = JSON.stringify({ id, result: result ?? {} });
    await this.transport.writeLine(payload).catch((err: Error) => {
      this.logger.warn('write success response failed', { id, message: err.message });
    });
  }

  private async sendErrorResponse(id: JsonRpcId, error: JsonRpcErrorObject): Promise<void> {
    if (this.closed || !this.transport) return;
    const payload = JSON.stringify({ id, error });
    await this.transport.writeLine(payload).catch((err: Error) => {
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
