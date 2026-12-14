export function dismissStackToRoot(router: {
  canDismiss?: () => boolean;
  dismissAll?: () => void;
}): void {
  if (router.canDismiss?.()) {
    router.dismissAll?.();
  }
}
