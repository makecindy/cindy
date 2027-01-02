import { useRef } from 'react';
import { CHAT_LOAD_MAX_BACKFILL_PAGES } from '@/chat/chatServerClient';
import { mobileRowIndexForItemKey, silentTurnItems, unfoldSilentTurns } from './companionSilentTurns';
import type { MobileMessageRenderItem } from './messageRenderModel';

export const COMPANION_FIRST_UNREAD_CONTEXT_PX = 64;
export const COMPANION_UNREAD_BACKFILL_PAGES = CHAT_LOAD_MAX_BACKFILL_PAGES;

let companionEntryVisits = 0;

export interface CompanionEntry {
  visit: string;
  readAt?: number;
}

export interface CompanionEntryPositioning {
  visit: string | undefined;
  pending: boolean;
  target: string | null;
  latestHeld: boolean;
  pages: Set<string>;
  followRequest: unknown;
  focusRun: string | null;
}

export function companionReplyTime(item: MobileMessageRenderItem): number | undefined {
  if (item.type === 'silent_turns') {
    let latest: number | undefined;
    for (const child of silentTurnItems(item)) {
      const stamp = companionReplyTime(child);
      if (stamp !== undefined && (latest === undefined || stamp > latest)) latest = stamp;
    }
    return latest;
  }
  if (item.type !== 'message' || item.message.kind !== 'assistant') return undefined;
  const stamp = new Date(item.message.createdAt).getTime();
  return Number.isFinite(stamp) ? stamp : undefined;
}

export function findFirstUnreadCompanionReplyIndex(
  items: readonly MobileMessageRenderItem[],
  readAt: number | undefined,
): number {
  if (readAt === undefined || !Number.isFinite(readAt)) return -1;
  const unread = unfoldSilentTurns(items).find((item) => (companionReplyTime(item) ?? Number.NEGATIVE_INFINITY) > readAt);
  return mobileRowIndexForItemKey(items, unread?.key);
}

export function companionUnreadMayPrecedeLoaded(
  items: readonly MobileMessageRenderItem[],
  readAt: number,
): boolean {
  let unknownBefore = true;
  for (const item of unfoldSilentTurns(items)) {
    if (item.type === 'history_gap') unknownBefore = true;
    const stamp = companionReplyTime(item);
    if (stamp === undefined) continue;
    if (stamp > readAt) return unknownBefore;
    unknownBefore = false;
  }
  return unknownBefore;
}

export function companionEntryUsesReadMark(options: {
  companionChat: boolean;
  readOnly: boolean;
  thread: boolean;
}): boolean {
  return options.companionChat && !options.readOnly && !options.thread;
}

function knownReadAt(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function useCompanionEntry(
  visitScope: string,
  enabled: boolean,
  hostReadAt: number | null | undefined,
  localReadAt: number | null | undefined,
  readMarkSettled: boolean,
): CompanionEntry | undefined {
  const host = knownReadAt(hostReadAt);
  const local = knownReadAt(localReadAt);
  const readAt = host === undefined ? local : local === undefined ? host : Math.max(host, local);
  const visitRef = useRef<{ scope: string; settled: boolean; entry: CompanionEntry } | null>(null);
  if (!enabled) return undefined;
  const current = visitRef.current;
  if (!current || current.scope !== visitScope) {
    companionEntryVisits += 1;
    visitRef.current = {
      scope: visitScope,
      settled: readMarkSettled && readAt !== undefined,
      entry: { visit: `${visitScope}:${companionEntryVisits}`, ...(readAt !== undefined ? { readAt } : {}) },
    };
    return visitRef.current.entry;
  }
  if (!current.settled) {
    if (readAt !== undefined && readAt !== current.entry.readAt) {
      current.entry = { visit: current.entry.visit, readAt };
    }
    if (readMarkSettled && current.entry.readAt !== undefined) current.settled = true;
  }
  return current.entry;
}
