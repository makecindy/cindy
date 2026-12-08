import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@cindy/maker-core';
import {
  isMacosHeadlessChromeBundleCommand,
  SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON,
} from '@cindy/maker-core';

const BASH_TOOL_NAME = 'Bash';

export interface MacosHeadlessChromeShellGuardOptions {
  /** Override platform for unit tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

export function createMacosHeadlessChromeShellGuardHooks(
  logger?: Logger,
  options?: MacosHeadlessChromeShellGuardOptions,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const platform = options?.platform ?? process.platform;
  const guard: HookCallback = async (input) => {
    if (platform !== 'darwin') return { continue: true };
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    const pre = input as PreToolUseHookInput;
    if (pre.tool_name !== BASH_TOOL_NAME) return { continue: true };
    let command: string | undefined;
    try {
      const value = (pre.tool_input as { command?: unknown } | undefined)?.command;
      command = typeof value === 'string' ? value : undefined;
      if (!command || !isMacosHeadlessChromeBundleCommand(command, platform)) {
        return { continue: true };
      }
    } catch (err) {
      logger?.warn('macos headless chrome shell guard skipped', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { continue: true };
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
  return { PreToolUse: [{ matcher: BASH_TOOL_NAME, hooks: [guard] }] };
}
