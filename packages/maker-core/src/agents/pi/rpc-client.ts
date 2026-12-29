import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { Logger } from '../../interfaces/logger.js';

import { describeExtensionLoadFailure } from './extension-load-diagnostics.js';
import type { PiDisconnectReason, PiTransport } from './transport.js';

export { attachJsonlReader } from './transport.js';
export { createPiStdioTransport } from './transport.js';
export type { PiTransport, PiTransportCloseInfo, PiLineHandler, PiCloseHandler, PiOversizedFrameHandler } from './transport.js';

export interface PiRpcResponse {
  type: 'response';
  id?: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface PiRpcEvent {
  type: string;
  [key: string]: unknown;
}

export const PI_RPC_OVERSIZED_FRAME_ERROR =
  'RPC response exceeded 16 MiB and was discarded.';

export class PiRpcRequestTimeoutError extends Error {
  readonly code = 'PI_RPC_TIMEOUT';

  constructor(
    public readonly commandType: string,
    public readonly timeoutMs: number,
  ) {
    super(`pi rpc timeout after ${timeoutMs}ms: ${commandType}`);
    this.name = 'PiRpcRequestTimeoutError';
  }
}

export interface PiRpcSpawnOptions {
  transport: PiTransport;
  logger: Logger;
  onEvent: (event: PiRpcEvent) => void;
  onExit: (info: { code: number | null; signal: NodeJS.Signals | null; turnDiagnostic?: string }) => void;
  onDisconnect?: (reason: PiDisconnectReason) => void;
  onStderrLine?: (line: string) => void;
  localExtensionDiagnostics?: boolean;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const REMOTE_KILL_TIMEOUT_MS = 35_000;
const MAX_STARTUP_STDERR_CHARS = 2000;
const PI_EXTENSION_TOOL_CONFLICT = /^Error: Failed to load extension "<path:([^>]+)>": Tool "[^"]+" conflicts with <path:([^>]+)>$/;
const CINDY_TOOL_CONFLICT_HINT = 'Cindy startup hint: A Pi extension registered a tool already provided by Cindy. Disable the conflicting extension in Pi Extensions settings, or turn off its tool override if supported, then retry.';

const SENSITIVE_KEY_RE =
  /(^|[\s,{[])("?)([A-Za-z0-9_-]*)(token|secret|api[_-]?key|authorization|password|credential|CINDY_PI_MCP_BRIDGE|CINDY_PI_REMOTE_MCP_SECRET)([A-Za-z0-9_-]*)(\s*["]?\s*[:=]\s*)([^,\s}\]]+)/gi;

function redactCredentialText(text: string): string {
  let out = text;
  try {
    out = out.replace(
      /(?<![A-Za-z0-9])(sk-(?:ant|or|proj|admin|svcacct)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/g,
      '[REDACTED]',
    );
  } catch {
  }
  out = out.replace(SENSITIVE_KEY_RE, (_m, pre: string, quote: string, _k1: string, _k2: string, _k3: string, sep: string) =>
    `${pre}${quote}[REDACTED]${sep}[REDACTED]`);
  return out;
}

function sanitizeStartupDiagnostic(line: string): string {
  if (/^\s*at(?:\s|$)/.test(line)) return '';
  const pathLabel = (value: string): string => {
    const name = value.split(/[\\/]/).filter(Boolean).pop() ?? '';
    return `<path:${name}>`;
  };
  return line
    .replace(/(["'])((?:file:\/\/\/|[A-Za-z]:[\\/]|\/|\\\\)[^"'\r\n]*)\1/g,
      (_match, quote: string, value: string) => `${quote}${pathLabel(value)}${quote}`)
    .replace(/(?<![\w:/\\])(?:file:\/\/\/|[A-Za-z]:[\\/]|\/|\\\\)[^\r\n"'<>]+?(?=:\s|["'<>\r\n]|$)/g,
      (value) => pathLabel(value));
}

const FRAME_LABEL_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function sanitizeFrameLabel(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '(untyped)';
  return FRAME_LABEL_RE.test(value) ? value : '(other)';
}

export class PiRpcProcess {
  private readonly transport: PiTransport;
  private nextRequestId = 1;
  private pending = new Map<string, {
    resolve: (resp: PiRpcResponse) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    timeoutMs: number;
    refreshTimeoutOnEvent?: (event: PiRpcEvent) => boolean;
    commandType: string;
  }>();
  private closed = false;
  private exitNotified = false;
  private startupStderr = '';
  private receivedRpcResponse = false;
  private exitError: Error | null = null;
  private closePromise: Promise<void> | null = null;
  private readonly logger: Logger;
  private assistantReplyAfterToolResultOpen = false;
  private readonly recentStderrKinds: string[] = [];
  private readonly eventFrameCounts = new Map<string, number>();

  constructor(private readonly opts: PiRpcSpawnOptions) {
    this.logger = opts.logger;
    this.transport = opts.transport;

    this.transport.onLine((line) => this.handleStdoutLine(line));
    this.transport.onStderr?.((line) => {
      if (line.trim().length === 0) return;
      const redacted = redactCredentialText(redactSensitiveText(line));
      this.logger.warn('pi stderr', { line: redacted.slice(0, 2000) });
      if (!this.receivedRpcResponse && !this.closed) {
        const diagnostic = sanitizeStartupDiagnostic(redacted);
        if (diagnostic) {
          this.startupStderr = `${this.startupStderr}${this.startupStderr ? '\n' : ''}${diagnostic}`
            .slice(-MAX_STARTUP_STDERR_CHARS);
        }
      }
      if (this.eventFrameCounts.has('agent_start')) {
        const kind = /^\s*(TypeError|RangeError|ReferenceError|SyntaxError|Error|FATAL ERROR|panic):/.exec(line)?.[1];
        this.recentStderrKinds.push(kind ?? 'other');
        if (this.recentStderrKinds.length > 4) this.recentStderrKinds.shift();
      }
      opts.onStderrLine?.(redacted);
    });
    this.transport.onClose((info) => {
      if (this.exitNotified) return;
      this.exitNotified = true;
      this.closed = true;
      this.exitError = this.createExitError(
        `pi process exited (code=${info.code}, signal=${info.signal})`,
        info.code === 1 && info.signal === null,
      );
      this.startupStderr = '';
      this.failAllPending(this.exitError);
      const turnDiagnostic = this.describeUnsettledExit();
      this.flushUnsettledFrameDiagnostics();
      opts.onExit({ code: info.code, signal: info.signal, turnDiagnostic });
    });
    this.transport.onDisconnect?.((reason) => {
      this.closed = true;
      this.exitError = this.createExitError(`pi RPC disconnected (${reason}); executor exit unconfirmed`);
      this.startupStderr = '';
      this.failAllPending(this.exitError);
      this.flushUnsettledFrameDiagnostics();
      opts.onDisconnect?.(reason);
    });
    this.transport.onOversizedFrame?.(() => this.failOversizedPending());
  }

  get pid(): number | undefined {
    return this.transport.pid;
  }

  private createExitError(message: string, startupFailureExit = false): Error {
    if (!this.startupStderr) return new Error(message);
    const hasBridgeToolConflict = startupFailureExit && this.startupStderr.split('\n').some((line) => {
      const conflict = PI_EXTENSION_TOOL_CONFLICT.exec(line);
      return conflict?.[1] === 'cindy-bridge.ts' || conflict?.[2] === 'cindy-bridge.ts';
    });
    const hint = hasBridgeToolConflict ? `\n${CINDY_TOOL_CONFLICT_HINT}` : '';
    const diagnostics = this.opts.localExtensionDiagnostics
      ? describeExtensionLoadFailure(this.startupStderr)
      : null;
    const head = `${message}${hint}\nPi startup stderr:\n${this.startupStderr}`;
    return new Error(diagnostics ? `${head}\n${diagnostics}` : head);
  }

  get isClosed(): boolean {
    return this.closed || this.transport.isClosed();
  }

  async request(
    command: Record<string, unknown>,
    {
      timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
      refreshTimeoutOnEvent,
    }: {
      timeoutMs?: number;
      refreshTimeoutOnEvent?: (event: PiRpcEvent) => boolean;
    } = {},
  ): Promise<PiRpcResponse> {
    if (this.isClosed) throw this.exitError ?? this.createExitError('pi RPC transport is closed');
    const id = `c${this.nextRequestId++}`;
    const payload = JSON.stringify({ ...command, id });

    return new Promise<PiRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const commandType = typeof command.type === 'string' ? command.type : '';
        reject(new PiRpcRequestTimeoutError(commandType, timeoutMs));
      }, timeoutMs);
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        timeoutMs,
        refreshTimeoutOnEvent,
        commandType: typeof command.type === 'string' ? command.type : '',
      });
      this.transport.writeLine(payload).catch((err) => {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  send(frame: Record<string, unknown>): void {
    if (this.isClosed) return;
    void this.transport.writeLine(JSON.stringify(frame)).catch((err) => {
      this.logger.debug('pi rpc send failed (fire-and-forget)', {
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const attempt = this.performClose().catch((err) => {
      if (this.closePromise === attempt) this.closePromise = null;
      throw err;
    });
    this.closePromise = attempt;
    return attempt;
  }

  private async performClose(): Promise<void> {
    this.closed = true;
    let killError: unknown = null;
    const killRemoteSession = this.transport.killRemoteSession;
    if (killRemoteSession) {
      this.failAllPending(this.exitError ?? this.createExitError('pi RPC transport is closed'));
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const killPromise = (() => {
          try {
            return Promise.resolve(killRemoteSession.call(this.transport));
          } catch (syncErr) {
            return Promise.reject(syncErr);
          }
        })();
        void killPromise.catch(() => undefined);
        await Promise.race([
          killPromise,
          new Promise<never>((_resolve, reject) => {
            killTimer = setTimeout(() => {
              reject(new Error(`timed out after ${REMOTE_KILL_TIMEOUT_MS}ms`));
            }, REMOTE_KILL_TIMEOUT_MS);
            killTimer.unref?.();
          }),
        ]);
      } catch (err) {
        killError = new Error(
          `pi killRemoteSession failed: ${err instanceof Error ? err.message : String(err)} — remote daemon session may still be running`,
        );
      } finally {
        if (killTimer) clearTimeout(killTimer);
      }
    }
    let transportError: unknown = null;
    try {
      await this.transport.close();
    } catch (err) {
      transportError = err;
    }
    if (this.pending.size > 0) {
      const closeError = transportError
        ? (transportError instanceof Error ? transportError : new Error(String(transportError)))
        : (this.exitError ?? this.createExitError('pi RPC transport is closed'));
      this.failAllPending(closeError);
    }
    if (killError) throw killError;
    if (transportError) throw transportError;
  }

  private handleStdoutLine(line: string): void {
    if (line.trim().length === 0) return;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      this.logger.warn('pi rpc: non-JSON stdout line dropped', { line: redactCredentialText(line).slice(0, 500) });
      return;
    }
    if (typeof frame !== 'object' || frame === null) return;
    const obj = frame as Record<string, unknown>;

    if (obj.type === 'response') {
      const raw = obj as unknown as PiRpcResponse;
      const resp: PiRpcResponse =
        raw.error !== undefined && typeof raw.error === 'string'
          ? { ...raw, error: redactCredentialText(raw.error) }
          : raw;
      const id = typeof resp.id === 'string' ? resp.id : undefined;
      const entry = id ? this.pending.get(id) : undefined;
      if (id && entry) {
        if (typeof resp.success !== 'boolean') {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(new Error(`pi rpc: response for ${entry.commandType} missing boolean success`));
          return;
        }
        if (
          typeof resp.command === 'string'
          && resp.command !== entry.commandType
        ) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(
            new Error(
              `pi rpc: response command mismatch (expected ${entry.commandType}, got ${resp.command})`,
            ),
          );
          return;
        }
        clearTimeout(entry.timer);
        this.pending.delete(id);
        this.receivedRpcResponse = true;
        this.startupStderr = '';
        entry.resolve(resp);
      } else {
        this.logger.warn('pi rpc: unmatched response', {
          command: resp.command,
          success: resp.success,
          error: resp.error,
        });
      }
      return;
    }

    const event = obj as PiRpcEvent;
    this.recordEventFrameDiagnostics(event);
    if (!this.closed) {
      for (const [id, entry] of this.pending) {
        if (!entry.refreshTimeoutOnEvent?.(event)) continue;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          if (this.pending.get(id) !== entry) return;
          this.pending.delete(id);
          entry.reject(new PiRpcRequestTimeoutError(entry.commandType, entry.timeoutMs));
        }, entry.timeoutMs);
      }
    }
    this.opts.onEvent(event);
  }

  private recordEventFrameDiagnostics(event: PiRpcEvent): void {
    const type = sanitizeFrameLabel(event.type);
    if (type === 'agent_start' && this.eventFrameCounts.size > 0) {
      this.flushUnsettledFrameDiagnostics();
    }
    if (type === 'agent_start') {
      this.recentStderrKinds.length = 0;
      this.assistantReplyAfterToolResultOpen = false;
    } else if (type === 'message_start') {
      const role = (event.message as { role?: unknown } | undefined)?.role;
      this.assistantReplyAfterToolResultOpen = role === 'assistant' && this.eventFrameCounts.has('tool_execution_end');
    } else if (type === 'message_end') {
      this.assistantReplyAfterToolResultOpen = false;
    }
    this.eventFrameCounts.set(type, (this.eventFrameCounts.get(type) ?? 0) + 1);
    if (type === 'message_end') {
      const message = event.message as
        | { role?: unknown; stopReason?: unknown; content?: unknown }
        | undefined;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      const blockTypes: string[] = [];
      let textChars = 0;
      let thinkingChars = 0;
      for (const block of blocks) {
        if (!block || typeof block !== 'object') {
          blockTypes.push('(invalid)');
          continue;
        }
        const rec = block as Record<string, unknown>;
        const blockType = sanitizeFrameLabel(rec.type);
        blockTypes.push(blockType);
        if (rec.type === 'text' && typeof rec.text === 'string') textChars += rec.text.length;
        if (rec.type === 'thinking' && typeof rec.thinking === 'string') {
          thinkingChars += rec.thinking.length;
        }
      }
      this.logger.info('pi rpc message_end frame', {
        role: sanitizeFrameLabel(message?.role),
        stopReason:
          message?.stopReason === undefined || message?.stopReason === null
            ? null
            : sanitizeFrameLabel(message.stopReason),
        blockTypes,
        textChars,
        thinkingChars,
      });
      return;
    }
    if (type === 'agent_settled') {
      this.logger.info('pi rpc turn frame histogram', {
        frames: Object.fromEntries(this.eventFrameCounts),
      });
      this.eventFrameCounts.clear();
      this.assistantReplyAfterToolResultOpen = false;
      this.recentStderrKinds.length = 0;
    }
  }

  private unsettledToolCallCount(): number {
    return Math.max(
      0,
      (this.eventFrameCounts.get('tool_execution_start') ?? 0)
        - (this.eventFrameCounts.get('tool_execution_end') ?? 0),
    );
  }

  private describeUnsettledExit(): string | undefined {
    if (!this.eventFrameCounts.has('agent_start')) return undefined;
    const phase = this.unsettledToolCallCount() > 0
      ? 'Interrupted during tool execution before receiving a tool completion receipt (execution outcome unknown). '
      : this.assistantReplyAfterToolResultOpen
        ? 'A tool result was received. The following assistant reply was interrupted. '
        : '';
    return `${phase}Exit cause unknown. Pi stderr: ${this.recentStderrKinds.join(', ') || 'none observed'}`;
  }

  private flushUnsettledFrameDiagnostics(): void {
    if (this.eventFrameCounts.size === 0) return;
    const unsettledToolCalls = this.unsettledToolCallCount();
    this.logger.info('pi rpc turn frame histogram (no agent_settled)', {
      frames: Object.fromEntries(this.eventFrameCounts),
      ...(unsettledToolCalls > 0 ? { unsettledToolCalls } : {}),
    });
    this.eventFrameCounts.clear();
    this.assistantReplyAfterToolResultOpen = false;
    this.recentStderrKinds.length = 0;
  }

  private failOversizedPending(): void {
    const victims = [...this.pending.entries()].filter(([, entry]) =>
      entry.commandType === 'get_entries' || entry.commandType === 'get_tree');
    if (victims.length === 0) {
      this.logger.warn('pi rpc: discarded oversized JSONL frame with no matching pending history read');
      return;
    }
    for (const [id, entry] of victims) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve({
        type: 'response',
        id,
        command: entry.commandType,
        success: false,
        error: PI_RPC_OVERSIZED_FRAME_ERROR,
      });
    }
  }

  private failAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
