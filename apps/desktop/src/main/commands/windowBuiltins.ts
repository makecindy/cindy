import { JUMP_SESSION_COMMAND } from '../../shared/windowSlashCommands.js';
import type { DesktopCommandContext, DesktopCommandDefinition } from './registry.js';

export function helpCommand(
  showHelp: (ctx: DesktopCommandContext) => void,
): DesktopCommandDefinition {
  return {
    name: 'help',
    description: 'Show the help card with every available command and usage example.',
    execute: showHelp,
  };
}

export const jumpSessionCommand: DesktopCommandDefinition = {
  name: JUMP_SESSION_COMMAND,
  description: '输入 sessionId 后直接跳转到该任务。',
  // The window resolves the target and navigates in its own router.
  execute: () => {},
};
