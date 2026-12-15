import { useSyncExternalStore } from 'react';
import { isSecondaryWindow } from './secondaryWindow';

export interface RsbWindowUiState {
  loaded: boolean;
  detached: boolean;
  open: boolean;
  hostSessionId?: string | null;
  userClose?: boolean;
}

function initialState(): RsbWindowUiState {
  return isSecondaryWindow()
    ? { loaded: true, detached: false, open: false }
    : { loaded: false, detached: false, open: false };
}

let state: RsbWindowUiState = initialState();
const subscribers = new Set<() => void>();
let wired = false;
let bootstrapPromise: Promise<{
  detached: boolean;
  lastOpen: boolean;
  open: boolean;
} | null> | null = null;

function setState(next: RsbWindowUiState): void {
  if (
    state.loaded === next.loaded &&
    state.detached === next.detached &&
    state.open === next.open &&
    state.hostSessionId === next.hostSessionId &&
    state.userClose === next.userClose
  ) {
    return;
  }
  state = next;
  subscribers.forEach((cb) => cb());
}

function ensureWired(): void {
  if (wired || isSecondaryWindow()) return;
  wired = true;
  window.electronAPI?.rightSidebarWindow?.onStateChanged((s) => {
    setState({
      loaded: true,
      detached: s.detached,
      open: s.open,
      ...(s.hostSessionId ? { hostSessionId: s.hostSessionId } : {}),
      ...(s.userClose === false ? { userClose: false } : {}),
    });
  });
}

export function getRsbWindowUiState(): RsbWindowUiState {
  return state;
}

export function subscribeRsbWindowUiState(cb: () => void): () => void {
  ensureWired();
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

export async function bootstrapRsbWindowState(): Promise<{
  detached: boolean;
  lastOpen: boolean;
  open: boolean;
} | null> {
  if (isSecondaryWindow()) {
    const attached = { detached: false, lastOpen: false, open: false };
    setState({ loaded: true, detached: false, open: false });
    return attached;
  }
  ensureWired();
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      try {
        const s = await window.electronAPI.rightSidebarWindow.getState();
        setState({
          loaded: true,
          detached: s.detached,
          open: s.open,
          ...(s.hostSessionId ? { hostSessionId: s.hostSessionId } : {}),
        });
        return s;
      } catch {
        setState({ loaded: true, detached: false, open: false });
        return null;
      }
    })();
  }
  return bootstrapPromise;
}

export async function ensureRsbWindowStateLoaded(): Promise<RsbWindowUiState> {
  if (state.loaded) return state;
  await bootstrapRsbWindowState();
  return state;
}

export function useRightSidebarWindowState(): RsbWindowUiState {
  return useSyncExternalStore(subscribeRsbWindowUiState, getRsbWindowUiState);
}

export function _resetRsbWindowStateForTests(): void {
  state = initialState();
  bootstrapPromise = null;
  subscribers.clear();
  wired = false;
}
