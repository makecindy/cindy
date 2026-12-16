import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
export interface LayoutPreviewOwner {
  id: number;
  on(event: 'destroyed' | 'render-process-gone', listener: () => void): void;
  removeListener(event: 'destroyed' | 'render-process-gone', listener: () => void): void;
}

export function createLayoutPreviewLease(
  setActive: (active: boolean) => void,
  onOwnerGone?: () => void,
) {
  let ownerId: number | null = null;
  let detachOwner: (() => void) | null = null;

  const clearOwner = (): void => {
    detachOwner?.();
    detachOwner = null;
    ownerId = null;
  };

  const releaseIfOwner = (id: number): void => {
    if (ownerId !== id) return;
    clearOwner();
    setActive(false);
    onOwnerGone?.();
  };

  return {
    setActive(active: boolean, owner: LayoutPreviewOwner | null): void {
      if (active) {
        if (!owner) return;
        if (ownerId === owner.id) return;
        clearOwner();
        const release = (): void => releaseIfOwner(owner.id);
        detachOwner = subscribeWebContentsEvents(owner,
          ['destroyed', release, 'once'],
          ['render-process-gone', release, 'once'],
        );
        ownerId = owner.id;
        setActive(true);
        return;
      }
      if (ownerId !== null && owner && owner.id !== ownerId) return;
      clearOwner();
      setActive(false);
    },
  };
}

export function layoutPreviewOwnerFromEvent(event: unknown): LayoutPreviewOwner | null {
  if (!event || typeof event !== 'object' || !('sender' in event)) return null;
  const sender = (event as { sender?: Partial<LayoutPreviewOwner> }).sender;
  if (!sender || typeof sender.id !== 'number' || typeof sender.on !== 'function'
    || typeof sender.removeListener !== 'function') return null;
  return sender as LayoutPreviewOwner;
}
