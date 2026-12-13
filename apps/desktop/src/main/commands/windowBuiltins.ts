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
  execute: () => {},
};

export const reviewCommand: DesktopCommandDefinition = {
  name: 'review',
  description:
    'Review the current task in a fresh, memory-free, read-only reviewer task. Supports code changes, files, documents, and images. Usage: /review [focus or path]',
  execute: () => {
    throw new Error('/review must be started from a task composer');
  },
};
