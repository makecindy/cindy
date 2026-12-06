export { streamingSpeechText } from '@cindy/maker-shared/speech-text';

/** Choose a stable sentence prefix. Latin periods need following whitespace so
 * decimals/URLs split across deltas do not become premature sentence endings.
 * A long unpunctuated sentence can use a word/clause boundary, never half a word.
 */
export function completeSpeechPrefix(text: string): string {
  let end = 0;
  const punctuation = /[。！？!?]+[”’"'）)】]*|\.+[”’"'）)】]*(?=\s)/g;
  for (const match of text.matchAll(punctuation)) {
    const before = text.slice(0, match.index);
    if (
      match[0].startsWith('.') &&
      /(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc)|\b[A-Z]|e\.g|i\.e)$/i.test(before)
    )
      continue;
    end = match.index + match[0].length;
  }
  if (!end && text.length > 500) {
    const prefix = text.slice(0, 500);
    end = Math.max(
      prefix.lastIndexOf(' '),
      prefix.lastIndexOf('，') + 1,
      prefix.lastIndexOf('、') + 1,
    );
  }
  return end > 0 ? text.slice(0, end) : '';
}

/** Sequential requests preserve the entire final reply without exceeding the speech endpoint limit. */
export function speechChunks(text: string, limit = 3_500): string[] {
  const chunks: string[] = [];
  while (text.length > limit) {
    const prefix = text.slice(0, limit);
    const boundary = Math.max(
      prefix.lastIndexOf('。'),
      prefix.lastIndexOf('. '),
      prefix.lastIndexOf('！'),
      prefix.lastIndexOf('？'),
      prefix.lastIndexOf('\n'),
    );
    let end = boundary > limit / 2 ? boundary + 1 : limit;
    if (end === limit && prefix.lastIndexOf(' ') > limit / 2) end = prefix.lastIndexOf(' ');
    if (/^[\uDC00-\uDFFF]/.test(text.slice(end))) end--;
    chunks.push(text.slice(0, end).trim());
    text = text.slice(end).trim();
  }
  if (text) chunks.push(text);
  return chunks;
}
