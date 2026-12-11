export const HOST_CLIENT_MODE_ARGUMENT = '--cindy-host-client-mode';
export const JUMP_SESSION_COMMAND = 'jump-session';

export function isWindowSlashCommand(name: string): boolean {
  const normalized = name.toLowerCase();
  return normalized === 'help' || normalized === JUMP_SESSION_COMMAND;
}
