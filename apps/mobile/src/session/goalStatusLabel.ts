import { i18n } from '@/i18n';
import type { MobileGoalStatus } from '@cindy/maker-shared/device-link-contract';

export const GOAL_OVERLOAD_LAST_REASON = 'model service at capacity';

export const GOAL_NETWORK_OUTAGE_LAST_REASON = 'network unavailable';

export const GOAL_TOOL_LOOP_LAST_REASON = 'tool_use_loop_detected';

export const GOAL_STATUS_LABEL: Record<MobileGoalStatus, string> = {
  get active() { return i18n.t('interaction.contextSheet.goalStatus.active'); },
  get paused() { return i18n.t('interaction.contextSheet.goalStatus.paused'); },
  get blocked() { return i18n.t('interaction.contextSheet.goalStatus.blocked'); },
  get complete() { return i18n.t('interaction.contextSheet.goalStatus.complete'); },
  get budgetLimited() { return i18n.t('interaction.contextSheet.goalStatus.budgetLimited'); },
  get usageLimited() { return i18n.t('interaction.contextSheet.goalStatus.usageLimited'); },
};

export function goalStatusLabel(
  status: MobileGoalStatus,
  lastReason?: string | null,
): string {
  if (status === 'usageLimited' && lastReason === GOAL_OVERLOAD_LAST_REASON) {
    return i18n.t('interaction.contextSheet.goalStatus.capacityLimited');
  }
  if (status === 'usageLimited' && lastReason === GOAL_NETWORK_OUTAGE_LAST_REASON) {
    return i18n.t('interaction.contextSheet.goalStatus.networkWaiting');
  }
  return GOAL_STATUS_LABEL[status];
}

export function goalReasonText(lastReason?: string | null): string | null {
  if (!lastReason) return null;
  if (lastReason === GOAL_OVERLOAD_LAST_REASON) {
    return i18n.t('interaction.contextSheet.goalCapacityHint');
  }
  if (lastReason === GOAL_NETWORK_OUTAGE_LAST_REASON) {
    return i18n.t('interaction.contextSheet.goalNetworkHint');
  }
  if (lastReason === GOAL_TOOL_LOOP_LAST_REASON) {
    return i18n.t('session.tail.toolUseLoopDetected');
  }
  return lastReason;
}
