const DEFAULT_BOTTOM_PADDING_PX = 200;
const LEGACY_STATUS_ROW_OFFSET_PX = 56;
const MIN_BOTTOM_OFFSET_PX = 12;
const COMPOSER_GAP_PX = 6;

const COMPOSER_STACK_SELECTOR = '[data-chat-composer-stack]';
const COMPOSER_CENTER_GROUP_SELECTOR = '[data-composer-center-group]';
const PLAN_FLYOUT_SELECTOR = '[data-plan-flyout-positioner="composer"]';

export function resolveMessageStreamIndicatorBottomOffset({
  bottomPadding,
  bottomCenterClearanceOffset,
}: {
  bottomPadding?: number;
  bottomCenterClearanceOffset?: number;
}): number {
  if (bottomCenterClearanceOffset != null) return bottomCenterClearanceOffset + COMPOSER_GAP_PX;

  const resolvedBottomPadding = bottomPadding ?? DEFAULT_BOTTOM_PADDING_PX;
  return Math.max(resolvedBottomPadding - LEGACY_STATUS_ROW_OFFSET_PX, MIN_BOTTOM_OFFSET_PX);
}

export function measureMessageStreamIndicatorClearanceOffset(
  overlayEl: HTMLElement,
): number | undefined {
  const composerStack = overlayEl.querySelector<HTMLElement>(COMPOSER_STACK_SELECTOR);
  if (!composerStack) return undefined;

  let clearanceTop = composerStack.getBoundingClientRect().top;
  const centerGroup = overlayEl.querySelector<HTMLElement>(COMPOSER_CENTER_GROUP_SELECTOR);
  if (centerGroup && centerGroup.childElementCount > 0) {
    const centerGroupRect = centerGroup.getBoundingClientRect();
    if (centerGroupRect.height > 0) clearanceTop = Math.min(clearanceTop, centerGroupRect.top);
  }
  const planFlyout = overlayEl.querySelector<HTMLElement>(PLAN_FLYOUT_SELECTOR);
  if (planFlyout) {
    const planFlyoutRect = planFlyout.getBoundingClientRect();
    if (planFlyoutRect.height > 0) clearanceTop = Math.min(clearanceTop, planFlyoutRect.top);
  }

  return overlayEl.getBoundingClientRect().bottom - clearanceTop;
}

export function getMessageStreamIndicatorResizeTargets(overlayEl: HTMLElement): HTMLElement[] {
  const targets = [overlayEl];
  const composerStack = overlayEl.querySelector<HTMLElement>(COMPOSER_STACK_SELECTOR);
  const centerGroup = overlayEl.querySelector<HTMLElement>(COMPOSER_CENTER_GROUP_SELECTOR);
  const planFlyout = overlayEl.querySelector<HTMLElement>(PLAN_FLYOUT_SELECTOR);
  if (composerStack) targets.push(composerStack);
  if (centerGroup) targets.push(centerGroup);
  if (planFlyout) targets.push(planFlyout);
  return targets;
}
