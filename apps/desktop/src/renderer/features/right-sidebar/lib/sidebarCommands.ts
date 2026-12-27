export type SidebarVisibilityRequest = 'open' | 'close';

export interface SidebarVisibilityRequestOptions {
  sessionId?: string;
  animate?: boolean;
  userInitiated?: boolean;
  navigate?: boolean;
  partnerScope?: boolean;
}

type Listener = (
  visibility: SidebarVisibilityRequest,
  opts: SidebarVisibilityRequestOptions,
) => void;

const listeners = new Set<Listener>();

export function shouldAnimateSidebarVisibilityRequest(
  opts: SidebarVisibilityRequestOptions,
): boolean {
  return opts.animate !== false;
}

export function requestRightSidebarVisibility(
  visibility: SidebarVisibilityRequest,
  opts: SidebarVisibilityRequestOptions = {},
): void {
  for (const l of listeners) {
    try {
      l(visibility, opts);
    } catch {
    }
  }
}

export function onRequestRightSidebarVisibility(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function _resetSidebarCommandsForTests(): void {
  listeners.clear();
}
