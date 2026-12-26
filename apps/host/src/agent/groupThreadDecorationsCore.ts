import { readBotGroupThreadShareCard, type BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import { projectThreadShare, type Message } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { createThreadProjection, isShareableThreadReply, threadPreviewAttachments, threadPreviewText } from '../../../desktop/src/main/maker-ipc/chatServerThreads.js';

export interface HostShownShare { id: string; messageId: string; threadRootId: string; sharerId?: string }

export interface HostThreadDecorationInput {
  views: readonly BotGroupMessageView[];
  page: readonly Message[];
  snapshot: readonly Message[];
  complete: boolean;
  shownShares?: readonly HostShownShare[];
  versioned?: boolean;
  view(message: Message): BotGroupMessageView;
  shareable(messages: Message[]): BotGroupMessageView[];
  sharer(id: string): string;
  attachmentName(block: Message['content'][number]): string;
}

type Projection = ReturnType<typeof createThreadProjection<Message>>;
interface Holder { self: string; key: string; current: () => boolean; rooms: Set<string>; value: Projection }

export function createHostThreadDecorations(ports: {
  scope(self: string): { key: string; current(): boolean };
  threadPage(room: string, rootId: string, limit: number, before?: string): Promise<Message[]>;
  message(room: string, messageId: string): Promise<Message | null>;
  filled(room: string): void;
}) {
  let active: Holder | undefined;
  const live = (holder: Holder) => active === holder && holder.current() && ports.scope(holder.self).key === holder.key;
  const retire = () => {
    active?.value.dispose();
    active = undefined;
  };
  const assertLive = (holder: Holder) => {
    if (live(holder)) return;
    if (active === holder) retire();
    throw new Error('OWNER_CHANGED');
  };
  const guarded = async <T>(holder: Holder, read: () => Promise<T>) => {
    assertLive(holder);
    const value = await read();
    assertLive(holder);
    return value;
  };
  function holderFor(self: string): Holder {
    const scope = ports.scope(self);
    if (active && active.key === scope.key && active.current()) return active;
    retire();
    const holder = { self, key: scope.key, current: scope.current, rooms: new Set<string>() } as Holder;
    holder.value = createThreadProjection<Message>({
      threadPage: (room, rootId, limit, before) => guarded(holder, () => ports.threadPage(room, rootId, limit, before)),
      message: (room, messageId) => guarded(holder, () => ports.message(room, messageId)),
      filled: room => { if (live(holder) && holder.rooms.has(room)) ports.filled(room); },
    });
    active = holder;
    return holder;
  }
  const current = (self: string) => {
    const scope = ports.scope(self);
    return active && active.key === scope.key && active.current() ? active : undefined;
  };
  return {
    decorate(self: string, room: string, input: HostThreadDecorationInput) {
      const holder = holderFor(self);
      holder.rooms.add(room);
      const threads = holder.value;
      const version = threads.version(room);
      const shown = input.shownShares ?? [];
      const previews = threads.previews(room, input.page, input.snapshot, input.complete);
      const sources = threads.sources(room, [...input.page.flatMap(message => readBotGroupThreadShareCard(message)?.messageId ?? []),
        ...shown.map(share => share.messageId)], [...input.snapshot, ...input.page]);
      const shareable = [...sources.values()].filter((message): message is Message => !!message && isShareableThreadReply(message));
      const sourceViews = new Map(input.shareable(shareable).map(view => [view.id, view]));
      const shareView = (card: { messageId: string; threadRootId: string }, sharerId?: string) =>
        projectThreadShare(card, sources, sourceViews, sharerId, input.versioned === false ? undefined : version);
      const byId = new Map(input.page.map(message => [message.id, message]));
      for (const view of input.views) {
        const message = byId.get(view.id);
        if (!message) continue;
        const preview = previews.get(message.id);
        const replies = preview?.replies.flatMap(reply => {
          const replyView = input.view(reply);
          return replyView.kind === 'message' ? [{ id: reply.id, authorKind: replyView.authorKind, authorBotId: replyView.authorBotId,
            authorName: replyView.authorName, isSelf: replyView.isSelf, text: threadPreviewText(reply),
            attachments: threadPreviewAttachments(reply, input.attachmentName), createdAt: replyView.createdAt }] : [];
        });
        if (replies?.length) view.threadPreview = { replies, responders: preview!.responders.flatMap(reply => {
          const author = input.view(reply);
          return author.kind === 'message' ? [{ id: reply.id, authorKind: author.authorKind, authorBotId: author.authorBotId, authorName: author.authorName }] : [];
        }) };
        const card = readBotGroupThreadShareCard(message);
        if (card) view.threadShare = shareView(card, message.authorId);
      }
      const updates = Object.fromEntries(shown.filter(share => !byId.has(share.id)).map(({ id, sharerId, ...card }) =>
        [id, shareView(card, sharerId && input.sharer(sharerId))]));
      return { version, updates };
    },
    threads(self: string, room: string): Pick<Projection, 'sources' | 'summaryReplies' | 'hasPending'> {
      const holder = holderFor(self);
      holder.rooms.add(room);
      return holder.value;
    },
    version(self: string, room: string) { return current(self)?.value.version(room); },
    invalidate(room: string, changes: ReadonlyArray<{ type: string; entityId?: unknown }>) {
      for (const change of changes) if ((change.type === 'message.updated' || change.type === 'message.deleted') && typeof change.entityId === 'string')
        active?.value.invalidate(room, change.entityId);
    },
    forget(room: string) {
      active?.rooms.delete(room);
      active?.value.forgetRoom(room);
    },
    reconnected: retire,
    clear: retire,
    settled: () => active?.value.settled() ?? Promise.resolve(),
  };
}
