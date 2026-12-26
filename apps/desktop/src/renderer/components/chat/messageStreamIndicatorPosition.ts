const DEFAULT_BOTTOM_PADDING_PX = 200;
const LEGACY_STATUS_ROW_OFFSET_PX = 56;
const MIN_BOTTOM_OFFSET_PX = 12;
const COMPOSER_GAP_PX = 6;

const COMPOSER_STACK_SELECTOR = '[data-chat-composer-stack]';
const FLOATING_APPROVAL_SELECTOR = `${COMPOSER_STACK_SELECTOR} > [data-mcp-app-permission]`;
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

export function measureMessageStreamInsets(overlayEl: HTMLElement) {
  let overlayHeight = overlayEl.offsetHeight;
  const composerStack = overlayEl.querySelector<HTMLElement>(COMPOSER_STACK_SELECTOR);
  if (!composerStack) return { overlayHeight, bottomCenterClearanceOffset: undefined };

  const bottom = overlayEl.getBoundingClientRect().bottom;
  let clearanceTop = composerStack.getBoundingClientRect().top;
  const approval = overlayEl.querySelector<HTMLElement>(FLOATING_APPROVAL_SELECTOR);
  const approvalRect = approval?.getBoundingClientRect();
  if (approvalRect && approvalRect.height > 0) {
    overlayHeight = Math.max(overlayHeight, Math.ceil(bottom - approvalRect.top));
    clearanceTop = Math.min(clearanceTop, approvalRect.top);
  }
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

  return { overlayHeight, bottomCenterClearanceOffset: bottom - clearanceTop };
}

export function getMessageStreamIndicatorResizeTargets(overlayEl: HTMLElement): HTMLElement[] {
  const targets = [overlayEl];
  const composerStack = overlayEl.querySelector<HTMLElement>(COMPOSER_STACK_SELECTOR);
  const centerGroup = overlayEl.querySelector<HTMLElement>(COMPOSER_CENTER_GROUP_SELECTOR);
  const planFlyout = overlayEl.querySelector<HTMLElement>(PLAN_FLYOUT_SELECTOR);
  const approval = overlayEl.querySelector<HTMLElement>(FLOATING_APPROVAL_SELECTOR);
  if (composerStack) targets.push(composerStack);
  if (centerGroup) targets.push(centerGroup);
  if (planFlyout) targets.push(planFlyout);
  if (approval) targets.push(approval);
  return targets;
}
