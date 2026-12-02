import { botGroupQuoteFromMessage, readBotGroupThreadShareCard, type BotGroupQuoteView } from '../../shared/botGroupChat.js';
import { quotedAttachments, quotedText } from './chatExecutionCore.js';
import { ChatResponseError } from './chatServerErrors.js';
import type { ChatRequest, Member, Message, createChatGroupProjection } from './chatServerGroupCore.js';

export function createChatGroupQuote(api: ChatRequest,
  { messageView, publicMemberName }: Pick<ReturnType<typeof createChatGroupProjection>, 'messageView' | 'publicMemberName'>) {
  /**
   * The quoted message as this member reads it from the server: the room scopes the read,
   * so another group's or an invisible message is a 404. Only a live main-timeline chat
   * message can be quoted; the snapshot never comes from the controller's input. A thread
   * share's own text is only its card's fallback, so a share is not quotable either.
   */
  return async function quoteSnapshot(roomId: string, messageId: string, members: Promise<Member[]>, direct: boolean,
    accepts?: (message: Message) => boolean): Promise<BotGroupQuoteView & { recipientActorId?: string }> {
    let quoted: Message;
    try {
      quoted = await api<Message>(`/conversations/${roomId}/messages/${messageId}`);
    } catch (error) {
      if (error instanceof ChatResponseError && [403, 404].includes(error.status)) throw new Error('QUOTE_UNAVAILABLE');
      throw error;
    }
    const resolvedMembers = await members;
    const ownerMembers = direct ? [] : resolvedMembers;
    const view = messageView(quoted, resolvedMembers, ownerMembers);
    // The card is posted for everyone, so it names a companion's owner even when the quoter brought it.
    const author = resolvedMembers.find(member => member.id === quoted.authorId);
    if (quoted.id !== messageId || quoted.deleted || quoted.threadRootId !== null || quoted.origin === 'system' || (accepts && !accepts(quoted))
      || view.kind !== 'message' || view.authorKind === 'system' || readBotGroupThreadShareCard(quoted)) throw new Error('QUOTE_UNAVAILABLE');
    return { ...botGroupQuoteFromMessage({ ...view, ...(author ? { authorName: publicMemberName(author, ownerMembers) } : {}), content: quotedText(quoted),
      attachments: quotedAttachments(quoted) }),
      ...(quoted.author.kind === 'bot' ? { recipientActorId: quoted.authorId } : {}) };
  };
}
