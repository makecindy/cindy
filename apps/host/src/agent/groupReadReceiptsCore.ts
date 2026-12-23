import type { BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import { createOthersReadOverlay, isReadByOthers, parseReadReceiptFrame } from '@cindy/maker-shared/chat-read-receipts';
import { isGroupRoom, type Message, type Snapshot } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';

export const OTHERS_READ_RECHECK_MS = 30_000;

type Positions = ReturnType<ReturnType<typeof createOthersReadOverlay>['positions']>;

export function createHostReadReceipts(scope: (self: string) => string) {
  let active: { key: string; overlay: ReturnType<typeof createOthersReadOverlay> } | undefined;
  const existing = (self: string) => active && active.key === scope(self) ? active.overlay : undefined;
  const overlay = (self: string) => {
    const key = scope(self);
    if (active?.key !== key) active = { key, overlay: createOthersReadOverlay() };
    return active.overlay;
  };
  return {
    positions(self: string, supported: boolean, room: string, s: Snapshot, extra: readonly Message[] = []): Positions {
      if (!supported || !isGroupRoom(s.room)) return null;
      return overlay(self).positions(room, s.othersRead, [...s.messages, ...extra]
        .filter(message => message.authorId === self && !message.deleted && message.origin !== 'system' && message.origin !== 'import'));
    },
    mark(views: readonly BotGroupMessageView[], positions: Positions) {
      if (!positions) return;
      for (const view of views) if (view.isSelf && view.kind !== 'notice' && !view.deleted && view.serverSequence)
        view.readByOthers = isReadByOthers(view.serverSequence, view.threadRootId, positions);
    },
    receive(self: string, frame: unknown, watched: (room: string) => boolean): string | null {
      const receipt = parseReadReceiptFrame(frame, self);
      const current = existing(self);
      if (!receipt || !current || !watched(receipt.conversationId)) return null;
      return current.advance(receipt.conversationId, receipt.advances) ? receipt.conversationId : null;
    },
    stale(self: string, room: string) {
      return existing(self)?.stale(room, OTHERS_READ_RECHECK_MS) ?? false;
    },
    forget(room: string) { active?.overlay.forget(room); },
    clear() { active = undefined; },
  };
}
