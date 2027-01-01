export const HOST_CLIENT_MODE_ARGUMENT = '--cindy-host-client-mode';
export const SERVICE_SETUP_ARGUMENT = '--cindy-service-setup';
export const SERVICE_ACTIVE_ARGUMENT = '--cindy-service-active';
export const FIRST_SERVICE_CONNECTION_ARGUMENT = '--cindy-first-service-connection';
export const HOST_SWITCH_ARGUMENT = '--cindy-host-switch';
export const HOST_SWITCH_POSTPONED_TEXT = {
  check: 'profileHandover.SWITCH_POSTPONED',
  busy: 'profileHandover.SWITCH_POSTPONED_BUSY',
  unsent: 'profileHandover.SWITCH_POSTPONED_UNSENT',
  sharing: 'profileHandover.SWITCH_POSTPONED_SHARING',
  'self-hosted-relay': 'profileHandover.SWITCH_POSTPONED_SELF_HOSTED_RELAY',
} as const;
export type HostSwitchPostponeReason = keyof typeof HOST_SWITCH_POSTPONED_TEXT;
export type HostSwitchState = { enabled: boolean; failed: boolean; postponed: boolean; postponedReason?: HostSwitchPostponeReason };
export const HOST_SERVICE_RESTART_ARGUMENT = '--cindy-host-service-restart';
export type HostServiceRestartMode = 'if-idle' | 'drain';
export type HostServiceRestartOutcome =
  | { readonly status: 'reopening' }
  | { readonly status: 'busy' }
  | { readonly status: 'not-stopped' }
  | { readonly status: 'unavailable' }
  | { readonly status: 'reopen-failed' };
export const JUMP_SESSION_COMMAND = 'jump-session';

export function isWindowSlashCommand(name: string): boolean {
  const normalized = name.toLowerCase();
  return normalized === 'help' || normalized === JUMP_SESSION_COMMAND;
}
