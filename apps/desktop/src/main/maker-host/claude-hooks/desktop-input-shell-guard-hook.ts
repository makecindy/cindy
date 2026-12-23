import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  PreToolUseHookInput,
  SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@cindy/maker-core';
import {
  isShellDesktopInputCommand,
  SHELL_DESKTOP_INPUT_DENIAL_CODE,
  SHELL_DESKTOP_INPUT_DENIAL_REASON,
} from '@cindy/maker-core';

const BASH_TOOL_NAME = 'Bash';

export const SHELL_DESKTOP_INPUT_DISABLED_REASON =
  `${SHELL_DESKTOP_INPUT_DENIAL_CODE}: desktop keyboard and mouse input is not available through the shell ` +
  '(osascript System Events keystroke/click, cliclick, CGEvent scripts, the cua-driver CLI ignore the target ' +
  'window and the person using this computer). Cindy Computer automation is disabled in Settings > Automation, so there is no ' +
  'desktop input entry in this task. Tell the person this step needs Computer automation. ' +
  'Call cindy_helper get_settings_link with page=computer-use and show its device-bound Markdown link (macOS also asks for ' +
  'Accessibility and Screen Recording there), then send the next message or start a new task so the ' +
  'cindy_computer tools appear. See cindy_helper get_capabilities({key:"computer-use"}).';

export function createDesktopInputShellGuardEvaluator(
  isComputerUseEnabled: () => boolean,
  logger?: Logger,
): (input: PreToolUseHookInput) => SyncHookJSONOutput | undefined {
  return (pre) => {
    if (pre.tool_name !== BASH_TOOL_NAME) return undefined;
    let command: string | undefined;
    try {
      const value = (pre.tool_input as { command?: unknown } | undefined)?.command;
      command = typeof value === 'string' ? value : undefined;
      if (!command || !isShellDesktopInputCommand(command)) {
        return undefined;
      }
    } catch (err) {
      logger?.warn('desktop input shell guard skipped', {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
    let enabled = true;
    try {
      enabled = isComputerUseEnabled();
    } catch {
      enabled = true;
    }
    logger?.warn('shell desktop input denied; cindy_computer is the only desktop input entry', {
      toolUseId: pre.tool_use_id,
      commandLength: command.length,
      computerUseEnabled: enabled,
    });
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: enabled
          ? SHELL_DESKTOP_INPUT_DENIAL_REASON
          : SHELL_DESKTOP_INPUT_DISABLED_REASON,
      },
    };
  };
}

export function createDesktopInputShellGuardHooks(
  isComputerUseEnabled: () => boolean,
  logger?: Logger,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const evaluate = createDesktopInputShellGuardEvaluator(isComputerUseEnabled, logger);
  const guard: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    return evaluate(input as PreToolUseHookInput) ?? { continue: true };
  };
  return { PreToolUse: [{ matcher: BASH_TOOL_NAME, hooks: [guard] }] };
}
