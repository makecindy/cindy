import { botGroupQuoteFromMessage, isBotGroupQuoteSource, readBotGroupThreadShareCard, type BotGroupQuoteView } from '../../shared/botGroupChat.js';
import { quotedAttachments, quotedText } from './chatExecutionCore.js';
import { ChatResponseError } from './chatServerErrors.js';
import type { ChatRequest, Member, Message, createChatGroupProjection } from './chatServerGroupCore.js';

export function createChatGroupQuote(api: ChatRequest,
  { messageView, publicMemberName }: Pick<ReturnType<typeof createChatGroupProjection>, 'messageView' | 'publicMemberName'>) {
  return async function quoteSnapshot(roomId: string, messageId: string, members: Promise<Member[]>, direct: boolean,
    rootId?: string, accepts?: (message: Message) => boolean, ownerRoster?: Promise<readonly Member[]>): Promise<BotGroupQuoteView & { recipientActorId?: string }> {
    let quoted: Message;
    try {
      quoted = await api<Message>(`/conversations/${roomId}/messages/${messageId}`);
    } catch (error) {
      if (error instanceof ChatResponseError && [403, 404].includes(error.status)) throw new Error('QUOTE_UNAVAILABLE');
      throw error;
    }
    const resolvedMembers = await members;
    const ownerMembers = direct ? [] : (ownerRoster ? await ownerRoster : resolvedMembers);
    const view = messageView(quoted, resolvedMembers, ownerMembers);
    const author = resolvedMembers.find(member => member.id === quoted.authorId);
    if (quoted.id !== messageId || quoted.deleted || !isBotGroupQuoteSource(quoted, rootId) || quoted.origin === 'system'
      || (accepts && !accepts(quoted)) || view.kind !== 'message' || view.authorKind === 'system' || readBotGroupThreadShareCard(quoted)) throw new Error('QUOTE_UNAVAILABLE');
    return { ...botGroupQuoteFromMessage({ ...view, ...(author ? { authorName: publicMemberName(author, ownerMembers) } : {}), content: quotedText(quoted),
      attachments: quotedAttachments(quoted) }),
      ...(quoted.author.kind === 'bot' ? { recipientActorId: quoted.authorId } : {}) };
  };
}
