import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@cindy/maker-core';

import type { CommandConcurrencyGate } from '../command-concurrency-gate.js';

const BASH_TOOL_NAME = 'Bash';

const PRE_TOOL_USE_TIMEOUT_SEC = 360;

interface ReleaseHookFields {
  tool_name?: string;
  tool_use_id?: string;
}

export function createBashConcurrencyHooks(
  gate: CommandConcurrencyGate,
  logger: Logger,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const log = logger.child('hook/bash-concurrency');

  const preToolUse: HookCallback = async (input, toolUseID, options) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return { continue: true };
    }
    const pre = input as PreToolUseHookInput;
    if (pre.tool_name !== BASH_TOOL_NAME) {
      return { continue: true };
    }
    if (!toolUseID) {
      log.debug('bash gate skipped: missing toolUseID', { sessionId: pre.session_id });
      return { continue: true };
    }
    try {
      const admission = await gate.acquire({
        toolUseId: toolUseID,
        sessionId: pre.session_id,
        signal: options.signal,
      });
      if (admission === 'queued' || admission === 'wait-timeout') {
        log.info('bash command admitted after queueing', {
          toolUseId: toolUseID,
          sessionId: pre.session_id,
          admission,
        });
      }
    } catch (err) {
      log.warn('bash gate acquire threw, fail-open', {
        toolUseId: toolUseID,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { continue: true };
  };

  const releaseFor = (reason: string): HookCallback => {
    return async (input) => {
      const fields = input as unknown as ReleaseHookFields;
      if (fields.tool_name === BASH_TOOL_NAME && typeof fields.tool_use_id === 'string') {
        gate.release(fields.tool_use_id, reason);
      }
      return { continue: true };
    };
  };

  const sessionEnd: HookCallback = async (input) => {
    gate.releaseSession(input.session_id, 'session-end');
    return { continue: true };
  };

  return {
    PreToolUse: [
      {
        matcher: BASH_TOOL_NAME,
        hooks: [preToolUse],
        timeout: PRE_TOOL_USE_TIMEOUT_SEC,
      },
    ],
    PostToolUse: [{ matcher: BASH_TOOL_NAME, hooks: [releaseFor('post-tool-use')] }],
    PostToolUseFailure: [{ matcher: BASH_TOOL_NAME, hooks: [releaseFor('post-tool-use-failure')] }],
    PermissionDenied: [{ matcher: BASH_TOOL_NAME, hooks: [releaseFor('permission-denied')] }],
    SessionEnd: [{ hooks: [sessionEnd] }],
  };
}

export function mergeClaudeHooks(
  ...tables: Array<Partial<Record<HookEvent, HookCallbackMatcher[]>>>
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const merged: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {};
  for (const table of tables) {
    for (const [event, matchers] of Object.entries(table) as Array<
      [HookEvent, HookCallbackMatcher[] | undefined]
    >) {
      if (!matchers || matchers.length === 0) continue;
      merged[event] = [...(merged[event] ?? []), ...matchers];
    }
  }
  return merged;
}
