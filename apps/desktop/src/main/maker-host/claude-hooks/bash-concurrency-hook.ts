import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  PreToolUseHookInput,
  SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@cindy/maker-core';

import { COMMAND_QUEUE_WAIT_HARD_MAX_MS, type CommandConcurrencyGate } from '../command-concurrency-gate.js';
import { isHeavyCommand } from '../command-load.js';
import { describeErrorChain } from '../../utils/errorChain.js';

const BASH_TOOL_NAME = 'Bash';

const PRE_TOOL_USE_TIMEOUT_SEC = (3 * COMMAND_QUEUE_WAIT_HARD_MAX_MS) / 1000;

interface ReleaseHookFields {
  tool_name?: string;
  tool_use_id?: string;
}

export type BashPreToolUseDenyGuard = (
  input: PreToolUseHookInput,
) => SyncHookJSONOutput | undefined;

export interface BashConcurrencyHooksOptions {
  beforeAcquireGuards?: readonly BashPreToolUseDenyGuard[];
  queryScope?: {
    readonly scopeId: string;
    readonly signal: AbortSignal;
  };
}

export function createBashConcurrencyHooks(
  gate: CommandConcurrencyGate,
  logger: Logger,
  hookConfig?: BashConcurrencyHooksOptions,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const log = logger.child('hook/bash-concurrency');
  const beforeAcquireGuards = hookConfig?.beforeAcquireGuards ?? [];
  const queryScope = hookConfig?.queryScope;

  const preToolUse: HookCallback = async (input, toolUseID, options) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return { continue: true };
    }
    const pre = input as PreToolUseHookInput;
    if (pre.tool_name !== BASH_TOOL_NAME) {
      return { continue: true };
    }
    for (const guard of beforeAcquireGuards) {
      try {
        const decision = guard(pre);
        if (decision) {
          return decision;
        }
      } catch (err) {
        log.warn('bash pre-acquire guard threw, fail-open', {
          toolUseId: toolUseID ?? pre.tool_use_id,
          error: describeErrorChain(err),
        });
      }
    }
    const bashInput = pre.tool_input as { command?: unknown; run_in_background?: unknown } | undefined;
    const heavy = isHeavyCommand(bashInput?.command);
    const background = bashInput?.run_in_background === true;
    if (background && !heavy) {
      return { continue: true };
    }
    if (!toolUseID) {
      log.debug('bash gate skipped: missing toolUseID', { sessionId: pre.session_id });
      return { continue: true };
    }
    if (queryScope?.signal.aborted || options.signal.aborted) {
      return { continue: true };
    }
    const scopeId = queryScope?.scopeId ?? pre.session_id;
    const acquireSignal = queryScope
      ? AbortSignal.any([options.signal, queryScope.signal])
      : options.signal;
    const subagentId =
      typeof pre.agent_id === 'string' && pre.agent_id.length > 0 ? pre.agent_id : undefined;
    try {
      const admission = await gate.acquire({
        toolUseId: toolUseID,
        sessionId: scopeId,
        signal: acquireSignal,
        ...(heavy ? { heavy: true } : {}),
        ...(background ? { background: true, releasedOnExit: true } : {}),
        ...(subagentId ? { subagentId } : {}),
      });
      if (queryScope?.signal.aborted || (options.signal.aborted && admission !== 'aborted')) {
        gate.release(
          toolUseID,
          queryScope?.signal.aborted ? 'query-retired' : 'hook-aborted',
          scopeId,
        );
        return { continue: true };
      }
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

  const releaseFor = (reason: string, launched = false): HookCallback => {
    return async (input, toolUseID) => {
      if (queryScope?.signal.aborted) {
        return { continue: true };
      }
      const fields = input as unknown as ReleaseHookFields;
      const resolvedToolUseId =
        typeof fields.tool_use_id === 'string' && fields.tool_use_id.length > 0
          ? fields.tool_use_id
          : toolUseID;
      if (fields.tool_name === BASH_TOOL_NAME && typeof resolvedToolUseId === 'string' && resolvedToolUseId.length > 0) {
        const settle = launched ? gate.releaseForeground : gate.release;
        if (queryScope) {
          settle(resolvedToolUseId, reason, queryScope.scopeId);
        } else {
          settle(resolvedToolUseId, reason);
        }
      }
      return { continue: true };
    };
  };

  const subagentStop: HookCallback = async (input) => {
    if (queryScope?.signal.aborted) {
      return { continue: true };
    }
    const agentId = (input as { agent_id?: unknown }).agent_id;
    if (typeof agentId === 'string' && agentId.length > 0) {
      gate.releaseSession(queryScope?.scopeId ?? input.session_id, 'subagent-stop', {
        subagentId: agentId,
        foregroundOnly: true,
      });
    }
    return { continue: true };
  };

  const sessionEnd: HookCallback = async (input) => {
    if (queryScope?.signal.aborted) {
      return { continue: true };
    }
    gate.releaseSession(queryScope?.scopeId ?? input.session_id, 'session-end');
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
    PostToolUse: [{ matcher: BASH_TOOL_NAME, hooks: [releaseFor('post-tool-use', true)] }],
    PostToolUseFailure: [{ matcher: BASH_TOOL_NAME, hooks: [releaseFor('post-tool-use-failure')] }],
    PermissionDenied: [{ matcher: BASH_TOOL_NAME, hooks: [releaseFor('permission-denied')] }],
    SubagentStop: [{ hooks: [subagentStop] }],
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
