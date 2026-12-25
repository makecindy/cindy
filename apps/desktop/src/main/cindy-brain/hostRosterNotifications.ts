export type RosterChangeReason = 'install' | 'update' | 'restore-builtin' | 'builtin-update' | 'builtin-remove' |
  'legacy-restore' | 'namespace-migration' | 'library-reattach' | 'reattach';
export type NotifyRosterChange = (reason: RosterChangeReason, ids: readonly string[], ownerId: string | null) => void;
let notify: NotifyRosterChange | undefined;
export function configureHostRosterNotifications(port: NotifyRosterChange) { notify = port; }
export const notifyHostRosterChanged: NotifyRosterChange = (reason, ids, ownerId) => {
  if (ids.length && ownerId) notify?.(reason, ids, ownerId);
};
