import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  PreToolUseHookInput,
  SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@cindy/maker-core';
import {
  isMacosHeadlessChromeBundleCommand,
  SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON,
} from '@cindy/maker-core';

const BASH_TOOL_NAME = 'Bash';

export interface MacosHeadlessChromeShellGuardOptions {
  platform?: NodeJS.Platform;
}

export function createMacosHeadlessChromeShellGuardEvaluator(
  logger?: Logger,
  options?: MacosHeadlessChromeShellGuardOptions,
): (input: PreToolUseHookInput) => SyncHookJSONOutput | undefined {
  const platform = options?.platform ?? process.platform;
  return (pre) => {
    if (platform !== 'darwin') return undefined;
    if (pre.tool_name !== BASH_TOOL_NAME) return undefined;
    let command: string | undefined;
    try {
      const value = (pre.tool_input as { command?: unknown } | undefined)?.command;
      command = typeof value === 'string' ? value : undefined;
      if (!command || !isMacosHeadlessChromeBundleCommand(command, platform)) {
        return undefined;
      }
    } catch (err) {
      logger?.warn('macos headless chrome shell guard skipped', {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
    logger?.warn(
      'shell macos headless chrome bundle invocation denied to prevent Dock pollution',
      {
        toolUseId: pre.tool_use_id,
        commandLength: command.length,
      },
    );
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON,
      },
    };
  };
}

export function createMacosHeadlessChromeShellGuardHooks(
  logger?: Logger,
  options?: MacosHeadlessChromeShellGuardOptions,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const evaluate = createMacosHeadlessChromeShellGuardEvaluator(logger, options);
  const guard: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    return evaluate(input as PreToolUseHookInput) ?? { continue: true };
  };
  return { PreToolUse: [{ matcher: BASH_TOOL_NAME, hooks: [guard] }] };
}
