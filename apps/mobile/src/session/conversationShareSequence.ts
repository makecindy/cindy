import type { ConversationShareMessage } from "./conversationShareWebViewHtml";

/** The image budget and layout must agree on which selected rows display a portrait. */
export function* conversationShareRows(
  messages: readonly ConversationShareMessage[],
  allShareableIds?: readonly string[],
) {
  const positions = new Map(allShareableIds?.map((id, index) => [id, index]));
  let previousPosition: number | undefined;
  let previousAuthor: string | undefined;
  for (const message of messages) {
    const position = positions.get(message.clientId);
    const hadGap = position !== undefined && previousPosition !== undefined && position - previousPosition > 1;
    const author = message.author?.key;
    const showAuthor = author !== undefined && (hadGap || author !== previousAuthor);
    yield { message, hadGap, showAuthor };
    previousPosition = position;
    previousAuthor = author;
  }
}
