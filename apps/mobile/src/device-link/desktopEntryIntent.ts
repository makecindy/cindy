import { useSyncExternalStore } from 'react';

import {
  DESKTOP_ENTRY_MARKER,
  parseDesktopEntryLink,
  type ParsedDesktopEntryLink,
} from './desktopEntryModel';

export interface DesktopEntryIntent {
  readonly id: number;
  readonly link: ParsedDesktopEntryLink | null;
}

let current: DesktopEntryIntent | null = null;
let sequence = 0;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

export function isDesktopEntryLink(path: string): boolean {
  const queryIndex = path.indexOf('?');
  if (queryIndex < 0) return false;
  const query = path.slice(queryIndex + 1).split('#')[0];
  return query.split('&').some((pair) => pair === DESKTOP_ENTRY_MARKER || pair.startsWith(`${DESKTOP_ENTRY_MARKER}=`));
}

export function receiveDesktopEntryLink(path: string): boolean {
  if (!isDesktopEntryLink(path)) return false;
  const link = parseDesktopEntryLink(path);
  if (current && JSON.stringify(current.link) === JSON.stringify(link)) return true;
  current = { id: ++sequence, link };
  notify();
  return true;
}

export function consumeDesktopEntryIntent(id: number): void {
  if (current?.id !== id) return;
  current = null;
  notify();
}

export const getDesktopEntryIntent = () => current;
export function subscribeDesktopEntryIntent(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const useDesktopEntryIntent = () => useSyncExternalStore(
  subscribeDesktopEntryIntent, getDesktopEntryIntent, getDesktopEntryIntent,
);
