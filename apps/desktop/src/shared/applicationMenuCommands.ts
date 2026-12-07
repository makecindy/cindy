export const APPLICATION_MENU_COMMANDS = [
  'open-about',
  'open-settings',
  'check-for-updates',
  'open-release-notes',
  'open-help',
  'open-issues',
  'open-performance-trace',
  'open-agent-island-settings',
  'toggle-agent-island-sound',
  'new-maker',
  'new-maker-shortcut',
  'toggle-sidebar',
] as const;

export type ApplicationMenuCommand = (typeof APPLICATION_MENU_COMMANDS)[number];

export function resolveNewMakerMenuCommand(
  triggeredByAccelerator: boolean | undefined,
): Extract<ApplicationMenuCommand, 'new-maker' | 'new-maker-shortcut'> {
  return triggeredByAccelerator ? 'new-maker-shortcut' : 'new-maker';
}

export function isApplicationMenuCommand(value: unknown): value is ApplicationMenuCommand {
  return (
    typeof value === 'string' &&
    (APPLICATION_MENU_COMMANDS as readonly string[]).includes(value)
  );
}
