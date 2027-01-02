import type { MessageSourcePlugin } from '@cindy/maker-shared/message-source';
import type { Logger } from '../../interfaces/logger.js';
import type { AgentEvent, UserMessageEventData } from '../../types/events.js';
import { AcpConnection, methodNotFound } from './connection.js';
import type { AcpLineTransport } from './line-transport.js';
import {
  ACP_ELICITATION_CREATE_METHOD,
  ACP_PROTOCOL_VERSION,
  asNonEmptyString,
  asRecord,
  normalizeInitializeResult,
  normalizeSessionListResult,
  type AcpInitializeResult,
  type AcpNativeSessionInfo,
  type AcpRecord,
} from './protocol.js';
import { AcpProtocolVersionError, authAware, canonicalAcpCwd, type AcpClientInfo } from './session.js';
import { AcpUpdateTranslator } from './translator.js';

const LIST_PAGE_TIMEOUT_MS = 30_000;
const LIST_BUDGET_MS = 60_000;
const LIST_MAX_SESSIONS = 2_000;
const LOAD_TIMEOUT_MS = 120_000;
const HISTORY_UPDATES: ReadonlySet<unknown> = new Set([
  'user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'plan_update',
]);

export type AcpNativeSessionAccess = 'load' | 'resume' | 'none';

export interface AcpNativeSessionList {
  supported: boolean;
  access: AcpNativeSessionAccess;
  sessions: AcpNativeSessionInfo[];
  truncated: boolean;
}

export type AcpHistoryMessage =
  | { role: 'user'; text: string; sourcePlugin: MessageSourcePlugin }
  | { role: 'assistant' | 'thinking'; text: string }
  | { role: 'tool_use'; toolUseId: string; content: AcpRecord }
  | { role: 'tool_result'; toolUseId: string; text: string; isError: boolean };

export interface AcpAttachedNativeSession {
  method: 'session/load' | 'session/resume';
  title?: string;
  history: AcpHistoryMessage[];
}

export class AcpNativeSessionUnsupportedError extends Error {
  constructor() {
    super('The plugin engine does not offer a way to continue an existing session');
    this.name = 'AcpNativeSessionUnsupportedError';
  }
}

export interface ListNativeSessionsInput {
  providerId: string;
  cwd?: string;
}

export interface AttachNativeSessionInput {
  providerId: string;
  sessionId: string;
  cwd: string;
  sourcePlugin: MessageSourcePlugin;
}

interface NativeSessionOptions {
  transport: AcpLineTransport;
  clientInfo: AcpClientInfo;
  logger?: Logger;
}

export interface ListAcpNativeSessionsOptions extends NativeSessionOptions {
  cwd?: string;
  pageTimeoutMs?: number;
  now?: () => number;
}

export interface AttachAcpNativeSessionOptions extends NativeSessionOptions {
  sessionId: string;
  cwd: string;
  sourcePlugin: MessageSourcePlugin;
}

function connect(opts: NativeSessionOptions, onUpdate?: (params: AcpRecord) => void): AcpConnection {
  return new AcpConnection(opts.transport, {
    ...(opts.logger ? { logger: opts.logger } : {}),
    onNotification: (method, params) => {
      if (method === 'session/update') onUpdate?.(params);
    },
    onRequest: async (method) => {
      if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } };
      if (method === ACP_ELICITATION_CREATE_METHOD) return { action: 'cancel' };
      throw methodNotFound(method);
    },
  });
}

async function initialize(connection: AcpConnection, clientInfo: AcpClientInfo): Promise<AcpInitializeResult> {
  const init = normalizeInitializeResult(await connection.request('initialize', {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { ...clientInfo },
  }));
  if (init.protocolVersion !== ACP_PROTOCOL_VERSION) throw new AcpProtocolVersionError(init.protocolVersion);
  return init;
}

function accessOf({ agentCapabilities }: AcpInitializeResult): AcpNativeSessionAccess {
  if (agentCapabilities.loadSession) return 'load';
  return agentCapabilities.sessionCapabilities.resume ? 'resume' : 'none';
}

export async function listAcpNativeSessions(opts: ListAcpNativeSessionsOptions): Promise<AcpNativeSessionList> {
  const now = opts.now ?? Date.now;
  const connection = connect(opts);
  try {
    const init = await initialize(connection, opts.clientInfo);
    const access = accessOf(init);
    if (!init.agentCapabilities.sessionCapabilities.list) {
      return { supported: false, access, sessions: [], truncated: false };
    }
    const sessions = new Map<string, AcpNativeSessionInfo>();
    const cursors = new Set<string>();
    const deadline = now() + LIST_BUDGET_MS;
    let cursor: string | undefined;
    let truncated = false;
    for (;;) {
      const timeoutMs = Math.min(opts.pageTimeoutMs ?? LIST_PAGE_TIMEOUT_MS, deadline - now());
      if (timeoutMs <= 0 || sessions.size >= LIST_MAX_SESSIONS) {
        truncated = true;
        break;
      }
      let page: ReturnType<typeof normalizeSessionListResult>;
      try {
        page = normalizeSessionListResult(await connection.request('session/list', {
          ...(opts.cwd ? { cwd: canonicalAcpCwd(opts.cwd) } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        }, { timeoutMs }));
      } catch (error) {
        if (cursor === undefined) throw authAware(error, init, opts.logger);
        opts.logger?.warn('acp: session list ended early', { errorType: error instanceof Error ? error.name : 'unknown' });
        truncated = true;
        break;
      }
      for (const session of page.sessions) sessions.set(session.sessionId, session);
      if (page.nextCursor === undefined) break;
      if (cursors.has(page.nextCursor)) {
        truncated = true;
        break;
      }
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return {
      supported: true, access, sessions: [...sessions.values()].slice(0, LIST_MAX_SESSIONS),
      truncated: truncated || sessions.size > LIST_MAX_SESSIONS,
    };
  } finally {
    await connection.close().catch((error: unknown) => {
      opts.logger?.warn('acp: could not confirm endpoint exit', { error: String(error) });
    });
  }
}

class HistoryCollector {
  title: string | undefined;
  private readonly messages: AcpHistoryMessage[] = [];
  private readonly toolUses = new Map<string, Extract<AcpHistoryMessage, { role: 'tool_use' }>>();
  private readonly translator: AcpUpdateTranslator;
  private lastKind: unknown;

  constructor(userMessageSource: MessageSourcePlugin) {
    this.translator = new AcpUpdateTranslator({ blockIdPrefix: 'history', userMessageSource });
  }

  update(update: AcpRecord): void {
    const kind = update.sessionUpdate;
    if (kind === 'session_info_update') {
      this.title = asNonEmptyString(update.title) ?? this.title;
      return;
    }
    if (!HISTORY_UPDATES.has(kind)) return;
    if (kind === 'user_message_chunk' && this.lastKind !== kind) {
      this.collect(this.translator.finish({ stopReason: 'end_turn' }));
    }
    this.lastKind = kind;
    this.collect(this.translator.handleUpdate(update));
  }

  finish(): AcpHistoryMessage[] {
    this.collect(this.translator.flushPending());
    return this.messages;
  }

  private collect(events: AgentEvent[]): void {
    for (const event of events) {
      const data = asRecord(event.data);
      const text = typeof data.text === 'string' ? data.text : '';
      switch (event.type) {
        case 'user_message':
          this.messages.push({ role: 'user', text, sourcePlugin: (event.data as UserMessageEventData).sourcePlugin });
          break;
        case 'text':
          if (data.isFinal === true && text.trim()) this.messages.push({ role: 'assistant', text });
          break;
        case 'thinking':
          if (data.stage === 'final' && text.trim()) this.messages.push({ role: 'thinking', text });
          break;
        case 'tool_use': {
          const isPatch = data.acpInputPatch === true;
          const isSnapshot = data.runtimeActivity === 'snapshot';
          const { acpInputPatch: _patch, runtimeActivity: _activity, ...content } = data;
          const toolUseId = String(data.toolUseId);
          const known = (isPatch || isSnapshot) ? this.toolUses.get(toolUseId) : undefined;
          if (known) {
            known.content = content;
            break;
          }
          if (isPatch) break;
          const message = { role: 'tool_use' as const, toolUseId, content };
          this.toolUses.set(toolUseId, message);
          this.messages.push(message);
          break;
        }
        case 'tool_result_full': {
          const toolUseId = String(data.toolUseId);
          this.toolUses.delete(toolUseId);
          this.messages.push({
            role: 'tool_result', toolUseId,
            text: typeof data.fullText === 'string' ? data.fullText : '', isError: data.isError === true,
          });
          break;
        }
        default:
      }
    }
  }
}

export async function attachAcpNativeSession(opts: AttachAcpNativeSessionOptions): Promise<AcpAttachedNativeSession> {
  const collector = new HistoryCollector(opts.sourcePlugin);
  let collecting = false;
  const connection = connect(opts, (params) => {
    if (collecting && params.sessionId === opts.sessionId) collector.update(asRecord(params.update));
  });
  try {
    const init = await initialize(connection, opts.clientInfo);
    const access = accessOf(init);
    if (access === 'none') throw new AcpNativeSessionUnsupportedError();
    const method = access === 'load' ? 'session/load' : 'session/resume';
    collecting = access === 'load';
    const replaysOnce = collecting && init.agentCapabilities.sessionCapabilities.resume;
    try {
      await connection.request(
        method,
        { sessionId: opts.sessionId, cwd: canonicalAcpCwd(opts.cwd), mcpServers: [] },
        { ...(replaysOnce ? { timeoutMs: LOAD_TIMEOUT_MS } : {}), onResult: () => { collecting = false; } },
      );
    } catch (error) {
      throw authAware(error, init, opts.logger);
    }
    return { method, ...(collector.title ? { title: collector.title } : {}), history: collector.finish() };
  } finally {
    await connection.close().catch((error: unknown) => {
      opts.logger?.warn('acp: could not confirm endpoint exit', { error: String(error) });
    });
  }
}
