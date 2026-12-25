import { giftCardCodeFromInput } from '@cindy/maker-shared/gift-card';
import { useSyncExternalStore } from 'react';

export interface GiftCardIntent {
  readonly id: number;
  readonly code?: string;
  readonly invalidLink?: true;
}

let current: GiftCardIntent | null = null;
let sequence = 0;
let busyId: number | null = null;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

export function isGiftCardLinkPath(path: string): boolean {
  const beforePayload = path.split(/[?#]/, 1)[0];
  return /^(?:https?:\/\/[^/]+\/|[a-z][\w+.-]*:\/\/|\/)?gift(?:\/|$)/i.test(beforePayload);
}

export function receiveGiftCardLink(path: string): boolean {
  if (!isGiftCardLinkPath(path)) return false;
  const link = /^[a-z][\w+.-]*:\/\//i.test(path) ? path : `cindy://${path.replace(/^\/+/, '')}`;
  const code = giftCardCodeFromInput(link) ?? undefined;
  if (current) {
    if (busyId === current.id || (code !== undefined && current.code === code)) return true;
  }
  current = code ? { id: ++sequence, code } : { id: ++sequence, invalidLink: true };
  notify();
  return true;
}

export function openManualGiftCard(): void {
  if (current) return;
  current = { id: ++sequence };
  notify();
}

export function setGiftCardBusy(id: number, busy: boolean): void {
  if (busy) busyId = id;
  else if (busyId === id) busyId = null;
}

export function closeGiftCard(id: number): void {
  if (busyId === id) busyId = null;
  if (current?.id !== id) return;
  current = null;
  notify();
}

export const getGiftCardIntent = () => current;
export function subscribeGiftCardIntent(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const useGiftCardIntent = () => useSyncExternalStore(
  subscribeGiftCardIntent, getGiftCardIntent, getGiftCardIntent,
);
