import { Lexer, type Token, type Tokens } from 'marked';

/** Parse unfinished Markdown as prose, keeping incomplete inline constructs out
 * of speech. The same projection is used at completion so closing a code fence
 * or link cannot make already queued text appear twice.
 */
export function streamingSpeechText(markdown: string, complete: boolean): string {
  let held = false;
  const prose = (tokens: readonly Token[]): string =>
    tokens
      .map((token): string => {
        if (held) return '';
        switch (token.type) {
          case 'code':
          case 'image':
          case 'html':
          case 'def':
            return '';
          case 'space':
          case 'br':
          case 'hr':
            return '\n';
          case 'list':
            return (token as Tokens.List).items.map((item) => prose(item.tokens)).join('\n');
          case 'table':
            return [(token as Tokens.Table).header, ...(token as Tokens.Table).rows]
              .map((row) => row.map((cell) => prose(cell.tokens)).join(' '))
              .join('\n');
          case 'link':
            if (/^https?:\/\//.test(token.text)) return '';
            return prose(token.tokens ?? []);
          default: {
            if ('tokens' in token && token.tokens) {
              const text = prose(token.tokens);
              return ['paragraph', 'heading', 'blockquote'].includes(token.type)
                ? `${text}\n`
                : text;
            }
            let text = 'text' in token ? token.text : '';
            if (!complete && token.type === 'text') {
              // Closed links/code are separate lexer tokens. A remaining opener may
              // acquire a destination or fence later; do not read its temporary text.
              const opener = /(?<!\\)[[<`]/.exec(text);
              if (opener) {
                text = text.slice(0, opener.index).replace(/!$/, '');
                held = true;
              }
            }
            return text;
          }
        }
      })
      .join('');
  return prose(Lexer.lex(markdown))
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
