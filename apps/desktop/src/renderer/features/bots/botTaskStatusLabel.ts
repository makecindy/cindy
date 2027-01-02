import type { PartnerTaskStatus } from '@cindy/maker-shared/partner-workspace-tasks';

export function botTaskStatusLabelKey(
  status: Exclude<PartnerTaskStatus, null>,
  unread?: boolean,
): string;
export function botTaskStatusLabelKey(
  status: PartnerTaskStatus,
  unread?: boolean,
): string | null;
export function botTaskStatusLabelKey(
  status: PartnerTaskStatus,
  unread = false,
): string | null {
  switch (status) {
    case 'error':
      return 'bots.collab.status.failed';
    case 'awaiting':
      return 'bots.avatarStatus.awaiting';
    case 'running':
      return 'bots.workspace.inProgress';
    case 'pending':
      return unread ? 'bots.glance.unread' : 'bots.workspace.canContinue';
    case 'snoozed':
      return 'ccAgent.sidebar.inbox.snoozed';
    case 'done':
      return 'bots.workspace.done';
    case null:
      return null;
  }
}
