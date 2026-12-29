export const STATUS_CARD_HOVER_OPEN_DELAY_MS = 300;
export const STATUS_CARD_HOVER_CLOSE_GRACE_MS = 200;

export type StatusBarCardId = 'quota' | 'context-window';

export type StatusBarCardHandle = {
  request: () => void;
  release: () => void;
  unregister: () => void;
};

const registrations = new Map<symbol, { id: StatusBarCardId; close: () => void }>();
let activeToken: symbol | null = null;

export function registerStatusBarCard(id: StatusBarCardId, close: () => void): StatusBarCardHandle {
  const token = Symbol(id);
  registrations.set(token, { id, close });
  let registered = true;
  return {
    request() {
      if (!registered) return;
      if (activeToken === token) return;
      activeToken = token;
      for (const [otherToken, entry] of [...registrations]) {
        if (otherToken !== token) entry.close();
      }
    },
    release() {
      if (!registered) return;
      if (activeToken === token) activeToken = null;
    },
    unregister() {
      registered = false;
      registrations.delete(token);
      if (activeToken === token) activeToken = null;
    },
  };
}

const RSB_TERRITORY_SELECTOR = '[data-panel-drag-root="right-tabs"], [data-rsb-territory]';

export function isInRightSidebarTerritory(element: Element | null): boolean {
  return Boolean(element?.closest(RSB_TERRITORY_SELECTOR));
}

export function resetStatusBarCardsForTest(): void {
  registrations.clear();
  activeToken = null;
}
