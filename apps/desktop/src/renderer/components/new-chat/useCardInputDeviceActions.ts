import { useEffect, type RefObject } from 'react';

import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import { hasOpenLightboxLayer } from '@/lib/lightboxLayer';
import { subscribeWorkLouderCodexAction } from '@/lib/workLouderCodexActions';

const POPPER_SELECTOR = '[data-radix-popper-content-wrapper]';
const FOCUSED_LAYER_SELECTOR = `[role="menu"], [role="dialog"], [role="alertdialog"], ${POPPER_SELECTOR}`;
const OPEN_DIALOG_SELECTOR = ['[role="alertdialog"]', '[role="dialog"][aria-modal="true"]', '[role="dialog"][data-state="open"]']
  .map((selector) => `${selector}:not([hidden]):not([aria-hidden="true"]):not([data-state="closed"])`)
  .join(', ');

function isCardCovered(card: Element): boolean {
  if (isAppInteractionLocked() || hasOpenLightboxLayer(card)) return true;
  const isOutsideCard = (layer: Element) => !layer.contains(card) && !card.contains(layer);
  const focusedLayer = document.activeElement?.closest(FOCUSED_LAYER_SELECTOR);
  if (focusedLayer && isOutsideCard(focusedLayer)) return true;
  return Array.from(document.querySelectorAll(OPEN_DIALOG_SELECTOR))
    .some((dialog) => !dialog.closest(POPPER_SELECTOR) && isOutsideCard(dialog));
}

export function useCardInputDeviceActions({ enabled, cardRef, onApprove, onDecline }: {
  enabled: boolean;
  cardRef: RefObject<Element | null>;
  onApprove: () => void;
  onDecline: () => void;
}): void {
  useEffect(() => {
    if (!enabled) return;
    return subscribeWorkLouderCodexAction((action) => {
      if (action.type !== 'command') return false;
      const approves = action.commandId === 'approval.approve' || action.commandId === 'composer.submit';
      const declines = action.commandId === 'approval.decline' || action.commandId === 'navigateBack';
      if (!approves && !declines) return false;
      if (!cardRef.current || isCardCovered(cardRef.current)) return true;
      if (approves) onApprove();
      else onDecline();
      return true;
    }, { card: true });
  }, [enabled, cardRef, onApprove, onDecline]);
}
