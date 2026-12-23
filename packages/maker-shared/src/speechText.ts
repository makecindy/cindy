import { Lexer, type Token, type Tokens } from 'marked';
import { clipBareHttpAutolink, hasPendingUrlBoundary } from './urlTextBoundary';

export function speechAfterBareUrl(raw: string): string {
  const urls = /https?:\/\//gi;
  let end = clipBareHttpAutolink(raw);
  let result = '';
  urls.lastIndex = end;
  let match: RegExpExecArray | null;
  while ((match = urls.exec(raw))) {
    result += raw.slice(end, match.index);
    end = match.index + clipBareHttpAutolink(raw.slice(match.index));
    urls.lastIndex = end;
  }
  return result + raw.slice(end);
}

function stableSpeechMarkdown(markdown: string): string {
  let start = -1;
  for (const match of markdown.matchAll(/https?:\/\//gi)) start = match.index;
  if (start < 0) return markdown;
  const tail = markdown.slice(start);
  if (/\s/.test(tail)) return markdown;
  const cut = clipBareHttpAutolink(tail);
  return hasPendingUrlBoundary(tail, cut) ? markdown.slice(0, start + cut) : markdown;
}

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
            if (/^https?:\/\//i.test(token.raw)) return speechAfterBareUrl(token.raw);
            if (/^https?:\/\//i.test(token.text)) return '';
            return prose(token.tokens ?? []);
          default: {
            if ('tokens' in token && token.tokens) {
              const text = prose(token.tokens);
              if (token.type === 'del' && !token.raw.startsWith('~~')) return `~${text}~`;
              return ['paragraph', 'heading', 'blockquote'].includes(token.type)
                ? `${text}\n`
                : text;
            }
            let text = 'text' in token ? token.text : '';
            if (!complete && token.type === 'text') {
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
  return prose(Lexer.lex(complete ? markdown : stableSpeechMarkdown(markdown)))
    .replace(/https?:\/\/\S+/gi, speechAfterBareUrl)
    .replace(/(\d~(?=\d))|[`*_~]/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
