const INVISIBLE_GUARD = '\uFEFF';
const HEAD_SEPARATOR = `: ${INVISIBLE_GUARD}`;
const HEAD_LINE = new RegExp(`^> (.*?)${HEAD_SEPARATOR}([^\\r\\n]*)$`);

export const BOT_GROUP_SELECTION_QUOTE_MAX_CHARS = 4_000;

export interface BotGroupSelectionQuote {
  authorName: string;
  text: string;
}

export function silenceMentions(text: string): string {
  return text.replace(new RegExp(`([@＠])${INVISIBLE_GUARD}?`, 'g'), `$1${INVISIBLE_GUARD}`);
}

export function unsilenceMentions(text: string): string {
  return text
    .replaceAll(`@${INVISIBLE_GUARD}`, '@')
    .replaceAll(`＠${INVISIBLE_GUARD}`, '＠');
}

export function clipBotGroupSelection(raw: string): string {
  const text = raw.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (text.length <= BOT_GROUP_SELECTION_QUOTE_MAX_CHARS) return text;
  const splitsSurrogatePair = (text.codePointAt(BOT_GROUP_SELECTION_QUOTE_MAX_CHARS - 1) ?? 0) > 0xffff;
  return `${text.slice(0, BOT_GROUP_SELECTION_QUOTE_MAX_CHARS - (splitsSurrogatePair ? 1 : 0))}…`;
}

export function formatBotGroupSelectionQuotes(quotes: readonly BotGroupSelectionQuote[], body: string): string {
  const blocks = quotes.map(quote => {
    const author = quote.authorName.replace(/\s+/g, ' ').trim();
    return silenceMentions(`${author}${HEAD_SEPARATOR}${quote.text}`)
      .split('\n').map(line => line ? `> ${line}` : '>').join('\n');
  });
  return [...blocks, body].filter(Boolean).join('\n\n');
}

export function parseBotGroupSelectionQuotes(content: string): { quotes: BotGroupSelectionQuote[]; body: string } {
  const lines = content.split('\n');
  const quotes: BotGroupSelectionQuote[] = [];
  let next = 0;
  for (let head = HEAD_LINE.exec(lines[next] ?? ''); head; head = HEAD_LINE.exec(lines[next] ?? '')) {
    const text = [head[2]!];
    next += 1;
    while (lines[next]?.startsWith('>')) text.push(lines[next++]!.replace(/^> ?/, ''));
    quotes.push({ authorName: unsilenceMentions(head[1]!), text: unsilenceMentions(text.join('\n')) });
    while (lines[next] === '') next += 1;
  }
  return { quotes, body: quotes.length ? lines.slice(next).join('\n') : content };
}

export function botGroupOwnWords(content: string): string {
  const { quotes, body } = parseBotGroupSelectionQuotes(content);
  return body.trim() ? body : quotes.map(quote => `${quote.authorName}: ${quote.text}`).join('\n');
}

export function botGroupSelectionQuoteDisplayText(content: string): string {
  const { quotes, body } = parseBotGroupSelectionQuotes(content);
  if (!quotes.length) return content;
  return [...quotes.map(quote => `${quote.authorName}: ${quote.text}`), body].filter(Boolean).join('\n\n');
}
