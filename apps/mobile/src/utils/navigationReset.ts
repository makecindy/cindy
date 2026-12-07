/**
 * Dismisses stacked routes above the root before calling `router.replace(...)`.
 *
 * `expo-router`'s `router.replace()` dispatches `REPLACE` on only the top route of
 * the stack: replacing `/login` from `[home, settings]` leaves `[home, login]`, and
 * replacing `/` after sign-in turns that into `[home, home]` permanently, doubling
 * mounted Home trees and device-link subscriptions.
 *
 * Guarded by `canDismiss()` because `dismissAll()` dispatches `POP_TO_TOP`, which
 * warns when the stack already has depth 1.
 */
export function dismissStackToRoot(router: {
  canDismiss?: () => boolean;
  dismissAll?: () => void;
}): void {
  if (router.canDismiss?.()) {
    router.dismissAll?.();
  }
}
