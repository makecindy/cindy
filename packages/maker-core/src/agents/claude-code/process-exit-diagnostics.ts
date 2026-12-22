import { extractNonSecretErrorSignals } from '@cindy/maker-shared/error-redaction';
import type { ObservedClaudeProcessExit } from './local-process-spawn.js';

const protocolTypes = new Set([
  'assistant', 'user', 'result', 'system', 'stream_event', 'tool_progress', 'tool_use_summary',
  'auth_status', 'rate_limit_event', 'prompt_suggestion', 'message_start', 'message_delta',
  'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop', 'ping',
]);

export class ClaudeProcessExitDiagnostics {
  private protocolGeneration = -1;
  private lastEventType: string | null = null;
  private lastRequestId: string | null = null;
  private exit: { generation: number; observation: ObservedClaudeProcessExit } | null = null;

  noteProtocol(generation: number, frame: {
    type?: string; event?: { type?: string }; request_id?: unknown;
  }): void {
    if (generation !== this.protocolGeneration) this.lastRequestId = null;
    this.protocolGeneration = generation;
    const type = frame.type === 'stream_event' ? frame.event?.type ?? frame.type : frame.type;
    this.lastEventType = type && protocolTypes.has(type) ? type : null;
    if (frame.request_id !== undefined) {
      this.lastRequestId = typeof frame.request_id === 'string' && /^req_[A-Za-z0-9]{1,96}$/.test(frame.request_id)
        ? frame.request_id : null;
    }
  }

  noteExit(generation: number, observation: ObservedClaudeProcessExit): void {
    this.exit = { generation, observation };
  }

  describe(error: unknown, generation: number) {
    const observed = this.exit?.generation === generation ? this.exit.observation : null;
    const message = error instanceof Error ? error.message : String(error ?? '');
    const sdkExit = /^Claude Code process (?:exited with code (-?\d{1,10})|terminated by signal (SIG[A-Z0-9]{1,8}))(?=$|\. stderr:)/.exec(message);
    const abnormalExit = observed && !observed.abortRequested && (observed.signal || observed.exitCode);
    if (!sdkExit && !abnormalExit && message.trim()) return null;
    const exitCode = observed ? observed.exitCode : sdkExit?.[1] ? Number(sdkExit[1]) : null;
    const signal = observed ? observed.signal : sdkExit?.[2] ?? null;
    const lastEventType = this.protocolGeneration === generation ? this.lastEventType : null;
    const lastRequestId = this.protocolGeneration === generation ? this.lastRequestId : null;
    const status = observed || sdkExit ? 'Claude Code process exited' : 'Claude Code stream failed';
    const details = [
      `exit code: ${exitCode ?? 'unknown'}`, `signal: ${signal ?? 'none reported'}`,
      `last event: ${lastEventType ?? 'unknown'}`,
      ...(observed?.pid == null ? [] : [`pid: ${observed.pid}`]),
      ...(observed ? [`abort requested: ${observed.abortRequested}`] : []),
      ...(lastRequestId ? [`last request ID: ${lastRequestId}`] : []),
    ];
    return {
      ...extractNonSecretErrorSignals(sdkExit ? message.slice(sdkExit[0].length) : message),
      sdkError: 'unknown',
      message: `${status} (${details.join(', ')}). Cause unknown.`,
      processExit: {
        pid: observed?.pid ?? null, exitCode, signal, abortRequested: observed?.abortRequested ?? null,
        lastEventType, lastRequestId,
      },
    };
  }
}
