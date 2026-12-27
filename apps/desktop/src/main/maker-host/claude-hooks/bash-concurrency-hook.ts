import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  PreToolUseHookInput,
  SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@cindy/maker-core';

import type { CommandConcurrencyGate } from '../command-concurrency-gate.js';
import { describeErrorChain } from '../../utils/errorChain.js';

const BASH_TOOL_NAME = 'Bash';

function isHeavyCommand(input: unknown): boolean {
  const command = (input as { command?: unknown } | null)?.command;
  if (typeof command !== 'string') return false;
  const words = command.slice(0, 512).trimStart().split(/\s+/);
  let i = 0;
  if (words[0] === 'cd' && words[2] === '&&') i = 3;
  if (words[i] === 'env') i++;
  while (/^[A-Za-z_]\w*=/.test(words[i] ?? '')) i++;
  let program = words[i++]?.split(/[\\/]/).pop() ?? '';
  if (/^(?:pnpm|npm|yarn|bun|npx)$/.test(program)) {
    while (i < words.length) {
      const flag = words[i]!;
      if (/^(?:--filter|--dir|-C|--workspace)$/.test(flag)) i += 2;
      else if (/^(?:-w|-r|--recursive|--silent|--filter=.+|run|exec|dlx|--yes|-y)$/.test(flag)) i++;
      else break;
    }
    program = words[i++] ?? '';
    if (/^(?:build|test|typecheck)(?:$|:)/.test(program)) return true;
  }
  if (/^(?:vitest|jest|tsc|esbuild|make|ninja|xcodebuild|pytest)$/.test(program)) return true;
  const subcommand = words[i] ?? '';
  if (/^(?:cargo|go|dotnet)$/.test(program)) return /^(?:build|test|check|publish)$/.test(subcommand);
  return (program === 'playwright' && subcommand === 'test')
    || (program === 'node' && subcommand === '--test')
    || (program === 'cmake' && subcommand === '--build');
}

const PRE_TOOL_USE_TIMEOUT_SEC = 360;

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
    if ((pre.tool_input as { run_in_background?: unknown } | undefined)?.run_in_background === true) {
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
        ...(isHeavyCommand(pre.tool_input) ? { heavy: true } : {}),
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

  const releaseFor = (reason: string): HookCallback => {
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
        if (queryScope) {
          gate.release(resolvedToolUseId, reason, queryScope.scopeId);
        } else {
          gate.release(resolvedToolUseId, reason);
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
    PostToolUse: [{ matcher: BASH_TOOL_NAME, hooks: [releaseFor('post-tool-use')] }],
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
